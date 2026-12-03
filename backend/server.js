const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const express = require('express');
const { readConfig } = require('./lib/config');
const { handleApiRequest } = require('./lib/httpApi');
const { createFlightService } = require('./lib/flightService');

const config = readConfig(process.env);
const flightService = createFlightService(config);

function createApp(service = flightService) {
    const app = express();
    app.disable('x-powered-by');
    app.use(async (req, res, next) => {
        try {
            const url = new URL('http://localhost');
            const queryAt = req.originalUrl.indexOf('?');
            url.pathname = req.path;
            if (queryAt !== -1) url.search = req.originalUrl.slice(queryAt);
            const response = await handleApiRequest(new Request(url, { method: req.method }), service);
            res.status(response.status).set(Object.fromEntries(response.headers));
            res.send(await response.text());
        } catch (error) {
            next(error);
        }
    });
    return app;
}

const app = createApp();
if (require.main === module) {
    app.listen(config.port, () => console.log(`[Server] Flight Tracker backend on port ${config.port}`));
}

module.exports = { app, createApp, flightService };
