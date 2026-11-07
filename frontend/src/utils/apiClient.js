/**
 * Shared HTTP JSON client for all frontend API calls.
 *
 * Security & reliability invariants:
 * 1. Isolates per-attempt request timeouts from the caller's lifecycle/supersede AbortSignal,
 *    so a timeout on attempt #1 never poisons failover or halts recurring poll loops.
 * 2. Keeps the timeout timer active across BOTH HTTP header receipt and JSON body parsing.
 * 3. Sanitizes HTTP errors so raw server payloads or internal endpoint URLs are never exposed.
 */

export const isTimeoutError = (err) =>
    Boolean(err?.isTimeout || err?.message === 'timeout');

export const isCallerAbortError = (err, callerSignal) =>
    Boolean(err?.isCallerAbort || (callerSignal?.aborted && !isTimeoutError(err)));

/**
 * Perform a GET JSON request with an isolated per-attempt timeout linked to an optional caller signal.
 */
export async function fetchJson(
    url,
    {
        timeoutMs = 10_000,
        signal: callerSignal = null,
        headers = {},
        fetchImpl = globalThis.fetch,
    } = {}
) {
    if (callerSignal?.aborted) {
        const abortErr = new Error('Request cancelled');
        abortErr.isCallerAbort = true;
        throw abortErr;
    }

    const attemptController = new AbortController();
    let timedOut = false;

    const onCallerAbort = () => {
        const abortErr = new Error('Request cancelled');
        abortErr.isCallerAbort = true;
        attemptController.abort(abortErr);
    };

    if (callerSignal) {
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }

    const timerId = setTimeout(() => {
        timedOut = true;
        const timeoutErr = new Error('timeout');
        timeoutErr.isTimeout = true;
        attemptController.abort(timeoutErr);
    }, timeoutMs);

    try {
        const res = await fetchImpl(url, {
            method: 'GET',
            headers: {
                Accept: 'application/json',
                ...headers,
            },
            signal: attemptController.signal,
        });

        if (!res.ok) {
            const httpErr = new Error(`Request failed (${res.status})`);
            httpErr.httpStatus = res.status;
            throw httpErr;
        }

        return await res.json();
    } catch (err) {
        if (callerSignal?.aborted && !timedOut) {
            const abortErr = new Error('Request cancelled');
            abortErr.isCallerAbort = true;
            throw abortErr;
        }
        if (timedOut) {
            const timeoutErr = new Error('timeout');
            timeoutErr.isTimeout = true;
            throw timeoutErr;
        }
        throw err;
    } finally {
        clearTimeout(timerId);
        if (callerSignal) {
            callerSignal.removeEventListener('abort', onCallerAbort);
        }
    }
}

/**
 * Request an API path from `baseUrl`, seamlessly failing over to `fallbackBaseUrl`
 * when running in local dev (`baseUrl === ''`) if the local server is offline or 5xx.
 */
export async function fetchApiWithFailover(
    path,
    {
        baseUrl = '',
        fallbackBaseUrl = '',
        timeoutMs = 10_000,
        signal = null,
        onFailover = null,
        fetchImpl = globalThis.fetch,
    } = {}
) {
    try {
        return await fetchJson(`${baseUrl}${path}`, { timeoutMs, signal, fetchImpl });
    } catch (primaryErr) {
        if (isCallerAbortError(primaryErr, signal)) {
            throw primaryErr;
        }

        const canFailover = !baseUrl && Boolean(fallbackBaseUrl);
        const isRecoverableFailure = !primaryErr.httpStatus || primaryErr.httpStatus >= 500;

        if (canFailover && isRecoverableFailure) {
            const data = await fetchJson(`${fallbackBaseUrl}${path}`, {
                timeoutMs,
                signal,
                fetchImpl,
            });
            onFailover?.(fallbackBaseUrl);
            return data;
        }

        throw primaryErr;
    }
}
