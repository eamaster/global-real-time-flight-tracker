import {
    escapeHtml,
    formatAltitude,
    formatSpeed,
    formatSpeedKmh,
    formatHeading,
    getCompassDirection,
    formatVerticalRate,
    getPositionSourceLabel,
    getTrailStatusMessage,
    trailStatusClass,
} from './trackUtils.js';

const SVG_ARROW_UP = '<svg class="popup-inline-icon trend-up" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 13V3"/><path d="M4 7l4-4 4 4"/></svg>';
const SVG_ARROW_DOWN = '<svg class="popup-inline-icon trend-down" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v10"/><path d="M4 9l4 4 4-4"/></svg>';
const SVG_ARROW_LEVEL = '<svg class="popup-inline-icon trend-level" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8h10"/><path d="M9 4l4 4-4 4"/></svg>';
const SVG_ROUTE = '<svg class="popup-inline-icon" viewBox="0 0 16 16" fill="currentColor"><path d="M14 10.5V9.2L8.7 5.9V2.3a1 1 0 0 0-2 0v3.6L1.3 9.2v1.3l5.4-1.7v3.6L5.3 13.4v1l2.4-.7 2.3.7v-1l-1.3-1v-3.6L14 10.5Z"/></svg>';
const SVG_SIGNAL = '<svg class="popup-inline-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="8" cy="8" r="1.8" fill="currentColor"/><path d="M4.8 4.8a4.5 4.5 0 0 0 0 6.4"/><path d="M11.2 4.8a4.5 4.5 0 0 1 0 6.4"/><path d="M2.5 2.5a7.8 7.8 0 0 0 0 11"/><path d="M13.5 2.5a7.8 7.8 0 0 1 0 11"/></svg>';

function getTrendIcon(trend) {
    if (trend === 'up') return SVG_ARROW_UP;
    if (trend === 'down') return SVG_ARROW_DOWN;
    if (trend === 'level') return SVG_ARROW_LEVEL;
    return '';
}

/**
 * Build clean, XSS-safe HTML for the Mapbox flight telemetry popup.
 * Shared by both initial render and enriched route/live-update renders.
 */
export function buildFlightPopupHtml(flight, { flightInfo = null, loadingRoute = false, trailStatus = {} } = {}) {
    const merged = {
        ...flight,
        registration: flight.registration || flightInfo?.registration || null,
        aircraft_model: flight.aircraft_model || flightInfo?.aircraft_model || null,
        airline: flight.airline || flightInfo?.airline || null,
        origin_country: (flight.origin_country && flight.origin_country !== 'Unknown')
            ? flight.origin_country
            : (flightInfo?.origin_country || 'Unknown'),
        nav_altitude_ft: flight.nav_altitude_ft ?? flightInfo?.nav_altitude_ft ?? null,
        mach: flight.mach ?? flightInfo?.mach ?? null,
        squawk: flight.squawk || flightInfo?.squawk || null,
    };

    const callsign = escapeHtml(merged.callsign || merged.icao24?.toUpperCase() || 'Unknown Flight');
    const airline = merged.airline ? escapeHtml(merged.airline) : '';
    const icao24 = escapeHtml((merged.icao24 || '').toUpperCase());
    const reg = merged.registration ? escapeHtml(merged.registration) : '';
    const country = escapeHtml(merged.origin_country || 'Unknown');

    const aircraftLabelRaw = merged.aircraft_model ||
        (merged.aircraft_type && merged.aircraft_type !== 'Unknown' && merged.aircraft_type !== 'No ADS-B Info'
            ? merged.aircraft_type
            : null);
    const aircraftLabel = aircraftLabelRaw ? escapeHtml(aircraftLabelRaw) : null;

    const altitudeStr = escapeHtml(formatAltitude(merged));
    const targetAltStr = Number.isFinite(merged.nav_altitude_ft)
        ? `Target ${merged.nav_altitude_ft.toLocaleString()} ft`
        : '';

    const speedKts = escapeHtml(formatSpeed(merged));
    const speedKmh = formatSpeedKmh(merged);
    const machPart = Number.isFinite(merged.mach) && merged.mach > 0.35 ? ` · M${merged.mach.toFixed(2)}` : '';
    const speedSub = speedKmh != null ? `${speedKmh} km/h${machPart}` : '';

    const headingDeg = formatHeading(merged);
    const compass = headingDeg != null ? getCompassDirection(headingDeg) : '';
    const headingStr = headingDeg != null ? `${Math.round(headingDeg)}° ${compass}` : 'N/A';

    const vr = formatVerticalRate(merged);
    const sourceLabel = escapeHtml(getPositionSourceLabel(merged.position_source));
    const squawk = merged.squawk ? escapeHtml(merged.squawk) : null;
    const isEmergencySquawk = squawk === '7700' || squawk === '7600' || squawk === '7500';

    let routeSection = '';
    if (flightInfo?.estDepartureAirport) {
        const dep = escapeHtml(flightInfo.estDepartureAirport);
        const arr = escapeHtml(flightInfo.estArrivalAirport || 'EN ROUTE');
        const depTime = flightInfo.firstSeen
            ? escapeHtml(new Date(flightInfo.firstSeen * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))
            : '';
        routeSection = `
            <div class="popup-route-banner">
                <div class="popup-route-airports">
                    <span>${dep}</span>
                    ${SVG_ROUTE}
                    <span>${arr}</span>
                </div>
                ${depTime ? `<span class="popup-route-meta">Dep ${depTime}</span>` : ''}
            </div>
        `;
    } else if (loadingRoute) {
        routeSection = `<div class="popup-route-subtle">Checking flight plan &amp; trajectory...</div>`;
    }

    const trailClass = escapeHtml(trailStatusClass(trailStatus));
    const trailText = escapeHtml(getTrailStatusMessage(trailStatus));

    return `
        <div class="flight-popup">
            <div class="popup-header">
                <div class="popup-title-group">
                    <h3 class="popup-callsign">${callsign}</h3>
                    ${airline ? `<span class="popup-airline">${airline}</span>` : ''}
                </div>
                <div class="popup-badges">
                    <span class="popup-chip">ICAO ${icao24}</span>
                    ${reg ? `<span class="popup-chip popup-chip-accent">${reg}</span>` : ''}
                </div>
            </div>

            ${aircraftLabel ? `<div class="popup-aircraft-model">${aircraftLabel}</div>` : ''}
            ${routeSection}

            <div class="popup-grid">
                <div class="popup-cell">
                    <span class="popup-label">Altitude</span>
                    <span class="popup-value" data-field="altitude">${altitudeStr}</span>
                    ${targetAltStr ? `<span class="popup-sub">${escapeHtml(targetAltStr)}</span>` : ''}
                </div>
                <div class="popup-cell">
                    <span class="popup-label">Ground Speed</span>
                    <span class="popup-value" data-field="speed">${speedKts}</span>
                    ${speedSub ? `<span class="popup-sub">${escapeHtml(speedSub)}</span>` : ''}
                </div>
                <div class="popup-cell">
                    <span class="popup-label">Course / Track</span>
                    <span class="popup-value" data-field="heading">${escapeHtml(headingStr)}</span>
                </div>
                <div class="popup-cell">
                    <span class="popup-label">Vertical Rate</span>
                    <span class="popup-value popup-trend-${escapeHtml(vr.trend)}" data-field="vrate">
                        ${getTrendIcon(vr.trend)}
                        <span>${escapeHtml(vr.status || vr.text)}</span>
                    </span>
                    ${vr.status ? `<span class="popup-sub">${escapeHtml(vr.text)}</span>` : ''}
                </div>
            </div>

            <div class="popup-meta-row">
                <span><strong>Country:</strong> ${country}</span>
                <span><strong>Source:</strong> ${sourceLabel}${squawk ? ` · SQK <b class="${isEmergencySquawk ? 'sqk-alert' : ''}">${squawk}</b>` : ''}</span>
            </div>

            <div class="${trailClass}" data-trail-status>
                ${SVG_SIGNAL}
                <span data-trail-text>${trailText}</span>
            </div>
        </div>
    `;
}
