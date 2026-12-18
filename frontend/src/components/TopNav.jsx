import { SupportButton } from './ProjectSupport';
import { useState, useRef, useEffect, useMemo } from 'react';
import {
    SearchIcon,
    CloseIcon,
    RefreshIcon,
    PlaneBadgeIcon,
    ClockIcon,
    CrosshairIcon,
} from './Icons';
import { BRAND_ICON_URL } from '../config/appConfig';
import { formatAltitudeShort, formatSpeed } from '../utils/trackUtils';

const TopNav = ({
    flights,
    validFlightCount,
    feedLabel,
    sourceTimestampSec,
    isRefreshing,
    isSearchingGlobal,
    selectedAircraft,
    selectedLabel,
    coverageMode,
    onSelectFlight,
    onClearSelection,
    onSearchSubmit,
    onRefresh,
    onResetView,
}) => {
    const sampleTime = useMemo(() => Number.isFinite(sourceTimestampSec)
        ? new Date(sourceTimestampSec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
        : null, [sourceTimestampSec]);
    const feedDescription = feedLabel && sampleTime ? `${feedLabel} · Sampled at ${sampleTime}` : feedLabel;
    const [query, setQuery] = useState('');
    const [isDropdownOpen, setIsDropdownOpen] = useState(false);
    const [activeIndex, setActiveIndex] = useState(-1);

    const inputRef = useRef(null);
    const searchWrapRef = useRef(null);

    // Keyboard shortcut '/' to focus search input quickly
    useEffect(() => {
        const onKeyDown = (e) => {
            if (
                e.key === '/' &&
                document.activeElement !== inputRef.current &&
                !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName || '')
            ) {
                e.preventDefault();
                inputRef.current?.focus();
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, []);

    // Close autocomplete dropdown on outside click
    useEffect(() => {
        const onPointerDown = (e) => {
            if (searchWrapRef.current && !searchWrapRef.current.contains(e.target)) {
                setIsDropdownOpen(false);
            }
        };
        document.addEventListener('pointerdown', onPointerDown);
        return () => document.removeEventListener('pointerdown', onPointerDown);
    }, []);

    // Instant client-side suggestions across callsign, ICAO24, registration, airline, model, or country
    const suggestions = useMemo(() => {
        const q = query.trim().toUpperCase();
        if (!q) return [];

        const exact = [];
        const prefix = [];
        const partial = [];

        for (const f of flights) {
            const call = (f.callsign || '').toUpperCase();
            const hex = (f.icao24 || '').toUpperCase();
            const reg = (f.registration || '').toUpperCase();
            const airline = (f.airline || '').toUpperCase();
            const country = (f.origin_country || '').toUpperCase();
            const model = (f.aircraft_model || '').toUpperCase();

            if (call === q || hex === q || reg === q) {
                exact.push(f);
            } else if (call.startsWith(q) || hex.startsWith(q) || reg.startsWith(q)) {
                prefix.push(f);
            } else if (
                call.includes(q) ||
                airline.includes(q) ||
                country.startsWith(q) ||
                model.includes(q)
            ) {
                partial.push(f);
            }

            if (exact.length + prefix.length >= 8) break;
        }

        return [...exact, ...prefix, ...partial].slice(0, 6);
    }, [query, flights]);

    const handlePickSuggestion = (flight) => {
        setQuery(flight.callsign || flight.icao24?.toUpperCase() || '');
        setIsDropdownOpen(false);
        setActiveIndex(-1);
        onSelectFlight(flight);
    };

    const submitSearchQuery = () => {
        const trimmed = query.trim();
        if (!trimmed) {
            onClearSelection();
            setIsDropdownOpen(false);
            return;
        }

        if (activeIndex >= 0 && activeIndex < suggestions.length) {
            handlePickSuggestion(suggestions[activeIndex]);
            return;
        }

        setIsDropdownOpen(false);
        onSearchSubmit(trimmed);
    };

    const handleInputKeyDown = (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            submitSearchQuery();
            return;
        }
        if (e.key === 'Escape') {
            setIsDropdownOpen(false);
            setActiveIndex(-1);
            inputRef.current?.blur();
            return;
        }
        if (!isDropdownOpen || suggestions.length === 0) return;

        if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActiveIndex((prev) => (prev + 1) % suggestions.length);
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActiveIndex((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
        }
    };

    const handleClearInput = () => {
        setQuery('');
        setActiveIndex(-1);
        setIsDropdownOpen(false);
        if (selectedAircraft) {
            onClearSelection();
        }
        inputRef.current?.focus();
    };

    return (
        <header className="top-nav" role="banner">
            <div className="top-nav-inner">
                {/* Brand / Home Reset */}
                <button
                    type="button"
                    className="brand-button"
                    onClick={onResetView}
                    title="Reset map to default view"
                    aria-label={`Global Flight Tracker — Reset map view${feedDescription ? ' · ' + feedDescription : ''}`}
                >
                    <img className="brand-icon" src={BRAND_ICON_URL} alt="" />
                    <span className="brand-text-group">
                        <span className="brand-title">Global Flight Tracker</span>
                        <span className={feedLabel ? 'brand-subtitle feed-status' : 'brand-subtitle'}
                            title={feedDescription || undefined}>
                            {!feedLabel && <span className="live-dot" aria-hidden="true" />}
                            {feedLabel || 'Real-Time ADS-B'}
                        </span>
                    </span>
                </button>

                {/* Search Bar (form-free DOM so browser autofill/password extensions never inject broken messaging) */}
                <div className="search-container" ref={searchWrapRef} translate="no">
                    <div
                        role="search"
                        className="search-bar"
                    >
                        <span className="search-leading-icon">
                            <SearchIcon size={16} />
                        </span>
                        <input
                            ref={inputRef}
                            type="text"
                            inputMode="search"
                            enterKeyHint="search"
                            value={query}
                            onChange={(e) => {
                                setQuery(e.target.value);
                                setActiveIndex(-1);
                                setIsDropdownOpen(true);
                            }}
                            onFocus={() => {
                                if (query.trim()) setIsDropdownOpen(true);
                            }}
                            onKeyDown={handleInputKeyDown}
                            placeholder="Search callsign, ICAO hex, tail reg, or airline..."
                            className="search-field"
                            aria-label="Search flight by callsign, ICAO24 hex, registration, or airline"
                            aria-expanded={isDropdownOpen && suggestions.length > 0}
                            aria-autocomplete="list"
                            autoComplete="off"
                            autoCorrect="off"
                            autoCapitalize="off"
                            spellCheck={false}
                            data-lpignore="true"
                            data-1p-ignore="true"
                            data-bwignore="true"
                            data-gramm="false"
                            data-enable-grammarly="false"
                            data-form-type="other"
                        />
                        {!query && (
                            <kbd className="search-kbd" aria-hidden="true" title="Press / to search">
                                /
                            </kbd>
                        )}
                        {query && (
                            <button
                                type="button"
                                className="search-clear-btn"
                                onClick={handleClearInput}
                                aria-label="Clear search query"
                                title="Clear"
                            >
                                <CloseIcon size={14} />
                            </button>
                        )}
                        <button
                            type="button"
                            className="search-submit-btn"
                            onClick={submitSearchQuery}
                            disabled={isSearchingGlobal}
                            aria-label="Find flight"
                            title="Search globally"
                        >
                            {isSearchingGlobal ? (
                                <RefreshIcon size={15} spinning />
                            ) : (
                                <>
                                    <span className="search-submit-label">Find</span>
                                    <span className="search-submit-icon"><SearchIcon size={15} /></span>
                                </>
                            )}
                        </button>
                    </div>

                    {isDropdownOpen && query.trim().length > 0 && (
                        <div className="search-dropdown" role="listbox">
                            {suggestions.length > 0 ? (
                                <>
                                    {suggestions.map((flight, idx) => (
                                        <button
                                            key={flight.icao24}
                                            type="button"
                                            role="option"
                                            aria-selected={idx === activeIndex}
                                            className={`search-option ${idx === activeIndex ? 'is-active' : ''}`}
                                            onClick={() => handlePickSuggestion(flight)}
                                        >
                                            <div className="search-option-main">
                                                <span className="search-option-callsign">
                                                    {flight.callsign || flight.icao24.toUpperCase()}
                                                </span>
                                                {flight.registration && (
                                                    <span className="search-option-reg">{flight.registration}</span>
                                                )}
                                                <span className="search-option-sub">
                                                    {flight.airline || flight.origin_country || 'Airborne'}
                                                </span>
                                            </div>
                                            <div className="search-option-telemetry">
                                                <span>{formatAltitudeShort(flight)}</span>
                                                <span>{formatSpeed(flight)}</span>
                                            </div>
                                        </button>
                                    ))}
                                    <button
                                        type="button"
                                        className="search-global-hint"
                                        onClick={() => {
                                            setIsDropdownOpen(false);
                                            onSearchSubmit(query.trim());
                                        }}
                                    >
                                        <SearchIcon size={13} />
                                        <span>Search worldwide for &ldquo;{query.trim().toUpperCase()}&rdquo;</span>
                                    </button>
                                </>
                            ) : (
                                <button
                                    type="button"
                                    className="search-global-hint is-standalone"
                                    onClick={() => {
                                        setIsDropdownOpen(false);
                                        onSearchSubmit(query.trim());
                                    }}
                                >
                                    <SearchIcon size={14} />
                                    <span>Not in current map view — click or press Enter to search worldwide</span>
                                </button>
                            )}
                        </div>
                    )}
                </div>

                {/* Live Telemetry & Actions */}
                <div className="nav-telemetry">
                    {selectedAircraft && (
                        <button
                            type="button"
                            className="telemetry-pill pill-tracking"
                            onClick={onClearSelection}
                            title="Stop tracking selected flight"
                            aria-label={`Tracking ${selectedLabel || selectedAircraft}. Click to clear.`}
                        >
                            <CrosshairIcon size={13} />
                            <span>{(selectedLabel || selectedAircraft).toUpperCase()}</span>
                            <CloseIcon size={12} />
                        </button>
                    )}

                    <div
                        className={`telemetry-pill pill-flights ${coverageMode === 'overview' ? 'is-overview' : ''}`}
                        title={
                            coverageMode === 'overview'
                                ? 'Showing major global aviation corridors. Zoom in for dense local traffic.'
                                : 'Active airborne aircraft in viewport'
                        }
                    >
                        <PlaneBadgeIcon size={14} />
                        <strong>{validFlightCount.toLocaleString()}</strong>
                        <span className="pill-unit">
                            {coverageMode === 'overview' ? 'corridor' : 'flights'}
                        </span>
                    </div>

                    {sampleTime && (
                        <div className="telemetry-pill pill-updated" title={`Oldest feed sample at ${sampleTime}`}>
                            <ClockIcon size={13} />
                            <span>{sampleTime}</span>
                        </div>
                    )}

                    <button
                        type="button"
                        className="nav-icon-btn"
                        onClick={onRefresh}
                        disabled={isRefreshing}
                        aria-label="Refresh flight data"
                        title="Refresh live flights"
                    >
                        <RefreshIcon size={15} spinning={isRefreshing} />
                    </button>
                    <SupportButton />
                </div>
            </div>
        </header>
    );
};

export default TopNav;

