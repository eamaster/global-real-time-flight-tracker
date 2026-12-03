# Global Real-Time Flight Tracker

[![CI/CD — Verify, Build & Deploy](https://github.com/eamaster/global-real-time-flight-tracker/actions/workflows/deploy.yml/badge.svg)](https://github.com/eamaster/global-real-time-flight-tracker/actions/workflows/deploy.yml)
[![Live Demo](https://img.shields.io/badge/Live_Demo-Web_App-38bdf8?logo=mapbox&logoColor=white)](https://hesam.me/global-real-time-flight-tracker/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22_LTS-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](#license)

A full-stack, real-time global aviation radar web application built with **React 18**, **Vite 5**, and **Mapbox GL JS v3**, backed by a unified **Node.js / Express** and **Cloudflare Workers** telemetry engine.

**Live Application:** https://eamaster.github.io/global-real-time-flight-tracker/

---

## Features

- **Multi-Scale Airspace Coverage** — Automatically adapts ADS-B queries across airport-level, regional/continental, and worldwide corridor viewports without payload errors.
- **20 Hz Spherical Dead-Reckoning** — Extrapolates airborne aircraft along great-circle courses in real time using ground speed, true track, and turn rate with smooth quadratic poll blending and accurate `✈` bearing alignment.
- **Takeoff-to-Live Flight Trajectories** — Renders full active flight-leg trajectories with antimeridian-safe GeoJSON segments and continuously connects the trail tip to the moving aircraft in real time.
- **Aircraft, Airline & Country Enrichment** — Resolves registration countries from ICAO 24-bit hex blocks and tail prefixes, decodes aircraft models and airline callsigns, and applies a level-flight deadband (`±100 ft/min`) to vertical rate indicators.
- **Instant & Worldwide Flight Search** — Responsive cockpit header with `/` keyboard shortcut, instant autocomplete across visible traffic, and worldwide lookup by callsign, ICAO24 hex, or tail registration.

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

---

## Security Notes

- Never commit `.env`, `.env.local`, API keys, or OAuth credentials to version control.
- Restrict your public Mapbox token (`VITE_MAPBOX_TOKEN`) by allowed URL origins in your Mapbox account dashboard.
- Configure production build variables exclusively through encrypted CI/CD repository secrets.

---

## License

Released under the [MIT License](https://opensource.org/licenses/MIT).
