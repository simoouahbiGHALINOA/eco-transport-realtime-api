# eco-transport-realtime-api

A strict TypeScript HTTP API for transit fleets, routes, stops, and vehicle telemetry. Runtime dependencies are limited to Node.js built-ins.

## Run and verify

```powershell
npm ci
npm run lint
npm run check
npm test
npm run build
npm start
```

The server listens on `127.0.0.1:4173` by default; set `PORT` to change it. All data is in memory and is lost on restart. Collections are capped at 500 fleet vehicles, routes, and stops; telemetry retains the latest 1,000 events. JSON request bodies are limited to 64 KiB.

## API

- `GET /health`
- `GET /api/fleet` / `POST /api/fleet`
- `GET /api/routes` / `POST /api/routes`
- `GET /api/stops` / `POST /api/stops`
- `GET /api/telemetry?after=0&limit=50` — cursor page; `limit` is 1–100.
- `POST /api/telemetry` — records a validated position/speed sample.
- `GET /api/telemetry/stream?after=0` — Server-Sent Events, replaying retained events after the cursor and then streaming new events. `Last-Event-ID` is returned as each SSE event's `id`; pass it back as `after` to resume. At most 50 concurrent streams are served.

Create a vehicle:

```json
{"id":"bus-12","name":"Central bus 12","type":"bus","status":"in_service","capacity":48}
```

Record telemetry (vehicle must already exist):

```json
{"vehicleId":"bus-12","latitude":40.71,"longitude":-74.0,"speedKph":21.5,"occupancy":17}
```

Coordinates, speed, timestamps, duplicate IDs, and route/stop/vehicle references are validated. `POST /vehicles` remains available as a compatibility alias for fleet creation.

## Documentation and deployment

See [architecture](docs/architecture.md) and the [project page](docs/index.html). `.github/workflows/pages.yml` publishes `docs/` to GitHub Pages when Actions is enabled; the configured Pages source is `main`/`docs`.
