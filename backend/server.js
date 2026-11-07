const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const express = require('express');
const cors = require('cors');
const { createFlightService } = require('./lib/flightService');

const app = express();
const PORT = parseInt(process.env.PORT, 10) || 3001;

app.use(cors());
app.use(express.json());

const flightService = createFlightService({
    getCredentials: () => ({
        clientId: process.env.OPENSKY_CLIENT_ID || null,
        clientSecret: process.env.OPENSKY_CLIENT_SECRET || null,
    }),
    openSkyTimeoutMs: 4_500,
    adsbTimeoutMs: 6_500,
    detailTimeoutMs: 4_500,
    preferAdsbPrimary: false,
});

// Health & API discovery
app.get('/', (_req, res) => {
    const authConfigured = !!(process.env.OPENSKY_CLIENT_ID && process.env.OPENSKY_CLIENT_SECRET);
    res.json({
        status: 'ok',
        service: 'Global Real-Time Flight Tracker API',
        authConfigured,
        openSkyCircuitOpen: flightService.isOpenSkyCircuitOpen(),
        endpoints: {
            'GET /api/flights?lat_min&lon_min&lat_max&lon_max': 'Real-time flights for any viewport zoom',
            'GET /api/search?q=<callsign|icao24|reg>': 'Global live flight search',
            'GET /api/flight-track?icao24=<hex>': 'Aircraft trajectory waypoints',
            'GET /api/flight-info?icao24=<hex>': 'Departure/arrival route & aircraft metadata',
            'GET /api/diagnostics': 'Upstream provider health check',
        },
    });
});

app.get('/api/diagnostics', async (_req, res) => {
    const results = await flightService.getDiagnostics();
    res.json(results);
});

app.get('/api/flights', async (req, res) => {
    const { status, body } = await flightService.getFlights(req.query);
    if (status === 200) {
        res.set('Cache-Control', 'public, max-age=8, stale-while-revalidate=12');
    }
    return res.status(status).json(body);
});

app.get('/api/search', async (req, res) => {
    const q = req.query.q || req.query.query || '';
    const { status, body } = await flightService.searchFlights(q);
    if (status === 200) {
        res.set('Cache-Control', 'public, max-age=10');
    }
    return res.status(status).json(body);
});

app.get('/api/flight-track', async (req, res) => {
    const { status, body } = await flightService.getFlightTrack(req.query.icao24);
    if (status === 200) {
        res.set('Cache-Control', 'public, max-age=120');
    }
    return res.status(status).json(body);
});

app.get('/api/flight-info', async (req, res) => {
    const { status, body } = await flightService.getFlightInfo(req.query.icao24);
    if (status === 200) {
        res.set('Cache-Control', 'public, max-age=600');
    }
    return res.status(status).json(body);
});

app.use((_req, res) => {
    res.status(404).json({ message: 'Not Found' });
});

if (require.main === module) {
    app.listen(PORT, async () => {
        console.log(`[Server] Flight Tracker backend running on http://localhost:${PORT}`);
        await flightService.getOpenSkyToken();
    });
}

module.exports = { app, flightService };
