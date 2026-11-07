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

test('flightUtils.computeAdsbQueryTiles uses 1 wide-radius query for regional views and <=2 macro tiles globally', () => {
    const localPlan = flightUtils.computeAdsbQueryTiles(50, 52, 8, 11);
    assert.equal(localPlan.mode, 'local');
    assert.equal(localPlan.tiles.length, 1);
    assert.ok(localPlan.tiles[0].radiusNm <= flightUtils.ADSB_LOL_MAX_RADIUS_NM);

    // Continental Europe fits in 1 wide-radius query instead of 8 burst tiles (prevents HTTP 429)
    const regionalPlan = flightUtils.computeAdsbQueryTiles(38, 60, -8, 28);
    assert.equal(regionalPlan.mode, 'regional');
    assert.equal(regionalPlan.tiles.length, 1);
    assert.ok(regionalPlan.tiles[0].radiusNm > flightUtils.ADSB_LOL_MAX_RADIUS_NM);
    assert.ok(regionalPlan.tiles[0].radiusNm <= flightUtils.ADSB_LOL_MAX_DIST_NM);

    const worldPlan = flightUtils.computeAdsbQueryTiles(-60, 75, -180, 180);
    assert.equal(worldPlan.mode, 'overview');
    assert.ok(worldPlan.tiles.length >= 1 && worldPlan.tiles.length <= flightUtils.MAX_ADSB_TILES);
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
    assert.equal(first.body._source, 'adsb_lol');
    assert.equal(first.body.flights.length, 1);
    assert.equal(first.body.flights[0].origin_country, 'United States');
    assert.equal(service.isOpenSkyCircuitOpen(), true);
    assert.equal(adsbCalls, 1);
    assert.equal(openSkyCalls, 1);

    // Second request hits cache without additional upstream subrequests
    const second = await service.getFlights({ lat_min: '50', lon_min: '8', lat_max: '52', lon_max: '11' });
    assert.equal(second.status, 200);
    assert.equal(second.cacheHit, true);
    assert.equal(adsbCalls, 1);
    assert.equal(openSkyCalls, 1);

    // Global search finds flight by callsign
    const searchRes = await service.searchFlights('ncr8879');
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.body.flights.length, 1);
    assert.equal(searchRes.body.flights[0].icao24, 'aabbef');
});

test('flightService aborts stalled JSON body streams within timeout budget and serves stale cache on 429', async () => {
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
        preferAdsbPrimary: true,
    });

    const started = Date.now();
    const res = await service.getFlights({ lat_min: '50', lon_min: '8', lat_max: '52', lon_max: '11' });
    const elapsed = Date.now() - started;

    assert.equal(res.status, 200);
    assert.equal(res.body._fallback, true);
    assert.ok(elapsed < 2_500, `Expected stalled body stream to abort quickly, took ${elapsed}ms`);
});

