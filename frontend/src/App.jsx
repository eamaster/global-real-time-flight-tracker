import { useState, useEffect, useCallback, useRef } from 'react';
import TopNav from './components/TopNav';
import FlightMap from './components/FlightMap';
import {
    AlertTriangleIcon,
    InfoCircleIcon,
    GlobeIcon,
    CloseIcon,
    RefreshIcon,
} from './components/Icons';
import {
    API_URL,
    FALLBACK_API_URL,
    MAPBOX_TOKEN,
    OVERVIEW_BBOX_THRESHOLD_DEG,
    FETCH_INTERVAL_MS,
} from './config/appConfig';
import { quantizeBounds, normalizeIcao24 } from './utils/trackUtils';
import './App.css';

const STATUS = {
    IDLE:          'idle',
    LOADING:       'loading',
    SUCCESS:       'success',
    EMPTY:         'empty',
    API_ERROR:     'api_error',
    MISSING_TOKEN: 'missing_token',
};

const App = () => {
    const [flights, setFlights] = useState([]);
    const [status, setStatus] = useState(() => (MAPBOX_TOKEN ? STATUS.IDLE : STATUS.MISSING_TOKEN));
    const [banner, setBanner] = useState(null); // { type: 'error' | 'warning' | 'info', text: string, canRetry?: boolean }
    const [lastFetch, setLastFetch] = useState(null);
    const [sourceTimestampSec, setSourceTimestampSec] = useState(null);
    const [coverageMode, setCoverageMode] = useState('local');
    const [validFlightCount, setValidFlightCount] = useState(0);
    const [selectedAircraft, setSelectedAircraft] = useState(null);
    const [selectedLabel, setSelectedLabel] = useState(null);
    const [isRefreshing, setIsRefreshing] = useState(false);
    const [isSearchingGlobal, setIsSearchingGlobal] = useState(false);
    const [activeApiUrl, setActiveApiUrl] = useState(API_URL);

    const activeApiUrlRef = useRef(activeApiUrl);
    const abortControllerRef = useRef(null);
    const pollTimerRef = useRef(null);
    const retryTimerRef = useRef(null);
    const toastTimerRef = useRef(null);
    const lastBoundsRef = useRef(null);
    const lastFetchEpochRef = useRef(0);
    const retryCountRef = useRef(0);
    const mapActionsRef = useRef(null);

    activeApiUrlRef.current = activeApiUrl;

    const showTransientToast = useCallback((type, text, durationMs = 4500) => {
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
        setBanner({ type, text, canRetry: false });
        if (durationMs > 0) {
            toastTimerRef.current = setTimeout(() => {
                setBanner((prev) => (prev?.text === text ? null : prev));
            }, durationMs);
        }
    }, []);

    const clearScheduledPoll = useCallback(() => {
        if (pollTimerRef.current) {
            clearTimeout(pollTimerRef.current);
            pollTimerRef.current = null;
        }
    }, []);

    const fetchFlights = useCallback(async ({ isRetry = false } = {}) => {
        if (!MAPBOX_TOKEN) return;
        const rawBounds = lastBoundsRef.current;
        if (!rawBounds) return;
        if (document.visibilityState === 'hidden') return;

        clearScheduledPoll();

        if (abortControllerRef.current) {
            abortControllerRef.current.abort();
        }
        const controller = new AbortController();
        abortControllerRef.current = controller;

        setIsRefreshing(true);
        setStatus((prev) => (prev === STATUS.IDLE ? STATUS.LOADING : prev));

        const qBounds = quantizeBounds(rawBounds);
        const queryStr = `?lat_min=${qBounds.lat_min}&lon_min=${qBounds.lon_min}&lat_max=${qBounds.lat_max}&lon_max=${qBounds.lon_max}`;

        const requestFromBase = async (baseUrl) => {
            const timeoutId = setTimeout(() => controller.abort(new Error('timeout')), 14_000);
            try {
                const res = await fetch(`${baseUrl}/api/flights${queryStr}`, {
                    method: 'GET',
                    headers: { Accept: 'application/json' },
                    signal: controller.signal,
                });
                if (!res.ok) {
                    let errPayload = null;
                    try {
                        errPayload = await res.json();
                    } catch (_) {
                        // Ignore non-JSON error body
                    }
                    const err = new Error(errPayload?.message || `HTTP ${res.status}`);
                    err.httpStatus = res.status;
                    throw err;
                }
                return await res.json();
            } finally {
                clearTimeout(timeoutId);
            }
        };

        try {
            let baseUrl = activeApiUrlRef.current;
            let data;
            try {
                data = await requestFromBase(baseUrl);
            } catch (primaryErr) {
                if (controller.signal.aborted && primaryErr?.message !== 'timeout') {
                    return;
                }
                // In local dev (empty API_URL), seamlessly fail over to Cloudflare Worker if localhost:3001 isn't running
                const canFailoverToCloud = !baseUrl && FALLBACK_API_URL;
                if (canFailoverToCloud && (!primaryErr.httpStatus || primaryErr.httpStatus >= 500)) {
                    baseUrl = FALLBACK_API_URL;
                    setActiveApiUrl(FALLBACK_API_URL);
                    activeApiUrlRef.current = FALLBACK_API_URL;
                    data = await requestFromBase(FALLBACK_API_URL);
                    showTransientToast('info', 'Local server offline — connected to live Cloudflare API.', 5000);
                } else {
                    throw primaryErr;
                }
            }

            if (controller.signal.aborted) return;

            const incoming = Array.isArray(data?.flights) ? data.flights : [];
            const sanitized = incoming.filter(
                (f) => f && f.icao24 && Number.isFinite(f.latitude) && Number.isFinite(f.longitude)
            );

            const width = Math.abs(qBounds.lon_max - qBounds.lon_min);
            const height = Math.abs(qBounds.lat_max - qBounds.lat_min);
            const mode = data?._meta?.coverageMode ||
                ((width > OVERVIEW_BBOX_THRESHOLD_DEG || height > OVERVIEW_BBOX_THRESHOLD_DEG) ? 'overview' : 'local');

            setFlights(sanitized);
            setCoverageMode(mode);
            setSourceTimestampSec(data?._meta?.sourceTimestamp ?? Math.floor(Date.now() / 1000));
            setLastFetch(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
            lastFetchEpochRef.current = Date.now();
            retryCountRef.current = 0;

            if (sanitized.length === 0) {
                setStatus(STATUS.EMPTY);
            } else {
                setStatus(STATUS.SUCCESS);
            }

            if (data?._fallback) {
                setBanner({
                    type: 'warning',
                    text: data._message || 'Live ADS-B feed temporarily unavailable — showing simulated flights.',
                    canRetry: true,
                });
            } else {
                setBanner((prev) => (prev?.canRetry ? null : prev));
            }
        } catch (err) {
            if (controller.signal.aborted && err?.message !== 'timeout') return;

            console.error('[Flights Fetch] Error:', err);
            let msg = 'Unable to load live flight data.';
            let shouldAutoRetry = false;

            if (err.httpStatus === 413) {
                msg = 'Viewport area is very wide — zoom in slightly to load dense local flights.';
            } else if (err.httpStatus === 429) {
                msg = 'Upstream rate limit reached. Waiting for next refresh window.';
            } else if (err.httpStatus >= 500 || err?.message === 'timeout') {
                msg = 'Flight feed timed out. Retrying automatically...';
                shouldAutoRetry = true;
            } else if (err?.message) {
                msg = err.message;
            }

            setStatus(STATUS.API_ERROR);
            setBanner({ type: 'error', text: msg, canRetry: true });

            if (shouldAutoRetry && retryCountRef.current < 2 && !isRetry) {
                const backoffMs = Math.pow(2, retryCountRef.current) * 1500;
                retryCountRef.current += 1;
                if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
                retryTimerRef.current = setTimeout(() => {
                    fetchFlights({ isRetry: true });
                }, backoffMs);
            }
        } finally {
            setIsRefreshing(false);
            if (!controller.signal.aborted && document.visibilityState !== 'hidden') {
                clearScheduledPoll();
                pollTimerRef.current = setTimeout(() => {
                    fetchFlights();
                }, FETCH_INTERVAL_MS);
            }
        }
    }, [clearScheduledPoll, showTransientToast]);

    // Pause polling when tab is hidden; refresh cleanly when returning to tab
    useEffect(() => {
        const handleVisibilityChange = () => {
            if (document.visibilityState === 'hidden') {
                clearScheduledPoll();
                abortControllerRef.current?.abort();
            } else if (lastBoundsRef.current) {
                const ageMs = Date.now() - lastFetchEpochRef.current;
                if (ageMs >= FETCH_INTERVAL_MS - 2000) {
                    fetchFlights();
                } else {
                    clearScheduledPoll();
                    pollTimerRef.current = setTimeout(fetchFlights, FETCH_INTERVAL_MS - ageMs);
                }
            }
        };

        document.addEventListener('visibilitychange', handleVisibilityChange);
        return () => {
            document.removeEventListener('visibilitychange', handleVisibilityChange);
            clearScheduledPoll();
            if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
            if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
            abortControllerRef.current?.abort();
        };
    }, [clearScheduledPoll, fetchFlights]);

    const handleBoundsChange = useCallback((bounds) => {
        lastBoundsRef.current = bounds;
        retryCountRef.current = 0;
        fetchFlights();
    }, [fetchFlights]);

    const handleValidFlightCountChange = useCallback((count) => {
        setValidFlightCount(count);
    }, []);

    const handleSelectAircraftFromMap = useCallback((icao24, label = null) => {
        setSelectedAircraft(icao24 ? normalizeIcao24(icao24) : null);
        setSelectedLabel(label || icao24 || null);
    }, []);

    const handleSelectFlightObject = useCallback((flight) => {
        if (!flight) return;
        const icao = normalizeIcao24(flight.icao24);
        setSelectedAircraft(icao);
        setSelectedLabel(flight.callsign || icao?.toUpperCase() || null);
        mapActionsRef.current?.focusFlight(flight);
    }, []);

    const handleClearSelection = useCallback(() => {
        setSelectedAircraft(null);
        setSelectedLabel(null);
        mapActionsRef.current?.closePopup();
    }, []);

    const handleResetView = useCallback(() => {
        setSelectedAircraft(null);
        setSelectedLabel(null);
        mapActionsRef.current?.resetView();
    }, []);

    // Search locally first, then query /api/search globally so ANY live aircraft on Earth can be found
    const handleSearchSubmit = useCallback(async (rawQuery) => {
        const q = rawQuery.trim().toUpperCase();
        if (!q) return;

        const localExact = flights.find(
            (f) =>
                (f.callsign || '').trim().toUpperCase() === q ||
                (f.icao24 || '').trim().toUpperCase() === q ||
                (f.registration || '').trim().toUpperCase() === q
        );

        if (localExact) {
            handleSelectFlightObject(localExact);
            return;
        }

        setIsSearchingGlobal(true);
        try {
            const base = activeApiUrlRef.current || '';
            const res = await fetch(`${base}/api/search?q=${encodeURIComponent(q)}`, {
                headers: { Accept: 'application/json' },
            });

            if (res.ok) {
                const payload = await res.json();
                const found = Array.isArray(payload?.flights) && payload.flights.length > 0
                    ? payload.flights[0]
                    : null;

                if (found) {
                    setFlights((prev) => {
                        const exists = prev.some((p) => normalizeIcao24(p.icao24) === normalizeIcao24(found.icao24));
                        return exists ? prev : [found, ...prev];
                    });
                    handleSelectFlightObject(found);
                    return;
                }
            }

            // Fallback to partial match in current viewport if global lookup returned empty
            const localPartial = flights.find(
                (f) =>
                    (f.callsign || '').toUpperCase().includes(q) ||
                    (f.airline || '').toUpperCase().includes(q)
            );
            if (localPartial) {
                handleSelectFlightObject(localPartial);
                return;
            }

            showTransientToast('warning', `No active airborne flight found matching "${q}".`, 4000);
        } catch (_) {
            showTransientToast('warning', `Unable to search globally for "${q}" right now.`, 4000);
        } finally {
            setIsSearchingGlobal(false);
        }
    }, [flights, handleSelectFlightObject, showTransientToast]);

    const handleManualRefresh = useCallback(() => {
        retryCountRef.current = 0;
        setBanner(null);
        fetchFlights();
    }, [fetchFlights]);

    const isInitialLoading = status === STATUS.LOADING && flights.length === 0;
    const isEmpty = status === STATUS.EMPTY && !banner;
    const hasMissingToken = status === STATUS.MISSING_TOKEN;

    return (
        <div className="App">
            <TopNav
                flights={flights}
                validFlightCount={validFlightCount}
                lastFetch={lastFetch}
                isRefreshing={isRefreshing}
                isSearchingGlobal={isSearchingGlobal}
                selectedAircraft={selectedAircraft}
                selectedLabel={selectedLabel}
                coverageMode={coverageMode}
                onSelectFlight={handleSelectFlightObject}
                onClearSelection={handleClearSelection}
                onSearchSubmit={handleSearchSubmit}
                onRefresh={handleManualRefresh}
                onResetView={handleResetView}
            />

            <main className="main-content">
                {hasMissingToken && (
                    <div className="token-missing-overlay" role="alert">
                        <div className="token-missing-card">
                            <div className="token-missing-icon">
                                <AlertTriangleIcon size={24} />
                            </div>
                            <h2>Mapbox Access Token Required</h2>
                            <p>
                                Add <code>VITE_MAPBOX_TOKEN=your_token</code> to{' '}
                                <code>frontend/.env.local</code> and restart the development server.
                            </p>
                            <a
                                href="https://account.mapbox.com/access-tokens/"
                                target="_blank"
                                rel="noreferrer"
                                className="token-link-btn"
                            >
                                Get a Mapbox Token
                            </a>
                        </div>
                    </div>
                )}

                {/* Non-blocking status dock in top-left of map — never covers popups */}
                <div className="map-status-dock" aria-live="polite">
                    {isInitialLoading && (
                        <div className="status-pill status-pill-info">
                            <RefreshIcon size={14} spinning />
                            <span>Scanning live airspace...</span>
                        </div>
                    )}

                    {coverageMode === 'overview' && validFlightCount > 0 && !banner && (
                        <div className="status-pill status-pill-corridor">
                            <GlobeIcon size={14} />
                            <span>Global corridor view · Zoom in for full local density</span>
                        </div>
                    )}

                    {isEmpty && (
                        <div className="status-pill status-pill-neutral">
                            <InfoCircleIcon size={14} />
                            <span>No airborne aircraft detected in this sector</span>
                        </div>
                    )}

                    {banner && (
                        <div className={`status-pill status-pill-${banner.type}`} role="alert">
                            {banner.type === 'info' ? (
                                <InfoCircleIcon size={15} />
                            ) : (
                                <AlertTriangleIcon size={15} />
                            )}
                            <span className="status-pill-text">{banner.text}</span>
                            {banner.canRetry && (
                                <button
                                    type="button"
                                    className="status-retry-btn"
                                    onClick={handleManualRefresh}
                                    disabled={isRefreshing}
                                >
                                    Retry
                                </button>
                            )}
                            <button
                                type="button"
                                className="status-dismiss-btn"
                                onClick={() => setBanner(null)}
                                aria-label="Dismiss notification"
                            >
                                <CloseIcon size={13} />
                            </button>
                        </div>
                    )}
                </div>

                <FlightMap
                    flights={flights}
                    apiBaseUrl={activeApiUrl}
                    sourceTimestampSec={sourceTimestampSec}
                    selectedAircraft={selectedAircraft}
                    onSelectAircraft={handleSelectAircraftFromMap}
                    onBoundsChange={handleBoundsChange}
                    onValidFlightCountChange={handleValidFlightCountChange}
                    mapActionsRef={mapActionsRef}
                />
            </main>
        </div>
    );
};

export default App;
