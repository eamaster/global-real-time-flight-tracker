#!/usr/bin/env node

/**
 * Live smoke test for the Flight Tracker API (Cloudflare Worker or local server).
 * Usage:
 *   API_BASE=http://localhost:3001 node test-api.js
 *   node test-api.js  # defaults to production Cloudflare Worker
 */

async function runSmokeTests(baseOverride) {
    const apiBase = (baseOverride || process.env.API_BASE || 'https://global-flight-tracker-api.smah0085.workers.dev').replace(/\/+$/, '');

    const cases = [
        { name: 'Health check', path: '/', expectStatus: 200 },
        { name: 'Local area (New York)', path: '/api/flights?lat_min=40.2&lon_min=-74.5&lat_max=41.2&lon_max=-73.2', expectStatus: 200 },
        { name: 'Regional Europe (Zoom 5)', path: '/api/flights?lat_min=38&lon_min=-8&lat_max=60&lon_max=28', expectStatus: 200 },
        { name: 'Wide Zoom-Out Europe/Atlantic (Zoom 3)', path: '/api/flights?lat_min=20&lon_min=-45&lat_max=68&lon_max=65', expectStatus: 200 },
        { name: 'Global overview (Zoom 1.5)', path: '/api/flights?lat_min=-60&lon_min=-180&lat_max=75&lon_max=180', expectStatus: 200 },
        { name: 'Global flight search', path: '/api/search?q=THY', expectStatus: 200 },
        { name: 'Invalid coordinates (400)', path: '/api/flights?lat_min=abc&lon_min=0&lat_max=10&lon_max=10', expectStatus: 400 },
    ];

    console.log(`Testing API Base: ${apiBase}\n`);
    let failures = 0;
    let sampleHex = null;

    for (const tc of cases) {
        const start = Date.now();
        try {
            const res = await fetch(`${apiBase}${tc.path}`);
            const ms = Date.now() - start;
            const json = await res.json().catch(() => ({}));
            const ok = res.status === tc.expectStatus;
            if (!ok) failures++;
            if (!sampleHex && Array.isArray(json.flights) && json.flights[0]?.icao24) {
                sampleHex = json.flights[0].icao24;
            }
            const summary = Array.isArray(json.flights) ? `flights=${json.flights.length}` : (json.status || json.message || '');
            console.log(`${ok ? 'PASS' : 'FAIL'} [${res.status}] ${tc.name} (${ms}ms) ${summary}`);
        } catch (err) {
            failures++;
            console.error(`FAIL [ERR] ${tc.name}: ${err.message}`);
        }
    }

    if (sampleHex) {
        const start = Date.now();
        try {
            const res = await fetch(`${apiBase}/api/flight-track?icao24=${encodeURIComponent(sampleHex)}`);
            const ms = Date.now() - start;
            const json = await res.json().catch(() => ({}));
            const waypoints = Array.isArray(json.path) ? json.path.length : 0;
            const ok = res.status === 200 && Array.isArray(json.path);
            if (!ok) failures++;
            console.log(`${ok ? 'PASS' : 'FAIL'} [${res.status}] Live flight trail (${sampleHex}) (${ms}ms) waypoints=${waypoints}`);
        } catch (err) {
            failures++;
            console.error(`FAIL [ERR] Live flight trail: ${err.message}`);
        }
    }

    if (failures > 0) {
        process.exitCode = 1;
    }
    return failures;
}

if (require.main === module) {
    runSmokeTests();
}

module.exports = { runSmokeTests };
