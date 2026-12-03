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
    DIAGNOSTICS_CACHE_TTL_MS, OVERVIEW_FALLBACK_SPAN_DEG, USER_AGENT, SEARCH_CACHE_TTL_MS,
    INFO_CACHE_HIT_TTL_MS, INFO_CACHE_MISS_TTL_MS, TRACK_CACHE_HIT_TTL_MS, TRACK_CACHE_EMPTY_TTL_MS,
    CIRCUIT_BREAKER_COOLDOWN_MS, ADSB_RATE_LIMIT_COOLDOWN_MS, ADSB_MAX_RETRY_AFTER_MS,
    ADSB_BLOCKED_COOLDOWN_MS, DEFAULT_ADSB_TIMEOUT_MS, ADSB_PRIMARY_ATTEMPT_RATIO,
    MAX_TILED_FETCH_BUDGET_MS, SUFFICIENT_REGIONAL_AIRCRAFT, EDGE_TILE_STALE_TTL_S,
    KV_TILE_TTL_S, KV_WRITE_INTERVAL_MS, KV_MAX_AIRCRAFT_PER_TILE,
    DEFAULT_DIAGNOSTICS_TIMEOUT_MS, MIN_REMAINING_BUDGET_MS,
} = require('./config');

function normalizeEpochSec(raw) {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
        return Math.floor(Date.now() / 1000);
    }
    return Math.floor(raw > 1e12 ? raw / 1000 : raw);
}

function buildAdsbProviders(config) {
    const formatCoords = ({ lat, lon, radiusNm }) => `${lat.toFixed(4)}/lon/${lon.toFixed(4)}/dist/${radiusNm}`;
    const adsbLolHeaders = config.adsbApiKey ? { 'x-api-key': config.adsbApiKey } : {};
    const providers = [
        {
            id: 'adsb.lol',
            base: config.adsbBase,
            headers: adsbLolHeaders,
            buildUrl: (tile) => `${config.adsbBase}/v2/lat/${formatCoords(tile)}`,
            extractAircraft: (payload) => (Array.isArray(payload?.ac) ? payload.ac : null),
        },
    ];
    if (config.adsbFiBase) {
        providers.push({
            id: 'adsb.fi',
            base: config.adsbFiBase,
            headers: {},
            buildUrl: (tile) => `${config.adsbFiBase}/api/v3/lat/${formatCoords(tile)}`,
            extractAircraft: (payload) => (Array.isArray(payload?.ac)
                ? payload.ac
                : (Array.isArray(payload?.aircraft) ? payload.aircraft : null)),
        });
    }
    return providers;
}

function tileEdgeCacheRequest(tileKey) {
    return new Request(`https://flight-tile-cache.internal/v1/${encodeURIComponent(tileKey)}`);
}

function compactAircraftForStorage(aircraft) {
    return (Array.isArray(aircraft) ? aircraft : [])
        .filter((ac) => ac && ac.alt_baro !== 'ground' && ac.alt_baro !== 0 &&
            Number.isFinite(ac.lat ?? ac.lastPosition?.lat) &&
            Number.isFinite(ac.lon ?? ac.lastPosition?.lon))
        .slice(0, KV_MAX_AIRCRAFT_PER_TILE);
}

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
    const edgeCache = options.edgeCache ?? null;
    const kvStore = options.kvStore ?? null;
    const kvWriteTimestamps = new Map();
    const { getCredentials, openSkyTimeoutMs, adsbTimeoutMs, detailTimeoutMs } = config;
    const preferAdsbPrimary = options.preferAdsbPrimary ?? options.preferParallelRace ?? config.preferAdsbPrimary;
    const adsbProviders = buildAdsbProviders(config);

    let accessToken = null;
    let tokenExpiry = 0;
    let openSkyCircuitOpenUntil = 0;
    let openSkyCircuitError;
    const adsbCooldownByProvider = new Map();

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
    const isProviderCoolingDown = (providerId) => Date.now() < (adsbCooldownByProvider.get(providerId) ?? 0);
    const isAdsbCoolingDown = (providerId) => (
        providerId
            ? isProviderCoolingDown(providerId)
            : adsbProviders.every((p) => isProviderCoolingDown(p.id))
    );
    const tripOpenSkyCircuit = (error) => {
        openSkyCircuitOpenUntil = Date.now() + (error.retryAfterMs ?? CIRCUIT_BREAKER_COOLDOWN_MS);
        openSkyCircuitError = Object.assign(new Error('OpenSky circuit open'), {
            status: error.status, circuitOpen: true,
        });
    };

    const noteAdsbRateLimit = (error, providerId = 'adsb.lol') => {
        const baseDelay = error?.status === 403 ? ADSB_BLOCKED_COOLDOWN_MS : ADSB_RATE_LIMIT_COOLDOWN_MS;
        const retryDelay = Number.isFinite(error?.retryAfterMs)
            ? Math.min(ADSB_MAX_RETRY_AFTER_MS, error.retryAfterMs)
            : baseDelay;
        adsbCooldownByProvider.set(providerId, Date.now() + retryDelay);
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

    const readPersistedTile = async (tileKey) => {
        if (edgeCache) {
            try {
                const edgeHit = await edgeCache.match(tileEdgeCacheRequest(tileKey));
                if (edgeHit) {
                    const snapshot = await edgeHit.json();
                    if (Array.isArray(snapshot?.aircraft)) return snapshot;
                }
            } catch (_) {
                // Non-fatal edge cache read miss
            }
        }
        if (kvStore) {
            try {
                const kvHit = await kvStore.get(`tile:${tileKey}`, 'json');
                if (Array.isArray(kvHit?.aircraft)) return kvHit;
            } catch (_) {
                // Non-fatal KV read miss
            }
        }
        return null;
    };

    const writePersistedTile = (tileKey, snapshot, prevKvWrittenAt, ctx) => {
        if (edgeCache) {
            const writePromise = edgeCache.put(
                tileEdgeCacheRequest(tileKey),
                Response.json(snapshot, { headers: { 'Cache-Control': `public, max-age=${EDGE_TILE_STALE_TTL_S}` } })
            ).catch(() => {});
            ctx?.waitUntil?.(writePromise);
        }
        if (kvStore) {
            const now = Date.now();
            const lastWrite = Math.max(prevKvWrittenAt || 0, kvWriteTimestamps.get(tileKey) || 0);
            if ((now - lastWrite) >= KV_WRITE_INTERVAL_MS) {
                kvWriteTimestamps.set(tileKey, now);
                const compact = {
                    aircraft: compactAircraftForStorage(snapshot.aircraft),
                    timestamp: snapshot.timestamp,
                    source: snapshot.source,
                    cachedAt: snapshot.cachedAt,
                    kvWrittenAt: now,
                };
                const kvPromise = kvStore
                    .put(`tile:${tileKey}`, JSON.stringify(compact), { expirationTtl: KV_TILE_TTL_S })
                    .catch(() => {});
                ctx?.waitUntil?.(kvPromise);
            }
        }
    };

    /**
     * Fetch one quantized ADS-B tile in provider priority order (adsb.lol -> adsb.fi v3)
     * with RAM cache, persistent edge/KV fresh+stale fallback, and per-provider cooldowns.
     */
    const fetchAdsbTile = async (tile, ctx = null, budgetMs = adsbTimeoutMs) => {
        const cached = tileCache.get(tile.key);
        if (cached) return { ...cached, issues: [] };

        return coalesce(`tile:${tile.key}`, async () => {
            const tileIssues = [];
            let persistedStale = null;
            let prevKvWrittenAt = 0;

            const persisted = await readPersistedTile(tile.key);
            if (persisted) {
                prevKvWrittenAt = Number(persisted.kvWrittenAt) || 0;
                const ageMs = Number.isFinite(persisted.cachedAt)
                    ? Math.max(0, Date.now() - persisted.cachedAt)
                    : Infinity;
                if (ageMs <= config.tileCacheTtlMs) {
                    tileCache.set(tile.key, persisted, config.tileCacheTtlMs);
                    return { ...persisted, issues: tileIssues };
                }
                persistedStale = persisted;
            }

            const orderedProviders = [
                ...adsbProviders.filter((p) => !isProviderCoolingDown(p.id)),
                ...adsbProviders.filter((p) => isProviderCoolingDown(p.id)),
            ];

            const effectiveBudget = Math.max(MIN_REQUEST_TIMEOUT_MS, Math.min(adsbTimeoutMs, budgetMs));
            const deadlineAt = Date.now() + effectiveBudget;

            for (let i = 0; i < orderedProviders.length; i++) {
                const provider = orderedProviders[i];
                if (isProviderCoolingDown(provider.id)) {
                    tileIssues.push(upstreamIssue(
                        provider.id,
                        'states',
                        Object.assign(new Error('ADS-B cooldown'), { status: 429, code: 'rate_limit_cooldown' })
                    ));
                    continue;
                }

                const remainingMs = deadlineAt - Date.now();
                if (remainingMs < MIN_REQUEST_TIMEOUT_MS) break;

                const hasBackup = orderedProviders.slice(i + 1).some((p) => !isProviderCoolingDown(p.id));
                const attemptTimeout = hasBackup
                    ? Math.min(remainingMs, Math.max(MIN_REQUEST_TIMEOUT_MS, Math.floor(effectiveBudget * ADSB_PRIMARY_ATTEMPT_RATIO)))
                    : remainingMs;

                const fetchProviderOnce = async (timeout) => {
                    const payload = await fetchJsonWithTimeout(
                        provider.buildUrl(tile),
                        { headers: provider.headers },
                        timeout
                    );
                    const aircraft = provider.extractAircraft(payload);
                    if (!aircraft) {
                        throw Object.assign(new Error('Invalid ADS-B payload'), { code: 'invalid_payload' });
                    }
                    return {
                        aircraft,
                        timestamp: normalizeEpochSec(payload?.now),
                        source: provider.id,
                        cachedAt: Date.now(),
                    };
                };

                try {
                    let snapshot;
                    try {
                        snapshot = await fetchProviderOnce(attemptTimeout);
                    } catch (firstErr) {
                        // One fast retry on shared-egress 429 (without explicit Retry-After) before tripping cooldown
                        const retryRemaining = deadlineAt - Date.now() - 200;
                        if (firstErr?.status === 429 && !firstErr.code && !firstErr.retryAfterMs && retryRemaining >= 2_000) {
                            await new Promise((r) => setTimeout(r, 200));
                            snapshot = await fetchProviderOnce(Math.min(attemptTimeout, retryRemaining));
                        } else {
                            throw firstErr;
                        }
                    }
                    tileCache.set(tile.key, snapshot, config.tileCacheTtlMs);
                    writePersistedTile(tile.key, snapshot, prevKvWrittenAt, ctx);
                    return { ...snapshot, issues: tileIssues };
                } catch (error) {
                    if ((error?.status === 429 || error?.status === 403) && !error.code) {
                        noteAdsbRateLimit(error, provider.id);
                    }
                    tileIssues.push(upstreamIssue(provider.id, 'states', error));
                }
            }

            const stale = tileCache.getStale(tile.key) || persistedStale;
            if (stale) {
                return { ...stale, stale: true, issues: tileIssues };
            }
            throw Object.assign(new Error('All ADS-B providers failed for tile'), { tileIssues });
        });
    };

    const readMacroCover = async (minLat, maxLat, minLon, maxLon) => {
        const covering = flightUtils.findCoveringMacroSector(minLat, maxLat, minLon, maxLon);
        if (!covering) return null;
        const macroKey = `macro:${covering.id}`;
        const ramFresh = tileCache.get(macroKey);
        if (ramFresh) return { snapshot: ramFresh, fresh: true };
        const persisted = await readPersistedTile(macroKey);
        if (persisted) {
            const ageMs = Number.isFinite(persisted.cachedAt) ? Math.max(0, Date.now() - persisted.cachedAt) : Infinity;
            if (ageMs <= config.tileCacheTtlMs) {
                tileCache.set(macroKey, persisted, config.tileCacheTtlMs);
                return { snapshot: persisted, fresh: true };
            }
            return { snapshot: persisted, fresh: false };
        }
        const ramStale = tileCache.getStale(macroKey);
        return ramStale ? { snapshot: ramStale, fresh: false } : null;
    };

    const fetchFlightsFromAdsbTiled = async (bbox, issues, ctx = null) => {
        const { minLat, maxLat, minLon, maxLon } = bbox;
        const plan = flightUtils.computeAdsbQueryTiles(minLat, maxLat, minLon, maxLon);
        const totalBudget = Math.max(adsbTimeoutMs, MAX_TILED_FETCH_BUDGET_MS);
        const tiledDeadlineAt = Date.now() + totalBudget;
        const tiles = [];

        // If a local viewport is fully covered by an already-fresh macro hub in RAM/KV, serve immediately (0 upstream calls)
        let macroRescue = null;
        if (plan.mode === 'local') {
            macroRescue = await readMacroCover(minLat, maxLat, minLon, maxLon);
            if (macroRescue?.fresh) {
                tiles.push({ ...macroRescue.snapshot, issues: [] });
            }
        }

        // Fetch tiles sequentially so warm edge/KV hits resolve immediately without bursting upstream providers
        if (!tiles.length) {
            for (const tile of plan.tiles) {
                const remainingMs = tiledDeadlineAt - Date.now();
                const freshAircraftCount = tiles.reduce(
                    (sum, t) => sum + (!t.stale && Array.isArray(t.aircraft) ? t.aircraft.length : 0),
                    0
                );
                // Once a dense regional tile already supplied abundant live traffic, avoid burning extra upstream quota unless warm
                if (plan.mode === 'regional' && freshAircraftCount >= SUFFICIENT_REGIONAL_AIRCRAFT && !tileCache.get(tile.key)) {
                    break;
                }
                if (freshAircraftCount > 0 && remainingMs < 2_500) {
                    break;
                }
                if (remainingMs < MIN_REQUEST_TIMEOUT_MS) {
                    break;
                }
                try {
                    const value = await fetchAdsbTile(tile, ctx, remainingMs);
                    tiles.push(value);
                    if (Array.isArray(value.issues)) issues.push(...value.issues);
                } catch (reason) {
                    if (Array.isArray(reason?.tileIssues)) {
                        issues.push(...reason.tileIssues);
                    } else {
                        issues.push(upstreamIssue('adsb.lol', 'states', reason));
                    }
                }
            }
        }

        // Rescue local viewports from a covering persisted macro hub before falling back to simulated flights
        if (!tiles.length && macroRescue?.snapshot) {
            tiles.push({ ...macroRescue.snapshot, stale: true, issues: [] });
        }

        if (!tiles.length) return null;

        const data = flightUtils.buildAdsbLolResponse(
            tiles.flatMap((tile) => tile.aircraft), minLat, maxLat, minLon, maxLon,
            { coverageMode: plan.mode }
        );
        data._meta.sourceTimestamp = Math.min(...tiles.map((tile) => tile.timestamp));
        data._meta.tilesQueried = plan.tiles.length;
        data._meta.tilesSucceeded = tiles.filter((tile) => !tile.stale).length;
        const primarySource = tiles.find((tile) => !tile.stale)?.source || tiles[0]?.source || 'adsb.lol';
        return flightPayload(data, primarySource, issues, tiles.some((tile) => tile.stale));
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
        const oauthBudget = Math.min(
            config.openSkyOauthTimeoutMs,
            Math.max(MIN_REQUEST_TIMEOUT_MS, Math.floor(openSkyTimeoutMs * 0.5))
        );
        const headers = await getAuthHeaders(oauthBudget, issues);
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

    const getFlights = async (queryParams, { ctx = null } = {}) => {
        const parsed = flightUtils.parseAndNormalizeBbox(queryParams);
        if (parsed.error) return { status: parsed.status, body: { message: parsed.error } };

        const { bbox } = parsed;
        const qKey = [bbox.minLat, bbox.minLon, bbox.maxLat, bbox.maxLon].join(':');
        const cachedResponse = bboxCache.get(qKey);
        if (cachedResponse) return { status: 200, body: cachedResponse, cacheHit: true };

        return coalesce(`bbox:${qKey}`, async () => {
            const issues = [];
            let staleTiles;
            const adsb = ['adsb.lol', (box, list) => fetchFlightsFromAdsbTiled(box, list, ctx)];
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

            const adsbHexPromise = isAdsbCoolingDown('adsb.lol')
                ? Promise.resolve(null)
                : fetchJsonWithTimeout(`${config.adsbBase}/v2/hex/${icao}`, {}, detailTimeoutMs)
                    .then((d) => (Array.isArray(d?.ac) && d.ac.length > 0 ? d.ac[0] : null))
                    .catch((err) => {
                        if (err?.status === 429) noteAdsbRateLimit(err, 'adsb.lol');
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
            if (!isAdsbCoolingDown('adsb.lol')) {
                const paths = buildTargetedAdsbSearchPaths(safeToken, normalizedHex);
                const responses = await Promise.all(
                    paths.map((p) =>
                        fetchJsonWithTimeout(`${config.adsbBase}${p}`, {}, detailTimeoutMs).catch((err) => {
                            if (err?.status === 429) noteAdsbRateLimit(err, 'adsb.lol');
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
     * Caches recent diagnostics and reuses fresh tile cache health to avoid burning upstream quota.
     */
    let cachedDiagnostics = null;
    let cachedDiagnosticsUntil = 0;

    const getDiagnostics = async () => {
        if (cachedDiagnostics && Date.now() < cachedDiagnosticsUntil) {
            return { ...cachedDiagnostics, timestamp: Date.now() };
        }

        const warmTiles = tileCache.values();
        if (warmTiles.length > 0) {
            const warmResult = {
                status: 'ok',
                source: warmTiles[0]?.source || adsbProviders[0]?.id || 'adsb.lol',
                upstreamStatus: 200,
                errorReason: null,
                latencyMs: 0,
                timestamp: Date.now(),
            };
            cachedDiagnostics = warmResult;
            cachedDiagnosticsUntil = Date.now() + DIAGNOSTICS_CACHE_TTL_MS;
            return warmResult;
        }

        const started = Date.now();
        let activeSource = adsbProviders[0]?.id || 'adsb.lol';
        let upstreamStatus = null;
        let errorReason = null;
        for (const provider of adsbProviders) {
            try {
                const result = await requestWithTimeout(
                    provider.buildUrl(DIAGNOSTICS_TILE), { headers: provider.headers }, DEFAULT_DIAGNOSTICS_TIMEOUT_MS, false
                );
                upstreamStatus = result.status;
                activeSource = provider.id;
                if (result.ok) {
                    errorReason = null;
                    break;
                }
                errorReason = 'http_error';
            } catch (error) {
                activeSource = provider.id;
                errorReason = upstreamIssue(provider.id, 'diagnostics', error).reason;
            }
        }
        const report = {
            status: errorReason ? 'degraded' : 'ok',
            source: activeSource,
            upstreamStatus,
            errorReason,
            latencyMs: Date.now() - started,
            timestamp: Date.now(),
        };
        if (!errorReason) {
            cachedDiagnostics = report;
            cachedDiagnosticsUntil = Date.now() + DIAGNOSTICS_CACHE_TTL_MS;
        }
        return report;
    };

    const warmMacroSector = async (sectorId, ctx = null) => {
        const sector = flightUtils.GLOBAL_MACRO_SECTORS.find((s) => s.id === sectorId);
        if (!sector) return null;
        return fetchAdsbTile(
            { key: `macro:${sector.id}`, lat: sector.lat, lon: sector.lon, radiusNm: sector.radiusNm },
            ctx,
            adsbTimeoutMs
        );
    };

    return {
        getOpenSkyToken,
        getFlights,
        getFlightInfo,
        getFlightTrack,
        searchFlights,
        getDiagnostics,
        warmMacroSector,
        isOpenSkyCircuitOpen,
        isAdsbCoolingDown,
    };
}

module.exports = {
    BoundedTtlCache,
    buildTargetedAdsbSearchPaths,
    createFlightService,
};
