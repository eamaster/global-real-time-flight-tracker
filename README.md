# Global Real-Time Flight Tracker

[![CI/CD — Verify, Build & Deploy](https://github.com/eamaster/global-real-time-flight-tracker/actions/workflows/deploy.yml/badge.svg)](https://github.com/eamaster/global-real-time-flight-tracker/actions/workflows/deploy.yml)
[![Live Demo](https://img.shields.io/badge/Live_Demo-Web_App-38bdf8?logo=mapbox&logoColor=white)](https://hesam.me/global-real-time-flight-tracker/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22_LTS-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](#license)

A full-stack, real-time global aviation radar web application built with **React 18**, **Vite 5**, and **Mapbox GL JS v3**, backed by a unified **Node.js / Express** and **Cloudflare Workers** telemetry engine.

**Live Application:** https://eamaster.github.io/global-real-time-flight-tracker/

---

## Features

- **Multi-Scale Airspace Coverage** — Automatically adapts ADS-B queries across airport-level, regional/continental, and worldwide corridor viewports with provider-bounded queries. Regional and world views show sampled coverage.
- **20 Hz Spherical Dead-Reckoning** — Extrapolates airborne aircraft along great-circle courses in real time using ground speed, true track, and turn rate with smooth quadratic poll blending and accurate `✈` bearing alignment.
- **Takeoff-to-Live Flight Trajectories** — Renders full active flight-leg trajectories with antimeridian-safe GeoJSON segments and continuously connects the trail tip to the moving aircraft in real time.
- **Aircraft, Airline & Country Enrichment** — Resolves registration countries from ICAO 24-bit hex blocks and tail prefixes, decodes aircraft models and airline callsigns, and applies a level-flight deadband (`±100 ft/min`) to vertical rate indicators.
- **Instant & Worldwide Flight Search** — Responsive cockpit header with `/` keyboard shortcut, instant autocomplete across visible traffic, and worldwide lookup by callsign, ICAO24 hex, or tail registration.

- **Installable offline PWA** — Install through a supported browser. After opening the app online, reopen it offline to inspect the last saved live aircraft table, including its capture time and positions. Live maps, searches, and AI analysis require connectivity.
- **Movement analysis** — Select a recent live aircraft for a short constant-course projection calculated from ADS-B telemetry. Use **Explain with AI** to interpret its ground track, speed, and vertical rate using Workers AI. The projection assumes steady speed and heading.

---

## Architecture

```mermaid
flowchart LR
    subgraph Client["Frontend (React 18 + Mapbox GL JS v3)"]
        UI["Cockpit TopNav & Search"]
        Kinematics["20 Hz Great-Circle Kinematics\n& Live Trail Sync"]
        Map["WebGL Aircraft & Trail Layers"]
        UI --> Map
        Kinematics --> Map
    end

    subgraph Backend["Unified Backend Layer"]
        Server["Express Server / Edge Worker"]
        Core["Shared Core Modules (backend/lib/*)"]
        Server --> Core
    end

    subgraph Telemetry["ADS-B Telemetry Feeds"]
        Feeds["Live State Vectors, Routes & Flight Traces"]
    end

    Client <--> Backend
    Core <--> Telemetry
```

---

## Tech Stack

| Layer | Technologies |
|---|---|
| **Frontend** | React 18, Vite 5, Mapbox GL JS v3, Vanilla CSS |
| **Backend** | Node.js `>=22` LTS, Express 4, Cloudflare Workers (Wrangler v4) |
| **Testing & Quality** | Node `--test` runner, ESLint (`--max-warnings 0`), GitHub Actions CI/CD |

---

## Project Structure

```text
global-real-time-flight-tracker/
├── .github/workflows/deploy.yml   # Automated lint, test, build & GitHub Pages deployment
├── backend/
│   ├── lib/
│   │   ├── config.js              # Runtime configuration and defaults
│   │   ├── httpApi.js             # Shared routing, CORS, and cache policy
│   │   ├── flightService.js       # Shared API service orchestration & caching
│   │   ├── flightUtils.js         # Viewport planning, coordinate math & telemetry transforms
│   │   ├── icaoCountry.js         # ICAO24 country ranges, aircraft models & airline lookup
│   │   └── openskyApi.js          # Upstream route & track normalization helpers
│   ├── test/backend.test.js       # Backend automated test suite
│   ├── .env.example               # Backend environment variable template
│   ├── server.js                  # Local Express server adapter
│   └── worker.js                  # Serverless edge Worker entrypoint
├── frontend/
│   ├── public/                    # Static assets
│   ├── src/
│   │   ├── components/            # FlightMap, TopNav, and SVG Icons
│   │   ├── config/appConfig.js    # Centralized runtime constants
│   │   ├── utils/                 # apiClient, trackUtils, and XSS-safe popupBuilder
│   │   ├── App.jsx                # Application root state & search workflow
│   │   └── main.jsx               # React 18 entry mount
│   ├── test/trackUtils.test.js    # Frontend unit tests
│   ├── .env.example               # Frontend environment variable template
│   └── vite.config.js             # Vite dev proxy & bundle chunking configuration
└── README.md
```

---

## Local Development

### Prerequisites

- **Node.js `>= 22.0.0` LTS** and **npm**
- A **Mapbox Public Access Token** ([mapbox.com](https://www.mapbox.com/))

### 1. Backend Setup

```bash
cd backend
npm install
cp .env.example .env
npm run dev
```

 Configure optional environment variables in `backend/.env` (excluded from version control via `.gitignore`; see `backend/.env.example`).

### 2. Frontend Setup

```bash
cd frontend
npm install
cp .env.example .env.local
```

Set your Mapbox token in `frontend/.env.local` (never commit `.env` or `.env.local` files):

```env
VITE_MAPBOX_TOKEN=your_mapbox_public_token
VITE_API_URL=
VITE_BASE_PATH=/
```

Start the development server:

```bash
npm run dev
```

---

## API Overview

All endpoints accept `GET` requests and return JSON:

| Endpoint | Parameters | Description |
|---|---|---|
| `GET /` | — | Service health status |
| `GET /api/diagnostics` | — | ADS-B upstream HTTP status and latency |
| `GET /api/flights` | `lat_min`, `lon_min`, `lat_max`, `lon_max` | Airborne flights for the active map viewport |
| `GET /api/search` | `q` | Worldwide live lookup by callsign, ICAO24 hex, or registration |
| `GET /api/flight-info` | `icao24` | Route and aircraft metadata for a selected flight |
| `GET /api/flight-track` | `icao24` | Active flight-leg trajectory waypoints |

---

## Testing & Verification

```bash
# Backend unit tests & Worker bundle dry-run check
cd backend
npm test
npm run check:worker

# Frontend lint (zero warnings), unit tests & production build
cd ../frontend
npm run lint
npm test
npm run build
```

### Live API verification and deployment

The flight response uses the same envelope for live, stale, and unavailable data. Inspect
`source`, `isSimulated`, `_stale`, and `_meta.sourceTimestamp` to identify what the map
is displaying. `upstreamFailures` lists provider names, phases, HTTP statuses, and
reason codes. A valid empty live response remains empty.

Wide views sample up to four regions sequentially within one time budget. Local
views use a single circle. The service keeps the newest position for each aircraft
and shares up to 2,400 slots across regions. These are ceilings, not estimates of
total traffic. Provider availability, position age and geographic coverage determine
actual counts. Set positive integer backend variables `MAX_ADSB_TILES` and
`MAX_RETURNED_FLIGHTS` to lower the budgets on constrained deployments.

The header shows **Partial** for missing regions, **Live + cached** for mixed
samples and **Cached** when only saved observations are available. The clock shows
the oldest sample time. Refresh continues automatically. When feeds fail, the map reuses recent
positions in view for up to five minutes, then shows **Reconnecting** with no invented traffic.
The [adsb.fi](https://adsb.fi/) fallback is for authorized personal, non-commercial
use. Keep the linked map attribution and respect the one-request-per-second limit.
Requests are paced per service instance. Set `ADSB_FI_API_BASE=` to disable it. Zoom in for local coverage.

Run a local Worker from the repository root. Put optional OpenSky credentials in
`backend/.dev.vars` using the names in `backend/.env.example`.

```bash
cd backend
npm ci
npx wrangler dev --port 8787
```

From a second terminal:

```bash
cd backend
API_BASE=http://localhost:8787 REQUIRE_LIVE=1 npm run smoke
```

Verify OAuth independently after saving the OpenSky values in `backend/.env`.
This command prints only the status and whether an access token was returned.

```bash
cd backend
node --env-file=.env -e '
  const config = require("./lib/config").readConfig(process.env);
  const {clientId, clientSecret} = config.getCredentials();
  if (!clientId || !clientSecret) throw new Error("Missing OpenSky credentials");
  fetch(config.openSkyAuthUrl, {
    method: "POST",
    body: new URLSearchParams({grant_type:"client_credentials",client_id:clientId,client_secret:clientSecret}),
    signal: AbortSignal.timeout(config.openSkyTimeoutMs)
  }).then(async response => {
    const token = Boolean((await response.json()).access_token);
    console.log("HTTP", response.status, "token received:", token);
    process.exitCode = response.ok && token ? 0 : 1;
  }).catch(() => { console.error("OpenSky token verification failed"); process.exitCode = 1; });
'
```

Deploy the Worker after local checks pass, using the Cloudflare account that owns
`global-flight-tracker-api`. Use `wrangler secret put` for each OpenSky binding if
the production secrets need to be set or rotated.

```bash
cd backend
npm run check:worker
npm run deploy
REQUIRE_LIVE=1 npm run smoke
```

Configure GitHub Pages to use GitHub Actions. Set the `VITE_MAPBOX_TOKEN` repository
secret. The optional `VITE_API_URL` and `VITE_BASE_PATH` repository variables override
the defaults for this repository. Merging to `main` starts the Pages workflow. To
rerun the deployment from an authenticated GitHub CLI, use:

```bash
gh workflow run deploy.yml --ref main
gh run list --workflow deploy.yml --branch main --limit 1
```

### Workers AI setup

Deploy the Worker from this release to activate the AI and rate-limit bindings.
`FLIGHT_AI_MODEL` overrides the default Gemma 4 26B model, and setting
`FLIGHT_AI_ENABLED=false` disables inference. The public endpoint accepts only
bounded numeric telemetry, runs on demand, and rate-limits requests per client
at each Cloudflare location. Workers AI usage draws from the account's free
allocation. Keep the account on Workers Free if usage must stop at that allocation.

Keep existing deployment variables when upgrading. From `backend/`:

```bash
npm ci
npm run check:worker
npm run deploy -- --keep-vars
REQUIRE_LIVE=1 npm run smoke
```

Open a live aircraft and use **Explain with AI** to verify the binding after deployment.

---

## Security Notes

- Never commit `.env`, `.env.local`, API keys, or OAuth credentials to version control.
- Restrict your public Mapbox token (`VITE_MAPBOX_TOKEN`) by allowed URL origins in your Mapbox account dashboard.
- Store credentials as Cloudflare secrets and the Mapbox token as a GitHub Actions secret. Use GitHub repository variables for public settings such as `VITE_API_URL` and `VITE_BASE_PATH`.

---

### Support this project

- ⭐ [Star on GitHub](https://github.com/eamaster/global-real-time-flight-tracker) to help others discover the tracker.
- ❤️ [Support this project](https://nowpayments.io/donation/hesam_innovation) with an optional contribution to Dreamwebapp for flight data and map improvements.

## License

Released under the [MIT License](https://opensource.org/licenses/MIT).

### Authenticated flight data

Flight data from [ADSB.lol](https://www.adsb.lol/) is available under the
[Open Database License 1.0](https://opendatacommons.org/licenses/odbl/1-0/).
From `backend`, apply `npx wrangler d1 migrations apply FEED_BUDGET --remote`
before enabling `npx wrangler secret put ADSB_LOL_API_KEY`. For another account,
bind your own D1 database first. Never put the key in Vite variables.

The Worker reserves two of four burst slots for newly visited areas. Map, search, detail and scheduled
requests share 950 replenishments per day. It pauses after 900 MB of measured
successful response bodies per UTC day and honors provider cooldowns. These
counters cover this Worker only. The local Express server has no D1 budget.

The map keeps up to six recent views in memory. Returning to an area can show
cached aircraft while refreshing. Positions expire after five minutes. When
the shared budget is exhausted and no positions are available, the header
shows the next local retry time. A retry can still encounter limited coverage.
