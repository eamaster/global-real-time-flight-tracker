import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { buildFlightPopupHtml } from '../src/utils/popupBuilder.js';

test('selection keeps optional movement analysis inside the telemetry panel with one independent close control', async () => {
    const server = await createServer({ server: { middlewareMode: true, hmr: false }, optimizeDeps: { noDiscovery: true } });
    try {
        const { default: FlightDetails } = await server.ssrLoadModule('/src/components/FlightDetails.jsx');
        const { default: FlightAnalysis } = await server.ssrLoadModule('/src/components/FlightAnalysis.jsx');
        const flight = { icao24: 'abc123', callsign: 'TEST<1>', latitude: 51, longitude: 4,
            time_position: Math.floor(Date.now() / 1000), velocity: 210, true_track: 120 };
        const render = child => renderToStaticMarkup(createElement(FlightDetails, {
            label: flight.callsign, telemetry: buildFlightPopupHtml(flight),
        }, child));
        const panel = render(createElement(FlightAnalysis, { flight }));
        assert.match(panel, /Close flight details[\s\S]*flight-details-body[\s\S]*flight-popup[\s\S]*Movement analysis[\s\S]*Explain with AI[\s\S]*<\/aside>/);
        assert.equal(panel.match(/Close flight details/g).length, 1);
        assert.ok(panel.includes('TEST&lt;1&gt;'));
        assert.doesNotMatch(panel, /TEST<1>/);
        assert.doesNotMatch(render(null), /Movement analysis/);
    } finally {
        await server.close();
    }
});
