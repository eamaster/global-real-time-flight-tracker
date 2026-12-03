const {
    ANALYSIS_LIMITS, DEFAULT_AI_MODEL, FALLBACK_AI_MODEL, AI_COMPLETION_TOKENS, AI_TEMPERATURE,
} = require('./config');

const SYSTEM_PROMPT = 'Explain the supplied ADS-B ground track, speed and vertical movement in up to two short sentences. Describe whether vertical movement is known. A constant-course projection assumes no change in heading or speed. Do not invent aircraft identity, destinations, intent, weather or future maneuvers.';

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

function extractAnswer(response) {
    const raw = response?.response ?? response?.choices?.[0]?.message?.content;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

function createFlightAnalysis(env) {
    const primaryModel = env.FLIGHT_AI_MODEL?.trim() || DEFAULT_AI_MODEL;
    const candidateModels = primaryModel === FALLBACK_AI_MODEL
        ? [primaryModel]
        : [primaryModel, FALLBACK_AI_MODEL];

    const runModel = async (model, telemetry) => {
        const response = await env.AI.run(model, {
            messages: [
                { role: 'system', content: SYSTEM_PROMPT },
                { role: 'user', content: JSON.stringify(telemetry) },
            ],
            max_completion_tokens: AI_COMPLETION_TOKENS,
            temperature: AI_TEMPERATURE,
            chat_template_kwargs: { enable_thinking: false },
        });
        const answer = extractAnswer(response);
        if (!answer) throw new Error('Empty model response');
        return { model, summary: answer };
    };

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

            let lastError = null;
            for (const model of candidateModels) {
                try {
                    const body = await runModel(model, telemetry);
                    return { status: 200, body };
                } catch (err) {
                    lastError = err;
                    console.warn(JSON.stringify({
                        event: 'flight_analysis_model_error',
                        model,
                        reason: err?.message || 'inference_failed',
                    }));
                }
            }
            throw lastError || new Error('All AI models failed');
        } catch {
            return { status: 503, body: { message: 'AI analysis is temporarily unavailable.' } };
        }
    };
}

module.exports = { createFlightAnalysis };
