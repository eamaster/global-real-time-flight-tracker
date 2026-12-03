import configModule from './lib/config.js';
import flightServiceModule from './lib/flightService.js';
import httpApiModule from './lib/httpApi.js';

const services = new WeakMap();

export default {
    fetch(request, env, ctx) {
        let service = services.get(env);
        if (!service) {
            service = flightServiceModule.createFlightService(configModule.readConfig(env, { worker: true }));
            services.set(env, service);
        }
        return httpApiModule.handleApiRequest(request, service, { cache: globalThis.caches?.default, ctx });
    },
};
