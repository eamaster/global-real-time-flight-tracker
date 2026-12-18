import { useEffect, useRef, useState } from 'react';
import { ANALYSIS_REQUEST_TIMEOUT_MS, FALLBACK_API_URL, FLIGHT_ANALYSIS_PATH, MAX_EXTRAPOLATION_SECONDS } from '../config/appConfig';
import { fetchApiWithFailover } from '../utils/apiClient';
import { extrapolatePosition, formatHeading } from '../utils/trackUtils';

export default function FlightAnalysis({ flight, apiBaseUrl }) {
    const [result, setResult] = useState(null);
    const pending = useRef(null);
    useEffect(() => () => pending.current?.abort(), []);

    const heading = formatHeading(flight);
    const speed = flight.velocity;
    const age = Date.now() / 1000 - flight.time_position;
    const valid = heading !== null && Number.isFinite(speed) && speed > 0 &&
        Number.isFinite(flight.time_position) && age >= 0 && age <= MAX_EXTRAPOLATION_SECONDS;
    const prediction = valid && extrapolatePosition(
        flight.latitude, flight.longitude, speed, heading, MAX_EXTRAPOLATION_SECONDS
    );

    async function explain() {
        if (!valid || pending.current) return;
        const controller = new AbortController();
        pending.current = controller;
        setResult({ pending: true });
        const values = {
            heading_degrees: heading,
            ground_speed_mps: speed,
            altitude_m: flight.baro_altitude ?? flight.geo_altitude,
            vertical_rate_mps: flight.vertical_rate,
        };
        const query = new URLSearchParams(Object.entries(values).filter(([, value]) => Number.isFinite(value)));
        try {
            const data = await fetchApiWithFailover(`${FLIGHT_ANALYSIS_PATH}?${query}`, {
                baseUrl: apiBaseUrl,
                fallbackBaseUrl: FALLBACK_API_URL,
                timeoutMs: ANALYSIS_REQUEST_TIMEOUT_MS,
                signal: controller.signal,
            });
            if (!controller.signal.aborted) setResult({ summary: data.summary });
        } catch (error) {
            if (!controller.signal.aborted) setResult({
                summary: error.httpStatus === 429 ? 'Analysis rate limit reached. Try again in a minute.' : 'AI analysis is temporarily unavailable.',
            });
        } finally {
            if (pending.current === controller) pending.current = null;
        }
    }

    return (
        <details className="flight-analysis" onToggle={({ currentTarget }) => {
            if (currentTarget.open) currentTarget.scrollIntoView({ block: 'nearest' });
        }}>
            <summary>Movement analysis</summary>
            {valid ? (
                <>
                    <p>{MAX_EXTRAPOLATION_SECONDS}-second constant-course projection from last report</p>
                    <p>{prediction.latitude.toFixed(3)}°, {prediction.longitude.toFixed(3)}°</p>
                    <button type="button" disabled={result?.pending} onClick={explain}>
                        {result?.pending ? 'Analyzing…' : 'Explain with AI'}
                    </button>
                </>
            ) : <p>A recent position, ground speed and heading are required.</p>}
            {result?.summary && <p role="status" className="flight-analysis-summary">{result.summary}</p>}
        </details>
    );
}
