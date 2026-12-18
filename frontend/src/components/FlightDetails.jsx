import { CloseIcon } from './Icons';

export default function FlightDetails({ label, telemetry, telemetryRef, onClose, children }) {
    return (
        <aside className="flight-details" aria-label="Flight details"
            onKeyDown={event => { if (event.key === 'Escape') onClose(); }}>
            <header>
                <h2>Flight details · {label}</h2>
                <button type="button" aria-label="Close flight details" onClick={onClose}>
                    <CloseIcon size={18} />
                </button>
            </header>
            <div className="flight-details-body" tabIndex={0} role="region" aria-label="Flight telemetry">
                {/* Only the escaped markup produced by buildFlightPopupHtml enters this subtree. */}
                <div ref={telemetryRef} dangerouslySetInnerHTML={{ __html: telemetry }} />
                {children}
            </div>
        </aside>
    );
}
