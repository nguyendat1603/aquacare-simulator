'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const {
  TcpFramedClient,
  discoverDevices,
  generateAppId,
  parseInfoDeviceId,
  parseAuthResponse,
  parseStatusResponse,
  parseLogsResponse,
  parseControlResponse,
  formatAeratorSchedules,
  DISCOVERY_DEFAULT_PORT,
  DISCOVERY_DEFAULT_TIMEOUT_MS,
} = require('./protocol');
const { PondStore } = require('./ponds');

const DEFAULT_PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 1024 * 1024) {
        const err = new Error('Request body too large');
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (_) {
        const err = new Error('Invalid JSON body');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function createBridgeApp({ pondStorePath } = {}) {
  const appId = generateAppId();
  const pondStore = new PondStore(pondStorePath);
  const sessions = new Map(); // key: `${host}:${port}` -> session object

  function serializeSession(s) {
    return {
      key: s.key,
      host: s.host,
      port: s.port,
      state: s.state,
      device_id: s.device_id,
      device_type: s.device_type,
      device_name: s.device_name,
      app_id: s.app_id,
      token_prefix: s.token ? `${s.token.slice(0, 8)}...` : null,
      authenticated: s.state === 'CONNECTED' && Boolean(s.token) && Boolean(s.client && s.client.isOpen()),
      last_error: s.last_error,
      status: s.status,
    };
  }

  function resolveSession(keyOrId) {
    const decoded = decodeURIComponent(keyOrId);
    if (sessions.has(decoded)) {
      return sessions.get(decoded);
    }
    for (const s of sessions.values()) {
      if (s.device_id && s.device_id === decoded) {
        return s;
      }
    }
    return null;
  }

  function requireConnectedSession(keyOrId) {
    const session = resolveSession(keyOrId);
    if (!session || session.state !== 'CONNECTED' || !session.token || !session.client || !session.client.isOpen()) {
      const err = new Error(`Device '${decodeURIComponent(keyOrId)}' is not connected or authenticated`);
      err.status = 401;
      err.code = 'UNAUTHENTICATED';
      throw err;
    }
    return session;
  }

  function syncPondDeviceState(status) {
    if (!status || !status.id) return;
    const assigned = pondStore.findDevicePond(status.id);
    if (!assigned) return;
    const changed =
      assigned.device.last_known_on !== Boolean(status.is_on) ||
      (status.name && assigned.device.name !== status.name) ||
      (status.type && assigned.device.type !== status.type);
    if (changed) {
      assigned.device.last_known_on = Boolean(status.is_on);
      if (status.name) assigned.device.name = status.name;
      if (status.type) assigned.device.type = status.type;
      pondStore.save();
    }
  }

  async function refreshSessionStatus(session) {
    const raw = await session.client.sendCommand(`GET_STATUS ${session.app_id} ${session.token}`);
    const parsed = parseStatusResponse(raw);
    if (parsed) {
      session.status = parsed;
      session.device_id = parsed.id;
      session.device_type = parsed.type;
      session.device_name = parsed.name;
      syncPondDeviceState(parsed);
    }
    return { raw, status: parsed };
  }

  async function handleApi(req, res, urlObj) {
    const method = req.method.toUpperCase();
    const pathname = urlObj.pathname;

    // 1. Health
    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, app_id: appId, port: DEFAULT_PORT });
    }

    // 2. Discovery
    if (method === 'POST' && pathname === '/api/discover') {
      const body = await readJsonBody(req);
      const devices = await discoverDevices({
        discoveryPort: body.discovery_port ?? DISCOVERY_DEFAULT_PORT,
        timeoutMs: body.timeout_ms ?? DISCOVERY_DEFAULT_TIMEOUT_MS,
        targetIp: body.target_ip ?? null,
      });

      const enriched = devices.map((dev) => {
        const assignment = pondStore.findDevicePond(dev.id);
        return {
          ...dev,
          pond_id: assignment ? assignment.pond.id : null,
          pond_name: assignment ? assignment.pond.name : null,
        };
      });
      return sendJson(res, 200, { ok: true, devices: enriched });
    }

    // 3. Sessions
    if (method === 'GET' && pathname === '/api/sessions') {
      const list = Array.from(sessions.values()).map(serializeSession);
      return sendJson(res, 200, { ok: true, app_id: appId, sessions: list });
    }

    if (method === 'POST' && pathname === '/api/connect') {
      const body = await readJsonBody(req);
      const host = String(body.host || body.ip_address || '127.0.0.1').trim();
      const port = Number(body.port || body.tcp_port);
      const password = String(body.password || '');
      const expectedDeviceId = body.expected_device_id ? String(body.expected_device_id).trim() : null;

      if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
        return sendJson(res, 400, { ok: false, error: 'Valid host and port are required' });
      }
      if (!password) {
        return sendJson(res, 400, { ok: false, error: 'Password is required' });
      }
      if (/[\s|]/.test(password)) {
        return sendJson(res, 400, { ok: false, error: 'Mật khẩu không được chứa khoảng trắng hoặc ký tự |' });
      }

      const key = `${host}:${port}`;
      const existing = sessions.get(key);
      if (existing && existing.client) {
        existing.client.close();
      }

      const client = new TcpFramedClient(host, port);
      const session = {
        key,
        host,
        port,
        state: 'CONNECTING',
        device_id: null,
        device_type: null,
        device_name: null,
        app_id: appId,
        token: null,
        last_error: null,
        status: null,
        client,
      };
      sessions.set(key, session);

      client.onCloseCallback = () => {
        if (sessions.get(key) === session) {
          session.state = 'DISCONNECTED';
          session.token = null;
        }
      };

      try {
        await client.connect(5000);
        session.state = 'TCP_CONNECTED';
        if (expectedDeviceId) {
          const infoRaw = await client.sendCommand('INFO');
          const actualId = parseInfoDeviceId(infoRaw);
          if (actualId && actualId !== expectedDeviceId) {
            session.state = 'FAILED';
            session.last_error = `Device ID mismatch: expected '${expectedDeviceId}', got '${actualId}'`;
            client.close();
            return sendJson(res, 409, {
              ok: false,
              error: `Thiết bị tại ${host}:${port} có ID '${actualId}', không khớp với '${expectedDeviceId}'.`,
              code: 'DEVICE_ID_MISMATCH',
              state: session.state,
            });
          }
        }
        session.state = 'AUTHENTICATING';
        const authRaw = await client.sendCommand(`AUTH ${appId} ${password}`);
        const authRes = parseAuthResponse(authRaw);
        if (!authRes.ok) {
          session.state = 'FAILED';
          session.last_error = authRes.error;
          client.close();
          return sendJson(res, 401, {
            ok: false,
            error: authRes.error,
            code: 'AUTH_FAIL',
            state: session.state,
          });
        }

        session.token = authRes.token;
        session.state = 'CONNECTED';
        session.last_error = null;

        try {
          await refreshSessionStatus(session);
        } catch (_) {
          // status fetch best-effort on connect
        }

        return sendJson(res, 200, { ok: true, session: serializeSession(session) });
      } catch (err) {
        session.state = 'FAILED';
        session.last_error = err.message;
        client.close();
        return sendJson(res, 502, {
          ok: false,
          error: err.message,
          code: 'CONNECT_FAILED',
          state: session.state,
        });
      }
    }

    if (method === 'POST' && pathname === '/api/disconnect') {
      const body = await readJsonBody(req);
      const key = body.key || (body.host && body.port ? `${body.host}:${body.port}` : null);
      if (!key) {
        return sendJson(res, 400, { ok: false, error: 'key (or host and port) is required' });
      }
      const session = resolveSession(key);
      if (session) {
        if (session.client) {
          session.client.close();
        }
        session.state = 'DISCONNECTED';
        session.token = null;
        sessions.delete(session.key);
      }
      return sendJson(res, 200, { ok: true, key: session ? session.key : key });
    }

    // 4. Device commands: /api/devices/:key/:action
    const devMatch = pathname.match(/^\/api\/devices\/([^/]+)\/([a-z-]+)$/);
    if (devMatch) {
      const keyParam = devMatch[1];
      const action = devMatch[2];

      if (method === 'GET' && action === 'info') {
        const session = resolveSession(keyParam);
        if (session && session.client && session.client.isOpen()) {
          const raw = await session.client.sendCommand('INFO');
          return sendJson(res, 200, { ok: true, raw });
        }
        const decoded = decodeURIComponent(keyParam);
        const parts = decoded.split(':');
        if (parts.length === 2) {
          const tmp = new TcpFramedClient(parts[0], Number(parts[1]));
          try {
            await tmp.connect(4000);
            const raw = await tmp.sendCommand('INFO');
            tmp.close();
            return sendJson(res, 200, { ok: true, raw });
          } catch (err) {
            tmp.close();
            return sendJson(res, 502, { ok: false, error: err.message });
          }
        }
        return sendJson(res, 404, { ok: false, error: 'Session not found' });
      }

      const session = requireConnectedSession(keyParam);

      if (method === 'GET' && action === 'status') {
        const { raw, status } = await refreshSessionStatus(session);
        if (!status) {
          const parsed = parseControlResponse(raw);
          return sendJson(res, 400, { ok: false, error: parsed.error || raw, code: parsed.code, raw });
        }
        return sendJson(res, 200, { ok: true, raw, status });
      }

      if (method === 'GET' && action === 'logs') {
        const countParam = urlObj.searchParams.get('count');
        const count = countParam ? Math.max(1, Math.min(32, Number(countParam) || 10)) : 10;
        const raw = await session.client.sendCommand(
          `GET_LOGS ${session.app_id} ${session.token} ${count}`
        );
        const parsed = parseLogsResponse(raw);
        if (!parsed) {
          const errRes = parseControlResponse(raw);
          return sendJson(res, 400, { ok: false, error: errRes.error || raw, code: errRes.code, raw });
        }
        return sendJson(res, 200, { ok: true, ...parsed, raw });
      }

      if (method === 'POST' && action === 'power') {
        const body = await readJsonBody(req);
        let stateStr;
        if (typeof body.power === 'boolean') {
          stateStr = body.power ? 'ON' : 'OFF';
        } else {
          stateStr = String(body.power || '').toUpperCase();
        }
        if (stateStr !== 'ON' && stateStr !== 'OFF') {
          return sendJson(res, 400, { ok: false, error: 'power must be ON, OFF, or boolean' });
        }
        const raw = await session.client.sendCommand(
          `SET_POWER ${session.app_id} ${session.token} ${stateStr}`
        );
        const parsed = parseControlResponse(raw);
        if (!parsed.ok) {
          return sendJson(res, 400, { ok: false, error: parsed.error, code: parsed.code, raw });
        }
        const { status } = await refreshSessionStatus(session);
        return sendJson(res, 200, { ok: true, power: stateStr, raw, status });
      }

      if (method === 'POST' && action === 'password') {
        const body = await readJsonBody(req);
        const oldPass = String(body.old_password || '');
        const newPass = String(body.new_password || '');
        if (!oldPass || !newPass) {
          return sendJson(res, 400, { ok: false, error: 'old_password and new_password are required' });
        }
        const raw = await session.client.sendCommand(
          `CHANGE_PASS ${session.app_id} ${session.token} ${oldPass} ${newPass}`
        );
        const parsed = parseControlResponse(raw);
        if (!parsed.ok) {
          return sendJson(res, 400, { ok: false, error: parsed.error, code: parsed.code, raw });
        }
        return sendJson(res, 200, { ok: true, raw });
      }

      if (method === 'POST' && action === 'pump') {
        const body = await readJsonBody(req);
        const v = Number(body.flow_rate_m3_per_h ?? body.v);
        const t = Number(body.duration_hours ?? body.t);
        if (!Number.isFinite(v) || !Number.isFinite(t)) {
          return sendJson(res, 400, { ok: false, error: 'flow_rate_m3_per_h and duration_hours are required' });
        }
        const raw = await session.client.sendCommand(
          `SET_PUMP ${session.app_id} ${session.token} ${v} ${t}`
        );
        const parsed = parseControlResponse(raw);
        if (!parsed.ok) {
          return sendJson(res, 400, { ok: false, error: parsed.error, code: parsed.code, raw });
        }
        const { status } = await refreshSessionStatus(session);
        return sendJson(res, 200, { ok: true, flow_rate_m3_per_h: v, duration_hours: t, raw, status });
      }

      if (method === 'POST' && action === 'aerator') {
        const body = await readJsonBody(req);
        const speed = Number(body.speed_rpm ?? body.c);
        const schedStr = formatAeratorSchedules(body.schedules);
        if (!Number.isFinite(speed) || !schedStr) {
          return sendJson(res, 400, { ok: false, error: 'speed_rpm and schedules are required' });
        }
        const raw = await session.client.sendCommand(
          `SET_AERATOR ${session.app_id} ${session.token} ${speed} ${schedStr}`
        );
        const parsed = parseControlResponse(raw);
        if (!parsed.ok) {
          return sendJson(res, 400, { ok: false, error: parsed.error, code: parsed.code, raw });
        }
        const { status } = await refreshSessionStatus(session);
        return sendJson(res, 200, { ok: true, speed_rpm: speed, schedules: schedStr, raw, status });
      }

      if (method === 'POST' && action === 'ph') {
        const body = await readJsonBody(req);
        const lime = Number(body.lime_kg ?? body.wca);
        const phMin = Number(body.ph_min);
        const hasCurrent = body.current_ph !== undefined && body.current_ph !== '' && body.current_ph !== null;
        const currentPh = hasCurrent ? Number(body.current_ph) : null;
        if (!Number.isFinite(lime) || !Number.isFinite(phMin)) {
          return sendJson(res, 400, { ok: false, error: 'lime_kg and ph_min are required' });
        }
        const cmd = hasCurrent && Number.isFinite(currentPh)
          ? `SET_PH ${session.app_id} ${session.token} ${lime} ${phMin} ${currentPh}`
          : `SET_PH ${session.app_id} ${session.token} ${lime} ${phMin}`;
        const raw = await session.client.sendCommand(cmd);
        const parsed = parseControlResponse(raw);
        if (!parsed.ok) {
          return sendJson(res, 400, { ok: false, error: parsed.error, code: parsed.code, raw });
        }
        const { status } = await refreshSessionStatus(session);
        return sendJson(res, 200, { ok: true, lime_kg: lime, ph_min: phMin, current_ph: currentPh, raw, status });
      }

      if (method === 'POST' && action === 'feed') {
        const body = await readJsonBody(req);
        const time = String(body.time || '').trim();
        const feedKg = Number(body.feed_kg ?? body.wf);
        if (!time || !Number.isFinite(feedKg)) {
          return sendJson(res, 400, { ok: false, error: 'time (HH:MM) and feed_kg are required' });
        }
        const raw = await session.client.sendCommand(
          `SET_FEED ${session.app_id} ${session.token} ${time} ${feedKg}`
        );
        const parsed = parseControlResponse(raw);
        if (!parsed.ok) {
          return sendJson(res, 400, { ok: false, error: parsed.error, code: parsed.code, raw });
        }
        const { status } = await refreshSessionStatus(session);
        return sendJson(res, 200, { ok: true, time, feed_kg: feedKg, raw, status });
      }

      if (method === 'POST' && action === 'feed-now') {
        const body = await readJsonBody(req);
        const feedKg = Number(body.feed_kg ?? body.wf);
        if (!Number.isFinite(feedKg)) {
          return sendJson(res, 400, { ok: false, error: 'feed_kg is required' });
        }
        const raw = await session.client.sendCommand(
          `FEED_NOW ${session.app_id} ${session.token} ${feedKg}`
        );
        const parsed = parseControlResponse(raw);
        if (!parsed.ok) {
          return sendJson(res, 400, { ok: false, error: parsed.error, code: parsed.code, raw });
        }
        const { status } = await refreshSessionStatus(session);
        return sendJson(res, 200, { ok: true, feed_kg: feedKg, raw, status });
      }
    }

    // 5. Ponds CRUD & device assignment
    if (method === 'GET' && pathname === '/api/ponds') {
      return sendJson(res, 200, { ok: true, ponds: pondStore.list() });
    }

    if (method === 'POST' && pathname === '/api/ponds') {
      const body = await readJsonBody(req);
      const pond = pondStore.create(body);
      return sendJson(res, 201, { ok: true, pond });
    }

    const pondDevDelMatch = pathname.match(/^\/api\/ponds\/([^/]+)\/devices\/([^/]+)$/);
    if (method === 'DELETE' && pondDevDelMatch) {
      const pondId = decodeURIComponent(pondDevDelMatch[1]);
      const deviceId = decodeURIComponent(pondDevDelMatch[2]);
      const pond = pondStore.removeDevice(pondId, deviceId);
      return sendJson(res, 200, { ok: true, pond });
    }

    const pondDevAddMatch = pathname.match(/^\/api\/ponds\/([^/]+)\/devices$/);
    if (method === 'POST' && pondDevAddMatch) {
      let pondId;
      try {
        pondId = decodeURIComponent(pondDevAddMatch[1]).trim();
      } catch (_) {
        return sendJson(res, 400, { ok: false, error: 'Invalid pond ID encoding' });
      }
      if (!pondId) {
        return sendJson(res, 400, { ok: false, error: 'pondId is required' });
      }
      const body = await readJsonBody(req);
      const result = pondStore.assignDevice(pondId, body);
      return sendJson(res, 200, { ok: true, pond: result.pond, updated: result.updated });
    }

    const pondMatch = pathname.match(/^\/api\/ponds\/([^/]+)$/);
    if (pondMatch) {
      const pondId = decodeURIComponent(pondMatch[1]);
      if (method === 'GET') {
        const pond = pondStore.find(pondId);
        if (!pond) return sendJson(res, 404, { ok: false, error: `Pond '${pondId}' not found` });
        return sendJson(res, 200, { ok: true, pond });
      }
      if (method === 'PUT') {
        const body = await readJsonBody(req);
        const pond = pondStore.update(pondId, body);
        return sendJson(res, 200, { ok: true, pond });
      }
      if (method === 'DELETE') {
        pondStore.remove(pondId);
        return sendJson(res, 200, { ok: true, id: pondId });
      }
    }

    return sendJson(res, 404, { ok: false, error: `API route not found: ${method} ${pathname}` });
  }

  function serveStatic(req, res, pathname) {
    let relPath = pathname === '/' ? '/index.html' : pathname;
    try {
      relPath = decodeURIComponent(relPath);
    } catch (_) {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }

    const normalized = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
    let filePath = path.join(PUBLIC_DIR, normalized);

    if (!filePath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      const fallback = path.join(PUBLIC_DIR, 'index.html');
      if (fs.existsSync(fallback)) {
        filePath = fallback;
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Frontend public/index.html not found');
        return;
      }
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(500);
        res.end('Internal Server Error');
        return;
      }
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(data);
    });
  }

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      res.end();
      return;
    }

    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (urlObj.pathname.startsWith('/api/')) {
      try {
        await handleApi(req, res, urlObj);
      } catch (err) {
        const status = err.status || 500;
        sendJson(res, status, {
          ok: false,
          error: err.message || 'Internal Server Error',
          code: err.code || undefined,
        });
      }
      return;
    }

    serveStatic(req, res, urlObj.pathname);
  });

  return { server, appId, sessions, pondStore };
}

if (require.main === module) {
  const { server, appId } = createBridgeApp();
  server.listen(DEFAULT_PORT, () => {
    console.log(`AquaCare Frontend & Bridge running at http://localhost:${DEFAULT_PORT}`);
    console.log(`Application ID: ${appId}`);
    console.log(`Serving static UI from: ${PUBLIC_DIR}`);
  });
}

module.exports = { createBridgeApp };
