# TG Nav — Production Rust Engine + Amazfit Balance App

A production-grade navigation system for **Amazfit Balance (Zepp OS 3.0+)** combining a **24/7 Rust navigation & Telegram backend** with a thin, crash-proof watch client.

## Architecture

- **`server/` (Rust — Axum 0.8 + Tokio + SQLite WAL + tiny-skia)**:
  - **24/7 Telegram Bot (`src/telegram.rs`)**: Long-polling worker with exponential backoff, optional `TELEGRAM_ALLOWED_CHAT_IDS` whitelist, instant confirmations, and commands (`/list`, `/fav <#>`, `/del <#>`, `/clear`, `/mode <moto|car|walk>`).
  - **Smart Location Parser (`src/parser.rs`)**: Parses Telegram location/venue pins, Google/Apple Maps links (including `maps.app.goo.gl` short-link redirects), raw `lat, lng` coordinates, and place names (via OpenStreetMap Nominatim).
  - **Pluggable Routing Engine (`src/router_engine.rs`)**: Uses **Google Routes API v2** (supports `TWO_WHEELER` motorbike routing in Thailand + live traffic!) when `GOOGLE_MAPS_API_KEY` is set, and falls back seamlessly to free **OSRM**.
  - **Road-Snapping & Auto-Reroute (`src/geo.rs`, `src/api.rs`)**: Projects watch GPS onto the active route, computes exact remaining road distance/ETA, splits traveled vs. remaining segments, and automatically recalculates when off-route (> 45m).
  - **Dark-Mode Street Map Renderer (`src/map_renderer.rs`)**: `GET /v1/nav/map.png` renders 480×480 dark street map PNGs with an LRU tile cache + anti-aliased gray/cyan route overlay.
- **Watch App (`page/`, `app-side/`, `setting/`)**:
  - Thin Zepp OS 3.0 client for Amazfit Balance (480×480 round AMOLED).
  - Gnavi-style turn-by-turn top HUD, traveled-gray vs. remaining-cyan route map, live compass rotation (`HDG` / `N-UP`), `+` / `-` zoom, auto-reroute & pre-turn haptic vibrations, and `MOTO / DRIVE / WALK` modes.

## 1. Deploy the Rust Server (Docker)

```bash
cd /Users/katanyoo/.gemini/users/user1/amazfit-tg-nav/server
cp .env.example .env
# Edit .env: set API_KEY, TELEGRAM_BOT_TOKEN, and optionally TELEGRAM_ALLOWED_CHAT_IDS & GOOGLE_MAPS_API_KEY
docker compose up -d --build
```

Verify it's running:
```bash
curl http://localhost:8080/health
```
Put it behind HTTPS (e.g., nginx / Cloudflare Tunnel) so your Zepp phone app can reach it securely from anywhere.

## 2. Install on Amazfit Balance (QR Code)

```bash
cd /Users/katanyoo/.gemini/users/user1/amazfit-tg-nav
zeus preview
```

1. Scan the QR code in **Zepp App → Profile → Amazfit Balance → Developer Mode → Scan**.
2. Open **TG Nav → Settings** in the Zepp phone app and enter your **Server URL** (`https://...`) and **API Key**.
3. Send a Location pin, Google Maps link, or `lat, lng` to your Telegram bot — it saves instantly and appears on your watch!
