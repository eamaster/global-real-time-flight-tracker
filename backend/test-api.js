#!/usr/bin/env node
const assert = require('node:assert/strict');
const { readConfig, VALID_FLIGHT_SOURCES } = require('./lib/config');

const origin = 'https://flight-tracker-smoke.example';
const smokeCases = [
    ['Health', '/', 200],
    ['Diagnostics', '/api/diagnostics', 200],
    ['Local New York', '/api/flights?lat_min=40.2&lon_min=-74.5&lat_max=41.2&lon_max=-73.2', 200],
    ['Regional Europe', '/api/flights?lat_min=38&lon_min=-8&lat_max=60&lon_max=28', 200],
    ['Wide Europe (Default)', '/api/flights?lat_min=35&lon_min=-15&lat_max=58&lon_max=38', 200],
    ['Wide Europe/Atlantic', '/api/flights?lat_min=20&lon_min=-45&lat_max=68&lon_max=65', 200],
    ['Global overview', '/api/flights?lat_min=-60&lon_min=-180&lat_max=75&lon_max=180', 200],
    ['Search', '/api/search?q=THY', 200],
    ['Invalid coordinates', '/api/flights?lat_min=abc&lon_min=0&lat_max=10&lon_max=10', 400],
    ['Missing coordinates', '/api/flights', 400],
    ['CORS preflight', '/api/flights', 204, 'OPTIONS'],
];

async function runSmokeTests(baseOverride, { requireLive = process.env.REQUIRE_LIVE === '1' } = {}) {
    const apiBase = baseOverride || readConfig(process.env).apiBase;
    let failures = 0;
    let sampleHex;
    for (const [name, path, status, method = 'GET'] of smokeCases) {
        const start = Date.now();
        try {
            const response = await fetch(new URL(path, apiBase), {
                method, headers: { Origin: origin }, signal: AbortSignal.timeout(25_000),
            });
            assert.equal(response.status, status);
            assert.equal(response.headers.get('access-control-allow-origin'), '*');
            if (method === 'OPTIONS') {
                assert.match(response.headers.get('access-control-allow-methods'), /GET/);
            }
            const body = status === 204 ? null : await response.json();
            if (status === 200 && path.startsWith('/api/flights?')) {
                assert.ok(Array.isArray(body.flights));
                assert.ok(VALID_FLIGHT_SOURCES.includes(body.source));
                assert.equal(body.isSimulated, body._fallback);
                assert.equal(body.isSimulated, false);
                const unavailable = body.source === 'unavailable';
                assert.ok(Number.isFinite(body.timestamp));
                if (unavailable) {
                    assert.equal(body._meta.sourceTimestamp, null);
                    assert.equal(body.flights.length, 0);
                } else assert.ok(Number.isFinite(body._meta.sourceTimestamp));
                assert.ok(Array.isArray(body.upstreamFailures));
                assert.ok(body.upstreamStatus === null || Number.isInteger(body.upstreamStatus));
                assert.ok(body.errorReason === null || typeof body.errorReason === 'string');
                if (unavailable || body._stale) {
                    assert.equal(response.headers.get('cache-control'), 'no-store');
                }
                if (requireLive) assert.ok(!body.isSimulated && !body._stale && body.flights.length,
                    `Expected current live aircraft, received ${body.source} (${JSON.stringify(body.upstreamFailures)})`);
                for (const flight of body.flights) {
                    assert.match(flight.icao24, /^[0-9a-f]{6}$/);
                    assert.ok(Number.isFinite(flight.longitude) && Math.abs(flight.longitude) <= 180);
                    assert.ok(Number.isFinite(flight.latitude) && Math.abs(flight.latitude) <= 90);
                }
                if (!body.isSimulated) sampleHex ||= body.flights[0]?.icao24;
            }
            console.log(`PASS [${status}] ${name} (${Date.now() - start}ms)`,
                body?.source ?? '', body?.flights?.length ?? '');
        } catch (error) {
            failures++;
            console.error(`FAIL ${name}: ${error.message}`);
        }
    }

    if (sampleHex) {
        try {
            const response = await fetch(new URL(`/api/flight-track?icao24=${sampleHex}`, apiBase), {
                headers: { Origin: origin }, signal: AbortSignal.timeout(25_000),
            });
            assert.equal(response.status, 200);
            assert.equal(response.headers.get('access-control-allow-origin'), '*');
            const track = await response.json();
            assert.ok(Array.isArray(track.path));
            console.log(`PASS [200] Flight track (${track.path.length} waypoints)`);
        } catch (error) {
            failures++;
            console.error(`FAIL Flight track: ${error.message}`);
        }
    }
    return failures;
}

if (require.main === module) {
    runSmokeTests().then((failures) => { process.exitCode = failures > 0 ? 1 : 0; });
}

module.exports = { runSmokeTests };
