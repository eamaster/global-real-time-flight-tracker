import { useRef, useEffect, useState, useCallback, useMemo } from 'react';
import mapboxgl from 'mapbox-gl';
import {
    MAPBOX_TOKEN,
    FALLBACK_API_URL,
    MAP_STYLE,
    DEFAULT_CENTER,
    DEFAULT_ZOOM,
    BOUNDS_DEBOUNCE_MS,
    DETAIL_REQUEST_TIMEOUT_MS,
    ANIMATION_FRAME_INTERVAL_MS,
    TRAIL_HEAD_SYNC_MS,
    MAX_EXTRAPOLATION_SECONDS,
    CORRECTION_BLEND_MS,
} from '../config/appConfig';
import {
    trackPathToCoordinates,
    getTrailStatusMessage,
    trailStatusClass,
    normalizeIcao24,
    recordFlightPositions,
    getRecordedTrail,
    mergeTrailCoordinates,
    ensureImmediateWakeTrail,
    buildTrailGeoJson,
    MIN_TRAIL_SEGMENT_DEGREES,
    resolveFlightTrack,
    extrapolatePosition,
    trackToSymbolRotation,
    wrapLongitude,
    shortestAngleDelta,
    normalizeAngle,
} from '../utils/trackUtils';
import { fetchApiWithFailover, isCallerAbortError } from '../utils/apiClient';
import { buildFlightPopupHtml } from '../utils/popupBuilder';
import './FlightMap.css';

mapboxgl.accessToken = MAPBOX_TOKEN;

const FlightMap = ({
    flights,
    apiBaseUrl,
    sourceTimestampSec,
    selectedAircraft,
    onSelectAircraft,
    onBoundsChange,
    onValidFlightCountChange,
    mapActionsRef,
}) => {
    const mapContainer = useRef(null);
    const map = useRef(null);
    const [isMapLoaded, setIsMapLoaded] = useState(false);

    const animationTimerRef = useRef(null);
    const lastTrailSyncMsRef = useRef(0);
    const kinematicStatesRef = useRef(new Map());
    const flightPositionHistory = useRef(new Map());
    const validFlightsRef = useRef([]);
    const apiBaseUrlRef = useRef(apiBaseUrl);
    const onBoundsChangeRef = useRef(onBoundsChange);
    const onSelectAircraftRef = useRef(onSelectAircraft);

    const currentPopup = useRef(null);
    const detailAbortRef = useRef(null);
    const selectedFlightIcao = useRef(null);
    const selectedFlightInfoCache = useRef(null);
    const baseTrailCoordinates = useRef([]);
    const liveTrailCoordinates = useRef([]);
    const apiTrailWaypointCount = useRef(0);
    const suppressPopupCloseClear = useRef(false);

    apiBaseUrlRef.current = apiBaseUrl;
    onBoundsChangeRef.current = onBoundsChange;
    onSelectAircraftRef.current = onSelectAircraft;

    // Validate coordinates before kinematics & WebGL layer rendering
    const validFlights = useMemo(() => {
        return flights.filter(
            (flight) =>
                flight &&
                flight.icao24 &&
                Number.isFinite(flight.latitude) &&
                Number.isFinite(flight.longitude) &&
                Math.abs(flight.latitude) <= 85 &&
                Math.abs(flight.longitude) <= 180
        );
    }, [flights]);

    validFlightsRef.current = validFlights;

    useEffect(() => {
        onValidFlightCountChange?.(validFlights.length);
    }, [validFlights.length, onValidFlightCountChange]);

    useEffect(() => {
        recordFlightPositions(flightPositionHistory.current, validFlights);
    }, [validFlights]);

    // Compute current dead-reckoned + smoothly blended position for a single kinematic entry
    const evaluateKinematicState = useCallback((state, nowMs) => {
        const dtSec = Math.min(
            MAX_EXTRAPOLATION_SECONDS,
            Math.max(0, (nowMs - state.baseEpochMs) / 1000)
        );

        const projected = extrapolatePosition(
            state.baseLat,
            state.baseLon,
            state.velocity,
            state.track,
            dtSec,
            state.trackRate
        );

        const blendElapsed = nowMs - state.blendStartMs;
        if (blendElapsed >= CORRECTION_BLEND_MS || (state.offsetLat === 0 && state.offsetLon === 0 && state.offsetTrack === 0)) {
            return projected;
        }

        const t = Math.max(0, 1 - blendElapsed / CORRECTION_BLEND_MS);
        const ease = t * t;
        return {
            latitude: Math.max(-85, Math.min(85, projected.latitude + state.offsetLat * ease)),
            longitude: wrapLongitude(projected.longitude + state.offsetLon * ease),
            track: normalizeAngle(projected.track + state.offsetTrack * ease) ?? projected.track,
        };
    }, []);

    const clearTrailOnMap = useCallback(() => {
        if (map.current?.getSource('flight-trails')) {
            map.current.getSource('flight-trails').setData({
                type: 'FeatureCollection',
                features: [],
            });
        }
    }, []);

    const setFlightTrailOnMap = useCallback((coordinates) => {
        const source = map.current?.getSource('flight-trails');
        if (!source) return;
        source.setData(buildTrailGeoJson(coordinates));
    }, []);

    const updateTrailStatusInPopup = useCallback(() => {
        if (!currentPopup.current?.isOpen()) return;
        const container = currentPopup.current.getElement();
        const statusWrap = container?.querySelector('[data-trail-status]');
        const statusText = container?.querySelector('[data-trail-text]');
        if (!statusWrap || !statusText) return;

        const status = {
            liveWaypointCount: liveTrailCoordinates.current.length,
            apiWaypointCount: apiTrailWaypointCount.current,
        };
        statusWrap.className = trailStatusClass(status);
        statusText.textContent = getTrailStatusMessage(status);
    }, []);

    // Open and enrich popup + live trajectory for a clicked/searched flight (race-condition safe)
    const showEnhancedPopup = useCallback(async (flight) => {
        const icao = normalizeIcao24(flight?.icao24);
        if (!icao || !map.current) return;

        if (detailAbortRef.current) {
            detailAbortRef.current.abort();
        }
        const detailController = new AbortController();
        detailAbortRef.current = detailController;

        selectedFlightIcao.current = icao;
        selectedFlightInfoCache.current = null;
        apiTrailWaypointCount.current = 0;

        if (currentPopup.current) {
            suppressPopupCloseClear.current = true;
            currentPopup.current.remove();
            suppressPopupCloseClear.current = false;
        }

        const nowMs = Date.now();
        const kinematicEntry = kinematicStatesRef.current.get(icao);
        const livePos = kinematicEntry
            ? evaluateKinematicState(kinematicEntry, nowMs)
            : { longitude: flight.longitude, latitude: flight.latitude };

        // Seed trail immediately from client poll history + live dead-reckoned position + wake tail
        const polledTrail = getRecordedTrail(flightPositionHistory.current, icao);
        const seededBase = mergeTrailCoordinates(
            polledTrail,
            [[flight.longitude, flight.latitude]]
        );
        const initialTrail = ensureImmediateWakeTrail(
            mergeTrailCoordinates(seededBase, [[livePos.longitude, livePos.latitude]]),
            flight
        );

        baseTrailCoordinates.current = initialTrail;
        liveTrailCoordinates.current = initialTrail;
        lastTrailSyncMsRef.current = nowMs;
        setFlightTrailOnMap(initialTrail);

        const initialTrailStatus = {
            apiWaypointCount: 0,
            liveWaypointCount: initialTrail.length,
        };

        // closeOnClick: false avoids Mapbox GL v3 layer-click races that immediately close & clear trails
        const popup = new mapboxgl.Popup({
            offset: 18,
            closeButton: true,
            closeOnClick: false,
            maxWidth: '340px',
            className: 'aviation-mapbox-popup',
        })
            .setLngLat([livePos.longitude, livePos.latitude])
            .setHTML(buildFlightPopupHtml(flight, { loadingRoute: true, trailStatus: initialTrailStatus }))
            .addTo(map.current);

        currentPopup.current = popup;

        popup.on('close', () => {
            if (suppressPopupCloseClear.current) return;
            detailAbortRef.current?.abort();
            selectedFlightIcao.current = null;
            selectedFlightInfoCache.current = null;
            baseTrailCoordinates.current = [];
            liveTrailCoordinates.current = [];
            apiTrailWaypointCount.current = 0;
            clearTrailOnMap();
            onSelectAircraftRef.current?.(null);
        });

        try {
            const requestOptions = {
                baseUrl: apiBaseUrlRef.current || '',
                fallbackBaseUrl: FALLBACK_API_URL,
                timeoutMs: DETAIL_REQUEST_TIMEOUT_MS,
                signal: detailController.signal,
            };

            const [flightInfo, track] = await Promise.all([
                fetchApiWithFailover(`/api/flight-info?icao24=${encodeURIComponent(icao)}`, requestOptions).catch(() => null),
                fetchApiWithFailover(`/api/flight-track?icao24=${encodeURIComponent(icao)}`, requestOptions).catch(() => null),
            ]);

            if (detailController.signal.aborted || selectedFlightIcao.current !== icao) return;

            selectedFlightInfoCache.current = flightInfo;
            const trackPath = Array.isArray(track?.path) ? track.path : [];
            const apiCoordinates = trackPathToCoordinates(trackPath);
            const latestPolled = getRecordedTrail(flightPositionHistory.current, icao);
            const latestFlight = validFlightsRef.current.find((f) => normalizeIcao24(f.icao24) === icao) || flight;
            const latestKin = kinematicStatesRef.current.get(icao);
            const latestLivePos = latestKin
                ? evaluateKinematicState(latestKin, Date.now())
                : { longitude: latestFlight.longitude, latitude: latestFlight.latitude };

            const mergedBase = apiCoordinates.length > 1
                ? mergeTrailCoordinates(apiCoordinates, latestPolled, [[latestFlight.longitude, latestFlight.latitude]])
                : ensureImmediateWakeTrail(
                    mergeTrailCoordinates(latestPolled, [[latestFlight.longitude, latestFlight.latitude]]),
                    latestFlight
                );

            const fullLiveTrail = mergeTrailCoordinates(
                mergedBase,
                [[latestLivePos.longitude, latestLivePos.latitude]]
            );

            apiTrailWaypointCount.current = apiCoordinates.length;
            baseTrailCoordinates.current = mergedBase;
            liveTrailCoordinates.current = fullLiveTrail;
            setFlightTrailOnMap(fullLiveTrail);

            const trailStatus = {
                apiWaypointCount: apiCoordinates.length,
                liveWaypointCount: fullLiveTrail.length,
            };

            if (currentPopup.current?.isOpen()) {
                currentPopup.current.setHTML(
                    buildFlightPopupHtml(latestFlight, {
                        flightInfo,
                        loadingRoute: false,
                        trailStatus,
                    })
                );
            }
        } catch (err) {
            if (isCallerAbortError(err, detailController.signal)) return;
        }
    }, [clearTrailOnMap, evaluateKinematicState, setFlightTrailOnMap]);

    const showEnhancedPopupRef = useRef(showEnhancedPopup);
    showEnhancedPopupRef.current = showEnhancedPopup;

    // Expose imperative map actions (resetView, focusFlight, closePopup) to parent
    useEffect(() => {
        if (!mapActionsRef) return;
        mapActionsRef.current = {
            resetView: () => {
                if (currentPopup.current) {
                    currentPopup.current.remove();
                }
                map.current?.flyTo({
                    center: [DEFAULT_CENTER.lng, DEFAULT_CENTER.lat],
                    zoom: DEFAULT_ZOOM,
                    bearing: 0,
                    pitch: 0,
                    duration: 1400,
                });
            },
            focusFlight: (flight) => {
                if (!map.current || !flight) return;
                const targetZoom = Math.max(map.current.getZoom(), 7.5);
                map.current.flyTo({
                    center: [flight.longitude, flight.latitude],
                    zoom: targetZoom,
                    duration: 1500,
                });
                showEnhancedPopupRef.current?.(flight);
            },
            closePopup: () => {
                if (currentPopup.current) {
                    currentPopup.current.remove();
                }
            },
        };
    }, [mapActionsRef]);

    // Initialize Mapbox GL JS once
    useEffect(() => {
        if (map.current || !MAPBOX_TOKEN) return;

        const instance = new mapboxgl.Map({
            container: mapContainer.current,
            style: MAP_STYLE,
            center: [DEFAULT_CENTER.lng, DEFAULT_CENTER.lat],
            zoom: DEFAULT_ZOOM,
            antialias: false,
            preserveDrawingBuffer: false,
            renderWorldCopies: false,
            maxZoom: 13,
            minZoom: 1.2,
        });

        map.current = instance;

        const readAndEmitBounds = () => {
            if (!map.current) return;
            try {
                const b = map.current.getBounds();
                onBoundsChangeRef.current?.({
                    lat_min: b.getSouth(),
                    lon_min: b.getWest(),
                    lat_max: b.getNorth(),
                    lon_max: b.getEast(),
                    zoom: map.current.getZoom(),
                });
            } catch (_) {
                // Ignore transient projection read errors during init
            }
        };

        let boundsDebounceTimer = null;
        const debouncedEmitBounds = () => {
            if (boundsDebounceTimer) clearTimeout(boundsDebounceTimer);
            boundsDebounceTimer = setTimeout(readAndEmitBounds, BOUNDS_DEBOUNCE_MS);
        };

        instance.on('load', () => {
            instance.addSource('flight-trails', {
                type: 'geojson',
                data: { type: 'FeatureCollection', features: [] },
            });

            instance.addSource('flights', {
                type: 'geojson',
                data: { type: 'FeatureCollection', features: [] },
                tolerance: 0.35,
                maxzoom: 14,
            });

            instance.addLayer({
                id: 'flight-trails-glow',
                type: 'line',
                source: 'flight-trails',
                layout: {
                    'line-cap': 'round',
                    'line-join': 'round',
                },
                paint: {
                    'line-color': '#38bdf8',
                    'line-width': 6,
                    'line-opacity': 0.32,
                },
            });

            instance.addLayer({
                id: 'flight-trails',
                type: 'line',
                source: 'flight-trails',
                layout: {
                    'line-cap': 'round',
                    'line-join': 'round',
                },
                paint: {
                    'line-color': '#34d399',
                    'line-width': 2.8,
                    'line-opacity': 0.95,
                },
            });

            // Keep crisp Mapbox vector airplane glyph (U+2708) with map-aligned pitch & bearing
            instance.addLayer({
                id: 'flight-markers',
                type: 'symbol',
                source: 'flights',
                layout: {
                    'text-field': '\u2708',
                    'text-size': [
                        'interpolate',
                        ['linear'],
                        ['zoom'],
                        1.2, 13,
                        3.5, 17,
                        5.5, 22,
                        8,   27,
                        11,  32,
                    ],
                    'text-rotate': ['get', 'rotation'],
                    'text-rotation-alignment': 'map',
                    'text-pitch-alignment': 'map',
                    'text-allow-overlap': true,
                    'text-ignore-placement': true,
                    'text-font': ['Open Sans Regular', 'Arial Unicode MS Regular'],
                },
                paint: {
                    'text-color': '#60a5fa',
                    'text-halo-color': 'rgba(15, 23, 42, 0.75)',
                    'text-halo-width': 1,
                    'text-opacity': 0.95,
                },
            });

            instance.on('mouseenter', 'flight-markers', () => {
                instance.getCanvas().style.cursor = 'pointer';
            });

            instance.on('mouseleave', 'flight-markers', () => {
                instance.getCanvas().style.cursor = '';
            });

            // Prevent canvas/control focus transitions from triggering browser-extension content scripts on zoom
            instance.getCanvas()?.removeAttribute('tabindex');

            setIsMapLoaded(true);
            readAndEmitBounds();
        });

        instance.on('moveend', debouncedEmitBounds);
        instance.addControl(new mapboxgl.NavigationControl({ visualizePitch: true }), 'bottom-right');

        const containerEl = mapContainer.current;
        const preventCtrlFocus = (e) => {
            if (e.target?.closest?.('.mapboxgl-ctrl-group button')) {
                e.preventDefault();
            }
        };
        containerEl?.addEventListener('mousedown', preventCtrlFocus);

        return () => {
            containerEl?.removeEventListener('mousedown', preventCtrlFocus);
            if (boundsDebounceTimer) clearTimeout(boundsDebounceTimer);
            if (animationTimerRef.current) clearInterval(animationTimerRef.current);
            detailAbortRef.current?.abort();
            instance.remove();
            map.current = null;
        };
    }, []);

    // Unified map click handler: selects marker on hit, dismisses popup on empty map background click
    useEffect(() => {
        if (!isMapLoaded || !map.current) return;

        const instance = map.current;
        const handleMapClick = (e) => {
            const features = instance.queryRenderedFeatures(e.point, { layers: ['flight-markers'] });
            if (features.length > 0) {
                const clickedIcao = normalizeIcao24(features[0]?.properties?.icao24);
                if (!clickedIcao) return;
                const flight = validFlightsRef.current.find(
                    (f) => normalizeIcao24(f.icao24) === clickedIcao
                );
                if (flight) {
                    onSelectAircraftRef.current?.(flight.icao24, flight.callsign || flight.icao24);
                    showEnhancedPopupRef.current?.(flight);
                }
            } else if (currentPopup.current?.isOpen()) {
                currentPopup.current.remove();
            }
        };

        instance.on('click', handleMapClick);
        return () => {
            instance.off('click', handleMapClick);
        };
    }, [isMapLoaded]);

    // Dynamically highlight selected aircraft in bright gold on the Mapbox symbol layer
    useEffect(() => {
        if (!isMapLoaded || !map.current?.getLayer('flight-markers')) return;
        const normalizedSelected = normalizeIcao24(selectedAircraft) || '';

        map.current.setPaintProperty('flight-markers', 'text-color', [
            'case',
            ['==', ['get', 'icao24'], normalizedSelected],
            '#fbbf24',
            '#60a5fa',
        ]);

        map.current.setPaintProperty('flight-markers', 'text-halo-width', [
            'case',
            ['==', ['get', 'icao24'], normalizedSelected],
            2,
            1,
        ]);

        if (!normalizedSelected && currentPopup.current?.isOpen()) {
            suppressPopupCloseClear.current = true;
            currentPopup.current.remove();
            suppressPopupCloseClear.current = false;
            selectedFlightIcao.current = null;
            baseTrailCoordinates.current = [];
            liveTrailCoordinates.current = [];
            clearTrailOnMap();
        }
    }, [isMapLoaded, selectedAircraft, clearTrailOnMap]);

    // Ingest new poll snapshot into spherical dead-reckoning state map
    useEffect(() => {
        if (!isMapLoaded || !map.current) return;

        if (validFlights.length === 0) {
            kinematicStatesRef.current.clear();
            map.current.getSource('flights')?.setData({
                type: 'FeatureCollection',
                features: [],
            });
            return;
        }

        const nowMs = Date.now();
        const refServerSec = Number.isFinite(sourceTimestampSec)
            ? sourceTimestampSec
            : Math.floor(nowMs / 1000);

        const nextStates = new Map();

        for (const flight of validFlights) {
            const icao = normalizeIcao24(flight.icao24);
            if (!icao) continue;

            const prev = kinematicStatesRef.current.get(icao);
            const resolvedTrack = resolveFlightTrack(flight, prev);
            const velocityMps = Number.isFinite(flight.velocity) ? flight.velocity : 0;
            const trackRate = Number.isFinite(flight.track_rate) ? flight.track_rate : 0;

            const posAgeSec = Number.isFinite(flight.time_position)
                ? Math.max(0, Math.min(10, refServerSec - flight.time_position))
                : 0;
            const baseEpochMs = nowMs - posAgeSec * 1000;

            let offsetLat = 0;
            let offsetLon = 0;
            let offsetTrack = 0;

            if (prev) {
                const prevRendered = evaluateKinematicState(prev, nowMs);
                const nextImmediate = extrapolatePosition(
                    flight.latitude,
                    flight.longitude,
                    velocityMps,
                    resolvedTrack,
                    posAgeSec,
                    trackRate
                );

                const dLat = prevRendered.latitude - nextImmediate.latitude;
                const dLon = wrapLongitude(prevRendered.longitude - nextImmediate.longitude);

                if (Math.abs(dLat) < 3 && Math.abs(dLon) < 3) {
                    offsetLat = dLat;
                    offsetLon = dLon;
                    offsetTrack = shortestAngleDelta(nextImmediate.track, prevRendered.track);
                }
            }

            nextStates.set(icao, {
                icao,
                flight,
                baseLat: flight.latitude,
                baseLon: flight.longitude,
                baseEpochMs,
                velocity: velocityMps,
                track: resolvedTrack,
                trackRate,
                offsetLat,
                offsetLon,
                offsetTrack,
                blendStartMs: nowMs,
            });
        }

        kinematicStatesRef.current = nextStates;

        // Refresh open popup & authoritative trail history when active flight receives new poll data
        const activeIcao = selectedFlightIcao.current;
        if (activeIcao && nextStates.has(activeIcao)) {
            const activeEntry = nextStates.get(activeIcao);
            const activeFlight = activeEntry.flight;
            const livePos = evaluateKinematicState(activeEntry, nowMs);
            const newPolledCoord = [activeFlight.longitude, activeFlight.latitude];
            const lastBase = baseTrailCoordinates.current[baseTrailCoordinates.current.length - 1];

            if (
                !lastBase ||
                Math.abs(lastBase[0] - newPolledCoord[0]) >= MIN_TRAIL_SEGMENT_DEGREES ||
                Math.abs(lastBase[1] - newPolledCoord[1]) >= MIN_TRAIL_SEGMENT_DEGREES
            ) {
                baseTrailCoordinates.current = [
                    ...baseTrailCoordinates.current.slice(-399),
                    newPolledCoord,
                ];
            }

            liveTrailCoordinates.current = mergeTrailCoordinates(
                baseTrailCoordinates.current,
                [[livePos.longitude, livePos.latitude]]
            );
            setFlightTrailOnMap(liveTrailCoordinates.current);

            if (currentPopup.current?.isOpen()) {
                currentPopup.current.setHTML(
                    buildFlightPopupHtml(activeFlight, {
                        flightInfo: selectedFlightInfoCache.current,
                        loadingRoute: false,
                        trailStatus: {
                            apiWaypointCount: apiTrailWaypointCount.current,
                            liveWaypointCount: liveTrailCoordinates.current.length,
                        },
                    })
                );
            } else {
                updateTrailStatusInPopup();
            }
        }
    }, [validFlights, sourceTimestampSec, isMapLoaded, evaluateKinematicState, setFlightTrailOnMap, updateTrailStatusInPopup]);

    // Throttled 20 Hz kinematic render loop — moves symbols, anchors popup, and extends live trail tip
    useEffect(() => {
        if (!isMapLoaded || !map.current) return;

        const renderTick = () => {
            if (document.visibilityState === 'hidden') return;
            if (!map.current?.getSource('flights')) return;
            if (kinematicStatesRef.current.size === 0) return;

            const nowMs = Date.now();
            const features = [];
            const activeIcao = selectedFlightIcao.current;

            kinematicStatesRef.current.forEach((state, icao) => {
                const pos = evaluateKinematicState(state, nowMs);
                const rotation = trackToSymbolRotation(pos.track);

                features.push({
                    type: 'Feature',
                    properties: {
                        icao24: icao,
                        rotation,
                    },
                    geometry: {
                        type: 'Point',
                        coordinates: [pos.longitude, pos.latitude],
                    },
                });

                if (activeIcao === icao) {
                    if (currentPopup.current?.isOpen()) {
                        currentPopup.current.setLngLat([pos.longitude, pos.latitude]);
                    }

                    // Smoothly extend the live trail tip up to the moving aircraft every TRAIL_HEAD_SYNC_MS
                    if (
                        baseTrailCoordinates.current.length > 0 &&
                        nowMs - lastTrailSyncMsRef.current >= TRAIL_HEAD_SYNC_MS
                    ) {
                        lastTrailSyncMsRef.current = nowMs;
                        const updatedLive = mergeTrailCoordinates(
                            baseTrailCoordinates.current,
                            [[pos.longitude, pos.latitude]]
                        );
                        liveTrailCoordinates.current = updatedLive;
                        setFlightTrailOnMap(updatedLive);
                        updateTrailStatusInPopup();
                    }
                }
            });

            map.current.getSource('flights').setData({
                type: 'FeatureCollection',
                features,
            });
        };

        renderTick();
        animationTimerRef.current = setInterval(renderTick, ANIMATION_FRAME_INTERVAL_MS);

        return () => {
            if (animationTimerRef.current) {
                clearInterval(animationTimerRef.current);
            }
        };
    }, [isMapLoaded, evaluateKinematicState, setFlightTrailOnMap, updateTrailStatusInPopup]);

    return (
        <div className="flight-map-wrapper">
            <div ref={mapContainer} className="map-container" />
        </div>
    );
};

export default FlightMap;
