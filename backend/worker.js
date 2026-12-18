import budgetModule from './lib/feedBudget.js';
import configModule from './lib/config.js';
import flightServiceModule from './lib/flightService.js';
import analysisModule from './lib/flightAnalysis.js';
import httpApiModule from './lib/httpApi.js';

const services = new WeakMap();

function getConfigured(env) {
    let configured = services.get(env);
    if (!configured) {
        const cache = globalThis.caches?.default ?? null;
        configured = {
            service: flightServiceModule.createFlightService({
                ...configModule.readConfig(env, { worker: true }),
                edgeCache: cache,
                feedBudget: budgetModule.createFeedBudget(env.FEED_BUDGET),
                kvStore: env.FLIGHT_CACHE ?? null,
            }),
            analyze: analysisModule.createFlightAnalysis(env),
        };
        services.set(env, configured);
    }
    return configured;
}

export default {
    fetch(request, env, ctx) {
        const configured = getConfigured(env);
        return httpApiModule.handleApiRequest(request, configured.service, {
            cache: globalThis.caches?.default,
            ctx,
            analyze: configured.analyze,
        });
    },
    scheduled(_controller, env, ctx) {
        const configured = getConfigured(env);
        const sectors = configModule.CRON_WARM_SECTORS;
        const sectorId = sectors[Math.floor(Date.now() / 900_000) % sectors.length];
        ctx.waitUntil(configured.service.warmMacroSector(sectorId, ctx).catch(() => {}));
    },
};
