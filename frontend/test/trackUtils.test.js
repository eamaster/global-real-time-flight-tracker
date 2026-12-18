import test from 'node:test';
import assert from 'node:assert/strict';

import {
    escapeHtml,
    normalizeIcao24,
    normalizeAngle,
    shortestAngleDelta,
    trackToSymbolRotation,
    computeBearing,
    extrapolatePosition,
    formatVerticalRate,
    getCompassDirection,
    quantizeBounds,
    ensureImmediateWakeTrail,
    buildTrailGeoJson,
} from '../src/utils/trackUtils.js';
import { buildFlightPopupHtml } from '../src/utils/popupBuilder.js';
import {
    fetchJson,
    fetchApiWithFailover,
    isTimeoutError,
    isCallerAbortError,
} from '../src/utils/apiClient.js';

test('formatVerticalRate eliminates "0 m/s Descending" bug on near-zero cruise noise', () => {
    // -0.16 m/s (-32 fpm) previously rounded to "0 m/s" while reporting "Descending"
    const nearZeroNegative = formatVerticalRate({ vertical_rate: -0.16256 });
    assert.equal(nearZeroNegative.status, 'Level');
    assert.equal(nearZeroNegative.trend, 'level');

    // Exact 0 m/s previously printed "N/A" due to falsy check
    const exactZero = formatVerticalRate({ vertical_rate: 0 });
    assert.equal(exactZero.status, 'Level');
    assert.equal(exactZero.trend, 'level');

    // Genuine climb and descent
    const climb = formatVerticalRate({ vertical_rate: 7.5 });
    assert.equal(climb.status, 'Climbing');
    assert.equal(climb.trend, 'up');

    const descent = formatVerticalRate({ vertical_rate: -6.2 });
    assert.equal(descent.status, 'Descending');
    assert.equal(descent.trend, 'down');
});

test('direction, compass, and symbol rotation math handle wraparound & negative angles accurately', () => {
    assert.equal(normalizeAngle(-10), 350);
    assert.equal(normalizeAngle(370), 10);
    assert.equal(getCompassDirection(0), 'N');
    assert.equal(getCompassDirection(13), 'NNE');
    assert.equal(getCompassDirection(-5), 'N');
    assert.equal(getCompassDirection(270), 'W');

    // U+2708 points East (90°), so North (0°) rotates -90°, East (90°) rotates 0°
    assert.equal(trackToSymbolRotation(0), -90);
    assert.equal(trackToSymbolRotation(90), 0);
    assert.equal(trackToSymbolRotation(180), 90);
    assert.equal(shortestAngleDelta(350, 10), 20);
    assert.equal(shortestAngleDelta(10, 350), -20);
});

test('spherical dead-reckoning extrapolates position along true course and wraps antimeridian', () => {
    // Due North at 250 m/s for 10 seconds (~2.5 km north, longitude unchanged)
    const north = extrapolatePosition(50.0, 10.0, 250, 0, 10, 0);
    assert.ok(north.latitude > 50.02 && north.latitude < 50.03);
    assert.ok(Math.abs(north.longitude - 10.0) < 0.0001);

    // Crossing 180° Eastbound wraps cleanly to negative longitude around -179.9x
    const dateline = extrapolatePosition(0.0, 179.99, 250, 90, 15, 0);
    assert.ok(dateline.longitude < 0 && dateline.longitude > -180);

    // Forward azimuth bearing Eastbound is ~90°
    const brg = computeBearing(50.0, 10.0, 50.0, 10.2);
    assert.ok(brg !== null && Math.abs(brg - 90) < 1);
});

test('escapeHtml and buildFlightPopupHtml sanitize untrusted strings against XSS', () => {
    assert.equal(escapeHtml('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
    assert.equal(normalizeIcao24('invalid'), null);
    assert.equal(normalizeIcao24('4bb0ec'), '4bb0ec');

    const html = buildFlightPopupHtml({
        icao24: '4bb0ec',
        callsign: '<script>xss()</script>',
        origin_country: 'Turkey',
        altitude_ft: 35000,
        speed_kts: 470,
        true_track: 275,
        vertical_rate: 0,
        position_source: 0,
    });
    assert.ok(!html.includes('<script>'));
    assert.ok(html.includes('&lt;script&gt;'));
    assert.ok(html.includes('Level'));

    const q = quantizeBounds({ lat_min: 48.12, lon_min: 8.34, lat_max: 51.78, lon_max: 12.11 });
    assert.deepEqual(q, { lat_min: 48, lon_min: 8, lat_max: 52, lon_max: 12.5 });
});

test('ensureImmediateWakeTrail & buildTrailGeoJson render immediate wake and split antimeridian crossings', () => {
    const seeded = ensureImmediateWakeTrail(
        [[10.0, 50.0]],
        { longitude: 10.0, latitude: 50.0, velocity: 240, true_track: 90 }
    );
    assert.equal(seeded.length, 2);
    assert.ok(seeded[0][0] < 10.0 && Math.abs(seeded[0][1] - 50.0) < 0.01);

    const normalGeo = buildTrailGeoJson(seeded);
    assert.equal(normalGeo.features.length, 1);
    assert.equal(normalGeo.features[0].geometry.type, 'LineString');

    const datelineGeo = buildTrailGeoJson([[179.6, 35.0], [179.9, 35.1], [-179.8, 35.2], [-179.4, 35.3]]);
    assert.equal(datelineGeo.features.length, 1);
    assert.equal(datelineGeo.features[0].geometry.type, 'MultiLineString');
    assert.equal(datelineGeo.features[0].geometry.coordinates.length, 2);
});

test('apiClient isolates per-attempt timeouts from caller AbortController and fails over cleanly', async () => {
    const callerController = new AbortController();
    let failedOverTo = null;

    const mockFetch = async (url, init) => {
        if (!String(url).startsWith('https://edge.example')) {
            // Simulate local proxy hanging until per-attempt timeout aborts it
            return new Promise((_resolve, reject) => {
                init.signal.addEventListener('abort', () => reject(init.signal.reason || new Error('timeout')), { once: true });
            });
        }
        return {
            ok: true,
            status: 200,
            json: async () => ({ flights: [{ icao24: '4bb0ec' }] }),
        };
    };

    const data = await fetchApiWithFailover('/api/flights?lat_min=50', {
        baseUrl: '',
        fallbackBaseUrl: 'https://edge.example',
        timeoutMs: 40,
        signal: callerController.signal,
        onFailover: (cloudUrl) => { failedOverTo = cloudUrl; },
        fetchImpl: mockFetch,
    });

    // Caller signal must remain un-aborted so polling loop continues uninterrupted!
    assert.equal(callerController.signal.aborted, false);
    assert.equal(failedOverTo, 'https://edge.example');
    assert.equal(data.flights.length, 1);

    // Verify stalled body stream timeout is classified as timeout, not caller abort
    await assert.rejects(
        () => fetchJson('https://edge.example/slow-body', {
            timeoutMs: 40,
            signal: callerController.signal,
            fetchImpl: async (_u, init) => ({
                ok: true,
                status: 200,
                json: () => new Promise((_res, rej) => {
                    init.signal.addEventListener('abort', () => rej(init.signal.reason), { once: true });
                }),
            }),
        }),
        (err) => isTimeoutError(err) && !isCallerAbortError(err, callerController.signal)
    );
    assert.equal(callerController.signal.aborted, false);
});


test('flight snapshots validate telemetry and reject simulated traffic', async () => {
    const { readFlightSnapshot, recentFlights, resolveFlightTrack, trackPathToCoordinates } = await import('../src/utils/trackUtils.js');
    const bounds = { lat_min: 49, lon_min: 8, lat_max: 52, lon_max: 10 };
    const aircraft = { icao24: 'ABC123', callsign: 'EX123', latitude: 51, longitude: 9, true_track: 275, altitude_ft: 32_808 };
    const data = {
        flights: [aircraft, { ...aircraft, latitude: null }, { ...aircraft, longitude: 181 }],
        isSimulated: false, _meta: { sourceTimestamp: 10 },
    };
    const live = readFlightSnapshot(data, bounds);
    assert.deepEqual(live.flights, [{ ...aircraft, icao24: 'abc123' }]);
    assert.equal(live.sourceTimestampSec, 10);
    assert.equal(resolveFlightTrack(live.flights[0]), 275);
    assert.deepEqual(trackPathToCoordinates([[10, aircraft.latitude, aircraft.longitude]]), [[9, 51]]);
    assert.equal(readFlightSnapshot({ ...data, source: 'adsb.fi' }, bounds).isSimulated, false);
    const cached = readFlightSnapshot({ ...data, _stale: true }, bounds);
    assert.equal(cached.feedLabel, 'Cached');
    assert.equal(cached.isStale, true);
    assert.equal(live.feedLabel, null);
    const partial = { ...data, _meta: { tilesQueried: 2, tilesSucceeded: 1 } };
    assert.equal(readFlightSnapshot(partial, bounds).feedLabel, 'Partial');
    assert.equal(readFlightSnapshot({ ...partial, _stale: true }, bounds).feedLabel, 'Live + cached');
    for (const outage of [{ isSimulated: true }, { source: 'simulation' }, { source: 'unavailable' }]) {
        const snapshot = readFlightSnapshot({ ...data, ...outage }, bounds);
        assert.equal(snapshot.unavailable, true);
        assert.deepEqual(snapshot.flights, []);
        assert.equal(snapshot.sourceTimestampSec, null);
    }
    assert.deepEqual(recentFlights(live, bounds, 11), live.flights);
    assert.deepEqual(recentFlights(live, bounds, 400), []);
    assert.deepEqual(recentFlights(live, { ...bounds, lat_max: 50 }, 11), []);
    assert.equal(readFlightSnapshot({ flights: [], _fallback: true }, bounds).isSimulated, true);
    assert.throws(() => readFlightSnapshot({}, bounds), /Invalid flight response/);
});

test('offline storage keeps the last live snapshot when stale data, simulation, or empty view follows', async (t) => {
    const { loadOfflineSnapshot, saveOfflineSnapshot } = await import('../src/utils/offlineSnapshot.js');
    const storage = new Map();
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true, value: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    });
    t.after(() => previous ? Object.defineProperty(globalThis, 'localStorage', previous) : delete globalThis.localStorage);
    assert.equal(loadOfflineSnapshot(), null);
    const live = { flights: [{ icao24: 'aabbcc' }], sourceTimestampSec: 123 };
    saveOfflineSnapshot({ ...live, flights: [{ ...live.flights[0], sensors: [1, 2], registration: 'TEST' }] });
    saveOfflineSnapshot({ ...live, sourceTimestampSec: 124, isStale: true });
    saveOfflineSnapshot({ ...live, sourceTimestampSec: 125, isSimulated: true });
    saveOfflineSnapshot({ ...live, sourceTimestampSec: 126, flights: [] });
    assert.deepEqual(loadOfflineSnapshot(), live);
});

test('replayed samples use actual elapsed time and stop at the projection limit', async () => {
    const { positionAgeSeconds } = await import('../src/utils/trackUtils.js');
    const { MAX_EXTRAPOLATION_SECONDS } = await import('../src/config/appConfig.js');
    assert.equal(positionAgeSeconds({ time_position: 95 }, 99, 100000), 5);
    assert.equal(positionAgeSeconds({}, 99, 100000), 1);
    assert.equal(positionAgeSeconds({ time_position: 110 }, 99, 100000), 0);
    assert.equal(positionAgeSeconds({ time_position: 95 }, 99, 900000), MAX_EXTRAPOLATION_SECONDS);
});

test('viewport history survives a return pan, filters by observation age and evicts old views', async () => {
    const { createViewportHistory } = await import('../src/utils/trackUtils.js');
    const history = createViewportHistory(2);
    const bounds = { lat_min: 49, lat_max: 52, lon_min: 8, lon_max: 10 };
    const flight = { icao24: 'abc123', latitude: 51, longitude: 9, time_position: 900 };
    const first = { sourceTimestampSec: 1000, flights: [flight] };
    history.remember('A', first);
    history.remember('B', { ...first, flights: [{ ...flight, longitude: 55 }] });
    history.remember('A', { flights: [], unavailable: true });
    assert.equal(history.lookup(bounds, 1100).flights[0].icao24, flight.icao24);
    assert.equal(history.lookup(bounds, 1250), null);
    history.remember('C', { ...first, flights: [{ ...flight, longitude: 20 }] });
    assert.equal(history.lookup(bounds, 1100), null);
});
