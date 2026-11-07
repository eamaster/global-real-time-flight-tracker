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
    MAX_EXTRAPOLATION_SECONDS,
    CORRECTION_BLEND_MS,
} from '../config/appConfig';
import {
    trackPathToCoordinates,
    hasDrawableTrail,
    getTrailStatusMessage,
    trailStatusClass,
    normalizeIcao24,
    recordFlightPositions,
    getRecordedTrail,
    mergeTrailCoordinates,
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

    const clearTrailOnMap = useCallback(() => {
        if (map.current?.getSource('flight-trails')) {
            map.current.getSource('flight-trails').setData({
                type: 'FeatureCollection',
                features: [],
            });
        }
    }, []);

    const setFlightTrailOnMap = useCallback((coordinates) => {
        if (!map.current?.getSource('flight-trails')) return;
        if (!hasDrawableTrail(coordinates)) {
            clearTrailOnMap();
            return;
        }
        map.current.getSource('flight-trails').setData({
            type: 'FeatureCollection',
            features: [{
                type: 'Feature',
                geometry: { type: 'LineString', coordinates },
            }],
        });
    }, [clearTrailOnMap]);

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

    // Open and enrich popup for a clicked/searched flight (race-condition safe)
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

        // Seed trail immediately from client poll history so user gets instant visual feedback
        const polledTrail = getRecordedTrail(flightPositionHistory.current, icao);
        const initialTrail = mergeTrailCoordinates(polledTrail, [[flight.longitude, flight.latitude]]);
        liveTrailCoordinates.current = initialTrail;
        setFlightTrailOnMap(initialTrail);

        const initialTrailStatus = {
            apiWaypointCount: 0,
            liveWaypointCount: initialTrail.length,
        };

        const popup = new mapboxgl.Popup({
            offset: 18,
            closeButton: true,
            closeOnClick: true,
            maxWidth: '340px',
            className: 'aviation-mapbox-popup',
        })
            .setLngLat([flight.longitude, flight.latitude])
            .setHTML(buildFlightPopupHtml(flight, { loadingRoute: true, trailStatus: initialTrailStatus }))
            .addTo(map.current);

        currentPopup.current = popup;

        popup.on('close', () => {
            if (suppressPopupCloseClear.current) return;
            detailAbortRef.current?.abort();
            selectedFlightIcao.current = null;
            selectedFlightInfoCache.current = null;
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

            // Guard against race condition if user clicked another aircraft or closed popup while awaiting
            if (detailController.signal.aborted || selectedFlightIcao.current !== icao) return;

            selectedFlightInfoCache.current = flightInfo;
            const trackPath = Array.isArray(track?.path) ? track.path : [];
            const apiCoordinates = trackPathToCoordinates(trackPath);
            const latestPolled = getRecordedTrail(flightPositionHistory.current, icao);
            const latestFlight = validFlightsRef.current.find((f) => normalizeIcao24(f.icao24) === icao) || flight;

            const mergedCoordinates = mergeTrailCoordinates(
                apiCoordinates,
                latestPolled,
                [[latestFlight.longitude, latestFlight.latitude]]
            );

            apiTrailWaypointCount.current = apiCoordinates.length;
            liveTrailCoordinates.current = mergedCoordinates;
            setFlightTrailOnMap(mergedCoordinates);

            const trailStatus = {
                apiWaypointCount: apiCoordinates.length,
                liveWaypointCount: mergedCoordinates.length,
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
            if (!isCallerAbortError(err, detailController.signal)) {
                console.error('[Popup] Failed to load extended flight details:', err);
            }
        }
    }, [clearTrailOnMap, setFlightTrailOnMap]);

    const showEnhancedPopupRef = useRef(showEnhancedPopup);
    showEnhancedPopupRef.current = showEnhancedPopup;

    // Expose imperative map actions (resetView, flyToFlight) to parent without window reload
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
                paint: {
                    'line-color': '#38bdf8',
                    'line-width': 5,
                    'line-opacity': 0.22,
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
                    'line-width': 2.5,
                    'line-opacity': 0.9,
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

            setIsMapLoaded(true);
            readAndEmitBounds();
        });

        instance.on('moveend', debouncedEmitBounds);
        instance.addControl(new mapboxgl.NavigationControl({ visualizePitch: true }), 'bottom-right');

        return () => {
            if (boundsDebounceTimer) clearTimeout(boundsDebounceTimer);
            if (animationTimerRef.current) clearInterval(animationTimerRef.current);
            instance.remove();
            map.current = null;
        };
    }, []);

    // Click handler for aircraft markers on the map
    useEffect(() => {
        if (!isMapLoaded || !map.current) return;

        const handleMarkerClick = (e) => {
            const clickedIcao = normalizeIcao24(e.features?.[0]?.properties?.icao24);
            if (!clickedIcao) return;

            const flight = validFlightsRef.current.find(
                (f) => normalizeIcao24(f.icao24) === clickedIcao
            );
            if (flight) {
                onSelectAircraftRef.current?.(flight.icao24, flight.callsign || flight.icao24);
                showEnhancedPopupRef.current?.(flight);
            }
        };

        const instance = map.current;
        instance.on('click', 'flight-markers', handleMarkerClick);
        return () => {
            instance.off('click', 'flight-markers', handleMarkerClick);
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
            clearTrailOnMap();
        }
    }, [isMapLoaded, selectedAircraft, clearTrailOnMap]);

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
        const ease = t * t; // Smooth quadratic decay of residual poll error
        return {
            latitude: Math.max(-85, Math.min(85, projected.latitude + state.offsetLat * ease)),
            longitude: wrapLongitude(projected.longitude + state.offsetLon * ease),
            track: normalizeAngle(projected.track + state.offsetTrack * ease) ?? projected.track,
        };
    }, []);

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

            // Compensate for upstream position age (bounded 0..10s) without client clock-skew sensitivity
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

                // Smoothly blend small telemetry corrections; snap only if aircraft jumped > 3°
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

        // Refresh open popup & live trail when active flight receives new poll data
        const activeIcao = selectedFlightIcao.current;
        if (activeIcao && nextStates.has(activeIcao)) {
            const activeEntry = nextStates.get(activeIcao);
            const activeFlight = activeEntry.flight;
            const newCoord = [activeFlight.longitude, activeFlight.latitude];
            const lastCoord = liveTrailCoordinates.current[liveTrailCoordinates.current.length - 1];

            if (
                !lastCoord ||
                Math.abs(lastCoord[0] - newCoord[0]) > MIN_TRAIL_SEGMENT_DEGREES ||
                Math.abs(lastCoord[1] - newCoord[1]) > MIN_TRAIL_SEGMENT_DEGREES
            ) {
                liveTrailCoordinates.current = [
                    ...liveTrailCoordinates.current.slice(-119),
                    newCoord,
                ];
                setFlightTrailOnMap(liveTrailCoordinates.current);
            }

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

    // Throttled 20 Hz kinematic render loop (pauses automatically when browser tab is hidden)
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

                // Keep open popup smoothly anchored to the moving aircraft
                if (activeIcao === icao && currentPopup.current?.isOpen()) {
                    currentPopup.current.setLngLat([pos.longitude, pos.latitude]);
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
    }, [isMapLoaded, evaluateKinematicState]);

    return (
        <div className="flight-map-wrapper">
            <div ref={mapContainer} className="map-container" />
        </div>
    );
};

export default FlightMap;
