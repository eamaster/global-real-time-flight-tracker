const { CACHE_POLICY, PARTIAL_FLIGHTS_CACHE_POLICY } = require('./config');

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Cache-Control, Authorization',
};

function jsonResponse(body, status = 200, cacheControl = 'no-store') {
    return Response.json(body, {
        status,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': cacheControl },
    });
}

function shouldCache(path, body) {
    switch (path) {
        case '/api/flights':
            return !body.isSimulated && !body._stale && Array.isArray(body.flights) && body.flights.length > 0;
        case '/api/flight-info':
            return body !== null;
        case '/api/flight-track':
            return body.path?.length > 1;
        default:
            return true;
    }
}

async function handleApiRequest(request, service, { cache, ctx, analyze } = {}) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (request.method !== 'GET') return jsonResponse({ message: 'Method Not Allowed' }, 405);

    const url = new URL(request.url);
    const route = url.pathname;
    if (route === '/api/flight-analysis') {
        if (!analyze) return jsonResponse({ message: 'AI analysis is unavailable.' }, 503);
        const result = await analyze(url.searchParams, request);
        return jsonResponse(result.body, result.status);
    }
    if (route === '/') return jsonResponse({ service: 'Global Real-Time Flight Tracker API', status: 'ok' });
    if (route === '/api/diagnostics') return jsonResponse(await service.getDiagnostics());

    // Keep exact viewport coordinates and distinguish absent and malformed query values.
    const query = url.searchParams;
    query.sort();
    const key = cache && CACHE_POLICY[route] && new Request(url);
    if (key) {
        const cached = await cache.match(key);
        if (cached) return cached;
    }

    let result;
    switch (route) {
        case '/api/flights':
            result = await service.getFlights(Object.fromEntries(query), { ctx });
            break;
        case '/api/search':
            result = await service.searchFlights(query.get('q') || query.get('query') || '');
            break;
        case '/api/flight-info':
            result = await service.getFlightInfo(query.get('icao24'));
            break;
        case '/api/flight-track':
            result = await service.getFlightTrack(query.get('icao24'));
            break;
        default:
            return jsonResponse({ message: 'Not Found' }, 404);
    }
    const cacheable = result.status === 200 && shouldCache(route, result.body);
    const policy = cacheable
        ? (route === '/api/flights' && result.body.upstreamFailures?.length
            ? PARTIAL_FLIGHTS_CACHE_POLICY
            : CACHE_POLICY[route])
        : undefined;
    const response = jsonResponse(result.body, result.status, policy);
    if (key && policy) ctx?.waitUntil(cache.put(key, response.clone()).catch(() => {}));
    return response;
}

module.exports = { handleApiRequest };
