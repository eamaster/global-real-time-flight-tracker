# Global Real-Time Flight Tracker

A real-time aviation radar web application built with React, Vite, and Mapbox GL JS, powered by a unified Express + Cloudflare Workers backend integrating [OpenSky Network](https://opensky-network.org/) and [adsb.lol](https://api.adsb.lol/docs) live ADS-B telemetry.

**Live Site:** https://hesam.me/global-real-time-flight-tracker/  
**Production API:** `https://global-flight-tracker-api.smah0085.workers.dev`

---

## Key Features

- **Full-Zoom Coverage (Local, Regional & Global Corridors)** — Multi-tile quantized ADS-B coverage seamlessly scales from single-airport views to continental airspaces and worldwide aviation corridors without HTTP 413 errors or Cloudflare subrequest exhaustion.
- **Spherical Dead-Reckoning Movement** — Aircraft extrapolate along great-circle courses in real time using ground speed, true track, and turn rate with quadratic correction blending on poll updates.
- **Accurate Telemetry & Enrichment** — Resolves registration country from ICAO 24-bit hex allocations and tail prefixes, decodes aircraft models (e.g. `Airbus A350-900`, `Boeing 777-200LR`) and airline callsigns, and applies a level-flight deadband (`±100 ft/min`) to vertical rate indicators.
- **Instant & Global Flight Search** — Live autocomplete across visible traffic plus worldwide `/api/search` lookup by callsign, ICAO24 hex, or tail registration (`/` shortcut to focus).
- **Cloudflare Edge & Upstream Rate Protection** — Quantized viewport coordinates, Cloudflare Edge Cache (`caches.default`), isolate-level TTL caches, singleflight request coalescing, OpenSky edge circuit-breaking, and automatic background-tab poll suspension.

---

## Tech Stack

| Layer | Local Development | Production |
|-------|-------------------|------------|
| Frontend | React 18, Vite 5, Mapbox GL JS v3 | GitHub Pages (GitHub Actions CI/CD) |
| Backend | Node.js / Express (`backend/server.js`) | Cloudflare Workers (`backend/worker.js`) |
| Shared Core | `backend/lib/*` (`flightService`, `flightUtils`, `openskyApi`, `icaoCountry`) | Identical shared modules bundled by Wrangler |
| Data Feeds | OpenSky OAuth2 + `adsb.lol` automatic failover | `adsb.lol` multi-tile + OpenSky race with circuit breaker |

---

## Local Development

### 1. Backend (`http://localhost:3001`)

```bash
cd backend
npm install
```

Create `backend/.env` (excluded from Git via `.gitignore`):

```env
PORT=3001
OPENSKY_CLIENT_ID=your_opensky_client_id
OPENSKY_CLIENT_SECRET=your_opensky_client_secret
```

Start the local API server:

```bash
npm run dev
```

### 2. Frontend (`http://localhost:5173`)

```bash
cd frontend
npm install
```

Create `frontend/.env.local` (excluded from Git via `.gitignore`):

```env
VITE_MAPBOX_TOKEN=your_mapbox_token_here
VITE_API_URL=
VITE_BASE_PATH=/
```

Start Vite:

```bash
npm run dev
```

> If `localhost:3001` is not running during local frontend development, the app automatically fails over to the live Cloudflare Worker API (`https://global-flight-tracker-api.smah0085.workers.dev`).

---

## Testing, Linting & Verification

```bash
# Backend unit & service tests + Cloudflare Worker bundle verification
cd backend
npm test
npm run check:worker

# Frontend ESLint (0 warnings) + kinematics/formatter unit tests + production build
cd frontend
npm run lint
npm test
npm run build
```

---

## Production Deployment

### Backend — Cloudflare Workers

```bash
cd backend
npx wrangler secret put OPENSKY_CLIENT_ID
npx wrangler secret put OPENSKY_CLIENT_SECRET
npm run deploy
```

### Frontend — GitHub Pages

Configured in `.github/workflows/deploy.yml`:
1. Runs backend tests and `wrangler deploy --dry-run`.
2. Runs frontend `npm run lint` (`--max-warnings 0`), unit tests, and `npm run build`.
3. Deploys `frontend/dist` to GitHub Pages on pushes to `main`.

Required GitHub Actions repository secret:
- `VITE_MAPBOX_TOKEN`

---

## API Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /` | Service health and endpoint directory |
| `GET /api/flights?lat_min&lon_min&lat_max&lon_max` | Real-time airborne flights for any viewport zoom |
| `GET /api/search?q=<callsign\|icao24\|reg>` | Worldwide live aircraft lookup |
| `GET /api/flight-info?icao24=<hex>` | Departure/arrival route + live aircraft registration & model |
| `GET /api/flight-track?icao24=<hex>` | Historical & live trajectory waypoints |
| `GET /api/diagnostics` | Upstream provider & circuit-breaker diagnostics |

---

## License

MIT License.
