/**
 * Cloudflare Worker entrypoint for Global Real-Time Flight Tracker API.
 * Uses the shared flightService module so production and local Express behave identically,
 * plus Cloudflare Edge Cache (caches.default) to minimize upstream subrequests & CPU usage.
 */

import flightServiceModule from './lib/flightService.js';

const { createFlightService } = flightServiceModule;

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Cache-Control, Authorization',
};

const jsonResponse = (body, status = 200, extraHeaders = {}) =>
    new Response(JSON.stringify(body), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            ...CORS_HEADERS,
            ...extraHeaders,
        },
    });

// Persist isolate-level service instance across requests for hot in-memory caching
let activeEnv = null;
const flightService = createFlightService({
    getCredentials: () => ({
        clientId: activeEnv?.OPENSKY_CLIENT_ID || null,
        clientSecret: activeEnv?.OPENSKY_CLIENT_SECRET || null,
    }),
    openSkyTimeoutMs: 3_000,
    adsbTimeoutMs: 6_500,
    detailTimeoutMs: 4_500,
    preferAdsbPrimary: true,
});

/**
 * Normalize request URL for Cloudflare Edge Cache key so minor coordinate precision
 * differences share the same cached response.
 */
function buildEdgeCacheKey(request, url) {
    const cacheUrl = new URL(url.origin + url.pathname);
    if (url.pathname === '/api/flights') {
        for (const param of ['lat_min', 'lon_min', 'lat_max', 'lon_max']) {
            const val = parseFloat(url.searchParams.get(param));
            if (Number.isFinite(val)) {
                cacheUrl.searchParams.set(param, (Math.round(val * 2) / 2).toFixed(1));
            }
        }
    } else {
        url.searchParams.forEach((v, k) => cacheUrl.searchParams.set(k, v.trim().toLowerCase()));
    }
    return new Request(cacheUrl.toString(), { method: 'GET' });
}

export default {
    async fetch(request, env, ctx) {
        activeEnv = env;

        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: CORS_HEADERS });
        }

        if (request.method !== 'GET') {
            return jsonResponse({ message: 'Method Not Allowed' }, 405);
        }

        const url = new URL(request.url);
        const edgeCache = typeof caches !== 'undefined' ? caches.default : null;

        if (url.pathname === '/') {
            return jsonResponse({
                message: 'Global Real-Time Flight Tracker API',
                status: 'ok',
                authConfigured: !!(env?.OPENSKY_CLIENT_ID && env?.OPENSKY_CLIENT_SECRET),
                openSkyCircuitOpen: flightService.isOpenSkyCircuitOpen(),
                endpoints: {
                    '/api/flights': 'GET - Real-time flights across any viewport zoom',
                    '/api/search': 'GET - Global live flight search (?q=...)',
                    '/api/flight-info': 'GET - Flight route & aircraft details (?icao24=...)',
                    '/api/flight-track': 'GET - Flight trajectory waypoints (?icao24=...)',
                    '/api/diagnostics': 'GET - Upstream connectivity status',
                },
            });
        }

        if (url.pathname === '/api/diagnostics') {
            const results = await flightService.getDiagnostics();
            return jsonResponse(results, 200, { 'Cache-Control': 'no-store' });
        }

        // Check Cloudflare Edge Cache for cacheable data endpoints
        const isCacheableRoute =
            url.pathname === '/api/flights' ||
            url.pathname === '/api/search' ||
            url.pathname === '/api/flight-info' ||
            url.pathname === '/api/flight-track';

        const cacheKey = isCacheableRoute && edgeCache ? buildEdgeCacheKey(request, url) : null;
        if (cacheKey && edgeCache) {
            const hit = await edgeCache.match(cacheKey);
            if (hit) return hit;
        }

        let result;
        let cacheControl = 'no-store';

        if (url.pathname === '/api/flights') {
            result = await flightService.getFlights({
                lat_min: url.searchParams.get('lat_min'),
                lon_min: url.searchParams.get('lon_min'),
                lat_max: url.searchParams.get('lat_max'),
                lon_max: url.searchParams.get('lon_max'),
            });
            if (result.status === 200 && !result.body?._fallback && !result.body?._stale) {
                cacheControl = 'public, max-age=8, s-maxage=10, stale-while-revalidate=15';
            }
        } else if (url.pathname === '/api/search') {
            const q = url.searchParams.get('q') || url.searchParams.get('query') || '';
            result = await flightService.searchFlights(q);
            if (result.status === 200) {
                cacheControl = 'public, max-age=10, s-maxage=12';
            }
        } else if (url.pathname === '/api/flight-info') {
            const icao24 = url.searchParams.get('icao24');
            if (!icao24) {
                return jsonResponse({ error: 'icao24 parameter required' }, 400);
            }
            result = await flightService.getFlightInfo(icao24);
            if (result.status === 200) {
                cacheControl = 'public, max-age=600, s-maxage=1800';
            }
        } else if (url.pathname === '/api/flight-track') {
            const icao24 = url.searchParams.get('icao24');
            if (!icao24) {
                return jsonResponse({ error: 'icao24 parameter required' }, 400);
            }
            result = await flightService.getFlightTrack(icao24);
            if (result.status === 200) {
                cacheControl = 'public, max-age=120, s-maxage=300';
            }
        } else {
            return jsonResponse({ message: 'Not Found' }, 404);
        }

        const response = jsonResponse(result.body, result.status, {
            'Cache-Control': cacheControl,
        });

        if (cacheKey && edgeCache && result.status === 200 && cacheControl !== 'no-store') {
            ctx?.waitUntil?.(edgeCache.put(cacheKey, response.clone()));
        }

        return response;
    },
};
