import { ProjectSupport } from './components/ProjectSupport';
import { useState, useEffect, useCallback, useRef } from 'react';
import TopNav from './components/TopNav';
import OfflineFlights from './components/OfflineFlights';
import FlightAnalysis from './components/FlightAnalysis';
import { loadOfflineSnapshot, saveOfflineSnapshot } from './utils/offlineSnapshot';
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
    FLIGHTS_PATH,
    SEARCH_PATH,
    FETCH_INTERVAL_MS,
    SAME_BBOX_FRESH_MS,
    FLIGHTS_REQUEST_TIMEOUT_MS,
    SEARCH_REQUEST_TIMEOUT_MS,
    TRANSIENT_TOAST_DURATION_MS,
} from './config/appConfig';
import { quantizeBounds, normalizeIcao24, normalizeFlightTelemetry, readFlightSnapshot, createViewportHistory } from './utils/trackUtils';
import {
    fetchApiWithFailover,
    isCallerAbortError,
} from './utils/apiClient';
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
    const [online, setOnline] = useState(() => navigator.onLine);
    const [liveSnapshot, setLiveSnapshot] = useState(null);
    useEffect(() => {
        const update = () => setOnline(navigator.onLine);
        window.addEventListener('online', update);
        window.addEventListener('offline', update);
        return () => {
            window.removeEventListener('online', update);
            window.removeEventListener('offline', update);
        };
    }, []);
    const [flights, setFlights] = useState([]);
    const [status, setStatus] = useState(() => (MAPBOX_TOKEN ? STATUS.IDLE : STATUS.MISSING_TOKEN));
    const [banner, setBanner] = useState(null); // { type: 'error' | 'warning' | 'info', text: string, canRetry?: boolean }
    const [feedLabel, setFeedLabel] = useState(null);
    const [sourceTimestampSec, setSourceTimestampSec] = useState(null);
    const [coverageMode, setCoverageMode] = useState('local');
    const [selectedAircraft, setSelectedAircraft] = useState(null);
    const [selectedLabel, setSelectedLabel] = useState(null);
    const [isRefreshing, setIsRefreshing] = useState(false);
    const [isSearchingGlobal, setIsSearchingGlobal] = useState(false);
    const [activeApiUrl, setActiveApiUrl] = useState(API_URL);

    const activeApiUrlRef = useRef(activeApiUrl);
    const abortControllerRef = useRef(null);
    const searchAbortRef = useRef(null);
    const pollTimerRef = useRef(null);
    const toastTimerRef = useRef(null);
    const lastBoundsRef = useRef(null);
    const inFlightBboxKeyRef = useRef(null);
    const lastFetchedBboxKeyRef = useRef(null);
    const lastFetchEpochRef = useRef(0);
    const [history] = useState(() => {
        const views = createViewportHistory();
        const saved = loadOfflineSnapshot();
        if (saved) views.remember('offline', saved);
        return views;
    });
    const mapActionsRef = useRef(null);

    activeApiUrlRef.current = activeApiUrl;

    const showTransientToast = useCallback((type, text, durationMs = TRANSIENT_TOAST_DURATION_MS) => {
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
        setBanner({ type, text, canRetry: false });
        if (durationMs > 0) {
            toastTimerRef.current = setTimeout(() => {
                setBanner((prev) => (prev?.text === text ? null : prev));
            }, durationMs);
        }
    }, []);

    const clearScheduledTimers = useCallback(() => {
        if (pollTimerRef.current) {
            clearTimeout(pollTimerRef.current);
            pollTimerRef.current = null;
        }
    }, []);

    const handleApiFailover = useCallback((cloudUrl) => {
        setActiveApiUrl(cloudUrl);
        activeApiUrlRef.current = cloudUrl;
    }, []);

    const fetchFlights = useCallback(async ({ force = false } = {}) => {
        if (!MAPBOX_TOKEN || !navigator.onLine) return;
        const rawBounds = lastBoundsRef.current;
        if (!rawBounds) return;
        if (document.visibilityState === 'hidden') return;

        const qBounds = quantizeBounds(rawBounds);
        const qKey = `${qBounds.lat_min}:${qBounds.lon_min}:${qBounds.lat_max}:${qBounds.lon_max}`;

        // A return pan must cancel a different viewport even when reusing a fresh result.
        if (inFlightBboxKeyRef.current === qKey) return;
        if (inFlightBboxKeyRef.current) {
            abortControllerRef.current?.abort();
            inFlightBboxKeyRef.current = null;
        }
        if (!force) {
            // Reuse fresh viewport snapshot when minor zoom/pan stays within the same 0.5° grid cell
            const elapsedMs = Date.now() - lastFetchEpochRef.current;
            if (lastFetchedBboxKeyRef.current === qKey && elapsedMs < SAME_BBOX_FRESH_MS) {
                clearScheduledTimers();
                pollTimerRef.current = setTimeout(() => {
                    fetchFlights({ force: true });
                }, Math.max(1_000, FETCH_INTERVAL_MS - elapsedMs));
                return;
            }
        }

        clearScheduledTimers();

        const controller = new AbortController();
        abortControllerRef.current = controller;
        inFlightBboxKeyRef.current = qKey;

        setIsRefreshing(true);
        setStatus((prev) => (prev === STATUS.IDLE ? STATUS.LOADING : prev));

        const path = `${FLIGHTS_PATH}?lat_min=${qBounds.lat_min}&lon_min=${qBounds.lon_min}&lat_max=${qBounds.lat_max}&lon_max=${qBounds.lon_max}`;

        let pollDelay = FETCH_INTERVAL_MS;
        const showRecent = (emptyLabel) => {
            const cached = history.lookup(qBounds);
            const recent = cached?.flights ?? [];
            setFlights(recent);
            setLiveSnapshot(null);
            setSourceTimestampSec(cached?.sourceTimestampSec ?? null);
            setFeedLabel(recent.length ? 'Cached' : emptyLabel);
            setStatus(recent.length ? STATUS.SUCCESS : STATUS.API_ERROR);
            lastFetchedBboxKeyRef.current = null;
            setBanner((prev) => (prev?.canRetry ? null : prev));
        };

        if (lastFetchedBboxKeyRef.current !== qKey) showRecent('Updating');

        try {
            const data = await fetchApiWithFailover(path, {
                baseUrl: activeApiUrlRef.current,
                fallbackBaseUrl: FALLBACK_API_URL,
                timeoutMs: FLIGHTS_REQUEST_TIMEOUT_MS,
                signal: controller.signal,
                onFailover: handleApiFailover,
            });

            if (controller.signal.aborted) return;

            const snapshot = readFlightSnapshot(data, qBounds);

            if (snapshot.unavailable) {
                const delay = data._meta?.retryAfterMs;
                if (Number.isFinite(delay) && delay > 0) {
                    // Other providers and shared cache entries may recover sooner.
                    pollDelay = Math.min(4 * FETCH_INTERVAL_MS, delay + 1000);
                    const retry = new Date(Date.now() + pollDelay).toLocaleTimeString([], {
                        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
                    });
                    return showRecent(`Retry at ${retry}`);
                }
                return showRecent(snapshot.feedLabel);
            }
            if (!snapshot.flights.length && (snapshot.isStale || data._meta?.partial)) {
                return showRecent('Partial');
            }

            setFlights(snapshot.flights);
            history.remember(qKey, snapshot);
            saveOfflineSnapshot(snapshot);
            setLiveSnapshot(snapshot.isStale ? null : snapshot);
            setCoverageMode(snapshot.coverageMode);
            setSourceTimestampSec(snapshot.sourceTimestampSec);
            setFeedLabel(snapshot.feedLabel);
            lastFetchedBboxKeyRef.current = qKey;
            lastFetchEpochRef.current = Date.now();

            setStatus(snapshot.flights.length === 0 ? STATUS.EMPTY : STATUS.SUCCESS);

            setBanner((prev) => (prev?.canRetry ? null : prev));
        } catch (err) {
            if (isCallerAbortError(err, controller.signal)) return;

            showRecent('Reconnecting');
            if (err.httpStatus === 413) {
                setBanner({ type: 'info', text: 'Zoom in to load flights in this area.', canRetry: true });
            } else if (err.httpStatus && err.httpStatus < 500 && err.httpStatus !== 429) {
                setBanner({ type: 'error', text: 'Unable to load flight data.', canRetry: true });
            }
        } finally {
            if (abortControllerRef.current === controller) {
                inFlightBboxKeyRef.current = null;
                setIsRefreshing(false);
            }
            if (!controller.signal.aborted && document.visibilityState !== 'hidden') {
                pollTimerRef.current = setTimeout(() => {
                    fetchFlights({ force: true });
                }, pollDelay);
            }
        }
    }, [clearScheduledTimers, handleApiFailover, history]);

    // Pause polling when tab is hidden; refresh cleanly when returning to tab
    useEffect(() => {
        const handleVisibilityChange = () => {
            if (document.visibilityState === 'hidden') {
                clearScheduledTimers();
                abortControllerRef.current?.abort();
                inFlightBboxKeyRef.current = null;
            } else if (lastBoundsRef.current) {
                const ageMs = Date.now() - lastFetchEpochRef.current;
                if (ageMs >= FETCH_INTERVAL_MS - 2000) {
                    fetchFlights({ force: true });
                } else {
                    clearScheduledTimers();
                    pollTimerRef.current = setTimeout(() => fetchFlights({ force: true }), FETCH_INTERVAL_MS - ageMs);
                }
            }
        };

        document.addEventListener('visibilitychange', handleVisibilityChange);
        return () => {
            document.removeEventListener('visibilitychange', handleVisibilityChange);
            clearScheduledTimers();
            if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
            abortControllerRef.current?.abort();
            searchAbortRef.current?.abort();
        };
    }, [clearScheduledTimers, fetchFlights]);

    const handleBoundsChange = useCallback((bounds) => {
        lastBoundsRef.current = bounds;
        fetchFlights();
    }, [fetchFlights]);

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

        if (searchAbortRef.current) {
            searchAbortRef.current.abort();
        }
        const searchController = new AbortController();
        searchAbortRef.current = searchController;

        setIsSearchingGlobal(true);
        try {
            const payload = await fetchApiWithFailover(`${SEARCH_PATH}?q=${encodeURIComponent(q)}`, {
                baseUrl: activeApiUrlRef.current,
                fallbackBaseUrl: FALLBACK_API_URL,
                timeoutMs: SEARCH_REQUEST_TIMEOUT_MS,
                signal: searchController.signal,
                onFailover: handleApiFailover,
            });

            if (searchController.signal.aborted) return;
            const found = Array.isArray(payload?.flights)
                ? payload.flights.map(normalizeFlightTelemetry).find(Boolean)
                : null;

            if (found) {
                setFlights((prev) => {
                    const exists = prev.some((p) => normalizeIcao24(p.icao24) === normalizeIcao24(found.icao24));
                    return exists ? prev : [found, ...prev];
                });
                handleSelectFlightObject(found);
                return;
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

            showTransientToast('warning', `No active airborne flight found matching "${q}".`);
        } catch (err) {
            if (isCallerAbortError(err, searchController.signal)) return;
            showTransientToast('warning', `Unable to search globally for "${q}" right now.`);
        } finally {
            if (searchAbortRef.current === searchController) {
                setIsSearchingGlobal(false);
            }
        }
    }, [flights, handleApiFailover, handleSelectFlightObject, showTransientToast]);

    const handleManualRefresh = useCallback(() => {
        setBanner(null);
        fetchFlights({ force: true });
    }, [fetchFlights]);

    const isInitialLoading = status === STATUS.LOADING && flights.length === 0;
    const isEmpty = status === STATUS.EMPTY && !banner;
    const hasMissingToken = status === STATUS.MISSING_TOKEN;

    const support = <ProjectSupport online={online} />;
    if (!online) return <div className="App">{support}<OfflineFlights /></div>;
    const analysisFlight = liveSnapshot?.flights.find((flight) => flight.icao24 === selectedAircraft);

    return (
        <div className="App">
            {support}
            <TopNav
                flights={flights}
                validFlightCount={flights.length}
                feedLabel={feedLabel}
                sourceTimestampSec={sourceTimestampSec}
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
                <div className="map-status-dock">
                    {isInitialLoading && (
                        <div className="status-pill status-pill-info">
                            <RefreshIcon size={14} spinning />
                            <span>Scanning live airspace...</span>
                        </div>
                    )}

                    {coverageMode === 'overview' && flights.length > 0 && !banner && (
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
                        <div className={`status-pill status-pill-${banner.type}`}>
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
                    selectedLabel={selectedLabel}
                    onSelectAircraft={handleSelectAircraftFromMap}
                    onBoundsChange={handleBoundsChange}
                    mapActionsRef={mapActionsRef}
                >
                    {analysisFlight && <FlightAnalysis flight={analysisFlight} apiBaseUrl={activeApiUrl} />}
                </FlightMap>
            </main>
        </div>
    );
};

export default App;
