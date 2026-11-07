/**
 * Unified Flight Service shared by Express (backend/server.js) and
 * Cloudflare Workers (backend/worker.js).
 *
 * Responsibilities:
 *  - OpenSky OAuth2 token lifecycle + automatic circuit breaker on edge timeouts
 *  - Single/dual-tile adsb.lol viewport fetching (local, regional, and global overview)
 *  - Bounded TTL caches with stale-if-error retention + singleflight request coalescing
 *  - Full-stream AbortController timeouts covering both HTTP headers and JSON body reads
 *  - Enriched flight info (OpenSky routes + adsb.lol aircraft registration/type)
 *  - Flight trajectory lookup (/api/flight-track)
 *  - Targeted global live aircraft search (/api/search)
 */

const flightUtils = require('./flightUtils');
const openskyApi = require('./openskyApi');

const ADSB_LOL_BASE = 'https://api.adsb.lol';
const USER_AGENT = 'global-flight-tracker-api/2.1';

const TILE_CACHE_TTL_MS = 12_000;
const BBOX_CACHE_TTL_MS = 10_000;
const STALE_GRACE_TTL_MS = 90_000;            // Serve recent flights on transient 429/timeout
const SEARCH_CACHE_TTL_MS = 15_000;
const INFO_CACHE_HIT_TTL_MS = 3_600_000;      // 1 hour
const INFO_CACHE_MISS_TTL_MS = 180_000;       // 3 minutes
const TRACK_CACHE_HIT_TTL_MS = 300_000;       // 5 minutes
const TRACK_CACHE_EMPTY_TTL_MS = 60_000;      // 1 minute
const CIRCUIT_BREAKER_COOLDOWN_MS = 300_000;  // 5 minutes when OpenSky blocks edge POPs
const ADSB_RATE_LIMIT_COOLDOWN_MS = 12_000;   // 12 seconds backoff if adsb.lol returns HTTP 429

const DEFAULT_OPENSKY_TIMEOUT_MS = 4_000;
const DEFAULT_ADSB_TIMEOUT_MS = 6_500;
const DEFAULT_DETAIL_TIMEOUT_MS = 4_500;
const DEFAULT_DIAGNOSTICS_TIMEOUT_MS = 4_500;
const MIN_REMAINING_BUDGET_MS = 800;

class BoundedTtlCache {
    constructor(maxEntries = 250, defaultStaleGraceMs = 0) {
        this.maxEntries = maxEntries;
        this.defaultStaleGraceMs = defaultStaleGraceMs;
        this.store = new Map();
    }

    get(key) {
        const entry = this.store.get(key);
        if (!entry) return undefined;
        const now = Date.now();
        if (now <= entry.freshUntil) {
            return entry.value;
        }
        if (now > entry.staleUntil) {
            this.store.delete(key);
        }
        return undefined;
    }

    getStale(key) {
        const entry = this.store.get(key);
        if (!entry) return undefined;
        const now = Date.now();
        if (now <= entry.staleUntil) {
            return entry.value;
        }
        this.store.delete(key);
        return undefined;
    }

    set(key, value, ttlMs, staleGraceMs = this.defaultStaleGraceMs) {
        if (this.store.has(key)) {
            this.store.delete(key);
        } else if (this.store.size >= this.maxEntries) {
            const oldestKey = this.store.keys().next().value;
            this.store.delete(oldestKey);
        }
        const now = Date.now();
        const freshUntil = now + ttlMs;
        const staleUntil = freshUntil + Math.max(0, staleGraceMs);
        this.store.set(key, { value, freshUntil, staleUntil });
    }

    values({ includeStale = false } = {}) {
        const now = Date.now();
        const out = [];
        for (const [k, entry] of this.store.entries()) {
            if (now > entry.staleUntil) {
                this.store.delete(k);
            } else if (includeStale || now <= entry.freshUntil) {
                out.push(entry.value);
            }
        }
        return out;
    }
}

/**
 * Classify a search token to send only targeted upstream adsb.lol subrequests
 * instead of firing 3–4 blind parallel queries that risk HTTP 429 burst limits.
 */
function buildTargetedAdsbSearchPaths(safeToken, normalizedHex) {
    const paths = [];
    const isExactSixHex = Boolean(normalizedHex && /^[0-9A-F]{6}$/.test(safeToken));
    const looksLikeTailReg =
        safeToken.includes('-') ||
        /^N[1-9][0-9A-Z]{1,4}$/.test(safeToken);
    const looksLikeIcaoType =
        safeToken.length === 4 &&
        /^[A-Z][A-Z0-9]{2}[0-9A-Z]$/.test(safeToken) &&
        /\d/.test(safeToken);

    if (isExactSixHex) {
        paths.push(`/v2/hex/${normalizedHex}`);
        if (/^[A-Z]{3}[0-9A-F]{3}$/.test(safeToken)) {
            paths.push(`/v2/callsign/${encodeURIComponent(safeToken)}`);
        }
        return paths;
    }

    if (looksLikeTailReg) {
        paths.push(`/v2/reg/${encodeURIComponent(safeToken)}`);
        return paths;
    }

    paths.push(`/v2/callsign/${encodeURIComponent(safeToken)}`);
    if (looksLikeIcaoType) {
        paths.push(`/v2/type/${encodeURIComponent(safeToken)}`);
    } else if (safeToken.length >= 4 && safeToken.length <= 8 && !/^[A-Z]{3}\d{1,4}[A-Z]{0,2}$/.test(safeToken)) {
        paths.push(`/v2/reg/${encodeURIComponent(safeToken)}`);
    }

    return paths.slice(0, 2);
}

function createFlightService(options = {}) {
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const getCredentials = options.getCredentials || (() => ({ clientId: null, clientSecret: null }));
    const openSkyTimeoutMs = options.openSkyTimeoutMs ?? DEFAULT_OPENSKY_TIMEOUT_MS;
    const adsbTimeoutMs = options.adsbTimeoutMs ?? DEFAULT_ADSB_TIMEOUT_MS;
    const detailTimeoutMs = options.detailTimeoutMs ?? DEFAULT_DETAIL_TIMEOUT_MS;
    // Prefer adsb.lol primary on Cloudflare Workers where OpenSky blocks datacenter POPs
    const preferAdsbPrimary = options.preferAdsbPrimary ?? options.preferParallelRace ?? false;

    let accessToken = null;
    let tokenExpiry = 0;
    let openSkyCircuitOpenUntil = 0;
    let adsbCooldownUntil = 0;

    const tileCache = new BoundedTtlCache(300, STALE_GRACE_TTL_MS);
    const bboxCache = new BoundedTtlCache(150, STALE_GRACE_TTL_MS);
    const infoCache = new BoundedTtlCache(800, STALE_GRACE_TTL_MS);
    const trackCache = new BoundedTtlCache(500, STALE_GRACE_TTL_MS);
    const searchCache = new BoundedTtlCache(200, STALE_GRACE_TTL_MS);
    const inflight = new Map();

    const coalesce = (key, fn) => {
        if (inflight.has(key)) return inflight.get(key);
        const p = Promise.resolve()
            .then(fn)
            .finally(() => inflight.delete(key));
        inflight.set(key, p);
        return p;
    };

    const isOpenSkyCircuitOpen = () => Date.now() < openSkyCircuitOpenUntil;
    const isAdsbCoolingDown = () => Date.now() < adsbCooldownUntil;
    const hasOpenSkyCredentials = () => {
        const { clientId, clientSecret } = getCredentials() || {};
        return Boolean(clientId && clientSecret);
    };

    const tripOpenSkyCircuit = (reason) => {
        openSkyCircuitOpenUntil = Date.now() + CIRCUIT_BREAKER_COOLDOWN_MS;
        console.warn(`[OpenSky Circuit] Opened for 5m due to upstream failure: ${reason}`);
    };

    const noteAdsbRateLimit = () => {
        adsbCooldownUntil = Date.now() + ADSB_RATE_LIMIT_COOLDOWN_MS;
        console.warn('[adsb.lol] HTTP 429 detected — backing off for 12s and serving cached tiles.');
    };

    /**
     * Single unified HTTP helper whose AbortController timeout spans BOTH
     * response header arrival AND full body consumption (response.json()),
     * preventing stalled upstream streams from hanging Worker/Express requests.
     */
    const requestWithTimeout = async (url, init = {}, timeoutMs = DEFAULT_ADSB_TIMEOUT_MS, parseJson = true) => {
        const effectiveTimeout = Math.max(50, timeoutMs);
        const controller = new AbortController();
        const timer = setTimeout(() => {
            const timeoutErr = new Error('timeout');
            timeoutErr.isTimeout = true;
            controller.abort(timeoutErr);
        }, effectiveTimeout);

        try {
            const response = await fetchImpl(url, {
                ...init,
                headers: {
                    Accept: 'application/json',
                    'User-Agent': USER_AGENT,
                    ...(init.headers || {}),
                },
                signal: controller.signal,
            });

            if (!parseJson) {
                return { ok: response.ok, status: response.status, data: null };
            }

            if (!response.ok) {
                const err = new Error(`HTTP ${response.status}`);
                err.status = response.status;
                throw err;
            }

            const data = await response.json();
            return { ok: true, status: response.status, data };
        } catch (err) {
            if (controller.signal.aborted && !err?.status) {
                const reason = controller.signal.reason;
                const timeoutErr = reason instanceof Error ? reason : new Error('timeout');
                timeoutErr.isTimeout = true;
                throw timeoutErr;
            }
            throw err;
        } finally {
            clearTimeout(timer);
        }
    };

    const fetchJsonWithTimeout = async (url, init = {}, timeoutMs = DEFAULT_ADSB_TIMEOUT_MS) => {
        const { data } = await requestWithTimeout(url, init, timeoutMs, true);
        return data;
    };

    const getOpenSkyToken = async (budgetMs = openSkyTimeoutMs) => {
        if (accessToken && Date.now() < tokenExpiry - 60_000) {
            return accessToken;
        }
        if (isOpenSkyCircuitOpen()) return null;

        const { clientId, clientSecret } = getCredentials() || {};
        if (!clientId || !clientSecret) return null;

        return coalesce('opensky:token', async () => {
            if (accessToken && Date.now() < tokenExpiry - 60_000) return accessToken;
            try {
                const params = new URLSearchParams({
                    grant_type: 'client_credentials',
                    client_id: clientId,
                    client_secret: clientSecret,
                });
                const data = await fetchJsonWithTimeout(
                    openskyApi.OPENSKY_AUTH_URL,
                    {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                        body: params,
                    },
                    budgetMs
                );

                accessToken = data?.access_token || null;
                const expiresIn = Number(data?.expires_in) || 1800;
                tokenExpiry = Date.now() + expiresIn * 1000;
                return accessToken;
            } catch (err) {
                accessToken = null;
                tokenExpiry = 0;
                if (!err?.status || err.status >= 500) {
                    tripOpenSkyCircuit(err?.message || 'auth_timeout');
                }
                return null;
            }
        });
    };

    const getAuthHeaders = async (budgetMs = openSkyTimeoutMs) => {
        const token = await getOpenSkyToken(budgetMs);
        return token ? { Authorization: `Bearer ${token}` } : {};
    };

    const fetchOpenSkyJson = async (url, headers = {}, timeoutMs = openSkyTimeoutMs) => {
        if (isOpenSkyCircuitOpen()) {
            const err = new Error('OpenSky circuit open');
            err.circuitOpen = true;
            throw err;
        }

        const deadlineAt = Date.now() + timeoutMs;
        try {
            return await fetchJsonWithTimeout(url, { headers }, timeoutMs);
        } catch (err) {
            if (err?.status === 401 && accessToken) {
                accessToken = null;
                tokenExpiry = 0;
                const remainingMs = deadlineAt - Date.now();
                if (remainingMs > MIN_REMAINING_BUDGET_MS) {
                    const refreshed = await getOpenSkyToken(remainingMs);
                    const retryBudget = deadlineAt - Date.now();
                    if (refreshed && retryBudget > MIN_REMAINING_BUDGET_MS) {
                        return await fetchJsonWithTimeout(
                            url,
                            { headers: { ...headers, Authorization: `Bearer ${refreshed}` } },
                            retryBudget
                        );
                    }
                }
            }
            if (!err?.status || err.status >= 502) {
                tripOpenSkyCircuit(err?.message || 'network_timeout');
            }
            throw err;
        }
    };

    const openSkyClient = {
        getAuthHeaders: () => getAuthHeaders(openSkyTimeoutMs),
        fetchJson: fetchOpenSkyJson,
        timeoutMs: openSkyTimeoutMs,
    };

    /**
     * Fetch one quantized adsb.lol tile with caching, singleflight coalescing,
     * 429 cooldown awareness, and stale-if-error fallback.
     */
    const fetchAdsbTile = async (tile) => {
        const cached = tileCache.get(tile.key);
        if (cached) return cached;

        if (isAdsbCoolingDown()) {
            const stale = tileCache.getStale(tile.key);
            if (stale) return stale;
        }

        return coalesce(`tile:${tile.key}`, async () => {
            const url = `${ADSB_LOL_BASE}/v2/lat/${tile.lat.toFixed(4)}/lon/${tile.lon.toFixed(4)}/dist/${tile.radiusNm}`;
            try {
                const payload = await fetchJsonWithTimeout(url, {}, adsbTimeoutMs);
                const ac = Array.isArray(payload?.ac) ? payload.ac : [];
                tileCache.set(tile.key, ac, TILE_CACHE_TTL_MS);
                return ac;
            } catch (err) {
                if (err?.status === 429) {
                    noteAdsbRateLimit();
                }
                const stale = tileCache.getStale(tile.key);
                if (stale) return stale;
                throw err;
            }
        });
    };

    /**
     * Fetch 1–2 quantized adsb.lol tiles covering ANY bounding box size.
     */
    const fetchFlightsFromAdsbTiled = async (bbox) => {
        const { minLat, maxLat, minLon, maxLon } = bbox;
        const plan = flightUtils.computeAdsbQueryTiles(minLat, maxLat, minLon, maxLon);

        const settled = await Promise.allSettled(plan.tiles.map((tile) => fetchAdsbTile(tile)));
        const combinedAircraft = [];
        let succeededTiles = 0;

        for (const result of settled) {
            if (result.status === 'fulfilled' && Array.isArray(result.value)) {
                succeededTiles++;
                for (const ac of result.value) {
                    combinedAircraft.push(ac);
                }
            }
        }

        if (succeededTiles === 0) {
            throw new Error('All adsb.lol tile queries failed');
        }

        return flightUtils.buildAdsbLolResponse(
            combinedAircraft,
            minLat,
            maxLat,
            minLon,
            maxLon,
            {
                coverageMode: plan.mode,
                tilesQueried: plan.tiles.length,
                tilesSucceeded: succeededTiles,
                authUsed: !!accessToken,
            }
        );
    };

    /**
     * Fetch bbox flights from OpenSky within a single combined deadline budget
     * so OAuth token + state vector calls never compound timeouts.
     */
    const fetchFlightsFromOpenSky = async (bbox) => {
        const { minLat, maxLat, minLon, maxLon, isOverview } = bbox;
        if (isOverview || isOpenSkyCircuitOpen()) {
            throw new Error('OpenSky skipped for wide overview or open circuit');
        }

        const deadlineAt = Date.now() + openSkyTimeoutMs;
        const headers = await getAuthHeaders(openSkyTimeoutMs);
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs < MIN_REMAINING_BUDGET_MS) {
            tripOpenSkyCircuit('token_budget_exhausted');
            throw new Error('OpenSky budget exhausted');
        }

        const url = openskyApi.buildStatesBboxUrl(minLat, minLon, maxLat, maxLon);
        const rawData = await fetchOpenSkyJson(url, headers, remainingMs);
        const rawStates = rawData?.states ?? [];
        const now = Math.floor(Date.now() / 1000);
        const { flights: validFlights, stats } = flightUtils.processFlightStates(rawStates, now);
        const flights = flightUtils.dedupeAndLimitFlights(validFlights);

        return {
            flights,
            _fallback: false,
            _source: 'opensky',
            _message: null,
            _meta: {
                rawStateCount: rawStates.length,
                validCoordinateCount: rawStates.length - stats.invalidCoord,
                filteredCount: flights.length,
                totalBeforeCap: validFlights.length,
                rejections: stats,
                bbox: { minLat, minLon, maxLat, maxLon },
                coverageMode: 'local',
                authUsed: !!headers.Authorization,
                sourceTimestamp: rawData?.time ?? now,
                serverTimestamp: Date.now(),
            },
            timestamp: Date.now(),
        };
    };

    /**
     * Main /api/flights handler logic.
     */
    const getFlights = async (queryParams) => {
        const parsed = flightUtils.parseAndNormalizeBbox(queryParams);
        if (parsed.error) {
            return { status: parsed.status, body: { message: parsed.error } };
        }

        const { bbox } = parsed;
        const qKey = [
            Math.round(bbox.minLat * 2) / 2,
            Math.round(bbox.minLon * 2) / 2,
            Math.round(bbox.maxLat * 2) / 2,
            Math.round(bbox.maxLon * 2) / 2,
        ].join(':');

        const cachedResponse = bboxCache.get(qKey);
        if (cachedResponse) {
            return { status: 200, body: cachedResponse, cacheHit: true };
        }

        return coalesce(`bbox:${qKey}`, async () => {
            try {
                let data;
                if (bbox.isOverview || preferAdsbPrimary || isOpenSkyCircuitOpen()) {
                    // Wide view, Cloudflare Worker edge, or open OpenSky circuit -> query adsb.lol directly (1–2 tiles)
                    try {
                        data = await fetchFlightsFromAdsbTiled(bbox);
                    } catch (adsbErr) {
                        const staleBbox = bboxCache.getStale(qKey);
                        if (staleBbox) {
                            return { status: 200, body: { ...staleBbox, _stale: true }, cacheHit: true };
                        }
                        if (!bbox.isOverview && hasOpenSkyCredentials() && !isOpenSkyCircuitOpen()) {
                            data = await fetchFlightsFromOpenSky(bbox);
                        } else {
                            throw adsbErr;
                        }
                    }
                } else {
                    // Local Express server: try OpenSky within strict budget, then fall back to adsb.lol
                    try {
                        data = await fetchFlightsFromOpenSky(bbox);
                    } catch (_openSkyErr) {
                        data = await fetchFlightsFromAdsbTiled(bbox);
                    }
                }

                bboxCache.set(qKey, data, BBOX_CACHE_TTL_MS);
                return { status: 200, body: data, cacheHit: false };
            } catch (err) {
                const staleBbox = bboxCache.getStale(qKey);
                if (staleBbox) {
                    return { status: 200, body: { ...staleBbox, _stale: true }, cacheHit: true };
                }

                console.error('[/api/flights] Live sources failed, using fallback:', err?.message || err);
                const fallback = flightUtils.generateFallbackFlights(
                    bbox.minLat,
                    bbox.maxLat,
                    bbox.minLon,
                    bbox.maxLon
                );
                return { status: 200, body: fallback, cacheHit: false };
            }
        });
    };

    /**
     * Enriched /api/flight-info: combines OpenSky departure/arrival record (when reachable)
     * with live adsb.lol hex metadata (registration, aircraft model, Mach, target altitude).
     */
    const getFlightInfo = async (icao24) => {
        const icao = openskyApi.normalizeIcao24(icao24);
        if (!icao) return { status: 400, body: { message: 'Valid icao24 hex address required.' } };

        const cached = infoCache.get(icao);
        if (cached !== undefined) {
            return { status: 200, body: cached };
        }

        return coalesce(`info:${icao}`, async () => {
            const openSkyPromise = isOpenSkyCircuitOpen()
                ? Promise.resolve(null)
                : openskyApi.fetchOpenSkyFlightInfo(icao, openSkyClient).catch(() => null);

            const adsbHexPromise = isAdsbCoolingDown()
                ? Promise.resolve(null)
                : fetchJsonWithTimeout(`${ADSB_LOL_BASE}/v2/hex/${icao}`, {}, detailTimeoutMs)
                    .then((d) => (Array.isArray(d?.ac) && d.ac.length > 0 ? d.ac[0] : null))
                    .catch((err) => {
                        if (err?.status === 429) noteAdsbRateLimit();
                        return null;
                    });

            const [openSkyInfo, adsbAc] = await Promise.all([openSkyPromise, adsbHexPromise]);
            const enrichedLive = adsbAc ? flightUtils.adsbLolToFlightObject(adsbAc) : null;

            const merged = (openSkyInfo || enrichedLive)
                ? {
                    icao24: icao,
                    callsign: openSkyInfo?.callsign?.trim() || enrichedLive?.callsign || null,
                    estDepartureAirport: openSkyInfo?.estDepartureAirport || null,
                    estArrivalAirport: openSkyInfo?.estArrivalAirport || null,
                    firstSeen: openSkyInfo?.firstSeen || null,
                    lastSeen: openSkyInfo?.lastSeen || null,
                    registration: enrichedLive?.registration || null,
                    type_code: enrichedLive?.type_code || null,
                    aircraft_model: enrichedLive?.aircraft_model || null,
                    airline: enrichedLive?.airline || null,
                    origin_country: enrichedLive?.origin_country || null,
                    nav_altitude_ft: enrichedLive?.nav_altitude_ft ?? null,
                    mach: enrichedLive?.mach ?? null,
                    squawk: enrichedLive?.squawk || null,
                }
                : null;

            infoCache.set(icao, merged, merged ? INFO_CACHE_HIT_TTL_MS : INFO_CACHE_MISS_TTL_MS);
            return { status: 200, body: merged };
        });
    };

    /**
     * /api/flight-track: returns OpenSky historical/live waypoints quickly,
     * failing fast when OpenSky is unreachable so live client trail renders immediately.
     */
    const getFlightTrack = async (icao24) => {
        const icao = openskyApi.normalizeIcao24(icao24);
        if (!icao) return { status: 400, body: { message: 'Valid icao24 hex address required.' } };

        const cached = trackCache.get(icao);
        if (cached !== undefined) {
            return { status: 200, body: cached };
        }

        if (isOpenSkyCircuitOpen()) {
            return { status: 200, body: openskyApi.emptyTrackResponse(icao) };
        }

        return coalesce(`track:${icao}`, async () => {
            const { track } = await openskyApi.fetchOpenSkyTrack(icao, openSkyClient);
            const hasPoints = Array.isArray(track?.path) && track.path.length > 1;
            trackCache.set(icao, track, hasPoints ? TRACK_CACHE_HIT_TTL_MS : TRACK_CACHE_EMPTY_TTL_MS);
            return { status: 200, body: track };
        });
    };

    /**
     * /api/search?q=<callsign|icao24|registration>
     * Finds live flights anywhere in the world while minimizing upstream subrequests.
     */
    const searchFlights = async (rawQuery) => {
        const cleaned = typeof rawQuery === 'string' ? rawQuery.trim().toUpperCase() : '';
        if (!cleaned || cleaned.length < 2 || cleaned.length > 16) {
            return { status: 400, body: { message: 'Search query (2-16 chars) required.' } };
        }

        const safeToken = cleaned.replace(/[^A-Z0-9-]/g, '');
        if (!safeToken) {
            return { status: 400, body: { message: 'Invalid search query.' } };
        }

        const cached = searchCache.get(safeToken);
        if (cached) {
            return { status: 200, body: cached };
        }

        return coalesce(`search:${safeToken}`, async () => {
            const now = Math.floor(Date.now() / 1000);
            const normalizedHex = openskyApi.normalizeIcao24(safeToken);
            const candidates = [];

            // 1. Targeted live adsb.lol lookup (at most 1–2 subrequests)
            if (!isAdsbCoolingDown()) {
                const paths = buildTargetedAdsbSearchPaths(safeToken, normalizedHex);
                const responses = await Promise.all(
                    paths.map((p) =>
                        fetchJsonWithTimeout(`${ADSB_LOL_BASE}${p}`, {}, detailTimeoutMs).catch((err) => {
                            if (err?.status === 429) noteAdsbRateLimit();
                            return null;
                        })
                    )
                );

                for (const res of responses) {
                    if (Array.isArray(res?.ac)) {
                        for (const ac of res.ac) {
                            const flight = flightUtils.adsbLolToFlightObject(ac, now);
                            if (flight && flightUtils.isValidCoord(flight.longitude, flight.latitude) && !flight.on_ground) {
                                candidates.push(flight);
                            }
                        }
                    }
                }
            }

            // 2. Prefix/substring fallback across cached tiles (e.g. airline codes like "UAL" or "THY")
            if (candidates.length === 0 && safeToken.length >= 3) {
                let cachedTiles = tileCache.values({ includeStale: true });
                if (cachedTiles.length === 0 && !isAdsbCoolingDown()) {
                    const primaryMacro = flightUtils.GLOBAL_MACRO_SECTORS[0];
                    await fetchAdsbTile({
                        key: `macro:${primaryMacro.id}`,
                        lat: primaryMacro.lat,
                        lon: primaryMacro.lon,
                        radiusNm: primaryMacro.radiusNm,
                    }).catch(() => null);
                    cachedTiles = tileCache.values({ includeStale: true });
                }

                for (const acList of cachedTiles) {
                    if (!Array.isArray(acList)) continue;
                    for (const ac of acList) {
                        const call = (ac.flight || '').trim().toUpperCase();
                        const reg = (ac.r || '').trim().toUpperCase();
                        const hex = (ac.hex || '').trim().toUpperCase();
                        if (call.startsWith(safeToken) || reg.startsWith(safeToken) || hex === safeToken) {
                            const flight = flightUtils.adsbLolToFlightObject(ac, now);
                            if (flight && flightUtils.isValidCoord(flight.longitude, flight.latitude) && !flight.on_ground) {
                                candidates.push(flight);
                            }
                        }
                    }
                }
            }

            // 3. OpenSky fallback by icao24 if hex query and nothing found yet
            if (candidates.length === 0 && normalizedHex && !isOpenSkyCircuitOpen()) {
                try {
                    const headers = await getAuthHeaders(openSkyTimeoutMs);
                    const osData = await fetchOpenSkyJson(
                        openskyApi.buildStatesIcaoUrl(normalizedHex),
                        headers,
                        openSkyTimeoutMs
                    );
                    if (Array.isArray(osData?.states)) {
                        for (const s of osData.states) {
                            const f = flightUtils.transformState(s);
                            if (f && flightUtils.isValidCoord(f.longitude, f.latitude)) {
                                candidates.push(f);
                            }
                        }
                    }
                } catch (_) {
                    // Non-fatal
                }
            }

            const results = flightUtils.dedupeAndLimitFlights(candidates, 15);
            const payload = { query: safeToken, count: results.length, flights: results };
            searchCache.set(safeToken, payload, SEARCH_CACHE_TTL_MS);
            return { status: 200, body: payload };
        });
    };

    /**
     * /api/diagnostics: upstream connectivity & circuit status probe.
     */
    const getDiagnostics = async () => {
        const creds = getCredentials() || {};
        const results = {
            timestamp: Date.now(),
            authConfigured: !!(creds.clientId && creds.clientSecret),
            openSkyCircuitOpen: isOpenSkyCircuitOpen(),
            adsbCoolingDown: isAdsbCoolingDown(),
        };

        const probe = async (label, url, init = {}) => {
            const started = Date.now();
            try {
                const res = await requestWithTimeout(url, init, DEFAULT_DIAGNOSTICS_TIMEOUT_MS, false);
                results[label] = { ok: res.ok, status: res.status, ms: Date.now() - started };
            } catch (err) {
                results[label] = { ok: false, error: err?.message || String(err), ms: Date.now() - started };
            }
        };

        await Promise.all([
            probe('adsbLol', `${ADSB_LOL_BASE}/v2/lat/51/lon/10/dist/100`),
            probe('openskyPublic', `${openskyApi.OPENSKY_API_BASE}/states/all?lamin=48&lomin=8&lamax=52&lomax=12`),
        ]);

        return results;
    };

    return {
        getOpenSkyToken,
        getFlights,
        getFlightInfo,
        getFlightTrack,
        searchFlights,
        getDiagnostics,
        isOpenSkyCircuitOpen,
        isAdsbCoolingDown,
    };
}

module.exports = {
    BoundedTtlCache,
    buildTargetedAdsbSearchPaths,
    createFlightService,
};
