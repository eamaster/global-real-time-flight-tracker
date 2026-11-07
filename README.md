# Global Real-Time Flight Tracker

[![CI/CD — Verify, Build & Deploy](https://github.com/eamaster/global-real-time-flight-tracker/actions/workflows/deploy.yml/badge.svg)](https://github.com/eamaster/global-real-time-flight-tracker/actions/workflows/deploy.yml)
[![Live Demo](https://img.shields.io/badge/Live_Radar-hesam.me-38bdf8?logo=mapbox&logoColor=white)](https://hesam.me/global-real-time-flight-tracker/)
[![Cloudflare Worker API](https://img.shields.io/badge/Edge_API-Cloudflare_Workers-f38020?logo=cloudflare&logoColor=white)](https://global-flight-tracker-api.smah0085.workers.dev)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22_LTS-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](#license)

A full-stack, real-time global aviation radar web application built with **React 18**, **Vite 5**, and **Mapbox GL JS v3**, backed by a shared **Node.js / Express + Cloudflare Workers** telemetry engine integrating live ADS-B feeds from **[adsb.lol](https://api.adsb.lol/docs)** and **[OpenSky Network](https://opensky-network.org/)**.

- **Live Web Application:** https://hesam.me/global-real-time-flight-tracker/
- **Production Edge API:** https://global-flight-tracker-api.smah0085.workers.dev
- **Source Repository:** https://github.com/eamaster/global-real-time-flight-tracker

---

## Table of Contents

1. [Key Capabilities & Engineering Highlights](#key-capabilities--engineering-highlights)
2. [System Architecture](#system-architecture)
3. [Tech Stack](#tech-stack)
4. [Repository Structure](#repository-structure)
5. [Getting Started (Local Development)](#getting-started-local-development)
6. [API Reference](#api-reference)
7. [Cloudflare Edge & Rate-Limit Engineering](#cloudflare-edge--rate-limit-engineering)
8. [Testing, Linting & Quality Gates](#testing-linting--quality-gates)
9. [CI/CD Pipeline & Production Deployment](#cicd-pipeline--production-deployment)
10. [Troubleshooting](#troubleshooting)
11. [Author & License](#author--license)

---

## Key Capabilities & Engineering Highlights

- **Full-Scale Airspace Coverage (Local, Regional & Global Corridors)**
  - Dynamically plans quantized ADS-B queries (`<= 2` upstream subrequests per request) across three automatic viewport modes:
    1. **Local Mode (`<= 250 NM`):** `1` quantized circle (`0.5°` grid + `25 NM` radius steps) for airport and metro views.
    2. **Regional Continental Mode (`<= 80°` span):** `1` wide-radius query (`2°` grid + `100 NM` steps up to `2,500 NM`, or `2` halves on extreme equatorial spans) covering entire countries and continents without triggering `adsb.lol` `HTTP 429` burst limits or Cloudflare's `6`-connection queue.
    3. **Global Macro-Sector Overview (`> 80°` span):** Samples up to `2` fixed `2,500 NM`-radius macro-corridors (`emea`, `americas`, `apac`, `south`, `latam`) so world-zoom views render live transcontinental traffic quickly with high Edge Cache hit rates.
- **20 Hz Spherical Dead-Reckoning & Smooth Poll Blending**
  - Extrapolates every airborne aircraft along great-circle geodesics (`extrapolatePosition`) at `20 Hz` (`50 ms` ticks) using live ground speed, true track, and turn rate (`track_rate`), capped at `32s` if connectivity drops.
  - Smoothly reconciles newly polled ADS-B fixes over a `2.8s` quadratic easing window (`CORRECTION_BLEND_MS`) to eliminate marker teleportation.
  - Aligns the East-pointing `✈` (`\u2708`) Mapbox symbol glyph accurately to true geographic bearing (`track - 90°`) with pitch/viewport alignment and highlights the selected aircraft in amber gold (`#fbbf24`) with a live-anchored telemetry popup and trajectory trail.
- **Offline Aviation Enrichment & Telemetry Hygiene**
  - **Origin Country Resolution:** Binary-searches `~150` ITU/ICAO 24-bit hex allocation blocks (`backend/lib/icaoCountry.js`) with tail-registration prefix fallback when upstream feeds omit `origin_country`.
  - **Aircraft & Airline Decoding:** Expands ICAO type designators (e.g., `A359` → `Airbus A350-900 (A359)`, `B77L` → `Boeing 777-200LR (B77L)`), ADS-B emitter categories (`A0`–`C3`), and `~120` 3-letter ICAO airline callsign prefixes.
  - **Vertical Rate Deadband:** Applies a `±0.5 m/s` (`~100 ft/min`) level-flight deadband so cruising aircraft never falsely display `0 m/s Descending`.
  - **Airborne Quality Filter:** Filters grounded targets, altitudes `< 100 m` (`~328 ft`), ground speeds `< 15 m/s` (`~29 kts`), and stale position fixes (`> 300 s`).
- **Instant Viewport + Worldwide Flight Search**
  - Responsive cockpit header (`TopNav`) with `/` keyboard shortcut to focus, arrow-key navigation, `Esc` to dismiss, instant client-side filtering across visible traffic, and one-click `/api/search` worldwide lookup by callsign, 6-char ICAO24 hex, tail registration, or aircraft type.
  - Hardened with semantic `type="search"` and password-manager isolation attributes (`data-lpignore`, `data-1p-ignore`, `data-bwignore`, `data-form-type="other"`) to prevent browser extension console errors (`Unchecked runtime.lastError`).
- **Unified Express + Cloudflare Worker Core**
  - Both `backend/server.js` (local Node/Express) and `backend/worker.js` (production Cloudflare Worker) execute the exact same `backend/lib/flightService.js` orchestration layer—eliminating logic drift while adding `caches.default` Edge Caching, singleflight request coalescing, bounded LRU/TTL isolate caches, and a `5-minute` OpenSky edge circuit breaker.

---

## System Architecture

```mermaid
flowchart LR
    subgraph Client["Browser Client (React 18 + Mapbox GL JS v3)"]
        UI["Cockpit TopNav & Instant Search"]
        Kinematics["20 Hz Great-Circle Dead-Reckoning\n+ 2.8s Quadratic Blending"]
        Map["Mapbox GL Symbol & Trail Layers"]
        UI --> Map
        Kinematics --> Map
    end

    subgraph Edge["Unified API Layer"]
        Worker["Cloudflare Worker (worker.js)\n+ caches.default Edge Cache"]
        Express["Local Express Server (server.js)\n(Auto-failover to Worker if offline)"]
        Service["Shared Core (backend/lib/*)\nflightService · flightUtils\nopenskyApi · icaoCountry"]
        Worker --> Service
        Express --> Service
    end

    subgraph Upstreams["Live ADS-B Data Providers"]
        ADSB["adsb.lol v2 API\n(1–2 Wide-Radius Queries <= 2500 NM,\nHex, Callsign & Reg Lookup)"]
        OpenSky["OpenSky Network OAuth2 API\n(State Vectors, Flight Routes\n& Historical Tracks + Circuit Breaker)"]
    end

    Client -- "15s Quantized BBox Poll\n& Worldwide Search" --> Edge
    Service --> ADSB
    Service --> OpenSky
```

---

## Tech Stack

| Layer                  | Technology                                      | Role                                                                                              |
| ---------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| **Frontend UI**        | React 18, Vite 5, Vanilla CSS                   | Responsive cockpit navigation, state orchestration, Vite chunk splitting (`mapbox`, `vendor`)     |
| **Geospatial Engine**  | Mapbox GL JS v3 (`navigation-night-v1`)         | GPU-accelerated WebGL aircraft symbols, live-anchored popups, and GeoJSON flight trails           |
| **Production Backend** | Cloudflare Workers (`Wrangler v4`)              | Globally distributed serverless API with `caches.default` Edge Cache & `ctx.waitUntil`            |
| **Local Backend**      | Node.js `>=22` LTS, Express 4, `dotenv`, `cors` | Zero-friction local API server sharing 100% of domain logic with the Worker                       |
| **ADS-B Telemetry**    | `adsb.lol` v2 API + OpenSky Network REST/OAuth2 | Live airborne state vectors, aircraft registrations/types, airport routes, and track history      |
| **Quality & CI/CD**    | Node `--test` runner, ESLint 8, GitHub Actions  | Automated backend/frontend tests, Worker dry-run bundling, zero-warning lint, GitHub Pages deploy |

---

## Repository Structure

```text
global-real-time-flight-tracker/
├── .github/
│   └── workflows/
│       └── deploy.yml                # Node 22 CI/CD: backend tests, Worker dry-run, lint, frontend tests, Pages deploy
├── backend/
│   ├── lib/
│   │   ├── flightService.js          # Shared service: full-stream timeouts, stale-if-error cache, coalescing, endpoints
│   │   ├── flightUtils.js            # BBox normalization, <=2 wide-radius planner, state transforms, deduplication
│   │   ├── icaoCountry.js            # Binary-search ICAO24 country ranges, tail prefixes, aircraft & airline lookup
│   │   └── openskyApi.js             # OpenSky OAuth2 URL, hex validation, route & trajectory fetchers
│   ├── test/
│   │   └── backend.test.js           # Automated unit & service orchestration tests (node --test)
│   ├── .env.example                  # Template for local backend environment variables
│   ├── package.json                  # Backend scripts & dependencies (Express, Wrangler v4)
│   ├── server.js                     # Local Express adapter around flightService (port 3001)
│   ├── test-api.js                   # Live smoke test suite against local or deployed Worker API
│   ├── worker.js                     # Cloudflare Worker ES Module entrypoint with Edge Cache
│   └── wrangler.toml                 # Cloudflare Worker configuration
├── frontend/
│   ├── public/
│   │   ├── .nojekyll                 # Disables Jekyll processing on GitHub Pages
│   │   ├── airplane-icon.svg         # App favicon
│   │   └── CNAME                     # Custom domain configuration (hesam.me)
│   ├── src/
│   │   ├── components/
│   │   │   ├── FlightMap.jsx         # Mapbox GL lifecycle, 15s polling, 20 Hz kinematics, trails & popups
│   │   │   ├── FlightMap.css         # Map overlay pills, glassmorphic telemetry popup, responsive styles
│   │   │   ├── Icons.jsx             # Crisp inline SVG aviation & UI icon set
│   │   │   └── TopNav.jsx            # Responsive header, live status pills, instant & global search dropdown
│   │   ├── config/
│   │   │   └── appConfig.js          # Centralized API URLs, Mapbox style, polling & kinematic constants
│   │   ├── utils/
│   │   │   ├── apiClient.js          # Shared JSON HTTP client with isolated per-attempt timeouts & cloud failover
│   │   │   ├── popupBuilder.js       # XSS-safe HTML telemetry card builder for Mapbox popups
│   │   │   └── trackUtils.js         # Great-circle extrapolation, bearing math, symbol rotation, formatters
│   │   ├── App.jsx                   # Top-level state linking TopNav search & telemetry with FlightMap
│   │   ├── App.css                   # Cockpit header, search dropdown, and responsive mobile layout styles
│   │   ├── index.css                 # Design tokens, dark aviation theme variables, global reset
│   │   └── main.jsx                  # React 18 root mount
│   ├── test/
│   │   └── trackUtils.test.js        # Frontend unit tests for kinematics, formatters & XSS escaping
│   ├── .env.example                  # Template for frontend Vite environment variables
│   ├── .eslintrc.cjs                 # ESLint configuration (enforced with --max-warnings 0)
│   ├── index.html                    # Vite HTML entry shell
│   ├── package.json                  # Frontend scripts & dependencies
│   └── vite.config.js                # Vite config: /api proxy to :3001 + manual vendor/mapbox chunking
├── _config.yml                       # Root static metadata
├── index.html                        # Root redirect helper to deployed GitHub Pages app
└── README.md                         # Project documentation
```

---

## Getting Started (Local Development)

### Prerequisites

- **Node.js `>= 22.0.0` LTS** and **npm** (required by `wrangler@4` and built-in `node --test`)
- **Mapbox Public Access Token** (`pk.*`) — create a free token at [account.mapbox.com/access-tokens](https://account.mapbox.com/access-tokens/)
- _(Optional)_ **OpenSky Network OAuth2 Client Credentials** — register at [opensky-network.org](https://opensky-network.org/) (`My OpenSky` → `Client Credentials`). If omitted, the backend seamlessly serves live traffic via `adsb.lol`.

### 1. Clone the Repository

```bash
git clone https://github.com/eamaster/global-real-time-flight-tracker.git
cd global-real-time-flight-tracker
```

### 2. Configure & Start the Backend (`http://localhost:3001`)

```bash
cd backend
npm install
cp .env.example .env
```

Edit `backend/.env` (git-ignored):

| Variable                | Required | Default | Description                                                                    |
| ----------------------- | -------- | ------- | ------------------------------------------------------------------------------ |
| `PORT`                  | No       | `3001`  | Local Express listening port                                                   |
| `OPENSKY_CLIENT_ID`     | Optional | —       | OpenSky OAuth2 client ID (enables OpenSky state vectors & airport route pairs) |
| `OPENSKY_CLIENT_SECRET` | Optional | —       | OpenSky OAuth2 client secret                                                   |

Start the backend with hot reload:

```bash
npm run dev
```

### 3. Configure & Start the Frontend (`http://localhost:5173`)

Open a second terminal:

```bash
cd frontend
npm install
cp .env.example .env.local
```

Edit `frontend/.env.local` (git-ignored):

| Variable            | Required | Default                        | Description                                                                 |
| ------------------- | -------- | ------------------------------ | --------------------------------------------------------------------------- |
| `VITE_MAPBOX_TOKEN` | **Yes**  | —                              | Mapbox GL public access token (`pk.*`)                                      |
| `VITE_API_URL`      | No       | `""` (dev) / Worker URL (prod) | Leave empty in local dev so Vite proxies `/api/*` → `http://localhost:3001` |
| `VITE_BASE_PATH`    | No       | `/`                            | Asset base path (`/global-real-time-flight-tracker/` on GitHub Pages)       |

Start the Vite dev server:

```bash
npm run dev
```

Open `http://localhost:5173` in your browser.

> **Automatic Cloud Failover in Dev:** If you run only the frontend (`npm run dev` inside `frontend/`) without starting `localhost:3001`, `FlightMap` automatically detects the local proxy connection error and fails over to the live Cloudflare Worker API (`https://global-flight-tracker-api.smah0085.workers.dev`).

---

## API Reference

Base URLs:

- **Production (Cloudflare Worker):** `https://global-flight-tracker-api.smah0085.workers.dev`
- **Local Development (Express):** `http://localhost:3001`

### Endpoints Summary

| Method & Path           | Query Parameters                                     | Edge `Cache-Control`                                        | Description                                                                                            |
| ----------------------- | ---------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `GET /`                 | —                                                    | `no-store`                                                  | Health check, OAuth/circuit-breaker status, and endpoint index                                         |
| `GET /api/flights`      | `lat_min`, `lon_min`, `lat_max`, `lon_max`           | `public, max-age=8, s-maxage=10, stale-while-revalidate=15` | Live airborne flights across any zoom level (local, regional, or global overview)                      |
| `GET /api/search`       | `q` (`>= 2` chars: callsign, hex, tail reg, or type) | `public, max-age=10, s-maxage=12`                           | Worldwide live aircraft search combining cache + `adsb.lol` hex/callsign/reg endpoints                 |
| `GET /api/flight-info`  | `icao24` (6-char hex, e.g. `3c6444`)                 | `public, max-age=600, s-maxage=1800`                        | Departure/arrival airport codes (OpenSky) enriched with live registration, type & airline (`adsb.lol`) |
| `GET /api/flight-track` | `icao24` (6-char hex)                                | `public, max-age=120, s-maxage=300`                         | Historical & live trajectory waypoints (`[time, lat, lon, baro_altitude, true_track, on_ground]`)      |
| `GET /api/diagnostics`  | —                                                    | `no-store`                                                  | Upstream reachability & latency check for `adsb.lol` and OpenSky OAuth2                                |

### Example Requests

```bash
# 1. Fetch live flights over Central Europe
curl "https://global-flight-tracker-api.smah0085.workers.dev/api/flights?lat_min=45.0&lon_min=2.0&lat_max=55.0&lon_max=18.0"

# 2. Search worldwide by airline callsign prefix, flight number, ICAO24 hex, or tail registration
curl "https://global-flight-tracker-api.smah0085.workers.dev/api/search?q=DLH"

# 3. Fetch enriched aircraft & route metadata
curl "https://global-flight-tracker-api.smah0085.workers.dev/api/flight-info?icao24=3c6444"

# 4. Inspect upstream health & OpenSky circuit-breaker state
curl "https://global-flight-tracker-api.smah0085.workers.dev/api/diagnostics"
```

### Normalized Flight Object Schema (`/api/flights` & `/api/search`)

Each item in `flights[]` exposes consistent SI and aviation units regardless of upstream provider:

```json
{
  "icao24": "3c6444",
  "callsign": "DLH400",
  "airline": "Lufthansa",
  "registration": "D-AIMC",
  "origin_country": "Germany",
  "aircraft_code": "A388",
  "aircraft_model": "Airbus A380-800 (A388)",
  "aircraft_type": "Airbus A380-800 (A388)",
  "category": "A5",
  "emitter_category": "Heavy (> 300,000 lbs)",
  "latitude": 50.0379,
  "longitude": 8.5622,
  "baro_altitude": 10972.8,
  "altitude_ft": 36000,
  "velocity": 246.9,
  "speed_kts": 480,
  "speed_kmh": 889,
  "true_track": 284.5,
  "track_rate": -0.12,
  "vertical_rate": 0.0,
  "vertical_rate_fpm": 0,
  "squawk": "1000",
  "on_ground": false,
  "position_source": 0,
  "time_position": 1762473600
}
```

---

## Cloudflare Edge & Rate-Limit Engineering

To operate reliably inside the **Cloudflare Workers Free Tier** (`100,000` requests/day, `10 ms` CPU time/invocation, `50` subrequests/request) and respect `adsb.lol` & OpenSky rate policies:

| Layer                       | Safeguard                                                            | Implementation                                                                                                                                          |
| --------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Client Polling**          | `15s` poll interval + `500 ms` pan/zoom debounce + `AbortController` | Cancels superseded viewport requests immediately and pauses both network polling and animation timers when `document.hidden` is `true`                  |
| **Coordinate Quantization** | `0.5°` grid rounding (`quantizeBounds` & `buildEdgeCacheKey`)        | Nearby pan/zoom viewports share identical Cloudflare Edge Cache and isolate cache keys                                                                  |
| **Subrequest Cap**          | Hard ceiling of `<= 2` `adsb.lol` queries (`<= 2,500 NM`)            | Eliminates `adsb.lol` `HTTP 429` burst rate-limiting and stays `3×` below Cloudflare's `6`-concurrent-connection limit                                  |
| **Multi-Tier Caching**      | Cloudflare `caches.default` + `BoundedTtlCache` (`90s` stale grace)  | Caches tiles (`12s`), bounding boxes (`10s`), search (`15s`), flight info (`1h`), and serves stale-if-error data instantaneously on upstream hiccups    |
| **Singleflight Coalescing** | `coalesce(key, fn)` in `flightService.js`                            | Concurrent identical misses share one in-flight upstream promise                                                                                        |
| **Edge Circuit Breaker**    | `5-minute` cooldown (`CIRCUIT_BREAKER_COOLDOWN_MS`)                  | Trips automatically when OpenSky blocks or times out (`3.5s` budget) from Cloudflare POPs, routing directly to `adsb.lol` with zero user-facing latency |

---

## Testing, Linting & Quality Gates

Run all verification checks locally before pushing:

```bash
# 1. Backend unit & service orchestration tests (6 test suites)
cd backend
npm test

# 2. Cloudflare Worker bundle & syntax dry-run check
npm run check:worker

# 3. Live API smoke tests (defaults to production Worker; override via API_URL=http://localhost:3001)
npm run smoke

# 4. Frontend ESLint check (strictly enforces --max-warnings 0)
cd ../frontend
npm run lint

# 5. Frontend unit tests (spherical dead-reckoning, bearings, rotation, deadband & XSS escaping)
npm test

# 6. Production Vite build verification
npm run build
```

---

## CI/CD Pipeline & Production Deployment

### Automated GitHub Actions Workflow (`.github/workflows/deploy.yml`)

Triggered on every `push` and `pull_request` targeting `main` (plus manual `workflow_dispatch`):

1. **`verify-and-build` Job (`ubuntu-latest`, Node.js `22` LTS):**
   - Installs locked backend dependencies (`npm ci`), runs `npm test`, and validates the Cloudflare Worker bundle via `npm run check:worker` (`wrangler deploy --dry-run`).
   - Installs locked frontend dependencies (`npm ci`), runs `npm run lint` (`--max-warnings 0`), executes `npm test`, and builds `frontend/dist` with `VITE_API_URL` and `VITE_BASE_PATH=/global-real-time-flight-tracker/`.
   - Verifies `dist/index.html` and `.nojekyll`, then uploads the Pages artifact on non-PR builds.
2. **`deploy-pages` Job:**
   - Deploys the verified `frontend/dist` artifact to **GitHub Pages** (`https://hesam.me/global-real-time-flight-tracker/`).

**Required GitHub Repository Secret:**

- `VITE_MAPBOX_TOKEN` — configured under **Settings → Secrets and variables → Actions**.

### Deploying Backend Changes to Cloudflare Workers

```bash
cd backend
npx wrangler login
# Optional: configure OpenSky OAuth2 secrets on your Worker
npx wrangler secret put OPENSKY_CLIENT_ID
npx wrangler secret put OPENSKY_CLIENT_SECRET

# Deploy live to Cloudflare's global network
npm run deploy
```

---

## Troubleshooting

- **Map displays "Mapbox Token Missing":**
  Ensure `VITE_MAPBOX_TOKEN=pk....` is set in `frontend/.env.local` for local development, or added as the `VITE_MAPBOX_TOKEN` Actions secret for GitHub Pages builds.
- **OpenSky shows `openSkyCircuitOpen: true` on `/api/diagnostics`:**
  OpenSky Network periodically blocks or throttles datacenter/Cloudflare egress IPs. This is expected—the `5-minute` circuit breaker automatically shifts viewport, search, and aircraft metadata traffic to `adsb.lol` so flight tracking remains uninterrupted.
- **Browser console shows `Unchecked runtime.lastError: Could not establish connection. Receiving end does not exist.`:**
  This message originates from third-party Chromium extensions (such as password managers or ad blockers) when a background service worker disconnects. The search input in `TopNav.jsx` already includes `type="search"` and autofill-ignore attributes (`data-lpignore`, `data-1p-ignore`, `data-bwignore`, `data-form-type="other"`) so extensions do not hook into the radar UI; testing in an Incognito window with extensions disabled confirms a completely clean console.

---

## Author & License

- **Author:** Seyed Hesamodin Mahdinejadsabet([@eamaster](https://github.com/eamaster) · [hesam.me](https://hesam.me))
- **License:** Released under the [MIT License](https://opensource.org/licenses/MIT).
