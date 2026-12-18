import { MAX_CACHED_POSITION_AGE_SEC, MAX_EXTRAPOLATION_SECONDS, OVERVIEW_BBOX_THRESHOLD_DEG } from '../config/appConfig.js';

/**
 * Flight kinematics, spherical dead-reckoning, trail management, and telemetry formatters.
 */

const EARTH_RADIUS_M = 6_371_000;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/** Minimum coordinate delta (degrees) before appending a new trail point (~8 m). */
export const MIN_TRAIL_SEGMENT_DEGREES = 0.00008;

/** Max stored poll snapshots per aircraft. */
export const MAX_RECORDED_TRAIL_POINTS = 80;

/** Vertical rate threshold (m/s) below which flight is considered level (~100 ft/min). */
export const LEVEL_FLIGHT_THRESHOLD_MPS = 0.5;

export function escapeHtml(value) {
    if (value == null) return '';
    return String(value).replace(/[&<>"']/g, (ch) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    }[ch]));
}

export function normalizeIcao24(icao24) {
    if (icao24 == null || typeof icao24 !== 'string') return null;
    const trimmed = icao24.trim().toLowerCase();
    if (!/^[0-9a-f]{1,6}$/.test(trimmed)) return null;
    return trimmed.padStart(6, '0');
}

/** Normalize angle into [0, 360). */
export function normalizeAngle(deg) {
    if (typeof deg !== 'number' || !Number.isFinite(deg)) return null;
    return ((deg % 360) + 360) % 360;
}

/** Wrap longitude into [-180, 180]. */
export function wrapLongitude(lon) {
    if (typeof lon !== 'number' || !Number.isFinite(lon)) return 0;
    return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/** Shortest signed angular difference (toDeg - fromDeg) in [-180, 180]. */
export function shortestAngleDelta(fromDeg, toDeg) {
    const a = normalizeAngle(fromDeg) ?? 0;
    const b = normalizeAngle(toDeg) ?? 0;
    let diff = b - a;
    if (diff > 180) diff -= 360;
    if (diff < -180) diff += 360;
    return diff;
}

/** Smoothly interpolate between two angles across 0°/360° seam. */
export function interpolateAngle(fromDeg, toDeg, t) {
    const clampedT = Math.max(0, Math.min(1, t));
    return normalizeAngle((normalizeAngle(fromDeg) ?? 0) + shortestAngleDelta(fromDeg, toDeg) * clampedT) ?? 0;
}

/**
 * Convert geographic true track [0..360, 0 = North] to Mapbox symbol rotation.
 * Unicode glyph U+2708 (✈) naturally points East (90°), so subtracting 90° aligns the nose with North at 0°.
 */
export function trackToSymbolRotation(trackDeg) {
    const norm = normalizeAngle(trackDeg) ?? 0;
    return norm - 90;
}

/**
 * Compute initial great-circle forward azimuth (0..360°) between two coordinates.
 * Returns null if the points are virtually identical (< ~15m).
 */
export function computeBearing(lat1, lon1, lat2, lon2) {
    if (!Number.isFinite(lat1) || !Number.isFinite(lon1) || !Number.isFinite(lat2) || !Number.isFinite(lon2)) {
        return null;
    }
    const dLon = wrapLongitude(lon2 - lon1);
    const dLat = lat2 - lat1;
    if (Math.abs(dLat) < 0.00015 && Math.abs(dLon) < 0.00015) return null;

    const phi1 = lat1 * DEG_TO_RAD;
    const phi2 = lat2 * DEG_TO_RAD;
    const deltaLambda = dLon * DEG_TO_RAD;

    const y = Math.sin(deltaLambda) * Math.cos(phi2);
    const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(deltaLambda);
    return normalizeAngle(Math.atan2(y, x) * RAD_TO_DEG);
}

/**
 * Resolve best true course / heading for an aircraft using:
 * 1) Reported true_track (Course Over Ground)
 * 2) Reported true_heading
 * 3) Computed spherical bearing from previous known position -> current position
 * 4) Previous known track
 */
export function resolveFlightTrack(flight, prevState = null) {
    const directTrack = normalizeAngle(flight?.true_track);
    if (directTrack !== null) return directTrack;

    const heading = normalizeAngle(flight?.true_heading);
    if (heading !== null) return heading;

    if (prevState && Number.isFinite(prevState.baseLat) && Number.isFinite(prevState.baseLon)) {
        const derived = computeBearing(
            prevState.baseLat,
            prevState.baseLon,
            flight?.latitude,
            flight?.longitude
        );
        if (derived !== null) return derived;
    }

    const fallbackHeading = normalizeAngle(flight?.heading);
    if (fallbackHeading !== null && fallbackHeading !== 0) return fallbackHeading;

    if (prevState && Number.isFinite(prevState.track)) {
        return prevState.track;
    }

    return fallbackHeading ?? 0;
}

/**
 * Extrapolate aircraft position forward along a great-circle path using ground speed (m/s),
 * true track (deg), and optional turn rate (deg/s, damped for stability).
 */
export function extrapolatePosition(lat, lon, velocityMps, trackDeg, dtSeconds, trackRateDegPerSec = 0) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        return { latitude: 0, longitude: 0, track: 0 };
    }
    if (!Number.isFinite(velocityMps) || velocityMps <= 1 || !Number.isFinite(dtSeconds) || dtSeconds <= 0) {
        return { latitude: lat, longitude: lon, track: normalizeAngle(trackDeg) ?? 0 };
    }

    // Apply gentle turn-rate projection capped to ±12° total so turns stay smooth without spiralling
    const safeTurnRate = Number.isFinite(trackRateDegPerSec)
        ? Math.max(-1.5, Math.min(1.5, trackRateDegPerSec))
        : 0;
    const deltaTrack = Math.max(-12, Math.min(12, safeTurnRate * dtSeconds));
    const avgTrack = normalizeAngle((trackDeg ?? 0) + deltaTrack * 0.5) ?? 0;
    const endTrack = normalizeAngle((trackDeg ?? 0) + deltaTrack) ?? 0;

    const angularDist = (velocityMps * dtSeconds) / EARTH_RADIUS_M;
    const phi1 = lat * DEG_TO_RAD;
    const lambda1 = lon * DEG_TO_RAD;
    const theta = avgTrack * DEG_TO_RAD;

    const sinPhi1 = Math.sin(phi1);
    const cosPhi1 = Math.cos(phi1);
    const sinDelta = Math.sin(angularDist);
    const cosDelta = Math.cos(angularDist);

    const sinPhi2 = Math.max(-1, Math.min(1, sinPhi1 * cosDelta + cosPhi1 * sinDelta * Math.cos(theta)));
    const phi2 = Math.asin(sinPhi2);
    const y = Math.sin(theta) * sinDelta * cosPhi1;
    const x = cosDelta - sinPhi1 * sinPhi2;
    const lambda2 = lambda1 + Math.atan2(y, x);

    return {
        latitude: Math.max(-85, Math.min(85, phi2 * RAD_TO_DEG)),
        longitude: wrapLongitude(lambda2 * RAD_TO_DEG),
        track: endTrack,
    };
}

/**
 * Quantize viewport bounds outward to 0.5° increments for HTTP/Edge cache efficiency
 * and seamless panning buffer.
 */
export function quantizeBounds(bounds) {
    if (!bounds) return null;
    const latMin = Math.max(-85, Math.min(85, Math.floor(bounds.lat_min * 2) / 2));
    const latMax = Math.max(-85, Math.min(85, Math.ceil(bounds.lat_max * 2) / 2));
    const fullWorld = (bounds.lon_max - bounds.lon_min) >= 350;
    const lonMin = fullWorld ? -180 : Math.max(-180, Math.min(180, Math.floor(bounds.lon_min * 2) / 2));
    const lonMax = fullWorld ? 180 : Math.max(-180, Math.min(180, Math.ceil(bounds.lon_max * 2) / 2));
    return { lat_min: latMin, lon_min: lonMin, lat_max: latMax, lon_max: lonMax };
}

/** @param {unknown[][]} path OpenSky path: [time, lat, lon, alt, track, onGround] */
export function trackPathToCoordinates(path) {
    return (Array.isArray(path) ? path : [])
        .filter((p) => p != null && Number.isFinite(p[1]) && Number.isFinite(p[2]))
        .map((p) => [p[2], p[1]]);
}

export function hasDrawableTrail(coordinates) {
    return Array.isArray(coordinates) && coordinates.length > 1;
}

export function recordFlightPositions(historyMap, flights) {
    if (!historyMap || !Array.isArray(flights)) return;

    // Prune map size if thousands of unique flights accumulate over long sessions
    if (historyMap.size > 4000) {
        const activeIds = new Set(flights.map((f) => normalizeIcao24(f?.icao24)).filter(Boolean));
        for (const key of historyMap.keys()) {
            if (!activeIds.has(key)) {
                historyMap.delete(key);
                if (historyMap.size <= 2500) break;
            }
        }
    }

    flights.forEach((flight) => {
        const icao = normalizeIcao24(flight?.icao24);
        if (!icao || !Number.isFinite(flight.longitude) || !Number.isFinite(flight.latitude)) return;

        const point = [flight.longitude, flight.latitude];
        const trail = historyMap.get(icao) ?? [];
        const last = trail[trail.length - 1];

        if (
            last &&
            Math.abs(last[0] - point[0]) < MIN_TRAIL_SEGMENT_DEGREES &&
            Math.abs(last[1] - point[1]) < MIN_TRAIL_SEGMENT_DEGREES
        ) {
            return;
        }

        const next = [...trail, point];
        historyMap.set(icao, next.length > MAX_RECORDED_TRAIL_POINTS ? next.slice(-MAX_RECORDED_TRAIL_POINTS) : next);
    });
}

export function getRecordedTrail(historyMap, icao24) {
    const icao = normalizeIcao24(icao24);
    if (!icao || !historyMap) return [];
    return historyMap.get(icao) ?? [];
}

/** Merge trail coordinate arrays, dropping duplicate consecutive points. */
export function mergeTrailCoordinates(...trails) {
    const merged = [];
    for (const trail of trails) {
        if (!Array.isArray(trail)) continue;
        for (const coord of trail) {
            if (!Array.isArray(coord) || coord.length < 2) continue;
            if (!Number.isFinite(coord[0]) || !Number.isFinite(coord[1])) continue;
            const last = merged[merged.length - 1];
            if (
                last &&
                Math.abs(last[0] - coord[0]) < MIN_TRAIL_SEGMENT_DEGREES &&
                Math.abs(last[1] - coord[1]) < MIN_TRAIL_SEGMENT_DEGREES
            ) {
                continue;
            }
            merged.push([coord[0], coord[1]]);
        }
    }
    return merged;
}

/**
 * If a newly clicked airborne flight currently has only 1 coordinate while historical
 * trajectory is loading (or unavailable), seed a short 20-second kinematic wake tail
 * behind its true course so the live trail is immediately visible and connected.
 */
export function ensureImmediateWakeTrail(coordinates, flight) {
    if (hasDrawableTrail(coordinates)) return coordinates;
    if (!flight || !Number.isFinite(flight.latitude) || !Number.isFinite(flight.longitude)) {
        return coordinates || [];
    }

    const head = Array.isArray(coordinates) && coordinates.length === 1
        ? coordinates[0]
        : [flight.longitude, flight.latitude];

    const speedMps = Number.isFinite(flight.velocity) && flight.velocity >= 15
        ? flight.velocity
        : (Number.isFinite(flight.speed_kts) && flight.speed_kts >= 30 ? flight.speed_kts * 0.514444 : 0);
    const trackDeg = resolveFlightTrack(flight);

    if (speedMps <= 0 || trackDeg === null) {
        return [head];
    }

    const reciprocalTrack = normalizeAngle(trackDeg + 180) ?? 180;
    const tailPos = extrapolatePosition(head[1], head[0], speedMps, reciprocalTrack, 20, 0);
    return mergeTrailCoordinates([[tailPos.longitude, tailPos.latitude]], [head]);
}

/**
 * Build an antimeridian-safe GeoJSON FeatureCollection for a flight trail.
 * Splits segments that cross ±180° longitude so trans-Pacific trails never draw
 * horizontal lines across the map.
 */
export function buildTrailGeoJson(coordinates) {
    if (!hasDrawableTrail(coordinates)) {
        return { type: 'FeatureCollection', features: [] };
    }

    const segments = [];
    let currentSegment = [coordinates[0]];

    for (let i = 1; i < coordinates.length; i++) {
        const prev = coordinates[i - 1];
        const curr = coordinates[i];
        if (Math.abs(curr[0] - prev[0]) > 180) {
            if (currentSegment.length > 1) segments.push(currentSegment);
            currentSegment = [curr];
        } else {
            currentSegment.push(curr);
        }
    }
    if (currentSegment.length > 1) {
        segments.push(currentSegment);
    }

    if (segments.length === 0) {
        return { type: 'FeatureCollection', features: [] };
    }

    const geometry = segments.length === 1
        ? { type: 'LineString', coordinates: segments[0] }
        : { type: 'MultiLineString', coordinates: segments };

    return {
        type: 'FeatureCollection',
        features: [{ type: 'Feature', properties: {}, geometry }],
    };
}

export function getTrailStatusMessage({ liveWaypointCount = 0, apiWaypointCount = 0 } = {}) {
    if (apiWaypointCount > 1) {
        return `Flight trajectory active (${apiWaypointCount} waypoints)`;
    }
    if (liveWaypointCount > 1) {
        return `Live flight trail (${liveWaypointCount} waypoints)`;
    }
    return 'Recording live flight trail...';
}

export function trailStatusClass({ liveWaypointCount = 0, apiWaypointCount = 0 } = {}) {
    return (apiWaypointCount > 1 || liveWaypointCount > 1) ? 'trail-badge trail-active' : 'trail-badge trail-pending';
}

export function formatAltitude(flight) {
    const ft = Number.isFinite(flight?.altitude_ft)
        ? flight.altitude_ft
        : (Number.isFinite(flight?.baro_altitude)
            ? Math.round(flight.baro_altitude * 3.28084)
            : (Number.isFinite(flight?.geo_altitude) ? Math.round(flight.geo_altitude * 3.28084) : null));

    if (ft === null) return 'N/A';
    const meters = Math.round(ft * 0.3048);
    return `${ft.toLocaleString()} ft (${meters.toLocaleString()} m)`;
}

export function formatAltitudeShort(flight) {
    if (Number.isFinite(flight?.altitude_ft)) return `${flight.altitude_ft.toLocaleString()} ft`;
    if (Number.isFinite(flight?.baro_altitude)) return `${Math.round(flight.baro_altitude * 3.28084).toLocaleString()} ft`;
    if (Number.isFinite(flight?.geo_altitude)) return `${Math.round(flight.geo_altitude * 3.28084).toLocaleString()} ft`;
    return 'N/A';
}

export function formatSpeed(flight) {
    if (Number.isFinite(flight?.speed_kts)) return `${flight.speed_kts} kts`;
    if (Number.isFinite(flight?.velocity)) return `${Math.round(flight.velocity * 1.94384)} kts`;
    return 'N/A';
}

export function formatSpeedKmh(flight) {
    if (Number.isFinite(flight?.speed_kmh)) return flight.speed_kmh;
    const kts = Number.isFinite(flight?.speed_kts)
        ? flight.speed_kts
        : (Number.isFinite(flight?.velocity) ? flight.velocity * 1.94384 : null);
    return Number.isFinite(kts) ? Math.round(kts * 1.852) : null;
}

export function formatHeading(flight) {
    const track = normalizeAngle(flight?.true_track) ?? normalizeAngle(flight?.true_heading) ?? normalizeAngle(flight?.heading);
    return track;
}

export function getCompassDirection(heading) {
    const norm = normalizeAngle(heading);
    if (norm === null) return '';
    const directions = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
    const index = Math.round(norm / 22.5) % 16;
    return directions[index];
}

/**
 * Accurate vertical rate formatter with ±0.5 m/s (~100 fpm) level-flight deadband.
 * Eliminates the "0 m/s Descending" bug when barometric noise is near zero.
 */
export function formatVerticalRate(flight) {
    const vrMps = flight?.vertical_rate;
    const vrFpm = Number.isFinite(flight?.vertical_rate_fpm)
        ? flight.vertical_rate_fpm
        : (Number.isFinite(vrMps) ? Math.round(vrMps * 196.8504) : null);

    if (!Number.isFinite(vrMps) && vrFpm === null) {
        return { text: 'N/A', status: '', trend: 'unknown' };
    }

    const mps = Number.isFinite(vrMps) ? vrMps : (vrFpm * 0.00508);
    const fpm = vrFpm ?? Math.round(mps * 196.8504);

    if (Math.abs(mps) < LEVEL_FLIGHT_THRESHOLD_MPS) {
        return {
            text: '0 ft/min (0 m/s)',
            status: 'Level',
            trend: 'level',
        };
    }

    const sign = fpm > 0 ? '+' : '';
    const mpsSign = mps > 0 ? '+' : '';
    return {
        text: `${sign}${fpm.toLocaleString()} ft/min (${mpsSign}${mps.toFixed(1)} m/s)`,
        status: mps > 0 ? 'Climbing' : 'Descending',
        trend: mps > 0 ? 'up' : 'down',
    };
}

export function getPositionSourceLabel(source) {
    const sources = {
        0: 'ADS-B',
        1: 'TIS-B / ASTERIX',
        2: 'MLAT',
        3: 'FLARM',
        4: 'Mode-S',
    };
    return sources[source] || 'ADS-B';
}

export function normalizeFlightTelemetry(flight) {
    const icao24 = normalizeIcao24(flight?.icao24);
    if (!icao24 || !Number.isFinite(flight.latitude) || !Number.isFinite(flight.longitude) ||
        Math.abs(flight.latitude) > 90 || Math.abs(flight.longitude) > 180) return null;
    return { ...flight, icao24 };
}

// Replaying a cached observation must not restart its prediction window.
export function positionAgeSeconds(flight, sourceTimestampSec, nowMs) {
    const observed = Number.isFinite(flight.time_position) ? flight.time_position : sourceTimestampSec;
    if (!Number.isFinite(observed)) return 0;
    return Math.max(0, Math.min(MAX_EXTRAPOLATION_SECONDS, nowMs / 1000 - observed));
}

export function readFlightSnapshot(data, bounds) {
    if (!Array.isArray(data?.flights)) throw new Error('Invalid flight response');
    const isSimulated = Boolean(data.isSimulated || data._fallback || data.source === 'simulation');
    const unavailable = isSimulated || data.source === 'unavailable';
    const { lat_min, lat_max, lon_min, lon_max } = bounds;
    const overview = Math.max(Math.abs(lat_max - lat_min), Math.abs(lon_max - lon_min))
        > OVERVIEW_BBOX_THRESHOLD_DEG;
    const meta = data._meta;
    const mixed = data._stale && meta?.tilesSucceeded > 0;
    const feedLabel = unavailable ? 'Reconnecting'
        : mixed ? 'Live + cached'
        : data._stale ? 'Cached'
        : meta?.partial || meta?.tilesSucceeded < meta?.tilesQueried ? 'Partial'
        : null;
    return {
        flights: unavailable ? [] : data.flights.map(normalizeFlightTelemetry).filter(Boolean),
        coverageMode: data._meta?.coverageMode || (overview ? 'overview' : 'local'),
        sourceTimestampSec: unavailable ? null : data._meta?.sourceTimestamp ?? Math.floor(Date.now() / 1000),
        isSimulated,
        isStale: Boolean(data._stale),
        feedLabel,
        unavailable,
    };
}

export function recentFlights(snapshot, bounds, nowSec = Date.now() / 1000) {
    const cutoff = nowSec - MAX_CACHED_POSITION_AGE_SEC;
    if (!snapshot || snapshot.isSimulated || !(snapshot.sourceTimestampSec >= cutoff)) return [];
    const { lat_min, lat_max, lon_min, lon_max } = bounds;
    return snapshot.flights.map(normalizeFlightTelemetry).filter(flight => {
        if (!flight || (flight.time_position ?? snapshot.sourceTimestampSec) < cutoff) return false;
        const { latitude, longitude } = flight;
        return latitude >= lat_min && latitude <= lat_max && (lon_min <= lon_max
            ? longitude >= lon_min && longitude <= lon_max
            : longitude >= lon_min || longitude <= lon_max);
    });
}

// Keep a bounded set of independent views. Never refresh observation times
// when revisiting a region or replace a richer view with an empty outage.
export function createViewportHistory(capacity = 6) {
    const views = new Map();
    return {
        remember(key, snapshot) {
            if (snapshot.unavailable || snapshot.isSimulated) return;
            if (!snapshot.flights.length && (snapshot.isStale || snapshot.feedLabel === 'Partial')) return;
            views.delete(key);
            views.set(key, snapshot);
            if (views.size > capacity) views.delete(views.keys().next().value);
        },
        lookup(bounds, nowSec = Date.now() / 1000) {
            for (const snapshot of [...views.values()].reverse()) {
                const flights = recentFlights(snapshot, bounds, nowSec);
                if (flights.length) return { flights, sourceTimestampSec: snapshot.sourceTimestampSec };
            }
            return null;
        },
    };
}
