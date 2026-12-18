/**
 * Central application configuration.
 * All environment-specific values and shared runtime constants live here.
 */

const stripTrailingSlash = (url) => (url ? url.trim().replace(/\/+$/, '') : '');

export const PRODUCTION_API_URL = 'https://global-flight-tracker-api.smah0085.workers.dev';

const env = import.meta.env ?? {};
export const BRAND_ICON_URL = `${env.BASE_URL ?? "/"}airplane-icon.svg`;
const envApiUrl = stripTrailingSlash(env.VITE_API_URL);
const positive = (value, fallback) => Number(value) > 0 && Number.isFinite(Number(value))
    ? Number(value) : fallback;

export const FLIGHTS_PATH = '/api/flights';
export const SEARCH_PATH = '/api/search';
export const FLIGHT_INFO_PATH = '/api/flight-info';
export const FLIGHT_TRACK_PATH = '/api/flight-track';

/**
 * Primary API base URL:
 * - Uses VITE_API_URL when explicitly set.
 * - In production builds, defaults to PRODUCTION_API_URL so relative /api never 404s on static hosts.
 * - In local development, stays '' so Vite proxies /api/* -> http://localhost:3001.
 */
export const API_URL = envApiUrl || (env.PROD ? PRODUCTION_API_URL : '');

/**
 * Cloud failover URL used in local dev if localhost:3001 is not running.
 */
export const FALLBACK_API_URL = stripTrailingSlash(env.VITE_FALLBACK_API_URL) || PRODUCTION_API_URL;

export const MAPBOX_TOKEN = (env.VITE_MAPBOX_TOKEN ?? '').trim();

export const MAP_STYLE = 'mapbox://styles/mapbox/navigation-night-v1';
export const DEFAULT_CENTER = { lng: 10.0, lat: 50.5 };
export const DEFAULT_ZOOM = 5;

export const OVERVIEW_BBOX_THRESHOLD_DEG = 80;

// Polling, timeout & retry constants (single source of truth across UI & API client)
export const FETCH_INTERVAL_MS = positive(env.VITE_FETCH_INTERVAL_MS, 15_000);
export const BOUNDS_DEBOUNCE_MS = positive(env.VITE_BOUNDS_DEBOUNCE_MS, 650);
export const SAME_BBOX_FRESH_MS = positive(env.VITE_SAME_BBOX_FRESH_MS, 8_000);
export const FLIGHTS_REQUEST_TIMEOUT_MS = positive(env.VITE_FLIGHTS_REQUEST_TIMEOUT_MS, 18_000);
export const SEARCH_REQUEST_TIMEOUT_MS = positive(env.VITE_SEARCH_REQUEST_TIMEOUT_MS, 10_000);
export const DETAIL_REQUEST_TIMEOUT_MS = positive(env.VITE_DETAIL_REQUEST_TIMEOUT_MS, 8_000);
export const MAX_FETCH_RETRIES = 2;
export const RETRY_BASE_DELAY_MS = positive(env.VITE_RETRY_BASE_DELAY_MS, 1_500);
export const SIMULATED_RETRY_MAX = 2;
export const SIMULATED_RETRY_DELAY_MS = positive(env.VITE_SIMULATED_RETRY_DELAY_MS, 2_500);
export const TRANSIENT_TOAST_DURATION_MS = 4_500;

// Dead-reckoning & smooth blending constants
export const ANIMATION_FRAME_INTERVAL_MS = 50; // 20 Hz GeoJSON updates — smooth motion, low Worker load
export const TRAIL_HEAD_SYNC_MS = 250;         // 4 Hz live trail-tip sync to moving aircraft nose
export const MAX_EXTRAPOLATION_SECONDS = 32;   // Stop extrapolating if data goes stale offline
export const CORRECTION_BLEND_MS = 2_800;      // Smoothly blend poll corrections over 2.8s

export const FLIGHT_ANALYSIS_PATH = '/api/flight-analysis';
export const ANALYSIS_REQUEST_TIMEOUT_MS = positive(env.VITE_ANALYSIS_REQUEST_TIMEOUT_MS, 15_000);

// Reviewed public destinations only. Never infer a URL from a fork or private remote.
export function projectLinks(repository, visibility, handle) {
    return {
        github: visibility === 'public' && typeof repository === "string" && /^[a-z0-9-]+\/[a-z0-9_-][a-z0-9_.-]*$/i.test(repository)
            ? `https://github.com/${repository}` : null,
        donation: handle === 'hesam_innovation'
            ? `https://nowpayments.io/donation/${handle}` : null,
    };
}

export const SUPPORT = projectLinks('eamaster/global-real-time-flight-tracker', 'public', 'hesam_innovation');
