const {
    ANALYSIS_LIMITS, DEFAULT_AI_MODEL, AI_COMPLETION_TOKENS, AI_TEMPERATURE,
} = require('./config');

function readTelemetry(params) {
    const telemetry = {};
    for (const [field, [min, max, optional]] of Object.entries(ANALYSIS_LIMITS)) {
        const input = params.get(field)?.trim();
        if (!input && optional) continue;
        const value = Number(input);
        if (!input || !Number.isFinite(value) || value < min || value > max) return null;
        telemetry[field] = value;
    }
    return telemetry;
}

function createFlightAnalysis(env) {
    const model = env.FLIGHT_AI_MODEL?.trim() || DEFAULT_AI_MODEL;
    return async (query, request) => {
        const telemetry = readTelemetry(query);
        if (!telemetry) return { status: 400, body: { message: 'Valid numeric flight telemetry is required.' } };
        if (!env.AI || !env.FLIGHT_AI_LIMITER || env.FLIGHT_AI_ENABLED === 'false') {
            return { status: 503, body: { message: 'AI analysis is unavailable.' } };
        }

        try {
            const ip = request.headers.get('CF-Connecting-IP') || 'local';
            const limit = await env.FLIGHT_AI_LIMITER.limit({ key: ip });
            if (!limit.success) return { status: 429, body: { message: 'Analysis rate limit reached.' } };
            const response = await env.AI.run(model, {
                messages: [
                    {
                        role: 'system',
                        content: 'Explain the supplied ADS-B ground track, speed and vertical movement in up to two short sentences. Describe whether vertical movement is known. A constant-course projection assumes no change in heading or speed. Do not invent aircraft identity, destinations, intent, weather or future maneuvers.',
                    },
                    { role: 'user', content: JSON.stringify(telemetry) },
                ],
                max_completion_tokens: AI_COMPLETION_TOKENS,
                temperature: AI_TEMPERATURE,
            });
            const answer = response?.response ?? response?.choices?.[0]?.message?.content;
            if (typeof answer !== 'string' || !answer.trim()) throw new Error('Empty model response');
            return { status: 200, body: { model, summary: answer.trim() } };
        } catch {
            return { status: 503, body: { message: 'AI analysis is temporarily unavailable.' } };
        }
    };
}

module.exports = { createFlightAnalysis };
