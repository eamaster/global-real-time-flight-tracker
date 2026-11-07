/**
 * Unified Flight Service shared by Express (backend/server.js) and
 * Cloudflare Workers (backend/worker.js).
 *
 * Responsibilities:
 *  - OpenSky OAuth2 token lifecycle + automatic circuit breaker on edge timeouts
 *  - Multi-tile adsb.lol viewport fetching (local, regional, and global overview)
 *  - Bounded TTL caches + singleflight request coalescing to stay well within
 *    Cloudflare Workers subrequest & CPU limits and upstream rate limits
 *  - Enriched flight info (OpenSky routes + adsb.lol aircraft registration/type)
 *  - Flight trajectory lookup (/api/flight-track)
 *  - Global live aircraft search by callsign, ICAO24 hex, or tail registration (/api/search)
 */

const flightUtils = require('./flightUtils');
const openskyApi = require('./openskyApi');

const ADSB_LOL_BASE = 'https://api.adsb.lol';
const USER_AGENT = 'global-flight-tracker-api/2.0';

const TILE_CACHE_TTL_MS = 12_000;
const BBOX_CACHE_TTL_MS = 8_000;
const SEARCH_CACHE_TTL_MS = 15_000;
const INFO_CACHE_HIT_TTL_MS = 3_600_000;  // 1 hour
const INFO_CACHE_MISS_TTL_MS = 180_000;   // 3 minutes
const TRACK_CACHE_HIT_TTL_MS = 300_000;   // 5 minutes
const TRACK_CACHE_EMPTY_TTL_MS = 60_000;  // 1 minute
const CIRCUIT_BREAKER_COOLDOWN_MS = 300_000; // 5 minutes when OpenSky blocks edge POPs

class BoundedTtlCache {
    constructor(maxEntries = 250) {
        this.maxEntries = maxEntries;
        this.store = new Map();
    }

    get(key) {
        const entry = this.store.get(key);
        if (!entry) return undefined;
        if (Date.now() > entry.expiresAt) {
            this.store.delete(key);
            return undefined;
        }
        return entry.value;
    }

    set(key, value, ttlMs) {
        if (this.store.has(key)) {
            this.store.delete(key);
        } else if (this.store.size >= this.maxEntries) {
            const oldestKey = this.store.keys().next().value;
            this.store.delete(oldestKey);
        }
        this.store.set(key, { value, expiresAt: Date.now() + ttlMs });
    }

    values() {
        const now = Date.now();
        const out = [];
        for (const [k, entry] of this.store.entries()) {
            if (now > entry.expiresAt) {
                this.store.delete(k);
            } else {
                out.push(entry.value);
            }
        }
        return out;
    }
}

function createFlightService(options = {}) {
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const getCredentials = options.getCredentials || (() => ({ clientId: null, clientSecret: null }));
    const openSkyTimeoutMs = options.openSkyTimeoutMs ?? 4_500;
    const adsbTimeoutMs = options.adsbTimeoutMs ?? 8_000;
    const preferParallelRace = options.preferParallelRace ?? false;

    let accessToken = null;
    let tokenExpiry = 0;
    let openSkyCircuitOpenUntil = 0;

    const tileCache = new BoundedTtlCache(300);
    const bboxCache = new BoundedTtlCache(150);
    const infoCache = new BoundedTtlCache(800);
    const trackCache = new BoundedTtlCache(500);
    const searchCache = new BoundedTtlCache(200);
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

    const tripOpenSkyCircuit = (reason) => {
        openSkyCircuitOpenUntil = Date.now() + CIRCUIT_BREAKER_COOLDOWN_MS;
        console.warn(`[OpenSky Circuit] Opened for 5m due to upstream failure: ${reason}`);
    };

    const fetchWithTimeout = async (url, init = {}, timeoutMs = 6_000) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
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
            return response;
        } finally {
            clearTimeout(timer);
        }
    };

    const getOpenSkyToken = async () => {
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
                const res = await fetchWithTimeout(
                    openskyApi.OPENSKY_AUTH_URL,
                    {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                        body: params,
                    },
                    openSkyTimeoutMs
                );

                if (!res.ok) {
                    accessToken = null;
                    tokenExpiry = 0;
                    if (res.status >= 500) tripOpenSkyCircuit(`auth_http_${res.status}`);
                    return null;
                }

                const data = await res.json();
                accessToken = data.access_token || null;
                const expiresIn = Number(data.expires_in) || 1800;
                tokenExpiry = Date.now() + expiresIn * 1000;
                return accessToken;
            } catch (err) {
                accessToken = null;
                tokenExpiry = 0;
                tripOpenSkyCircuit(err?.message || 'auth_timeout');
                return null;
            }
        });
    };

    const getAuthHeaders = async () => {
        const token = await getOpenSkyToken();
        return token ? { Authorization: `Bearer ${token}` } : {};
    };

    const fetchOpenSkyJson = async (url, headers = {}, timeoutMs = openSkyTimeoutMs) => {
        if (isOpenSkyCircuitOpen()) {
            const err = new Error('OpenSky circuit open');
            err.circuitOpen = true;
            throw err;
        }

        try {
            let res = await fetchWithTimeout(url, { headers }, timeoutMs);
            if (res.status === 401 && accessToken) {
                accessToken = null;
                tokenExpiry = 0;
                const refreshed = await getOpenSkyToken();
                if (refreshed) {
                    res = await fetchWithTimeout(
                        url,
                        { headers: { ...headers, Authorization: `Bearer ${refreshed}` } },
                        timeoutMs
                    );
                }
            }
            if (!res.ok) {
                const err = new Error(`OpenSky HTTP ${res.status}`);
                err.status = res.status;
                if (res.status >= 502) tripOpenSkyCircuit(`http_${res.status}`);
                throw err;
            }
            return await res.json();
        } catch (err) {
            if (!err.status && !err.circuitOpen) {
                tripOpenSkyCircuit(err?.message || 'network_timeout');
            }
            throw err;
        }
    };

    const openSkyClient = { getAuthHeaders, fetchJson: fetchOpenSkyJson, timeoutMs: openSkyTimeoutMs };

    /**
     * Fetch one quantized adsb.lol point tile with caching & singleflight coalescing.
     */
    const fetchAdsbTile = async (tile) => {
        const cached = tileCache.get(tile.key);
        if (cached) return cached;

        return coalesce(`tile:${tile.key}`, async () => {
            const url = `${ADSB_LOL_BASE}/v2/lat/${tile.lat.toFixed(4)}/lon/${tile.lon.toFixed(4)}/dist/${tile.radiusNm}`;
            const res = await fetchWithTimeout(url, {}, adsbTimeoutMs);
            if (!res.ok) {
                throw new Error(`adsb.lol HTTP ${res.status}`);
            }
            const payload = await res.json();
            const ac = Array.isArray(payload?.ac) ? payload.ac : [];
            tileCache.set(tile.key, ac, TILE_CACHE_TTL_MS);
            return ac;
        });
    };

    /**
     * Fetch multi-tile adsb.lol coverage for ANY bounding box size.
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
     * Fetch bbox flights from OpenSky when within 80° and circuit is healthy.
     */
    const fetchFlightsFromOpenSky = async (bbox) => {
        const { minLat, maxLat, minLon, maxLon, isOverview } = bbox;
        if (isOverview || isOpenSkyCircuitOpen()) {
            throw new Error('OpenSky skipped for wide overview or open circuit');
        }

        const headers = await getAuthHeaders();
        const url = openskyApi.buildStatesBboxUrl(minLat, minLon, maxLat, maxLon);
        const rawData = await fetchOpenSkyJson(url, headers, openSkyTimeoutMs);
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
                if (bbox.isOverview || isOpenSkyCircuitOpen()) {
                    // Wide view or OpenSky unreachable from edge -> go directly to tiled adsb.lol
                    data = await fetchFlightsFromAdsbTiled(bbox);
                } else if (preferParallelRace) {
                    // On Cloudflare Workers when circuit hasn't tripped yet, race OpenSky vs adsb.lol
                    data = await Promise.any([
                        fetchFlightsFromAdsbTiled(bbox),
                        fetchFlightsFromOpenSky(bbox),
                    ]);
                } else {
                    // On local Express server, prefer OpenSky (with OAuth2) and fall back to adsb.lol
                    try {
                        data = await fetchFlightsFromOpenSky(bbox);
                    } catch (_openSkyErr) {
                        data = await fetchFlightsFromAdsbTiled(bbox);
                    }
                }

                bboxCache.set(qKey, data, BBOX_CACHE_TTL_MS);
                return { status: 200, body: data, cacheHit: false };
            } catch (err) {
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

            const adsbHexPromise = fetchWithTimeout(`${ADSB_LOL_BASE}/v2/hex/${icao}`, {}, 4_000)
                .then((r) => (r.ok ? r.json() : null))
                .then((d) => (Array.isArray(d?.ac) && d.ac.length > 0 ? d.ac[0] : null))
                .catch(() => null);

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
            const empty = openskyApi.emptyTrackResponse(icao);
            return { status: 200, body: empty };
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
     * Finds live flights anywhere in the world even outside the current map viewport.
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
            const queries = [
                fetchWithTimeout(`${ADSB_LOL_BASE}/v2/callsign/${encodeURIComponent(safeToken)}`, {}, 5_000)
                    .then((r) => (r.ok ? r.json() : null))
                    .catch(() => null),
                fetchWithTimeout(`${ADSB_LOL_BASE}/v2/reg/${encodeURIComponent(safeToken)}`, {}, 5_000)
                    .then((r) => (r.ok ? r.json() : null))
                    .catch(() => null),
            ];

            const normalizedHex = openskyApi.normalizeIcao24(safeToken);
            if (normalizedHex) {
                queries.push(
                    fetchWithTimeout(`${ADSB_LOL_BASE}/v2/hex/${normalizedHex}`, {}, 5_000)
                        .then((r) => (r.ok ? r.json() : null))
                        .catch(() => null)
                );
            }

            if (safeToken.length === 4 && /^[A-Z][A-Z0-9]{3}$/.test(safeToken)) {
                queries.push(
                    fetchWithTimeout(`${ADSB_LOL_BASE}/v2/type/${encodeURIComponent(safeToken)}`, {}, 5_000)
                        .then((r) => (r.ok ? r.json() : null))
                        .catch(() => null)
                );
            }

            const responses = await Promise.all(queries);
            const candidates = [];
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

            // Prefix fallback across cached hub tiles (e.g. airline codes like "UAL" or "THY")
            if (candidates.length === 0 && safeToken.length >= 3) {
                let cachedTiles = tileCache.values();
                if (cachedTiles.length === 0) {
                    const seedHubs = flightUtils.GLOBAL_AVIATION_HUBS.slice(0, 2).map((h) => ({
                        key: `hub:${h.id}`,
                        lat: h.lat,
                        lon: h.lon,
                        radiusNm: flightUtils.ADSB_LOL_MAX_RADIUS_NM,
                    }));
                    await Promise.allSettled(seedHubs.map((t) => fetchAdsbTile(t)));
                    cachedTiles = tileCache.values();
                }
                for (const acList of cachedTiles) {
                    if (!Array.isArray(acList)) continue;
                    for (const ac of acList) {
                        const call = (ac.flight || '').trim().toUpperCase();
                        const reg = (ac.r || '').trim().toUpperCase();
                        if (call.startsWith(safeToken) || reg.startsWith(safeToken)) {
                            const flight = flightUtils.adsbLolToFlightObject(ac, now);
                            if (flight && flightUtils.isValidCoord(flight.longitude, flight.latitude) && !flight.on_ground) {
                                candidates.push(flight);
                            }
                        }
                    }
                }
            }

            // Also check OpenSky by icao24 if hex query and nothing found yet
            if (candidates.length === 0 && normalizedHex && !isOpenSkyCircuitOpen()) {
                try {
                    const headers = await getAuthHeaders();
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
        };

        const probe = async (label, url, init = {}) => {
            const started = Date.now();
            try {
                const res = await fetchWithTimeout(url, init, 5_000);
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
    };
}

module.exports = {
    BoundedTtlCache,
    createFlightService,
};
