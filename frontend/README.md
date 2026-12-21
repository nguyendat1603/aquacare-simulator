# AquaCare Web Frontend & Protocol Bridge

A standalone web dashboard and zero-dependency Node.js protocol bridge for the AquaCare IoT C backend (`device_server`).

## Architecture

- **Zero external dependencies**: Uses only Node.js built-ins (`http`, `net`, `dgram`, `crypto`, `fs`, `path`).
- **Complete separation**: Lives entirely inside `frontend/` without modifying any C backend files.
- **Exact wire protocol match**:
  - **UDP Discovery** (port `9100`, multicast `239.255.42.99` + broadcast + localhost): `AQUACARE_SCAN|1|<nonce>` -> `AQUACARE_HERE|1|<nonce>|<type>|<id>|<tcp_port>|<is_on>|<name>`
  - **TCP 4-byte big-endian length-prefixed framing** (`tcp_stream.h`)
  - **Authentication**: `AUTH <APP_ID> <PASSWORD>` -> `AUTH_OK <64-hex-token>`
  - **Control & Telemetry**: `INFO`, `GET_STATUS`, `GET_LOGS`, `SET_POWER`, `CHANGE_PASS`, `SET_PUMP`, `SET_AERATOR`, `SET_PH`, `SET_FEED`, `FEED_NOW`

## Quick Start

1. **Start one or more C backend `device_server` instances** (in WSL/Linux):
   ```bash
   ./device_server --type env_sensor --port 9000 --name "Pond A Sensor"
   ./device_server --type water_pump --port 9001 --name "Pond A Pump"
   ./device_server --type aerator --port 9002 --name "Pond A Aerator"
   ./device_server --type ph_balancer --port 9003 --name "Pond A pH Balancer"
   ./device_server --type auto_feeder --port 9004 --name "Pond A Feeder"
   ```
   *(Default device password is `aquacare123`.)*

2. **Start the Node.js bridge & web server** (Windows or WSL, Node.js >= 18):
   ```bash
   cd frontend
   npm start
   ```
   Or directly:
   ```bash
   node frontend/server/server.js
   ```

3. **Open the web dashboard**:
   Navigate to [http://localhost:3000](http://localhost:3000).

## Configuration

- `PORT`: HTTP server port (default: `3000`).
- Pond configurations and device assignments are persisted to `frontend/server/ponds.json`.
