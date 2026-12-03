const ADSB_LOL_BASE = 'https://api.adsb.lol';
const ADSB_FI_BASE = 'https://opendata.adsb.fi';
const ADSB_TRACE_BASE = 'https://globe.adsb.lol/data/traces';
const USER_AGENT = 'global-flight-tracker-api/2.2';

const TILE_CACHE_TTL_MS = 20_000;
const BBOX_CACHE_TTL_MS = 15_000;
const EDGE_TILE_STALE_TTL_S = 180;            // Keep tile snapshots 3m in edge cache as cross-isolate stale fallback
const KV_TILE_TTL_S = 3_600;                  // Keep tile snapshots 1h in Workers KV (works on *.workers.dev)
const KV_WRITE_INTERVAL_MS = 300_000;         // Throttle KV writes to 1x/5m per tile (stays well within 1k free writes/day)
const KV_MAX_AIRCRAFT_PER_TILE = 450;         // Keep persisted KV tile payloads compact
const CRON_WARM_SECTORS = ['eu-west', 'eu-east', 'us-east'];
const STALE_GRACE_TTL_MS = 90_000;            // Serve recent flights on transient 429/timeout
const SEARCH_CACHE_TTL_MS = 15_000;
const INFO_CACHE_HIT_TTL_MS = 3_600_000;      // 1 hour
const INFO_CACHE_MISS_TTL_MS = 180_000;       // 3 minutes
const TRACK_CACHE_HIT_TTL_MS = 45_000;        // 45 seconds so recent trail points stay fresh
const TRACK_CACHE_EMPTY_TTL_MS = 20_000;      // 20 seconds
const CIRCUIT_BREAKER_COOLDOWN_MS = 60_000;   // 1 minute cooldown when OpenSky fails from edge POPs
const ADSB_RATE_LIMIT_COOLDOWN_MS = 2_000;    // 2 seconds backoff per provider (shorter than frontend retry window)
const ADSB_MAX_RETRY_AFTER_MS = 30_000;       // Cap Retry-After so a single shared-IP 429 never locks an isolate
const ADSB_BLOCKED_COOLDOWN_MS = 120_000;     // 2 minutes backoff per provider if HTTP 403 occurs
const DIAGNOSTICS_CACHE_TTL_MS = 30_000;      // Avoid burning upstream quota on repeated health probes

const DEFAULT_OPENSKY_TIMEOUT_MS = 9_000;
const OPENSKY_OAUTH_TIMEOUT_MS = 4_500;
const DEFAULT_ADSB_TIMEOUT_MS = 7_500;
const ADSB_PRIMARY_ATTEMPT_RATIO = 0.72;
const MAX_TILED_FETCH_BUDGET_MS = 10_500;
const SUFFICIENT_REGIONAL_AIRCRAFT = 150;     // Skip uncached extra regional tile once dense live traffic is loaded
const DEFAULT_DETAIL_TIMEOUT_MS = 4_500;
const DEFAULT_DIAGNOSTICS_TIMEOUT_MS = 4_500;
const MIN_REMAINING_BUDGET_MS = 800;

const OPENSKY_API_BASE = 'https://opensky-network.org/api';
const OPENSKY_AUTH_URL = 'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
const LIVE_TRACK_TIME = 0;
const FLIGHT_INFO_WINDOW_S = 86_400;
const OPENSKY_SUBREQUEST_TIMEOUT_MS = 4_500;

const MIN_ALTITUDE_M = 30;               // ~100 ft — keeps final-approach & helicopter flights while excluding ground clutter
const MIN_SPEED_MPS = 15;                // ~29 kts — keeps slow climbs/helicopters while excluding parked aircraft
const MAX_POSITION_AGE_S = 300;          // 5 minutes
const MAX_BBOX_DEGREES = 80;             // Max span for single OpenSky bbox query
const OVERVIEW_BBOX_THRESHOLD_DEG = 80;  // Switch to global corridor overview above this span
const ADSB_LOL_MAX_RADIUS_NM = 250;      // Provider maximum point radius (nm)
const ADSB_LOL_MAX_DIST_NM = ADSB_LOL_MAX_RADIUS_NM;
const OVERVIEW_HUB_RADIUS_NM = ADSB_LOL_MAX_RADIUS_NM;      // Corridor radius for global zoom hubs
const MAX_ADSB_TILES = 2;                // Strict cap (<=2 subrequests) to conserve daily upstream quota & avoid 429s
const MAX_RETURNED_FLIGHTS = 450;        // Compact response payload (~90 KB) for fast transfer on zoom changes
const EARTH_RADIUS_NM = 3440.065;        // Mean Earth radius in nautical miles

/**
 * Curated global aviation corridor centers (250nm radius each) for wide/world zoom levels.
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

const LOCAL_PORT = 3001;
const TOKEN_REFRESH_BUFFER_MS = 60_000;
const TOKEN_DEFAULT_LIFETIME_SECONDS = 1800;
const SIMULATED_FLIGHT_COUNT = 20;
const MIN_REQUEST_TIMEOUT_MS = 50;
const PRODUCTION_API_BASE = 'https://global-flight-tracker-api.smah0085.workers.dev';
const DIAGNOSTICS_TILE = { lat: 51, lon: 10, radiusNm: 25 };
const OVERVIEW_FALLBACK_SPAN_DEG = 4;
const VALID_FLIGHT_SOURCES = ['opensky', 'adsb.lol', 'adsb.fi', 'simulation'];
const PARTIAL_FLIGHTS_CACHE_POLICY = 'public, max-age=5, s-maxage=8';
const CACHE_POLICY = {
    '/api/flights': 'public, max-age=10, s-maxage=15, stale-while-revalidate=30',
    '/api/search': 'public, max-age=10, s-maxage=12',
    '/api/flight-info': 'public, max-age=600, s-maxage=1800',
    '/api/flight-track': 'public, max-age=30, s-maxage=45',
};

function readConfig(env = {}, { worker = false } = {}) {
    const positive = (value, fallback) => Number(value) > 0 && Number.isFinite(Number(value))
        ? Number(value) : fallback;
    const base = (value, fallback) => value?.trim().replace(/\/+$/, '') || fallback;
    return {
        port: positive(env.PORT, LOCAL_PORT),
        apiBase: base(env.API_BASE, PRODUCTION_API_BASE),
        adsbBase: base(env.ADSB_API_BASE, ADSB_LOL_BASE),
        adsbApiKey: env.ADSB_LOL_API_KEY?.trim() || null,
        adsbFiBase: env.ADSB_FI_API_BASE !== undefined
            ? (env.ADSB_FI_API_BASE.trim() ? base(env.ADSB_FI_API_BASE, ADSB_FI_BASE) : '')
            : (worker ? '' : ADSB_FI_BASE),
        adsbTraceBase: base(env.ADSB_TRACE_BASE, ADSB_TRACE_BASE),
        openSkyBase: base(env.OPENSKY_API_BASE, OPENSKY_API_BASE),
        openSkyAuthUrl: base(env.OPENSKY_AUTH_URL, OPENSKY_AUTH_URL),
        openSkyTimeoutMs: positive(env.OPENSKY_TIMEOUT_MS, DEFAULT_OPENSKY_TIMEOUT_MS),
        openSkyOauthTimeoutMs: positive(env.OPENSKY_OAUTH_TIMEOUT_MS, OPENSKY_OAUTH_TIMEOUT_MS),
        adsbTimeoutMs: positive(env.ADSB_TIMEOUT_MS, DEFAULT_ADSB_TIMEOUT_MS),
        detailTimeoutMs: positive(env.DETAIL_TIMEOUT_MS, DEFAULT_DETAIL_TIMEOUT_MS),
        bboxCacheTtlMs: positive(env.BBOX_CACHE_TTL_MS, BBOX_CACHE_TTL_MS),
        tileCacheTtlMs: positive(env.TILE_CACHE_TTL_MS, TILE_CACHE_TTL_MS),
        staleGraceTtlMs: positive(env.STALE_GRACE_TTL_MS, STALE_GRACE_TTL_MS),
        tokenRefreshBufferMs: positive(env.TOKEN_REFRESH_BUFFER_MS, TOKEN_REFRESH_BUFFER_MS),
        preferAdsbPrimary: env.ADSB_PRIMARY === undefined ? worker : env.ADSB_PRIMARY === 'true',
        coalesceRequests: !worker,
        getCredentials: () => ({
            clientId: env.OPENSKY_CLIENT_ID?.trim() || null,
            clientSecret: env.OPENSKY_CLIENT_SECRET?.trim() || null,
        }),
    };
}

const DEFAULT_AI_MODEL = '@cf/google/gemma-4-26b-a4b-it';
const FALLBACK_AI_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const AI_COMPLETION_TOKENS = 512;
const AI_TEMPERATURE = 0.2;
const ANALYSIS_LIMITS = {
    heading_degrees: [0, 360],
    ground_speed_mps: [0, 600],
    altitude_m: [-1000, 30_000, true],
    vertical_rate_mps: [-150, 150, true],
};

module.exports = {
    DEFAULT_AI_MODEL, FALLBACK_AI_MODEL, AI_COMPLETION_TOKENS, AI_TEMPERATURE, ANALYSIS_LIMITS,
    readConfig, LOCAL_PORT, CACHE_POLICY, PARTIAL_FLIGHTS_CACHE_POLICY, VALID_FLIGHT_SOURCES,
    TOKEN_DEFAULT_LIFETIME_SECONDS, SIMULATED_FLIGHT_COUNT, MIN_REQUEST_TIMEOUT_MS,
    DIAGNOSTICS_TILE, DIAGNOSTICS_CACHE_TTL_MS, OVERVIEW_FALLBACK_SPAN_DEG,
    ADSB_LOL_BASE,
    ADSB_FI_BASE,
    ADSB_TRACE_BASE,
    USER_AGENT,
    TILE_CACHE_TTL_MS,
    BBOX_CACHE_TTL_MS,
    EDGE_TILE_STALE_TTL_S,
    KV_TILE_TTL_S,
    KV_WRITE_INTERVAL_MS,
    KV_MAX_AIRCRAFT_PER_TILE,
    CRON_WARM_SECTORS,
    STALE_GRACE_TTL_MS,
    SEARCH_CACHE_TTL_MS,
    INFO_CACHE_HIT_TTL_MS,
    INFO_CACHE_MISS_TTL_MS,
    TRACK_CACHE_HIT_TTL_MS,
    TRACK_CACHE_EMPTY_TTL_MS,
    CIRCUIT_BREAKER_COOLDOWN_MS,
    ADSB_RATE_LIMIT_COOLDOWN_MS,
    ADSB_MAX_RETRY_AFTER_MS,
    ADSB_BLOCKED_COOLDOWN_MS,
    DEFAULT_OPENSKY_TIMEOUT_MS,
    OPENSKY_OAUTH_TIMEOUT_MS,
    DEFAULT_ADSB_TIMEOUT_MS,
    ADSB_PRIMARY_ATTEMPT_RATIO,
    MAX_TILED_FETCH_BUDGET_MS,
    SUFFICIENT_REGIONAL_AIRCRAFT,
    DEFAULT_DETAIL_TIMEOUT_MS,
    DEFAULT_DIAGNOSTICS_TIMEOUT_MS,
    MIN_REMAINING_BUDGET_MS,
    OPENSKY_API_BASE,
    OPENSKY_AUTH_URL,
    LIVE_TRACK_TIME,
    FLIGHT_INFO_WINDOW_S,
    OPENSKY_SUBREQUEST_TIMEOUT_MS,
    MIN_ALTITUDE_M,
    MIN_SPEED_MPS,
    MAX_POSITION_AGE_S,
    MAX_BBOX_DEGREES,
    OVERVIEW_BBOX_THRESHOLD_DEG,
    ADSB_LOL_MAX_RADIUS_NM,
    ADSB_LOL_MAX_DIST_NM,
    OVERVIEW_HUB_RADIUS_NM,
    MAX_ADSB_TILES,
    MAX_RETURNED_FLIGHTS,
    EARTH_RADIUS_NM,
    GLOBAL_MACRO_SECTORS,
    GLOBAL_AVIATION_HUBS,
};
