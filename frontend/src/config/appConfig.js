/**
 * Central application configuration.
 * All environment-specific values and shared runtime constants live here.
 */

const stripTrailingSlash = (url) => (url ? url.trim().replace(/\/+$/, '') : '');

export const PRODUCTION_API_URL = 'https://global-flight-tracker-api.smah0085.workers.dev';

const envApiUrl = stripTrailingSlash(import.meta.env.VITE_API_URL ?? '');

/**
 * Primary API base URL:
 * - Uses VITE_API_URL when explicitly set.
 * - In production builds, defaults to PRODUCTION_API_URL so relative /api never 404s on static hosts.
 * - In local development, stays '' so Vite proxies /api/* -> http://localhost:3001.
 */
export const API_URL = envApiUrl || (import.meta.env.PROD ? PRODUCTION_API_URL : '');

/**
 * Cloud failover URL used in local dev if localhost:3001 is not running.
 */
export const FALLBACK_API_URL = PRODUCTION_API_URL;

export const MAPBOX_TOKEN = (import.meta.env.VITE_MAPBOX_TOKEN ?? '').trim();

export const MAP_STYLE = 'mapbox://styles/mapbox/navigation-night-v1';
export const DEFAULT_CENTER = { lng: 10.0, lat: 50.5 };
export const DEFAULT_ZOOM = 5;

export const OVERVIEW_BBOX_THRESHOLD_DEG = 80;

// Polling, timeout & retry constants (single source of truth across UI & API client)
export const FETCH_INTERVAL_MS = 15_000;
export const BOUNDS_DEBOUNCE_MS = 650;
export const SAME_BBOX_FRESH_MS = 8_000;
export const FLIGHTS_REQUEST_TIMEOUT_MS = 18_000;
export const SEARCH_REQUEST_TIMEOUT_MS = 10_000;
export const DETAIL_REQUEST_TIMEOUT_MS = 8_000;
export const MAX_FETCH_RETRIES = 2;
export const RETRY_BASE_DELAY_MS = 1_500;
export const TRANSIENT_TOAST_DURATION_MS = 4_500;

// Dead-reckoning & smooth blending constants
export const ANIMATION_FRAME_INTERVAL_MS = 50; // 20 Hz GeoJSON updates — smooth motion, low Worker load
export const TRAIL_HEAD_SYNC_MS = 250;         // 4 Hz live trail-tip sync to moving aircraft nose
export const MAX_EXTRAPOLATION_SECONDS = 32;   // Stop extrapolating if data goes stale offline
export const CORRECTION_BLEND_MS = 2_800;      // Smoothly blend poll corrections over 2.8s
