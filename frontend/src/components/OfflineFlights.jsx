import { SupportButton } from './ProjectSupport';
import { formatAltitudeShort } from '../utils/trackUtils';
import { loadOfflineSnapshot } from '../utils/offlineSnapshot';

export default function OfflineFlights() {
    const snapshot = loadOfflineSnapshot();
    return (
        <main className="offline-flights">
            <h1>Offline flight snapshot</h1>
            <SupportButton />
            {snapshot ? (
                <>
                    <p>{snapshot.flights.length} recorded aircraft · {new Date(snapshot.sourceTimestampSec * 1000).toLocaleString()}</p>
                    <table>
                        <thead><tr><th>Aircraft</th><th>Latitude</th><th>Longitude</th><th>Altitude</th></tr></thead>
                        <tbody>{snapshot.flights.map((flight) => (
                            <tr key={flight.icao24}>
                                <th scope="row">{flight.callsign || flight.icao24}</th>
                                <td>{flight.latitude.toFixed(3)}</td>
                                <td>{flight.longitude.toFixed(3)}</td>
                                <td>{formatAltitudeShort(flight)}</td>
                            </tr>
                        ))}</tbody>
                    </table>
                </>
            ) : <p>Reconnect to download your first live flight snapshot.</p>}
        </main>
    );
}
