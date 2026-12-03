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

const {
    readConfig, TOKEN_DEFAULT_LIFETIME_SECONDS, MIN_REQUEST_TIMEOUT_MS, DIAGNOSTICS_TILE,
    OVERVIEW_FALLBACK_SPAN_DEG, USER_AGENT, SEARCH_CACHE_TTL_MS, INFO_CACHE_HIT_TTL_MS,
    INFO_CACHE_MISS_TTL_MS, TRACK_CACHE_HIT_TTL_MS, TRACK_CACHE_EMPTY_TTL_MS,
    CIRCUIT_BREAKER_COOLDOWN_MS, ADSB_RATE_LIMIT_COOLDOWN_MS, DEFAULT_ADSB_TIMEOUT_MS,
    DEFAULT_DIAGNOSTICS_TIMEOUT_MS, MIN_REMAINING_BUDGET_MS,
} = require('./config');

function upstreamIssue(source, phase, error) {
    return {
        source,
        phase,
        status: Number.isInteger(error?.status) ? error.status : null,
        reason: ['invalid_payload', 'rate_limit_cooldown'].includes(error?.code) ? error.code
            : (error?.circuitOpen ? 'circuit_open' : error?.status ? 'http_error'
                : error?.isTimeout ? 'timeout' : 'network_error'),
    };
}

function flightPayload(data, source, issues = [], stale = false) {
    return {
        ...data,
        source,
        isSimulated: data._fallback,
        upstreamStatus: issues.at(-1)?.status ?? null,
        errorReason: issues.at(-1)?.reason ?? null,
        upstreamFailures: issues,
        _stale: stale,
    };
}

function adsbTileUrl(base, { lat, lon, radiusNm }) {
    return `${base}/v2/lat/${lat.toFixed(4)}/lon/${lon.toFixed(4)}/dist/${radiusNm}`;
}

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
    const config = { ...readConfig(), ...options };
    const fetchImpl = options.fetchImpl || ((...args) => globalThis.fetch(...args));
    const { getCredentials, openSkyTimeoutMs, adsbTimeoutMs, detailTimeoutMs } = config;
    const preferAdsbPrimary = options.preferAdsbPrimary ?? options.preferParallelRace ?? config.preferAdsbPrimary;

    let accessToken = null;
    let tokenExpiry = 0;
    let openSkyCircuitOpenUntil = 0;
    let openSkyCircuitError;
    let adsbCooldownUntil = 0;

    const tileCache = new BoundedTtlCache(300, config.staleGraceTtlMs);
    const bboxCache = new BoundedTtlCache(150, config.staleGraceTtlMs);
    const infoCache = new BoundedTtlCache(800, config.staleGraceTtlMs);
    const trackCache = new BoundedTtlCache(500, config.staleGraceTtlMs);
    const searchCache = new BoundedTtlCache(200, config.staleGraceTtlMs);
    const inflight = new Map();

    const coalesce = (key, fn) => {
        if (!config.coalesceRequests) return fn();
        if (inflight.has(key)) return inflight.get(key);
        const p = Promise.resolve()
            .then(fn)
            .finally(() => inflight.delete(key));
        inflight.set(key, p);
        return p;
    };

    const isOpenSkyCircuitOpen = () => Date.now() < openSkyCircuitOpenUntil;
    const isAdsbCoolingDown = () => Date.now() < adsbCooldownUntil;
    const tripOpenSkyCircuit = (error) => {
        openSkyCircuitOpenUntil = Date.now() + (error.retryAfterMs ?? CIRCUIT_BREAKER_COOLDOWN_MS);
        openSkyCircuitError = Object.assign(new Error('OpenSky circuit open'), {
            status: error.status, circuitOpen: true,
        });
    };

    const noteAdsbRateLimit = (error) => {
        adsbCooldownUntil = Date.now() + (error?.retryAfterMs ?? ADSB_RATE_LIMIT_COOLDOWN_MS);
    };

    /**
     * Single unified HTTP helper whose AbortController timeout spans BOTH
     * response header arrival AND full body consumption (response.json()),
     * preventing stalled upstream streams from hanging Worker/Express requests.
     */
    const requestWithTimeout = async (url, init = {}, timeoutMs = DEFAULT_ADSB_TIMEOUT_MS, parseJson = true) => {
        const effectiveTimeout = Math.max(MIN_REQUEST_TIMEOUT_MS, timeoutMs);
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
                await response.body?.cancel().catch(() => {});
                return { ok: response.ok, status: response.status, data: null };
            }

            if (!response.ok) {
                const err = new Error(`HTTP ${response.status}`);
                err.status = response.status;
                const retryAfter = response.headers?.get('Retry-After') ||
                    response.headers?.get('X-Rate-Limit-Retry-After-Seconds');
                if (retryAfter) {
                    const seconds = Number(retryAfter);
                    const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
                    if (Number.isFinite(delay) && delay > 0) err.retryAfterMs = delay;
                }
                await response.body?.cancel().catch(() => {});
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

    const getOpenSkyToken = async (budgetMs = openSkyTimeoutMs, issues = []) => {
        if (accessToken && Date.now() < tokenExpiry) {
            return accessToken;
        }
        if (isOpenSkyCircuitOpen()) return null;

        const { clientId, clientSecret } = getCredentials() || {};
        if (!clientId || !clientSecret) return null;

        const result = await coalesce('opensky:token', async () => {
            if (accessToken && Date.now() < tokenExpiry) return { token: accessToken };
            try {
                const params = new URLSearchParams({
                    grant_type: 'client_credentials',
                    client_id: clientId,
                    client_secret: clientSecret,
                });
                const data = await fetchJsonWithTimeout(
                    config.openSkyAuthUrl,
                    {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                        body: params,
                    },
                    budgetMs
                );

                if (typeof data?.access_token !== 'string' || !data.access_token.trim()) {
                    throw Object.assign(new Error('Invalid OAuth token response'), { code: 'invalid_payload' });
                }
                accessToken = data.access_token;
                const expiresIn = Number(data.expires_in);
                const lifetime = (expiresIn > 0 && Number.isFinite(expiresIn)
                    ? expiresIn : TOKEN_DEFAULT_LIFETIME_SECONDS) * 1000;
                tokenExpiry = Date.now() + lifetime - Math.min(config.tokenRefreshBufferMs, lifetime / 2);
                return { token: accessToken };
            } catch (err) {
                accessToken = null;
                tokenExpiry = 0;
                return { failure: upstreamIssue('opensky', 'oauth', err) };
            }
        });
        if (result.failure) issues.push(result.failure);
        return result.token ?? null;
    };

    const getAuthHeaders = async (budgetMs = openSkyTimeoutMs, issues) => {
        const token = await getOpenSkyToken(budgetMs, issues);
        return token ? { Authorization: `Bearer ${token}` } : {};
    };

    const fetchOpenSkyJson = async (url, headers = {}, timeoutMs = openSkyTimeoutMs, issues = []) => {
        if (isOpenSkyCircuitOpen()) throw openSkyCircuitError;

        const deadlineAt = Date.now() + timeoutMs;
        try {
            return await fetchJsonWithTimeout(url, { headers }, timeoutMs);
        } catch (err) {
            if (err?.status === 401 && headers.Authorization === `Bearer ${accessToken}` && accessToken) {
                issues.push(upstreamIssue('opensky', 'states', err));
                accessToken = null;
                tokenExpiry = 0;
                const remainingMs = deadlineAt - Date.now();
                if (remainingMs > MIN_REMAINING_BUDGET_MS) {
                    const refreshed = await getOpenSkyToken(remainingMs, issues);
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
            if (!err?.status || err.status === 429 || err.status >= 502) {
                tripOpenSkyCircuit(err);
            }
            throw err;
        }
    };

    const openSkyClient = {
        getAuthHeaders: () => getAuthHeaders(openSkyTimeoutMs),
        fetchJson: fetchOpenSkyJson,
        timeoutMs: openSkyTimeoutMs,
        baseUrl: config.openSkyBase,
    };

    /**
     * Fetch one quantized adsb.lol tile with caching, singleflight coalescing,
     * 429 cooldown awareness, and stale-if-error fallback.
     */
    const fetchAdsbTile = async (tile) => {
        const cached = tileCache.get(tile.key);
        if (cached) return cached;

        return coalesce(`tile:${tile.key}`, async () => {
            try {
                if (isAdsbCoolingDown()) {
                    throw Object.assign(new Error('ADS-B cooldown'), { status: 429, code: 'rate_limit_cooldown' });
                }
                const payload = await fetchJsonWithTimeout(adsbTileUrl(config.adsbBase, tile), {}, adsbTimeoutMs);
                if (!Array.isArray(payload?.ac)) {
                    throw Object.assign(new Error('Invalid ADS-B payload'), { code: 'invalid_payload' });
                }
                const snapshot = {
                    aircraft: payload.ac,
                    timestamp: Number.isFinite(payload.now) ? Math.floor(payload.now / 1000) : Math.floor(Date.now() / 1000),
                };
                tileCache.set(tile.key, snapshot, config.tileCacheTtlMs);
                return snapshot;
            } catch (error) {
                if (error?.status === 429 && !error.code) noteAdsbRateLimit(error);
                const stale = tileCache.getStale(tile.key);
                if (stale) return { ...stale, stale: true, error };
                throw error;
            }
        });
    };

    const fetchFlightsFromAdsbTiled = async (bbox, issues) => {
        const { minLat, maxLat, minLon, maxLon } = bbox;
        const plan = flightUtils.computeAdsbQueryTiles(minLat, maxLat, minLon, maxLon);
        const settled = await Promise.allSettled(plan.tiles.map(fetchAdsbTile));
        const tiles = [];
        for (const result of settled) {
            if (result.status === 'fulfilled') {
                tiles.push(result.value);
                if (result.value.error) issues.push(upstreamIssue('adsb.lol', 'states', result.value.error));
            } else {
                issues.push(upstreamIssue('adsb.lol', 'states', result.reason));
            }
        }
        if (!tiles.length) return null;

        const data = flightUtils.buildAdsbLolResponse(
            tiles.flatMap((tile) => tile.aircraft), minLat, maxLat, minLon, maxLon,
            { coverageMode: plan.mode }
        );
        data._meta.sourceTimestamp = Math.min(...tiles.map((tile) => tile.timestamp));
        data._meta.tilesQueried = plan.tiles.length;
        data._meta.tilesSucceeded = tiles.filter((tile) => !tile.stale).length;
        return flightPayload(data, 'adsb.lol', issues, tiles.some((tile) => tile.stale));
    };

    const fetchFlightsFromOpenSky = async (bbox, issues) => {
        const { minLat, maxLat, minLon, maxLon, isOverview } = bbox;
        // Sample one bounded corridor on wide views to keep response size within the Worker budget.
        const plan = isOverview ? flightUtils.computeAdsbQueryTiles(minLat, maxLat, minLon, maxLon) : null;
        const tile = plan?.tiles.find(({ lat, lon }) => lat >= minLat && lat <= maxLat &&
            lon >= minLon && lon <= maxLon);
        const lat = tile?.lat ?? (minLat + maxLat) / 2;
        const lon = tile?.lon ?? (minLon + maxLon) / 2;
        const span = OVERVIEW_FALLBACK_SPAN_DEG;
        const bounds = isOverview
            ? [Math.max(minLat, lat - span), Math.max(minLon, lon - span),
                Math.min(maxLat, lat + span), Math.min(maxLon, lon + span)]
            : [minLat, minLon, maxLat, maxLon];

        const deadlineAt = Date.now() + openSkyTimeoutMs;
        const headers = await getAuthHeaders(openSkyTimeoutMs - MIN_REMAINING_BUDGET_MS, issues);
        if (deadlineAt <= Date.now()) {
            throw Object.assign(new Error('OpenSky budget exhausted'), { isTimeout: true });
        }
        const rawData = await fetchOpenSkyJson(
            openskyApi.buildStatesBboxUrl(...bounds, config.openSkyBase), headers,
            deadlineAt - Date.now(), issues
        );
        if (!(rawData?.states === null || Array.isArray(rawData?.states))) {
            throw Object.assign(new Error('Invalid OpenSky states payload'), { code: 'invalid_payload' });
        }
        const now = Math.floor(Date.now() / 1000);
        const { flights } = flightUtils.processFlightStates(rawData.states ?? [], now);
        return flightPayload({
            flights: flightUtils.dedupeAndLimitFlights(flights),
            _fallback: false,
            _message: null,
            _meta: {
                coverageMode: isOverview ? 'overview' : 'local',
                sourceTimestamp: rawData.time ?? now,
                authUsed: Boolean(headers.Authorization),
            },
            timestamp: Date.now(),
        }, 'opensky', issues);
    };

    const getFlights = async (queryParams) => {
        const parsed = flightUtils.parseAndNormalizeBbox(queryParams);
        if (parsed.error) return { status: parsed.status, body: { message: parsed.error } };

        const { bbox } = parsed;
        const qKey = [bbox.minLat, bbox.minLon, bbox.maxLat, bbox.maxLon].join(':');
        const cachedResponse = bboxCache.get(qKey);
        if (cachedResponse) return { status: 200, body: cachedResponse, cacheHit: true };

        return coalesce(`bbox:${qKey}`, async () => {
            const issues = [];
            let staleTiles;
            const adsb = ['adsb.lol', fetchFlightsFromAdsbTiled];
            const openSky = ['opensky', fetchFlightsFromOpenSky];
            const providers = bbox.isOverview || preferAdsbPrimary ? [adsb, openSky] : [openSky, adsb];
            for (const [source, load] of providers) {
                try {
                    const data = await load(bbox, issues);
                    if (!data) continue;
                    if (data._stale && data._meta.tilesSucceeded === 0) {
                        staleTiles = data;
                        continue;
                    }
                    if (!data._stale) bboxCache.set(qKey, data, config.bboxCacheTtlMs);
                    return { status: 200, body: data, cacheHit: false };
                } catch (error) {
                    issues.push(upstreamIssue(source, 'states', error));
                }
            }

            const stale = bboxCache.getStale(qKey);
            if (stale) {
                return { status: 200, body: flightPayload(stale, stale.source, issues, true), cacheHit: true };
            }
            if (staleTiles) return { status: 200, body: staleTiles, cacheHit: true };
            console.warn(JSON.stringify({ event: 'flight_sources_unavailable', upstreamFailures: issues }));
            const fallback = flightUtils.generateFallbackFlights(bbox.minLat, bbox.maxLat, bbox.minLon, bbox.maxLon);
            return { status: 200, body: flightPayload(fallback, 'simulation', issues), cacheHit: false };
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
                : fetchJsonWithTimeout(`${config.adsbBase}/v2/hex/${icao}`, {}, detailTimeoutMs)
                    .then((d) => (Array.isArray(d?.ac) && d.ac.length > 0 ? d.ac[0] : null))
                    .catch((err) => {
                        if (err?.status === 429) noteAdsbRateLimit(err);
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
     * /api/flight-track: fetches real takeoff-to-present ADS-B trace waypoints first
     * (works reliably on Cloudflare Workers edge POPs) and falls back to OpenSky tracks if needed.
     */
    const getFlightTrack = async (icao24) => {
        const icao = openskyApi.normalizeIcao24(icao24);
        if (!icao) return { status: 400, body: { message: 'Valid icao24 hex address required.' } };

        const cached = trackCache.get(icao);
        if (cached !== undefined) {
            return { status: 200, body: cached };
        }

        return coalesce(`track:${icao}`, async () => {
            const suffix = icao.slice(-2);
            const [fullTrace, recentTrace] = await Promise.all([
                fetchJsonWithTimeout(`${config.adsbTraceBase}/${suffix}/trace_full_${icao}.json`, {}, detailTimeoutMs).catch(() => null),
                fetchJsonWithTimeout(`${config.adsbTraceBase}/${suffix}/trace_recent_${icao}.json`, {}, detailTimeoutMs).catch(() => null),
            ]);

            let track = flightUtils.parseAdsbTraceToTrack(icao, fullTrace, recentTrace);

            if ((!Array.isArray(track?.path) || track.path.length < 2) && !isOpenSkyCircuitOpen()) {
                const osResult = await openskyApi.fetchOpenSkyTrack(icao, openSkyClient);
                if (Array.isArray(osResult?.track?.path) && osResult.track.path.length > (track?.path?.length || 0)) {
                    track = osResult.track;
                }
            }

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
                        fetchJsonWithTimeout(`${config.adsbBase}${p}`, {}, detailTimeoutMs).catch((err) => {
                            if (err?.status === 429) noteAdsbRateLimit(err);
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

                for (const { aircraft: acList } of cachedTiles) {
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
                        openskyApi.buildStatesIcaoUrl(normalizedHex, config.openSkyBase),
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
     * Minimal service health check without exposing internal credentials or upstream URLs.
     */
    const getDiagnostics = async () => {
        const started = Date.now();
        let upstreamStatus = null;
        let errorReason = null;
        try {
            const result = await requestWithTimeout(
                adsbTileUrl(config.adsbBase, DIAGNOSTICS_TILE), {}, DEFAULT_DIAGNOSTICS_TIMEOUT_MS, false
            );
            upstreamStatus = result.status;
            if (!result.ok) errorReason = 'http_error';
        } catch (error) {
            errorReason = upstreamIssue('adsb.lol', 'diagnostics', error).reason;
        }
        return {
            status: errorReason ? 'degraded' : 'ok',
            source: 'adsb.lol',
            upstreamStatus,
            errorReason,
            latencyMs: Date.now() - started,
            timestamp: Date.now(),
        };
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
