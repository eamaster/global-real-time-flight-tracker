import configModule from './lib/config.js';
import flightServiceModule from './lib/flightService.js';
import analysisModule from './lib/flightAnalysis.js';
import httpApiModule from './lib/httpApi.js';

const services = new WeakMap();

export default {
    fetch(request, env, ctx) {
        let configured = services.get(env);
        if (!configured) {
            const cache = globalThis.caches?.default ?? null;
            configured = {
                service: flightServiceModule.createFlightService({
                    ...configModule.readConfig(env, { worker: true }),
                    edgeCache: cache,
                }),
                analyze: analysisModule.createFlightAnalysis(env),
            };
            services.set(env, configured);
        }
        return httpApiModule.handleApiRequest(request, configured.service, { cache: globalThis.caches?.default, ctx, analyze: configured.analyze });
    },
};
