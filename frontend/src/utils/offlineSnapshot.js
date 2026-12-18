const key = 'flight-tracker:last-live-snapshot:v1';

export function loadOfflineSnapshot() {
    try {
        const snapshot = JSON.parse(localStorage.getItem(key));
        return Number.isFinite(snapshot?.sourceTimestampSec) && Array.isArray(snapshot.flights) ? snapshot : null;
    } catch {
        return null;
    }
}

export function saveOfflineSnapshot(snapshot) {
    if (snapshot.isSimulated || snapshot.isStale || !snapshot.flights.length) return;
    try {
        localStorage.setItem(key, JSON.stringify({
            sourceTimestampSec: snapshot.sourceTimestampSec,
            // Persist only what the offline table displays, even for dense views.
            flights: snapshot.flights.map(({ icao24, callsign, latitude, longitude, altitude_ft, baro_altitude, geo_altitude }) =>
                ({ icao24, callsign, latitude, longitude, altitude_ft, baro_altitude, geo_altitude })),
        }));
    } catch {
        // Private browsing or a full storage quota can disable snapshot persistence.
    }
}
