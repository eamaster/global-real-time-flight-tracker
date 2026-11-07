/**
 * Shared utility library for Flight Tracker backend.
 * Unifies constants, coordinate math, viewport tiling, data transformation,
 * validation, filtering, and simulated fallbacks.
 * Used identically by both server.js (Node.js/Express) and worker.js (Cloudflare Workers).
 */

const {
    resolveOriginCountry,
    adsbCategoryToOpenSky,
    getAircraftModelName,
    getAirlineByCallsign,
} = require('./icaoCountry');

const MIN_ALTITUDE_M = 30;               // ~100 ft — keeps final-approach & helicopter flights while excluding ground clutter
const MIN_SPEED_MPS = 15;                // ~29 kts — keeps slow climbs/helicopters while excluding parked aircraft
const MAX_POSITION_AGE_S = 300;          // 5 minutes
const MAX_BBOX_DEGREES = 80;             // Max span for single OpenSky bbox query
const OVERVIEW_BBOX_THRESHOLD_DEG = 80;  // Switch to global corridor overview above this span
const ADSB_LOL_MAX_RADIUS_NM = 250;      // Local high-density point radius (nm)
const ADSB_LOL_MAX_DIST_NM = 650;        // Safe wide-area radius cap (<300 KB JSON, stays well within Worker 10ms CPU limit)
const OVERVIEW_HUB_RADIUS_NM = 300;      // Corridor radius for global zoom hubs
const MAX_ADSB_TILES = 3;                // Strict cap (<=3 subrequests) to avoid 429s & Worker connection queueing
const MAX_RETURNED_FLIGHTS = 450;        // Compact response payload (~90 KB) for fast transfer on zoom changes
const EARTH_RADIUS_NM = 3440.065;        // Mean Earth radius in nautical miles

/**
 * Curated global aviation corridor centers (300nm radius each) for wide/world zoom levels.
 * Compact radius avoids multi-megabyte upstream JSON payloads and Worker CPU timeouts,
 * while fixed coordinates maximize Cloudflare Edge Cache hit rates across all users.
 */
const GLOBAL_MACRO_SECTORS = [
    { id: 'eu-west',   lat: 50.5, lon:   4.5, radiusNm: OVERVIEW_HUB_RADIUS_NM }, // London / Paris / Amsterdam / Frankfurt
    { id: 'eu-east',   lat: 44.0, lon:  21.0, radiusNm: OVERVIEW_HUB_RADIUS_NM }, // Central-East Europe / Istanbul corridor
    { id: 'us-east',   lat: 40.0, lon: -77.0, radiusNm: OVERVIEW_HUB_RADIUS_NM }, // New York / Washington / Chicago / Toronto
    { id: 'us-west',   lat: 35.5, lon: -118.5, radiusNm: OVERVIEW_HUB_RADIUS_NM }, // Los Angeles / San Francisco / Southwest
    { id: 'me-gulf',   lat: 25.3, lon:  53.0, radiusNm: OVERVIEW_HUB_RADIUS_NM }, // Dubai / Doha / Abu Dhabi / Gulf corridor
    { id: 'asia-east', lat: 34.5, lon: 135.0, radiusNm: OVERVIEW_HUB_RADIUS_NM }, // Tokyo / Osaka / Seoul corridor
    { id: 'asia-se',   lat:  5.0, lon: 102.5, radiusNm: OVERVIEW_HUB_RADIUS_NM }, // Singapore / Kuala Lumpur / Bangkok
    { id: 'asia-in',   lat: 22.0, lon:  77.0, radiusNm: OVERVIEW_HUB_RADIUS_NM }, // Mumbai / Delhi corridor
    { id: 'au-east',   lat: -33.5, lon: 150.5, radiusNm: OVERVIEW_HUB_RADIUS_NM }, // Sydney / Melbourne / Brisbane
    { id: 'latam',     lat: -23.0, lon: -46.5, radiusNm: OVERVIEW_HUB_RADIUS_NM }, // Sao Paulo / Rio de Janeiro
];

const GLOBAL_AVIATION_HUBS = GLOBAL_MACRO_SECTORS;

/**
 * Maps OpenSky numeric aircraft category codes to readable descriptions.
 */
const getAircraftType = (category) => {
    const types = {
        0: 'Unknown',
        1: 'No ADS-B Info',
        2: 'Light (< 15,500 lbs)',
        3: 'Small (15,500 - 75,000 lbs)',
        4: 'Large (75,000 - 300,000 lbs)',
        5: 'High Vortex Large (B-757)',
        6: 'Heavy (> 300,000 lbs)',
        7: 'High Performance (> 5g, 400 kts)',
        8: 'Rotorcraft',
        9: 'Glider / Sailplane',
        10: 'Lighter-than-air',
        11: 'Parachutist / Skydiver',
        12: 'Ultralight / Hang-glider',
        13: 'Reserved',
        14: 'UAV / Drone',
        15: 'Space Vehicle',
        16: 'Emergency Vehicle',
        17: 'Service Vehicle',
        18: 'Point Obstacle',
        19: 'Cluster Obstacle',
        20: 'Line Obstacle',
    };
    return types[category] || 'Unknown';
};

/**
 * Normalize an angle in degrees into [0, 360). Returns null if input is not finite.
 */
const normalizeDegrees = (deg) => {
    if (typeof deg !== 'number' || !Number.isFinite(deg)) return null;
    return ((deg % 360) + 360) % 360;
};

/**
 * Validates coordinate numbers and ranges.
 */
const isValidCoord = (lon, lat) =>
    typeof lon === 'number' && typeof lat === 'number' &&
    Number.isFinite(lon) && Number.isFinite(lat) &&
    lat >= -90 && lat <= 90 &&
    lon >= -180 && lon <= 180;

/**
 * Parse and normalize bounding box parameters from query string values.
 * Clamps to valid geographic bounds and handles wide viewports cleanly without 413 errors.
 */
const parseAndNormalizeBbox = ({ lat_min, lon_min, lat_max, lon_max } = {}) => {
    if (lat_min == null || lon_min == null || lat_max == null || lon_max == null ||
        lat_min === '' || lon_min === '' || lat_max === '' || lon_max === '') {
        return { error: 'Bounding box required. Pass lat_min, lon_min, lat_max, lon_max.', status: 400 };
    }

    const rawMinLat = parseFloat(lat_min);
    const rawMinLon = parseFloat(lon_min);
    const rawMaxLat = parseFloat(lat_max);
    const rawMaxLon = parseFloat(lon_max);

    if (!Number.isFinite(rawMinLat) || !Number.isFinite(rawMinLon) ||
        !Number.isFinite(rawMaxLat) || !Number.isFinite(rawMaxLon)) {
        return { error: 'Invalid bbox parameters — must be finite numbers.', status: 400 };
    }

    // If Mapbox viewport spans >= 360° longitude while zoomed out, clamp to [-180, 180]
    const fullWorldLon = (rawMaxLon - rawMinLon) >= 350;
    const clampedMinLat = Math.max(-85, Math.min(85, Math.min(rawMinLat, rawMaxLat)));
    const clampedMaxLat = Math.max(-85, Math.min(85, Math.max(rawMinLat, rawMaxLat)));
    const clampedMinLon = fullWorldLon ? -180 : Math.max(-180, Math.min(180, Math.min(rawMinLon, rawMaxLon)));
    const clampedMaxLon = fullWorldLon ?  180 : Math.max(-180, Math.min(180, Math.max(rawMinLon, rawMaxLon)));

    const width  = Math.abs(clampedMaxLon - clampedMinLon);
    const height = Math.abs(clampedMaxLat - clampedMinLat);
    const isOverview = width > OVERVIEW_BBOX_THRESHOLD_DEG || height > OVERVIEW_BBOX_THRESHOLD_DEG;

    return {
        bbox: {
            minLat: clampedMinLat,
            maxLat: clampedMaxLat,
            minLon: clampedMinLon,
            maxLon: clampedMaxLon,
            width,
            height,
            isOverview,
        },
        error: null,
        status: 200,
    };
};

/**
 * Transforms a raw OpenSky state vector array into a named, enriched flight object.
 */
const transformState = (state, extra = {}) => {
    const icao24 = state[0] ? String(state[0]).trim().toLowerCase() : null;
    const callsign = state[1] ? String(state[1]).trim() || null : null;
    const lon = state[5] != null ? parseFloat(state[5]) : null;
    const lat = state[6] != null ? parseFloat(state[6]) : null;
    const baroAlt = state[7] != null ? parseFloat(state[7]) : null;
    const geoAlt = state[13] != null ? parseFloat(state[13]) : null;
    const effectiveAltM = baroAlt ?? geoAlt;
    const speed = state[9] != null ? parseFloat(state[9]) : null;
    const rawTrack = state[10] != null ? parseFloat(state[10]) : null;
    const trueTrack = normalizeDegrees(rawTrack);
    const verticalRate = state[11] != null ? parseFloat(state[11]) : null;
    const category = state[17] ?? 0;

    const registration = extra.registration || null;
    const typeCode = extra.type_code || null;
    const originCountry = resolveOriginCountry(state[2], icao24, registration) || 'Unknown';
    const aircraftModel = getAircraftModelName(typeCode);
    const categoryLabel = getAircraftType(category);

    return {
        icao24,
        callsign,
        airline:           extra.airline ?? getAirlineByCallsign(callsign),
        registration,
        type_code:         typeCode,
        aircraft_model:    aircraftModel,
        origin_country:    originCountry,
        time_position:     state[3] != null ? parseInt(state[3], 10) : null,
        last_contact:      state[4] != null ? parseInt(state[4], 10) : null,
        longitude:         lon,
        latitude:          lat,
        baro_altitude:     baroAlt,
        on_ground:         state[8] === true,
        velocity:          speed,
        true_track:        trueTrack,
        true_heading:      normalizeDegrees(extra.true_heading ?? trueTrack),
        track_rate:        Number.isFinite(extra.track_rate) ? extra.track_rate : null,
        vertical_rate:     verticalRate,
        vertical_rate_fpm: verticalRate != null && Number.isFinite(verticalRate)
            ? Math.round(verticalRate * 196.8504)
            : null,
        sensors:           state[12] || [],
        geo_altitude:      geoAlt,
        squawk:            state[14] ? String(state[14]) : null,
        emergency:         extra.emergency || null,
        spi:               state[15] === true,
        position_source:   state[16] != null ? parseInt(state[16], 10) : 0,
        category,
        nav_altitude_ft:   Number.isFinite(extra.nav_altitude_ft) ? Math.round(extra.nav_altitude_ft) : null,
        mach:              Number.isFinite(extra.mach) ? Number(extra.mach.toFixed(3)) : null,
        // Derived convenience fields
        heading:           trueTrack ?? normalizeDegrees(extra.true_heading) ?? 0,
        altitude_ft:       effectiveAltM != null && Number.isFinite(effectiveAltM)
            ? Math.round(effectiveAltM * 3.28084)
            : null,
        speed_kts:         speed != null && Number.isFinite(speed) ? Math.round(speed * 1.94384) : null,
        speed_kmh:         speed != null && Number.isFinite(speed) ? Math.round(speed * 3.6) : null,
        speed_mph:         speed != null && Number.isFinite(speed) ? Math.round(speed * 2.23694) : null,
        aircraft_type:     aircraftModel || categoryLabel,
        emitter_category:  categoryLabel,
    };
};

/**
 * Filter a list of already-transformed flight objects using standard airborne rules.
 */
const filterFlightObjects = (flightObjects, now) => {
    let invalidCoordCount   = 0;
    let groundedCount       = 0;
    let altitudeTooLowCount = 0;
    let stalePosCount       = 0;
    let speedTooLowCount    = 0;

    const flights = flightObjects.filter((flight) => {
        if (!flight || !flight.icao24 || !isValidCoord(flight.longitude, flight.latitude)) {
            invalidCoordCount++;
            return false;
        }
        if (flight.on_ground === true) {
            groundedCount++;
            return false;
        }
        const alt = flight.baro_altitude ?? flight.geo_altitude ?? 0;
        if (alt < MIN_ALTITUDE_M) {
            altitudeTooLowCount++;
            return false;
        }
        if (flight.time_position != null && (now - flight.time_position) > MAX_POSITION_AGE_S) {
            stalePosCount++;
            return false;
        }
        if (flight.velocity !== null && Number.isFinite(flight.velocity) && flight.velocity < MIN_SPEED_MPS) {
            speedTooLowCount++;
            return false;
        }
        return true;
    });

    return {
        flights,
        stats: {
            invalidCoord:   invalidCoordCount,
            onGround:       groundedCount,
            altitudeTooLow: altitudeTooLowCount,
            stalePosition:  stalePosCount,
            speedTooLow:    speedTooLowCount,
        },
    };
};

/**
 * Filters and transforms a list of raw OpenSky state vectors.
 */
const processFlightStates = (rawStates, now = Math.floor(Date.now() / 1000)) => {
    const transformed = (Array.isArray(rawStates) ? rawStates : []).map((s) => transformState(s));
    return filterFlightObjects(transformed, now);
};

/**
 * Great-circle distance in nautical miles between two geographic coordinates.
 */
const greatCircleDistanceNm = (lat1, lon1, lat2, lon2) => {
    const toRad = Math.PI / 180;
    const dLat = (lat2 - lat1) * toRad;
    const dLon = (lon2 - lon1) * toRad;
    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
    return 2 * EARTH_RADIUS_NM * Math.asin(Math.min(1, Math.sqrt(a)));
};

/**
 * Compute center point and exact great-circle corner search radius (nm) for an adsb.lol query.
 */
const bboxCenterAndRadiusNm = (minLat, maxLat, minLon, maxLon) => {
    const centerLat = (minLat + maxLat) / 2;
    const centerLon = (minLon + maxLon) / 2;
    const northCornerNm = greatCircleDistanceNm(centerLat, centerLon, maxLat, maxLon);
    const southCornerNm = greatCircleDistanceNm(centerLat, centerLon, minLat, maxLon);
    const neededNm = Math.ceil(Math.max(northCornerNm, southCornerNm));
    const radiusNm = Math.min(ADSB_LOL_MAX_DIST_NM, Math.max(25, neededNm));
    return { centerLat, centerLon, radiusNm, neededNm };
};

/**
 * Plan quantized adsb.lol query tiles (strictly <= MAX_ADSB_TILES = 3 subrequests):
 * - Local (<= 250nm): 1 quantized point query (0.5° grid, 25nm radius steps)
 * - Medium Regional (250nm..650nm): 1 compact wide-radius query (1° grid, 50nm steps)
 * - Large Continental (650nm..80° span): 2 balanced 550nm circles
 * - Global overview (> 80° span): up to 3 compact 300nm corridor hubs
 * Capping circle radii keeps upstream payloads compact (< 400 KB) and Worker CPU well within 10ms.
 */
const computeAdsbQueryTiles = (minLat, maxLat, minLon, maxLon) => {
    const width = Math.abs(maxLon - minLon);
    const height = Math.abs(maxLat - minLat);
    const centerLat = (minLat + maxLat) / 2;
    const centerLon = (minLon + maxLon) / 2;

    // 1. Wide / Global overview (> 80°): pick up to MAX_ADSB_TILES (3) compact 300nm corridor hubs inside/near bbox
    if (width > OVERVIEW_BBOX_THRESHOLD_DEG || height > OVERVIEW_BBOX_THRESHOLD_DEG) {
        const margin = 8;
        const inView = GLOBAL_MACRO_SECTORS.filter(
            (s) => s.lat >= (minLat - margin) && s.lat <= (maxLat + margin) &&
                   s.lon >= (minLon - margin) && s.lon <= (maxLon + margin)
        );
        const pool = inView.length > 0 ? inView : GLOBAL_MACRO_SECTORS;
        const ranked = pool
            .map((sector) => ({
                sector,
                distNm: greatCircleDistanceNm(centerLat, centerLon, sector.lat, sector.lon),
            }))
            .sort((a, b) => a.distNm - b.distNm)
            .slice(0, MAX_ADSB_TILES);

        return {
            mode: 'overview',
            tiles: ranked.map(({ sector }) => ({
                key: `macro:${sector.id}`,
                lat: sector.lat,
                lon: sector.lon,
                radiusNm: sector.radiusNm,
            })),
        };
    }

    // 2. Local viewport (neededNm <= 250nm): 1 tight circle
    const single = bboxCenterAndRadiusNm(minLat, maxLat, minLon, maxLon);
    if (single.neededNm <= ADSB_LOL_MAX_RADIUS_NM) {
        const qLat = Math.round(single.centerLat * 2) / 2;
        const qLon = Math.round(single.centerLon * 2) / 2;
        const bufferedRadius = Math.min(ADSB_LOL_MAX_RADIUS_NM, single.neededNm + 25);
        const qRadius = Math.min(ADSB_LOL_MAX_RADIUS_NM, Math.ceil(bufferedRadius / 25) * 25);
        return {
            mode: 'local',
            tiles: [{
                key: `pt:${qLat.toFixed(1)}:${qLon.toFixed(1)}:${qRadius}`,
                lat: qLat,
                lon: qLon,
                radiusNm: qRadius,
            }],
        };
    }

    // 3. Medium Regional viewport (250nm < neededNm <= 650nm): 1 compact wide-radius query
    if (single.neededNm <= ADSB_LOL_MAX_DIST_NM) {
        const qLat = Math.max(-85, Math.min(85, Math.round(single.centerLat)));
        const qLon = Math.max(-180, Math.min(180, Math.round(single.centerLon)));
        const bufferedRadius = Math.min(ADSB_LOL_MAX_DIST_NM, single.neededNm + 50);
        const qRadius = Math.min(ADSB_LOL_MAX_DIST_NM, Math.ceil(bufferedRadius / 50) * 50);
        return {
            mode: 'regional',
            tiles: [{
                key: `reg:${qLat}:${qLon}:${qRadius}`,
                lat: qLat,
                lon: qLon,
                radiusNm: qRadius,
            }],
        };
    }

    // 4. Large Continental viewport (neededNm > 650nm within <=80° span): 2 balanced 550nm circles
    const splitHorizontally = width >= height;
    const halves = splitHorizontally
        ? [
            { lat: centerLat, lon: minLon + width * 0.27 },
            { lat: centerLat, lon: minLon + width * 0.73 },
        ]
        : [
            { lat: minLat + height * 0.27, lon: centerLon },
            { lat: minLat + height * 0.73, lon: centerLon },
        ];

    const continentalRadius = 550;
    return {
        mode: 'regional',
        tiles: halves.slice(0, 2).map((pt) => {
            const qLat = Math.max(-85, Math.min(85, Math.round(pt.lat / 2) * 2));
            const qLon = Math.max(-180, Math.min(180, Math.round(pt.lon / 2) * 2));
            return {
                key: `reg:${qLat}:${qLon}:${continentalRadius}`,
                lat: qLat,
                lon: qLon,
                radiusNm: continentalRadius,
            };
        }),
    };
};

/**
 * Map adsb.lol source type string to OpenSky position_source code.
 */
const mapAdsbPositionSource = (ac) => {
    const src = typeof ac?.type === 'string' ? ac.type.toLowerCase() : '';
    if (src.includes('mlat') || (Array.isArray(ac?.mlat) && ac.mlat.length > 0)) return 2; // MLAT
    if (src.includes('tisb')) return 1; // ASTERIX / TIS-B
    if (src.includes('flarm')) return 3; // FLARM
    return 0; // ADS-B
};

/**
 * Convert one adsb.lol aircraft record into an OpenSky-style state vector array
 * (kept for backwards compatibility with callers/tests).
 */
const adsbLolToOpenSkyState = (ac, now = Math.floor(Date.now() / 1000)) => {
    const lat = ac?.lat ?? ac?.lastPosition?.lat;
    const lon = ac?.lon ?? ac?.lastPosition?.lon;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;

    const onGround = ac.alt_baro === 'ground' || ac.alt_baro === 0;
    const baroAltM = typeof ac.alt_baro === 'number' ? ac.alt_baro * 0.3048 : null;
    const geoAltM  = typeof ac.alt_geom === 'number' ? ac.alt_geom * 0.3048 : null;
    const speedKts = typeof ac.gs === 'number' ? ac.gs : (typeof ac.tas === 'number' ? ac.tas : null);
    const velocity = speedKts != null ? speedKts * 0.514444 : null;
    const track = typeof ac.track === 'number'
        ? ac.track
        : (typeof ac.true_heading === 'number'
            ? ac.true_heading
            : (typeof ac.calc_track === 'number'
                ? ac.calc_track
                : (typeof ac.mag_heading === 'number' ? ac.mag_heading : null)));
    const seenPos = ac.seen_pos ?? ac.lastPosition?.seen_pos ?? ac.seen ?? 0;
    const timePosition = now - Math.max(0, Math.floor(seenPos));
    const fpm = typeof ac.baro_rate === 'number'
        ? ac.baro_rate
        : (typeof ac.geom_rate === 'number' ? ac.geom_rate : null);
    const verticalRateMps = fpm != null ? fpm * 0.00508 : null;
    const icao24 = (ac.hex || '').trim().toLowerCase();
    const registration = typeof ac.r === 'string' ? ac.r.trim() : null;
    const originCountry = resolveOriginCountry(null, icao24, registration);

    return [
        icao24,
        ac.flight ? String(ac.flight).trim() : null,
        originCountry,
        timePosition,
        now - Math.max(0, Math.floor(ac.seen ?? seenPos)),
        lon,
        lat,
        baroAltM,
        onGround,
        velocity,
        track,
        verticalRateMps,
        [],
        geoAltM,
        ac.squawk ? String(ac.squawk) : null,
        ac.spi === 1,
        mapAdsbPositionSource(ac),
        adsbCategoryToOpenSky(ac.category),
    ];
};

/**
 * Convert one adsb.lol aircraft record into our full enriched flight object,
 * preserving registration, ICAO model, Mach, heading, turn rate, and target altitude.
 */
const adsbLolToFlightObject = (ac, now = Math.floor(Date.now() / 1000)) => {
    const state = adsbLolToOpenSkyState(ac, now);
    if (!state) return null;

    const registration = typeof ac.r === 'string' && ac.r.trim() ? ac.r.trim() : null;
    const typeCode = typeof ac.t === 'string' && ac.t.trim() ? ac.t.trim().toUpperCase() : null;
    const navAlt = typeof ac.nav_altitude_mcp === 'number'
        ? ac.nav_altitude_mcp
        : (typeof ac.nav_altitude_fms === 'number' ? ac.nav_altitude_fms : null);
    const emergency = (typeof ac.emergency === 'string' && ac.emergency !== 'none') ? ac.emergency : null;

    return transformState(state, {
        registration,
        type_code: typeCode,
        true_heading: typeof ac.true_heading === 'number' ? ac.true_heading : ac.mag_heading,
        track_rate: typeof ac.track_rate === 'number' ? ac.track_rate : null,
        nav_altitude_ft: navAlt,
        mach: typeof ac.mach === 'number' ? ac.mach : null,
        emergency,
    });
};

/**
 * Deduplicate flights by normalized ICAO24 (preferring fresher position timestamps)
 * and cap total count cleanly when zoomed far out.
 */
const dedupeAndLimitFlights = (flights, maxCount = MAX_RETURNED_FLIGHTS) => {
    const byIcao = new Map();
    for (const f of flights) {
        if (!f || !f.icao24) continue;
        const existing = byIcao.get(f.icao24);
        if (!existing || (f.time_position ?? 0) >= (existing.time_position ?? 0)) {
            byIcao.set(f.icao24, f);
        }
    }

    const unique = Array.from(byIcao.values());
    if (unique.length <= maxCount) return unique;

    // Prioritize flights with known callsigns & higher cruise altitudes so wide views look natural
    unique.sort((a, b) => {
        const aHasCallsign = a.callsign ? 1 : 0;
        const bHasCallsign = b.callsign ? 1 : 0;
        if (bHasCallsign !== aHasCallsign) return bHasCallsign - aHasCallsign;
        return (b.baro_altitude ?? 0) - (a.baro_altitude ?? 0);
    });
    return unique.slice(0, maxCount);
};

const MAX_TRACK_WAYPOINTS = 350;
const LEG_BREAK_GAP_SECONDS = 2_700; // 45-minute silence marks a new flight leg

/**
 * Convert globe.adsb.lol trace payloads (trace_full + trace_recent) into our unified
 * OpenSky-compatible track schema: { icao24, callsign, startTime, endTime, path },
 * where each path item is [timeSec, lat, lon, baroAltMeters, trueTrackDeg, onGround].
 */
const parseAdsbTraceToTrack = (icao24, fullPayload, recentPayload = null) => {
    const normalizedIcao = String(icao24 || '').trim().toLowerCase();
    const rawEntries = [];
    let callsign = null;

    const collectFromPayload = (payload) => {
        if (!payload || !Array.isArray(payload.trace)) return;
        const baseTs = Number(payload.timestamp) || 0;
        for (const pt of payload.trace) {
            if (!Array.isArray(pt) || pt.length < 6) continue;
            const lat = pt[1];
            const lon = pt[2];
            if (!isValidCoord(lon, lat)) continue;

            const timeSec = Math.round(baseTs + (Number(pt[0]) || 0));
            const onGround = pt[3] === 'ground';
            const baroAltM = typeof pt[3] === 'number' && Number.isFinite(pt[3])
                ? Math.round(pt[3] * 0.3048)
                : null;
            const track = typeof pt[5] === 'number' && Number.isFinite(pt[5])
                ? normalizeDegrees(pt[5])
                : null;
            const flags = Number(pt[6]) || 0;
            const metaObj = pt[8] && typeof pt[8] === 'object' ? pt[8] : null;
            if (metaObj?.flight && typeof metaObj.flight === 'string' && metaObj.flight.trim()) {
                callsign = metaObj.flight.trim();
            }

            rawEntries.push({
                timeSec,
                lat,
                lon,
                baroAltM,
                track,
                onGround,
                isNewLeg: (flags & 2) !== 0,
            });
        }
    };

    collectFromPayload(fullPayload);
    collectFromPayload(recentPayload);

    if (rawEntries.length === 0) {
        return { icao24: normalizedIcao, callsign: null, startTime: null, endTime: null, path: [] };
    }

    rawEntries.sort((a, b) => a.timeSec - b.timeSec);

    // Deduplicate identical timestamps and locate the start of the active flight leg
    const deduped = [];
    for (const item of rawEntries) {
        const prev = deduped[deduped.length - 1];
        if (prev && prev.timeSec === item.timeSec) {
            deduped[deduped.length - 1] = { ...item, isNewLeg: prev.isNewLeg || item.isNewLeg };
        } else {
            deduped.push(item);
        }
    }

    let legStartIdx = 0;
    for (let i = 1; i < deduped.length; i++) {
        const gapSec = deduped[i].timeSec - deduped[i - 1].timeSec;
        if (deduped[i].isNewLeg || gapSec > LEG_BREAK_GAP_SECONDS) {
            legStartIdx = i;
        }
    }

    const activeLeg = deduped.slice(legStartIdx);
    let sampled = activeLeg;

    if (activeLeg.length > MAX_TRACK_WAYPOINTS) {
        const tailKeep = 45;
        const headPool = activeLeg.slice(0, activeLeg.length - tailKeep);
        const tail = activeLeg.slice(-tailKeep);
        const targetHead = MAX_TRACK_WAYPOINTS - tailKeep;
        const stride = Math.max(1, Math.floor(headPool.length / targetHead));

        const reduced = [headPool[0]];
        for (let i = 1; i < headPool.length - 1; i++) {
            const prevKept = reduced[reduced.length - 1];
            const curr = headPool[i];
            const trackDiff = (prevKept.track != null && curr.track != null)
                ? Math.min(Math.abs(curr.track - prevKept.track), 360 - Math.abs(curr.track - prevKept.track))
                : 0;
            if (i % stride === 0 || trackDiff >= 6) {
                reduced.push(curr);
            }
        }
        if (headPool.length > 1) {
            reduced.push(headPool[headPool.length - 1]);
        }
        sampled = [...reduced.slice(0, targetHead), ...tail];
    }

    const path = sampled.map((e) => [e.timeSec, e.lat, e.lon, e.baroAltM, e.track, e.onGround]);
    return {
        icao24: normalizedIcao,
        callsign,
        startTime: sampled[0]?.timeSec ?? null,
        endTime: sampled[sampled.length - 1]?.timeSec ?? null,
        path,
    };
};

/**
 * Build a flights API payload from adsb.lol aircraft array(s) filtered to the requested bbox.
 */
const buildAdsbLolResponse = (aircraft, minLat, maxLat, minLon, maxLon, extraMeta = {}) => {
    const now = Math.floor(Date.now() / 1000);
    // Fast pre-filter before full object allocation to keep Worker CPU < 3ms on dense sectors
    const isAirborneInBbox = (ac) => {
        if (!ac || ac.alt_baro === 'ground' || ac.alt_baro === 0) return false;
        if (typeof ac.alt_baro === 'number' && ac.alt_baro < 100) return false;
        if (typeof ac.gs === 'number' && ac.gs < 29) return false;
        const lat = ac.lat ?? ac.lastPosition?.lat;
        const lon = ac.lon ?? ac.lastPosition?.lon;
        return Number.isFinite(lat) && Number.isFinite(lon) &&
            lat >= minLat && lat <= maxLat &&
            lon >= minLon && lon <= maxLon;
    };

    const transformed = (aircraft || [])
        .filter(isAirborneInBbox)
        .map((ac) => adsbLolToFlightObject(ac, now))
        .filter(Boolean);

    const { flights: validFlights } = filterFlightObjects(transformed, now);
    const flights = dedupeAndLimitFlights(validFlights, MAX_RETURNED_FLIGHTS);

    return {
        flights,
        _fallback: false,
        _message: null,
        _meta: {
            coverageMode: extraMeta.coverageMode || 'local',
            sourceTimestamp: now,
        },
        timestamp: Date.now(),
    };
};

/**
 * Deterministic-feeling fallback flights only used when ALL live upstream sources fail.
 */
const generateFallbackFlights = (minLat, maxLat, minLon, maxLon) => {
    const sampleFlights = [];
    const numFlights = 20;
    const now = Math.floor(Date.now() / 1000);

    const templates = [
        { hex: '3c658a', callsign: 'DLH400', country: 'Germany', cat: 6, alt: 10972, spd: 245, hdg: 288 },
        { hex: '4009f1', callsign: 'BAW117', country: 'United Kingdom', cat: 6, alt: 11582, spd: 252, hdg: 282 },
        { hex: '394a01', callsign: 'AFR006', country: 'France', cat: 6, alt: 10668, spd: 240, hdg: 292 },
        { hex: '4bb142', callsign: 'THY1951', country: 'Turkey', cat: 6, alt: 11277, spd: 238, hdg: 305 },
        { hex: 'a835af', callsign: 'UAL901', country: 'United States', cat: 6, alt: 10363, spd: 248, hdg: 68 },
        { hex: '484130', callsign: 'KLM641', country: 'Netherlands', cat: 6, alt: 10972, spd: 244, hdg: 285 },
        { hex: '4ca7b5', callsign: 'RYR42A', country: 'Ireland', cat: 4, alt: 9753, spd: 222, hdg: 145 },
        { hex: '4b1804', callsign: 'SWR160', country: 'Switzerland', cat: 6, alt: 11887, spd: 255, hdg: 58 },
    ];

    const latSpan = Math.max(2, maxLat - minLat);
    const lonSpan = Math.max(2, maxLon - minLon);

    for (let i = 0; i < numFlights; i++) {
        const tpl = templates[i % templates.length];
        const fracLat = ((i * 0.37 + 0.15) % 0.85) + 0.07;
        const fracLon = ((i * 0.53 + 0.11) % 0.85) + 0.07;
        const lat = Math.max(-80, Math.min(80, minLat + fracLat * latSpan));
        const lon = Math.max(-179, Math.min(179, minLon + fracLon * lonSpan));

        sampleFlights.push([
            `f000${i.toString(16).padStart(2, '0')}`,
            `${tpl.callsign}${i > 7 ? i : ''}`,
            tpl.country,
            now,
            now,
            lon,
            lat,
            tpl.alt,
            false,
            tpl.spd,
            (tpl.hdg + i * 19) % 360,
            0,
            [],
            tpl.alt + 120,
            '1000',
            false,
            0,
            tpl.cat,
        ]);
    }

    const { flights } = processFlightStates(sampleFlights, now);

    return {
        flights,
        _fallback: true,
        _message: 'Live ADS-B feeds temporarily unreachable. Showing simulated flights.',
        _meta: {
            coverageMode: 'fallback',
            sourceTimestamp: now,
        },
        timestamp: Date.now(),
    };
};

module.exports = {
    MIN_ALTITUDE_M,
    MIN_SPEED_MPS,
    MAX_POSITION_AGE_S,
    MAX_BBOX_DEGREES,
    OVERVIEW_BBOX_THRESHOLD_DEG,
    ADSB_LOL_MAX_RADIUS_NM,
    ADSB_LOL_MAX_DIST_NM,
    MAX_ADSB_TILES,
    MAX_RETURNED_FLIGHTS,
    GLOBAL_MACRO_SECTORS,
    GLOBAL_AVIATION_HUBS,
    getAircraftType,
    normalizeDegrees,
    isValidCoord,
    greatCircleDistanceNm,
    parseAndNormalizeBbox,
    transformState,
    filterFlightObjects,
    processFlightStates,
    bboxCenterAndRadiusNm,
    computeAdsbQueryTiles,
    adsbLolToOpenSkyState,
    adsbLolToFlightObject,
    dedupeAndLimitFlights,
    parseAdsbTraceToTrack,
    buildAdsbLolResponse,
    generateFallbackFlights,
};
