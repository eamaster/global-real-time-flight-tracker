const test = require('node:test');
const assert = require('node:assert/strict');

const icaoCountry = require('../lib/icaoCountry');
const flightUtils = require('../lib/flightUtils');
const openskyApi = require('../lib/openskyApi');
const { createFlightService } = require('../lib/flightService');

test('icaoCountry resolves registration country from ICAO24 hex & tail number', () => {
    assert.equal(icaoCountry.getCountryByIcao24('4bb0ec'), 'Turkey');
    assert.equal(icaoCountry.getCountryByIcao24('aabbef'), 'United States');
    assert.equal(icaoCountry.getCountryByIcao24('3c658a'), 'Germany');
    assert.equal(icaoCountry.getCountryByIcao24('4009f1'), 'United Kingdom');
    assert.equal(icaoCountry.getCountryByIcao24('511172'), 'Estonia');
    assert.equal(icaoCountry.getCountryByIcao24('06a2e0'), 'Qatar');
    assert.equal(icaoCountry.getCountryByIcao24('7c1234'), 'Australia');

    assert.equal(icaoCountry.getCountryByRegistration('N791CA'), 'United States');
    assert.equal(icaoCountry.getCountryByRegistration('TC-LGL'), 'Turkey');
    assert.equal(icaoCountry.getCountryByRegistration('D-AIMA'), 'Germany');

    assert.equal(icaoCountry.adsbCategoryToOpenSky('A5'), 6);
    assert.equal(icaoCountry.adsbCategoryToOpenSky('A3'), 4);
    assert.equal(icaoCountry.getAircraftModelName('A359'), 'Airbus A350-900 (A359)');
    assert.equal(icaoCountry.getAirlineByCallsign('THY7RN'), 'Turkish Airlines');
    assert.equal(icaoCountry.getAirlineByCallsign('UAL123'), 'United Airlines');
});

test('openskyApi.normalizeIcao24 validates strict hex and rejects non-hex strings', () => {
    assert.equal(openskyApi.normalizeIcao24('4BB0EC'), '4bb0ec');
    assert.equal(openskyApi.normalizeIcao24('a1b'), '000a1b');
    assert.equal(openskyApi.normalizeIcao24('invalid'), null);
    assert.equal(openskyApi.normalizeIcao24('UAL123'), null);
    assert.equal(openskyApi.normalizeIcao24(''), null);
});

test('flightUtils.parseAndNormalizeBbox supports local, regional, and world zoom without 413 errors', () => {
    const missing = flightUtils.parseAndNormalizeBbox({ lat_min: '10' });
    assert.equal(missing.status, 400);

    const nanRes = flightUtils.parseAndNormalizeBbox({
        lat_min: 'abc', lon_min: '0', lat_max: '10', lon_max: '10',
    });
    assert.equal(nanRes.status, 400);

    const europe = flightUtils.parseAndNormalizeBbox({
        lat_min: '38', lon_min: '-8', lat_max: '60', lon_max: '28',
    });
    assert.equal(europe.status, 200);
    assert.equal(europe.bbox.isOverview, false);

    const world = flightUtils.parseAndNormalizeBbox({
        lat_min: '-70', lon_min: '-180', lat_max: '75', lon_max: '180',
    });
    assert.equal(world.status, 200);
    assert.equal(world.bbox.isOverview, true);
});

test('flightUtils.computeAdsbQueryTiles caps provider radius at 250 nautical miles across all zoom levels', () => {
    const localPlan = flightUtils.computeAdsbQueryTiles(50, 52, 8, 11);
    assert.equal(localPlan.mode, 'local');
    assert.equal(localPlan.tiles.length, 1);
    assert.ok(localPlan.tiles[0].radiusNm <= flightUtils.ADSB_LOL_MAX_RADIUS_NM);

    // Regional views align to curated macro hubs inside bbox (bounded 250nm tiles) to maximize edge cache sharing.
    const mediumRegionalPlan = flightUtils.computeAdsbQueryTiles(46, 54, 4, 16);
    assert.equal(mediumRegionalPlan.mode, 'regional');
    assert.ok(mediumRegionalPlan.tiles.length >= 1 && mediumRegionalPlan.tiles.length <= flightUtils.MAX_ADSB_TILES);
    assert.ok(mediumRegionalPlan.tiles.every((tile) => tile.radiusNm <= 250));

    // Continental Europe retains the same provider radius cap and shares macro keys with global overview.
    const continentalPlan = flightUtils.computeAdsbQueryTiles(38, 60, -8, 28);
    assert.equal(continentalPlan.mode, 'regional');
    assert.equal(continentalPlan.tiles.length, flightUtils.MAX_ADSB_TILES);
    assert.ok(continentalPlan.tiles.some((t) => t.key === 'macro:eu-west'));
    assert.ok(continentalPlan.tiles.every((t) => t.radiusNm <= flightUtils.ADSB_LOL_MAX_DIST_NM));

    const worldPlan = flightUtils.computeAdsbQueryTiles(-60, 75, -180, 180);
    assert.equal(worldPlan.mode, 'overview');
    assert.ok(worldPlan.tiles.length >= 1 && worldPlan.tiles.length <= flightUtils.MAX_ADSB_TILES);
    assert.ok(worldPlan.tiles.every((tile) => tile.radiusNm <= 250));
});

test('flightUtils.adsbLolToFlightObject enriches country, aircraft model, registration, and telemetry', () => {
    const now = 1_700_000_000;
    const ac = {
        hex: '4bb0ec',
        type: 'adsb_icao',
        flight: 'THY7RN  ',
        r: 'TC-LGL',
        t: 'A359',
        alt_baro: 34000,
        alt_geom: 34600,
        gs: 486,
        mach: 0.84,
        track: 273.4,
        true_heading: 272.1,
        baro_rate: -512,
        squawk: '1000',
        category: 'A5',
        nav_altitude_mcp: 28000,
        lat: 51.2,
        lon: 8.7,
        seen_pos: 1.2,
    };

    const flight = flightUtils.adsbLolToFlightObject(ac, now);
    assert.equal(flight.icao24, '4bb0ec');
    assert.equal(flight.callsign, 'THY7RN');
    assert.equal(flight.airline, 'Turkish Airlines');
    assert.equal(flight.origin_country, 'Turkey');
    assert.equal(flight.registration, 'TC-LGL');
    assert.equal(flight.aircraft_model, 'Airbus A350-900 (A359)');
    assert.equal(flight.altitude_ft, 34000);
    assert.equal(flight.speed_kts, 486);
    assert.equal(flight.nav_altitude_ft, 28000);
    assert.equal(flight.mach, 0.84);
    assert.ok(Math.abs(flight.true_track - 273.4) < 0.01);
});

test('flightService caches tiles, coalesces requests, trips OpenSky circuit on failure, and searches globally', async () => {
    let adsbCalls = 0;
    let openSkyCalls = 0;

    const mockFetch = async (url) => {
        const str = String(url);
        if (str.includes('opensky-network.org')) {
            openSkyCalls++;
            throw new Error('simulated_edge_timeout');
        }
        if (str.includes('api.adsb.lol/v2/lat/')) {
            adsbCalls++;
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    ac: [{
                        hex: 'aabbef',
                        type: 'adsb_icao',
                        flight: 'NCR8879 ',
                        r: 'N791CA',
                        t: 'B77L',
                        alt_baro: 34000,
                        gs: 510,
                        track: 312,
                        baro_rate: 0,
                        category: 'A5',
                        lat: 51.1,
                        lon: 9.2,
                        seen_pos: 0.5,
                    }],
                }),
            };
        }
        if (str.includes('api.adsb.lol/v2/callsign/NCR8879')) {
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    ac: [{
                        hex: 'aabbef',
                        type: 'adsb_icao',
                        flight: 'NCR8879',
                        r: 'N791CA',
                        t: 'B77L',
                        alt_baro: 34000,
                        gs: 510,
                        track: 312,
                        lat: 51.1,
                        lon: 9.2,
                        seen_pos: 0.2,
                    }],
                }),
            };
        }
        return { ok: true, status: 200, json: async () => ({ ac: [] }) };
    };

    const service = createFlightService({
        fetchImpl: mockFetch,
        getCredentials: () => ({ clientId: 'id', clientSecret: 'sec' }),
        preferParallelRace: false,
    });

    const first = await service.getFlights({ lat_min: '50', lon_min: '8', lat_max: '52', lon_max: '11' });
    assert.equal(first.status, 200);
    assert.equal(first.body.source, 'adsb.lol');
    assert.deepEqual(first.body.upstreamFailures.map(({ phase }) => phase), ['oauth', 'states']);
    assert.equal(first.body.flights.length, 1);
    assert.equal(first.body.flights[0].origin_country, 'United States');
    assert.equal(service.isOpenSkyCircuitOpen(), true);
    assert.equal(adsbCalls, 1);
    assert.equal(openSkyCalls, 2);

    // Second request hits cache without additional upstream subrequests
    const second = await service.getFlights({ lat_min: '50', lon_min: '8', lat_max: '52', lon_max: '11' });
    assert.equal(second.status, 200);
    assert.equal(second.cacheHit, true);
    assert.equal(adsbCalls, 1);
    assert.equal(openSkyCalls, 2);

    // Global search finds flight by callsign
    const searchRes = await service.searchFlights('ncr8879');
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.body.flights.length, 1);
    assert.equal(searchRes.body.flights[0].icao24, 'aabbef');
});

test('parseAdsbTraceToTrack & service.getFlightTrack extract active leg takeoff-to-present waypoints', async () => {
    const fullPayload = {
        icao: '4bb0ec',
        timestamp: 1_700_000_000,
        trace: [
            // Older previous leg (should be trimmed by leg break flag = 2)
            [0, 41.27, 28.75, 'ground', 12, 90, 0, 0, { flight: 'THY1OLD ' }],
            [600, 42.10, 27.50, 24000, 430, 300, 0, 0, null],
            // Active leg starts at +7200s with leg flag bit 2 set
            [7200, 41.275, 28.751, 'ground', 18, 355, 2, 0, { flight: 'THY7RN  ' }],
            [7500, 41.80, 28.10, 12000, 340, 310, 0, 0, null],
            [8100, 44.50, 23.20, 34000, 470, 305, 0, 0, null],
        ],
    };
    const recentPayload = {
        icao: '4bb0ec',
        timestamp: 1_700_008_100,
        trace: [
            [0, 44.50, 23.20, 34000, 470, 305, 0, 0, null],
            [120, 45.10, 22.10, 34000, 472, 304, 0, 0, null],
        ],
    };

    const parsed = flightUtils.parseAdsbTraceToTrack('4BB0EC', fullPayload, recentPayload);
    assert.equal(parsed.icao24, '4bb0ec');
    assert.equal(parsed.callsign, 'THY7RN');
    assert.equal(parsed.path.length, 4);
    assert.equal(parsed.path[0][5], true); // Takeoff roll on ground
    assert.equal(parsed.path[3][1], 45.10);
    assert.equal(parsed.path[3][2], 22.10);

    const trackService = createFlightService({
        fetchImpl: async (url) => {
            const s = String(url);
            if (s.includes('trace_full_4bb0ec.json')) {
                return { ok: true, status: 200, json: async () => fullPayload };
            }
            if (s.includes('trace_recent_4bb0ec.json')) {
                return { ok: true, status: 200, json: async () => recentPayload };
            }
            return { ok: false, status: 404, json: async () => ({}) };
        },
        preferAdsbPrimary: true,
    });

    const res = await trackService.getFlightTrack('4bb0ec');
    assert.equal(res.status, 200);
    assert.equal(res.body.path.length, 4);
    assert.equal(res.body.callsign, 'THY7RN');
});

test('flightService aborts stalled JSON body streams within timeout budget and bounds cumulative provider latency', async () => {
    const { BoundedTtlCache } = require('../lib/flightService');
    const cache = new BoundedTtlCache(10, 5_000);
    cache.set('k1', { ok: true }, -10, 5_000); // Fresh window expired, stale window still valid
    assert.equal(cache.get('k1'), undefined);
    assert.deepEqual(cache.getStale('k1'), { ok: true });

    // Simulate upstream returning headers immediately while body stream stalls until AbortSignal fires
    const stalledBodyFetch = async (_url, init) => ({
        ok: true,
        status: 200,
        json: () => new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')), { once: true });
        }),
    });

    const service = createFlightService({
        fetchImpl: stalledBodyFetch,
        adsbTimeoutMs: 850,
        openSkyTimeoutMs: 850,
        preferAdsbPrimary: true,
    });

    const started = Date.now();
    const res = await service.getFlights({ lat_min: '50', lon_min: '8', lat_max: '52', lon_max: '11' });
    const elapsed = Date.now() - started;

    assert.equal(res.status, 200);
    assert.equal(res.body.source, 'unavailable');
    assert.deepEqual(res.body.flights, []);
    assert.ok(elapsed < 2_500, `Expected stalled body stream to abort quickly, took ${elapsed}ms`);
});


const regressionBbox = { lat_min: '50', lon_min: '8', lat_max: '52', lon_max: '11' };
const regressionPath = `/api/flights?${new URLSearchParams(regressionBbox)}`;

const regressionTime = Math.floor(Date.now() / 1000);

function openSkySnapshot() {
    const now = regressionTime;
    return Response.json({
        time: now,
        states: [['AABBEE', 'TEST123 ', 'United States', now, now, 9, 51, 10_000,
            false, 220, 275, 0, null, 10_100, null, false, 0]],
    });
}

test('OAuth client credentials are URL encoded, reused concurrently, and refreshed before expiry', async (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    let exchanges = 0;
    const service = createFlightService({
        getCredentials: () => ({ clientId: 'test+id', clientSecret: 'test&secret' }),
        fetchImpl: async (_url, init) => {
            assert.equal(init.method, 'POST');
            assert.equal(init.headers['Content-Type'], 'application/x-www-form-urlencoded');
            assert.equal(init.body.get('grant_type'), 'client_credentials');
            assert.equal(init.body.get('client_id'), 'test+id');
            assert.equal(init.body.get('client_secret'), 'test&secret');
            return Response.json({ access_token: `token-${++exchanges}`, expires_in: 120 });
        },
    });

    assert.deepEqual(await Promise.all([service.getOpenSkyToken(), service.getOpenSkyToken()]), ['token-1', 'token-1']);
    t.mock.timers.tick(59_999);
    assert.equal(await service.getOpenSkyToken(), 'token-1');
    t.mock.timers.tick(1);
    assert.equal(await service.getOpenSkyToken(), 'token-2');
});

test('OAuth HTTP failure is reported without credentials and anonymous OpenSky can recover', async () => {
    const service = createFlightService({
        getCredentials: () => ({ clientId: 'regression-id', clientSecret: 'regression-secret' }),
        fetchImpl: async (_url, init) => {
            if (init.method === 'POST') return new Response('regression-secret', { status: 401 });
            assert.equal(init.headers.Authorization, undefined);
            return openSkySnapshot();
        },
    });
    const { body } = await service.getFlights(regressionBbox);
    assert.equal(body.source, 'opensky');
    assert.equal(body.isSimulated, false);
    assert.equal(body.upstreamStatus, 401);
    assert.deepEqual(body.upstreamFailures, [{ source: 'opensky', phase: 'oauth', status: 401, reason: 'http_error' }]);
    assert.equal(JSON.stringify(body).includes('regression-secret'), false);
    assert.equal(body.flights[0].icao24, 'aabbee');
    assert.equal(body.flights[0].callsign, 'TEST123');
    assert.equal(body.flights[0].true_track, 275);
    assert.equal(body.flights[0].longitude, 9);
});

for (const status of [401, 403, 429, 503]) {
    test(`ADS-B HTTP ${status} falls through to OpenSky with preserved diagnostics`, async () => {
        const service = createFlightService({
            preferAdsbPrimary: true,
            fetchImpl: (url) => (url.includes('adsb.lol') || url.includes('adsb.fi'))
                ? Promise.resolve(new Response('untrusted upstream details', { status }))
                : Promise.resolve(openSkySnapshot()),
        });
        const { body } = await service.getFlights(regressionBbox);
        assert.equal(body.source, 'opensky');
        assert.equal(body.isSimulated, false);
        assert.equal(body.upstreamStatus, status);
        assert.equal(body.errorReason, 'http_error');
        assert.equal(body.upstreamFailures[0].source, 'adsb.lol');
        assert.equal(body.flights.length, 1);
    });
}

test('All upstream failures and the overview OpenSky attempt are reported without creating aircraft', async () => {
    const service = createFlightService({
        preferAdsbPrimary: true,
        fetchImpl: async (url) => new Response(null, { status: (url.includes('adsb.lol') || url.includes('adsb.fi')) ? 429 : 503 }),
    });
    const { body } = await service.getFlights({ lat_min: -60, lon_min: -180, lat_max: 75, lon_max: 180 });
    assert.equal(body.source, 'unavailable');
    assert.equal(body.isSimulated, false);
    assert.deepEqual(body.flights, []);
    assert.equal(body._meta.sourceTimestamp, null);
    assert.equal(body.upstreamStatus, 503);
    assert.ok(body.upstreamFailures.some(({ source, status }) => source === 'adsb.lol' && status === 429));
    assert.equal(body.upstreamFailures.at(-1).source, 'opensky');
});

test('Worker reads env bindings, refreshes rejected tokens, and matches Express transport', async (t) => {
    const realFetch = globalThis.fetch;
    const { createApp } = require('../server');
    const { readConfig, CACHE_POLICY } = require('../lib/config');
    const { default: worker } = await import('../worker.js');
    let authCalls = 0;
    let stateCalls = 0;
    const upstream = async (url, init) => {
        if (url.endsWith('/oauth')) {
            assert.equal(init.body.get('client_id'), 'worker-client');
            assert.equal(init.body.get('client_secret'), 'worker-secret');
            return Response.json({ access_token: `test-${++authCalls}`, expires_in: 1800 });
        }
        assert.match(url, /^https:\/\/states.example\/states\/all\?/);
        stateCalls++;
        if (stateCalls === 1) return new Response(null, { status: 401 });
        assert.equal(init.headers.Authorization, `Bearer test-${stateCalls === 2 ? 2 : 3}`);
        return openSkySnapshot();
    };
    t.mock.method(globalThis, 'fetch', upstream);

    const env = {
        ADSB_PRIMARY: 'false',
        OPENSKY_CLIENT_ID: 'worker-client',
        OPENSKY_CLIENT_SECRET: 'worker-secret',
        OPENSKY_AUTH_URL: 'https://auth.example/oauth',
        OPENSKY_API_BASE: 'https://states.example',
    };
    const workerResponse = await worker.fetch(new Request(`http://worker.example${regressionPath}`), env);
    assert.equal(authCalls, 2);
    const workerCached = await worker.fetch(new Request(`http://worker.example${regressionPath}`), env);
    assert.equal(stateCalls, 2);
    assert.deepEqual(await workerCached.json(), await workerResponse.clone().json());

    const app = createApp(createFlightService({ ...readConfig(env), fetchImpl: upstream }));
    const server = await new Promise((resolve) => {
        const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    t.after(() => server.close());
    const nodeResponse = await realFetch(`http://127.0.0.1:${server.address().port}${regressionPath}`);
    assert.equal(nodeResponse.status, workerResponse.status);
    for (const header of ['access-control-allow-origin', 'cache-control', 'content-type']) {
        const expected = header === 'cache-control' ? CACHE_POLICY['/api/flights']
            : workerResponse.headers.get(header);
        assert.equal(nodeResponse.headers.get(header), expected);
    }
    const { timestamp: _workerTime, ...workerBody } = await workerResponse.json();
    const { timestamp: _nodeTime, ...nodeBody } = await nodeResponse.json();
    assert.deepEqual(workerBody.upstreamFailures, [
        { source: 'opensky', phase: 'states', status: 401, reason: 'http_error' },
    ]);
    assert.deepEqual(nodeBody, {
        ...workerBody, upstreamFailures: [], upstreamStatus: null, errorReason: null,
    });
});

test('Expired live snapshots are served stale after 429 and repeated requests honor cooldown', async (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    let adsbCalls = 0;
    const service = createFlightService({
        preferAdsbPrimary: true,
        bboxCacheTtlMs: 10,
        tileCacheTtlMs: 10,
        fetchImpl: async (url) => {
            if (!url.includes('adsb.lol') && !url.includes('adsb.fi')) return new Response(null, { status: 503 });
            adsbCalls++;
            if (adsbCalls > 1) return new Response(null, { status: 429, headers: { 'Retry-After': '600' } });
            return Response.json({ now: Date.now(), ac: [{ hex: 'aabbef', lat: 51, lon: 9,
                alt_baro: 34_000, gs: 440, seen_pos: 0.5 }] });
        },
    });
    const live = await service.getFlights(regressionBbox);
    assert.equal(live.body.flights.length, 1);
    t.mock.timers.tick(12_500);
    const stale = await service.getFlights(regressionBbox);
    assert.equal(stale.body._stale, true);
    assert.equal(stale.body.isSimulated, false);
    assert.equal(stale.body._meta.sourceTimestamp, live.body._meta.sourceTimestamp);
    assert.ok(stale.body.upstreamFailures.some(({ status }) => status === 429));
    assert.equal(service.isAdsbCoolingDown(), true);
    await service.getFlights(regressionBbox);
    t.mock.timers.tick(61_000);
    await service.getFlights(regressionBbox);
    assert.equal(adsbCalls, 3);
});

test('Worker AI analysis validates telemetry, bounds inference, falls back on empty thinking output, and handles quota or unavailable binding', async () => {
    const { AI_COMPLETION_TOKENS, FALLBACK_AI_MODEL } = require('../lib/config');
    const { default: worker } = await import('../worker.js');
    let allowed = true;
    let calls = 0;
    const env = {
        FLIGHT_AI_LIMITER: { limit: async ({ key }) => {
            assert.equal(key, '192.0.2.1');
            return { success: allowed };
        } },
        FLIGHT_AI_MODEL: '@cf/test/model',
        AI: { run: async (model, input) => {
            calls++;
            assert.equal(model, '@cf/test/model');
            assert.ok(input.max_completion_tokens <= AI_COMPLETION_TOKENS);
            assert.equal(input.chat_template_kwargs?.enable_thinking, false);
            assert.deepEqual(JSON.parse(input.messages[1].content), {
                heading_degrees: 90, ground_speed_mps: 200, vertical_rate_mps: 0,
            });
            return { choices: [{ message: { content: 'Aircraft is tracking east at a steady altitude.' } }] };
        } },
    };
    const request = (query) => new Request(`https://worker.example/api/flight-analysis?${query}`, {
        headers: { 'CF-Connecting-IP': '192.0.2.1' },
    });
    const good = request('heading_degrees=90&ground_speed_mps=200&vertical_rate_mps=0');
    assert.equal((await worker.fetch(request('heading_degrees=ignore'), env)).status, 400);
    const response = await worker.fetch(good, env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match((await response.json()).summary, /east/);

    // Verify automatic fallback when primary reasoning model returns empty content
    const fallbackModelsSeen = [];
    const fallbackEnv = {
        FLIGHT_AI_LIMITER: { limit: async () => ({ success: true }) },
        FLIGHT_AI_MODEL: '@cf/google/gemma-4-26b-a4b-it',
        AI: { run: async (model) => {
            fallbackModelsSeen.push(model);
            if (model !== FALLBACK_AI_MODEL) return { choices: [{ message: { content: '' } }] };
            return { response: 'Heading east at steady altitude; vertical movement is level.' };
        } },
    };
    const fbRes = await worker.fetch(good, fallbackEnv);
    assert.equal(fbRes.status, 200);
    const fbBody = await fbRes.json();
    assert.equal(fbBody.model, FALLBACK_AI_MODEL);
    assert.match(fbBody.summary, /east/);
    assert.deepEqual(fallbackModelsSeen, ['@cf/google/gemma-4-26b-a4b-it', FALLBACK_AI_MODEL]);

    allowed = false;
    assert.equal((await worker.fetch(good, env)).status, 429);
    assert.equal(calls, 1);
    assert.equal((await worker.fetch(good, {})).status, 503);
});

test('ADS-B failover uses adsb.fi v3 on 429, serves cross-isolate edge stale fallback, and fetches regional tiles sequentially', async () => {
    const { handleApiRequest } = require('../lib/httpApi');
    const nowSec = Math.floor(Date.now() / 1000);
    const edgeStore = new Map();
    const edgeCache = {
        match: async (req) => edgeStore.get(req.url)?.clone(),
        put: async (req, res) => { edgeStore.set(req.url, res.clone()); },
    };

    // 1. adsb.lol 429 fails over cleanly to adsb.fi v3 (/api/v3/lat/... with float seconds `now`)
    const seenUrls = [];
    const failoverService = createFlightService({
        ...require('../lib/config').readConfig({}, { worker: true }),
        edgeCache,
        tileCacheTtlMs: 20_000,
        fetchImpl: async (url) => {
            seenUrls.push(String(url));
            if (String(url).includes('adsb.lol')) return new Response(null, { status: 429 });
            assert.match(String(url), /\/api\/v3\/lat\//);
            return Response.json({
                now: nowSec + 0.25,
                ac: [{ hex: '4841a5', flight: 'TRA7L   ', lat: 51.0, lon: 9.0, alt_baro: 34_000, gs: 450, seen_pos: 0.4 }],
            });
        },
    });
    const failoverRes = await handleApiRequest(
        new Request(`https://worker.example${regressionPath}`),
        failoverService
    );
    assert.equal(failoverRes.status, 200);
    assert.equal(failoverRes.headers.get('cache-control'), 'public, max-age=5, s-maxage=8');
    const failoverBody = await failoverRes.json();
    assert.equal(failoverBody.source, 'adsb.fi');
    assert.equal(failoverBody.isSimulated, false);
    assert.equal(failoverBody.flights[0].icao24, '4841a5');
    assert.equal(failoverBody._meta.sourceTimestamp, nowSec);

    // 2. Second isolate shares warm edgeCache tile without calling upstream again
    let secondCalls = 0;
    const warmIsolateService = createFlightService({
        preferAdsbPrimary: true,
        edgeCache,
        tileCacheTtlMs: 20_000,
        fetchImpl: async () => { secondCalls++; return new Response(null, { status: 503 }); },
    });
    const warmRes = await warmIsolateService.getFlights(regressionBbox);
    assert.equal(warmRes.body.flights.length, 1);
    assert.equal(warmRes.body.source, 'adsb.fi');
    assert.equal(secondCalls, 0);

    // 3. Expired edge tile serves cross-isolate stale fallback (_stale: true) when upstreams fail
    const expiredIsolateService = createFlightService({
        preferAdsbPrimary: true,
        edgeCache,
        tileCacheTtlMs: -1, // Force cachedAt age > tileCacheTtlMs
        fetchImpl: async () => new Response(null, { status: 503 }),
    });
    const staleFallback = await expiredIsolateService.getFlights(regressionBbox);
    assert.equal(staleFallback.body.isSimulated, false);
    assert.equal(staleFallback.body._stale, true);
    assert.equal(staleFallback.body.flights.length, 1);

    // 4. Regional multi-tile query fetches tiles sequentially (no concurrent burst to adsb.lol)
    let activeFetches = 0;
    let maxConcurrent = 0;
    let adsbFiCount = 0;
    const sequentialService = createFlightService({
        preferAdsbPrimary: true,
        fetchImpl: async (url) => {
            activeFetches++;
            maxConcurrent = Math.max(maxConcurrent, activeFetches);
            await new Promise((r) => setTimeout(r, 10));
            activeFetches--;
            if (String(url).includes('adsb.fi')) {
                adsbFiCount++;
                return new Response(null, { status: 403 });
            }
            return Response.json({ now: nowSec * 1000, ac: [{ hex: '4bb0ec', lat: 48, lon: 4, alt_baro: 33000, gs: 440, seen_pos: 0.5 }] });
        },
    });
    const regional = await sequentialService.getFlights({ lat_min: '38', lon_min: '-8', lat_max: '60', lon_max: '28' });
    assert.equal(regional.body.isSimulated, false);
    assert.equal(maxConcurrent, 1);
    assert.equal(adsbFiCount, 0);

    // 5. OpenSky OAuth timeout cap preserves >=50% budget for states/all
    const timeouts = [];
    const budgetService = createFlightService({
        openSkyTimeoutMs: 10_000,
        openSkyOauthTimeoutMs: 4_500,
        getCredentials: () => ({ clientId: 'cid', clientSecret: 'csec' }),
        fetchImpl: async (url, init) => {
            assert.ok(init.signal);
            if (String(url).includes('token')) {
                return Response.json({ access_token: 'tok', expires_in: 1800 });
            }
            timeouts.push(String(url));
            return openSkySnapshot();
        },
    });
    const osRes = await budgetService.getFlights(regressionBbox);
    assert.equal(osRes.body.source, 'opensky');
    assert.equal(timeouts.length, 1);
});

test('Workers KV persists tiles across isolates with write throttling, passes optional adsbApiKey, and diagnostics never poisons cooldown', async () => {
    const kvMap = new Map();
    let kvWrites = 0;
    const kvStore = {
        get: async (key) => (kvMap.has(key) ? JSON.parse(kvMap.get(key)) : null),
        put: async (key, val) => { kvWrites++; kvMap.set(key, val); },
    };

    const nowSec = Math.floor(Date.now() / 1000);
    let capturedApiKey = null;
    const writerService = createFlightService({
        preferAdsbPrimary: true,
        kvStore,
        adsbApiKey: 'test-adsb-key',
        tileCacheTtlMs: 20_000,
        fetchImpl: async (_url, init) => {
            capturedApiKey = init?.headers?.['x-api-key'] || null;
            return Response.json({
                now: nowSec * 1000,
                ac: [{ hex: '4bb0ec', flight: 'THY1  ', lat: 51.0, lon: 9.0, alt_baro: 34_000, gs: 460, seen_pos: 0.5 }],
            });
        },
    });
    const first = await writerService.getFlights(regressionBbox);
    assert.equal(first.body.flights.length, 1);
    assert.equal(capturedApiKey, 'test-adsb-key');
    assert.equal(kvWrites, 1);

    // Cold isolate reads warm KV without calling upstream
    let upstreamHits = 0;
    const coldFreshService = createFlightService({
        preferAdsbPrimary: true,
        kvStore,
        tileCacheTtlMs: 20_000,
        fetchImpl: async () => { upstreamHits++; return new Response(null, { status: 429 }); },
    });
    const kvFresh = await coldFreshService.getFlights(regressionBbox);
    assert.equal(kvFresh.body.isSimulated, false);
    assert.equal(kvFresh.body._stale, false);
    assert.equal(kvFresh.body.flights[0].icao24, '4bb0ec');
    assert.equal(upstreamHits, 0);

    // Expired KV snapshot rescues cold isolate when all upstreams fail (serving _stale on failure)
    const coldStaleService = createFlightService({
        preferAdsbPrimary: true,
        kvStore,
        tileCacheTtlMs: -1,
        fetchImpl: async () => new Response(null, { status: 429 }),
    });
    const kvStale = await coldStaleService.getFlights(regressionBbox);
    assert.equal(kvStale.body.isSimulated, false);
    assert.equal(kvStale.body._stale, true);
    assert.equal(kvStale.body.flights.length, 1);

    // Diagnostics 429/403 must NOT poison adsbCooldownByProvider
    const diagService = createFlightService({
        preferAdsbPrimary: true,
        fetchImpl: async () => new Response(null, { status: 429 }),
    });
    const diag = await diagService.getDiagnostics();
    assert.equal(diag.status, 'degraded');
    assert.equal(diagService.isAdsbCoolingDown('adsb.lol'), false);

    // Covering macro sector (us-east covers NYC) warmed via cron rescues local NYC viewport from KV
    assert.equal(flightUtils.findCoveringMacroSector(40.2, 41.2, -74.5, -73.2)?.id, 'us-east');
    const nyKvMap = new Map();
    const nyKvStore = {
        get: async (key) => (nyKvMap.has(key) ? JSON.parse(nyKvMap.get(key)) : null),
        put: async (key, val) => { nyKvMap.set(key, val); },
    };
    const cronService = createFlightService({
        preferAdsbPrimary: true,
        kvStore: nyKvStore,
        fetchImpl: async () => Response.json({
            now: nowSec * 1000,
            ac: [{ hex: 'aabbef', flight: 'DAL42 ', lat: 40.7, lon: -73.9, alt_baro: 18_000, gs: 380, seen_pos: 0.4 }],
        }),
    });
    await cronService.warmMacroSector('us-east');
    const nyRescuedService = createFlightService({
        preferAdsbPrimary: true,
        kvStore: nyKvStore,
        tileCacheTtlMs: 20_000,
        fetchImpl: async () => new Response(null, { status: 429 }),
    });
    const nyRes = await nyRescuedService.getFlights({ lat_min: '40.2', lon_min: '-74.5', lat_max: '41.2', lon_max: '-73.2' });
    assert.equal(nyRes.body.isSimulated, false);
    assert.equal(nyRes.body.flights.length, 1);
    assert.equal(nyRes.body.flights[0].icao24, 'aabbef');
});

const europe = { lat_min: '38', lon_min: '-8', lat_max: '60', lon_max: '28' };
const samplePlane = { hex: 'abc123', lat: 50, lon: 4, alt_baro: 33000, gs: 400, seen_pos: 3 };

test('a dense first region cannot crowd out the second, even at the payload cap', async () => {
    const dense = Array.from({ length: flightUtils.MAX_RETURNED_FLIGHTS }, (_, i) => ({
        ...samplePlane, flight: 'DENSE', hex: (0x400000 + i).toString(16),
    }));
    let calls = 0;
    const service = createFlightService({
        preferAdsbPrimary: true,
        fetchImpl: async () => Response.json({ ac: ++calls === 1 ? dense : [{ ...samplePlane, lon: 21, lat: 44 }] }),
    });
    const [first, second] = await Promise.all([service.getFlights(europe), service.getFlights(europe)]);
    assert.equal(first.body.flights.length, flightUtils.MAX_RETURNED_FLIGHTS);
    assert.ok(second.body.flights.some(f => f.longitude === 21));
    assert.equal(first.body._meta.tilesSucceeded, flightUtils.MAX_ADSB_TILES);
    assert.equal(calls, flightUtils.MAX_ADSB_TILES);
});

test('one-hub and hub-free views fill the remaining geographic budget without duplicate keys', () => {
    for (const bounds of [[46, 54, 4, 16], [-15, 15, -150, -60]]) {
        const { tiles } = flightUtils.computeAdsbQueryTiles(...bounds);
        assert.equal(new Set(tiles.map(t => t.key)).size, flightUtils.MAX_ADSB_TILES);
        assert.ok(tiles.every(t => t.lat >= bounds[0] && t.lat <= bounds[1] && t.lon >= bounds[2] && t.lon <= bounds[3]));
    }
});

test('mixed tiles preserve individual sample ages and choose the newest duplicate', async () => {
    const now = Math.floor(Date.now() / 1000);
    const service = createFlightService({
        preferAdsbPrimary: true, adsbFiBase: '',
        kvStore: { get: async key => key.endsWith('eu-east') ? {
            aircraft: [{ ...samplePlane, lon: 21 }, { ...samplePlane, hex: 'adda12', lon: 22 }],
            cachedAt: (now - 45) * 1000, timestamp: now - 45, source: 'adsb.lol',
        } : null, put: async () => {} },
        fetchImpl: async url => url.includes('/lat/50.5000/')
            ? Response.json({ now, ac: [samplePlane] }) : new Response(null, { status: 503 }),
    });
    const { body } = await service.getFlights(europe);
    assert.equal(body._stale, true);
    assert.equal(body._meta.tilesSucceeded, 1);
    assert.equal(body.flights.length, 2);
    assert.equal(body.flights.find(f => f.icao24 === 'abc123').longitude, 4);
    assert.equal(body.flights.find(f => f.icao24 === 'adda12').time_position, now - 48);
});

test('persisted tiles outside stale grace do not return as current observations', async () => {
    const old = Date.now() - 600000;
    const service = createFlightService({
        preferAdsbPrimary: true, adsbFiBase: '',
        kvStore: { get: async () => ({ aircraft: [samplePlane], cachedAt: old, timestamp: Math.floor(old / 1000) }) },
        fetchImpl: async () => new Response(null, { status: 503 }),
    });
    const { body } = await service.getFlights(regressionBbox);
    assert.equal(body.isSimulated, false);
    assert.equal(body.source, 'unavailable');
    assert.deepEqual(body.flights, []);
});

test('a missing region is marked partial and retried without reloading the warm region', async () => {
    let calls = 0;
    const service = createFlightService({
        preferAdsbPrimary: true, adsbFiBase: '',
        fetchImpl: async () => {
            calls++;
            if (calls === 2) return new Response(null, { status: 503 });
            return Response.json({ ac: [samplePlane] });
        },
    });
    const partial = await service.getFlights(europe);
    assert.equal(partial.body._meta.partial, true);
    assert.equal(partial.body._stale, false);
    const recovered = await service.getFlights(europe);
    assert.equal(recovered.body._meta.partial, false);
    assert.equal(recovered.body._meta.tilesSucceeded, flightUtils.MAX_ADSB_TILES);
    assert.equal(calls, flightUtils.MAX_ADSB_TILES + 1);
});

test('dense live and persisted local tiles keep all eligible aircraft beyond the legacy cap', async () => {
    const ac = Array.from({ length: 1300 }, (_, i) => ({
        ...samplePlane, hex: (0x400000 + i).toString(16), lat: 51, lon: 9,
    }));
    const storage = new Map();
    let calls = 0;
    const options = {
        preferAdsbPrimary: true,
        kvStore: {
            get: async key => storage.has(key) ? JSON.parse(storage.get(key)) : null,
            put: async (key, value) => storage.set(key, value),
        },
        fetchImpl: async () => {
            calls++;
            return Response.json({ ac: [...ac, ac[0], { ...ac[1], hex: 'fffffe', alt_baro: 'ground' }] });
        },
    };
    for (let isolate = 0; isolate < 2; isolate++) {
        const { body } = await createFlightService(options).getFlights(regressionBbox);
        assert.equal(body.flights.length, ac.length);
        assert.equal(new Set(body.flights.map(f => f.icao24)).size, ac.length);
        assert.equal(body.isSimulated, false);
    }
    assert.equal(calls, 1);
});

test('regional coverage shares capacity between separate areas and honors lower deployment budgets', async () => {
    const { readConfig } = require('../lib/config');
    for (const env of [{}, { MAX_ADSB_TILES: '2', MAX_RETURNED_FLIGHTS: '901' }]) {
        const config = readConfig(env);
        let calls = 0;
        const service = createFlightService({
            ...config, preferAdsbPrimary: true,
            fetchImpl: async url => {
                const [, lat, lon] = url.match(/lat\/([\d.-]+)\/lon\/([\d.-]+)/);
                const start = 0x500000 + calls++ * 1000;
                const ac = Array.from({ length: 900 }, (_, i) => ({
                    ...samplePlane, lat: Number(lat), lon: Number(lon), hex: (start + i).toString(16),
                }));
                return Response.json({ ac });
            },
        });
        const { body } = await service.getFlights(europe);
        const counts = new Map();
        for (const f of body.flights) {
            const region = [f.latitude, f.longitude].join(':');
            counts.set(region, (counts.get(region) || 0) + 1);
        }
        assert.equal(calls, config.maxTiles);
        assert.equal(counts.size, calls);
        assert.equal(body.flights.length, config.maxFlights);
        assert.ok(Math.max(...counts.values()) - Math.min(...counts.values()) <= 1);
    }
    const invalid = readConfig({ MAX_ADSB_TILES: '-1', MAX_RETURNED_FLIGHTS: '9999999' });
    assert.equal(invalid.maxTiles, flightUtils.MAX_ADSB_TILES);
    assert.equal(invalid.maxFlights, flightUtils.MAX_RETURNED_FLIGHTS);
});

test('OpenSky uses the same deployment budget and keeps genuine traffic above 450', async () => {
    const { states: [sample] } = await openSkySnapshot().json();
    const states = Array.from({ length: 1200 }, (_, i) => [(0x400000 + i).toString(16), ...sample.slice(1)]);
    const service = createFlightService({
        preferAdsbPrimary: false, maxFlights: 1000,
        fetchImpl: async () => Response.json({ states, time: regressionTime }),
    });
    const { body } = await service.getFlights(regressionBbox);
    assert.equal(body.source, 'opensky');
    assert.equal(body.flights.length, 1000);
    assert.equal(body.isSimulated, false);
});

test('Worker paces fallback requests across separate viewports during primary throttling', async () => {
    const { readConfig, ADSB_FI_INTERVAL_MS } = require('../lib/config');
    const starts = [];
    let primaryCalls = 0;
    const service = createFlightService({
        ...readConfig({ MAX_ADSB_TILES: '1' }, { worker: true }),
        fetchImpl: async (url) => {
            if (url.includes('adsb.lol')) {
                primaryCalls++;
                return new Response(null, { status: 429 });
            }
            assert.equal(new URL(url).hostname, 'opendata.adsb.fi');
            starts.push(Date.now());
            return Response.json({ now: Date.now() / 1000, ac: [] });
        },
    });
    await service.getFlights(regressionBbox);
    await service.getFlights({ lat_min: 10, lat_max: 11, lon_min: 70, lon_max: 71 });
    assert.equal(primaryCalls, 1);
    assert.equal(starts.length, 2);
    assert.ok(starts[1] - starts[0] >= ADSB_FI_INTERVAL_MS - 2);
});

test('independent Workers share burst, refill, byte budget and provider cooldown', async () => {
    const { DatabaseSync } = require('node:sqlite');
    const { createFeedBudget } = require('../lib/feedBudget');
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(require('node:fs').readFileSync(require.resolve('../migrations/0001_feed_budget.sql'), 'utf8'));
    const db = { prepare(sql) {
        const stmt = sqlite.prepare(sql);
        return { bind(...values) {
            const params = Object.fromEntries(values.map((v, i) => ['?' + (i + 1), v]));
            return { first: () => stmt.get(params), run: () => stmt.run(params) };
        } };
    } };
    const clients = Array.from({ length: 10 }, () => createFeedBudget(db));
    assert.equal(await clients[0].reserve(0, false), true);
    assert.equal(await clients[1].reserve(0, false), true);
    assert.equal(await clients[2].reserve(0, false), false);
    assert.equal(clients[2].retryAt(), 0);
    const results = await Promise.all(clients.map(c => c.reserve(0)));
    assert.equal(results.filter(Boolean).length, 2);
    assert.ok(clients[3].retryAt() > 90_000);
    assert.equal(await clients[0].reserve(100_000), true);
    await clients[0].record(0, 600_000, 100_000);
    assert.equal(await clients[1].reserve(699_999), false);
    assert.equal(await clients[2].reserve(700_000), true);
    await clients[2].record(900_000_000, 0, 700_000);
    assert.equal(await clients[3].reserve(800_000), false);
    assert.equal(await clients[3].reserve(86_400_000), true);
    sqlite.close();
});

test('key is scoped to official API, metered on lookup and never spent on diagnostics', async () => {
    const calls = [];
    const records = [];
    const service = createFlightService({
        adsbApiKey: 'fixture',
        feedBudget: { reserve: async () => true, record: (...args) => records.push(args) },
        fetchImpl: async (url, init) => {
            calls.push([url, init]);
            return Response.json({ ac: [] });
        },
    });
    await service.getDiagnostics();
    assert.equal(calls.length, 0);
    await service.searchFlights('THY');
    await service.getFlightInfo('aabbcc');
    const official = calls.filter(([url]) => url.startsWith('https://api.adsb.lol/'));
    assert.ok(official.length >= 2);
    assert.equal(records.length, official.length);
    for (const [url, init] of calls) {
        const trusted = new URL(url).hostname === 'api.adsb.lol';
        assert.equal(init.headers['x-api-key'], trusted ? 'fixture' : undefined);
        if (trusted) assert.equal(init.redirect, 'manual');
    }
});
