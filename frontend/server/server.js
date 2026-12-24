'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const {
  TcpFramedClient,
  discoverDevices,
  generateAppId,
  parseInfoResponse,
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
      verified_identity: Boolean(s.verified_identity),
      app_id: s.app_id,
      token_prefix: s.token ? `${s.token.slice(0, 8)}...` : null,
      authenticated:
        s.state === 'CONNECTED' &&
        Boolean(s.verified_identity) &&
        Boolean(s.token) &&
        Boolean(s.client && s.client.isOpen()),
      last_error: s.last_error,
      status: s.status,
    };
  }

  function destroySession(session, reason) {
    if (!session) return;
    if (session.client) {
      session.client.onCloseCallback = null;
      session.client.close();
    }
    session.state = 'DISCONNECTED';
    session.token = null;
    session.verified_identity = false;
    session.status = null;
    if (reason) {
      session.last_error = reason;
    }
    if (sessions.get(session.key) === session) {
      sessions.delete(session.key);
    }
  }

  function invalidateDeviceSessions({ host, port, deviceId, reason }) {
    const keysToDestroy = new Set();
    if (host && port) {
      keysToDestroy.add(`${host}:${port}`);
    }
    for (const [k, s] of sessions.entries()) {
      if (deviceId && s.device_id === deviceId) {
        keysToDestroy.add(k);
      }
      if (host && port && s.host === host && Number(s.port) === Number(port)) {
        keysToDestroy.add(k);
      }
    }
    for (const k of keysToDestroy) {
      const s = sessions.get(k);
      if (s) {
        console.warn(`[bridge] Invalidating session ${k}: ${reason || 'device updated/removed'}`);
        destroySession(s, reason);
      }
    }
  }

  function buildMismatchError(host, port, expected, actual) {
    const expId = expected.device_id || '(không rõ)';
    const expType = expected.device_type || '(không rõ)';
    const expPort = expected.tcp_port || port;
    const actId = actual.device_id || '(không rõ)';
    const actType = actual.device_type || '(không rõ)';
    const actPort = actual.tcp_port || '(không rõ)';
    return {
      ok: false,
      code: 'DEVICE_IDENTITY_MISMATCH',
      error: `Không thể kết nối: Thiết bị tại ${host}:${port} có ID ${actId} và loại ${actType} (cổng ${actPort}), không khớp với ${expId} và ${expType} (cổng ${expPort}).`,
      expected: {
        device_id: expected.device_id || null,
        device_type: expected.device_type || null,
        tcp_port: expected.tcp_port || null,
      },
      actual: {
        device_id: actual.device_id || null,
        device_type: actual.device_type || null,
        tcp_port: actual.tcp_port || null,
      },
    };
  }

  function findRegisteredDeviceByHostPort(host, port) {
    for (const pond of pondStore.list()) {
      for (const dev of pond.devices) {
        if (dev.ip_address === host && Number(dev.tcp_port) === Number(port)) {
          return { pond, device: dev };
        }
      }
    }
    return null;
  }

  function extractExpectedIdentity(source, fallbackHost, fallbackPort) {
    const rawId = source?.expected_device_id ?? source?.device_id ?? null;
    const rawType = source?.expected_device_type ?? source?.device_type ?? null;
    const rawPort = source?.expected_tcp_port ?? source?.tcp_port ?? null;

    let device_id = rawId ? String(rawId).trim() : null;
    let device_type = rawType ? String(rawType).trim().toUpperCase() : null;
    let tcp_port = rawPort !== null && rawPort !== undefined && rawPort !== '' ? Number(rawPort) : null;
    if (tcp_port !== null && (!Number.isInteger(tcp_port) || tcp_port <= 0 || tcp_port > 65535)) {
      tcp_port = null;
    }

    // Cross-check PondStore if registered by device_id or host:port
    if (device_id) {
      const reg = pondStore.findDevicePond(device_id);
      if (reg && reg.device) {
        if (!device_type && reg.device.type && reg.device.type !== 'UNKNOWN') {
          device_type = String(reg.device.type).toUpperCase();
        }
        if (!tcp_port && reg.device.tcp_port) {
          tcp_port = Number(reg.device.tcp_port);
        }
      }
    } else if (fallbackHost && fallbackPort) {
      const regByAddr = findRegisteredDeviceByHostPort(fallbackHost, fallbackPort);
      if (regByAddr && regByAddr.device) {
        device_id = regByAddr.device.id;
        if (!device_type && regByAddr.device.type && regByAddr.device.type !== 'UNKNOWN') {
          device_type = String(regByAddr.device.type).toUpperCase();
        }
        if (!tcp_port && regByAddr.device.tcp_port) {
          tcp_port = Number(regByAddr.device.tcp_port);
        }
      }
    }

    if (!tcp_port && fallbackPort) {
      tcp_port = Number(fallbackPort);
    }

    return { device_id, device_type, tcp_port };
  }

  function identityMatches(expected, actual) {
    if (!actual || !actual.device_id || !actual.device_type || !actual.tcp_port) {
      return false;
    }
    if (expected.device_id && actual.device_id !== expected.device_id) {
      return false;
    }
    if (expected.device_type && actual.device_type.toUpperCase() !== expected.device_type.toUpperCase()) {
      return false;
    }
    if (expected.tcp_port && Number(actual.tcp_port) !== Number(expected.tcp_port)) {
      return false;
    }
    return true;
  }

  function resolveSession(keyOrId, expected = null) {
    const decoded = decodeURIComponent(keyOrId);
    if (sessions.has(decoded)) {
      return sessions.get(decoded);
    }
    // Lookup by device_id ONLY when strictly consistent with PondStore / expected identity
    for (const s of sessions.values()) {
      if (s.device_id && s.device_id === decoded) {
        const reg = pondStore.findDevicePond(decoded);
        if (reg && reg.device) {
          if (
            reg.device.ip_address !== s.host ||
            Number(reg.device.tcp_port) !== Number(s.port) ||
            (reg.device.type && reg.device.type !== 'UNKNOWN' && s.device_type !== reg.device.type)
          ) {
            continue;
          }
        }
        if (expected) {
          if (expected.device_type && s.device_type !== expected.device_type) continue;
          if (expected.tcp_port && Number(s.port) !== Number(expected.tcp_port)) continue;
        }
        return s;
      }
    }
    return null;
  }

  function requireConnectedSession(keyOrId, expectedSource = null) {
    const decoded = decodeURIComponent(keyOrId);
    const hasHostPort = decoded.includes(':');
    const [parsedHost, parsedPortStr] = hasHostPort ? decoded.split(':') : [null, null];
    const parsedPort = parsedPortStr ? Number(parsedPortStr) : null;

    const expected = extractExpectedIdentity(expectedSource, parsedHost, parsedPort);
    const session = resolveSession(keyOrId, expected);

    if (
      !session ||
      session.state !== 'CONNECTED' ||
      !session.verified_identity ||
      !session.token ||
      !session.client ||
      !session.client.isOpen()
    ) {
      const err = new Error(`Device '${decoded}' is not connected or authenticated`);
      err.status = 401;
      err.code = 'UNAUTHENTICATED';
      throw err;
    }

    const actual = {
      device_id: session.device_id,
      device_type: session.device_type,
      tcp_port: session.port,
    };

    // Enforce expected identity from request or PondStore against active session
    const effectiveExpected = {
      device_id: expected.device_id || (hasHostPort ? null : decoded),
      device_type: expected.device_type,
      tcp_port: expected.tcp_port || session.port,
    };

    if (!identityMatches(effectiveExpected, actual)) {
      const payload = buildMismatchError(session.host, session.port, effectiveExpected, actual);
      console.error(`[bridge] Control rejected (identity mismatch): ${payload.error}`);
      destroySession(session, payload.error);
      const err = new Error(payload.error);
      err.status = 409;
      err.code = payload.code;
      err.payload = payload;
      throw err;
    }

    return session;
  }

  function syncPondDeviceState(status, session) {
    if (!status || !status.id) return;
    const assigned = pondStore.findDevicePond(status.id);
    if (!assigned) return;
    // Only sync if the registered device matches this session's host, port, and type
    if (
      session &&
      (assigned.device.ip_address !== session.host ||
        Number(assigned.device.tcp_port) !== Number(session.port) ||
        (assigned.device.type && assigned.device.type !== 'UNKNOWN' && assigned.device.type !== status.type))
    ) {
      return;
    }
    const changed =
      assigned.device.last_known_on !== Boolean(status.is_on) ||
      (status.name && assigned.device.name !== status.name);
    if (changed) {
      assigned.device.last_known_on = Boolean(status.is_on);
      if (status.name) assigned.device.name = status.name;
      pondStore.save();
    }
  }

  async function refreshSessionStatus(session) {
    const raw = await session.client.sendCommand(`GET_STATUS ${session.app_id} ${session.token}`);
    const parsed = parseStatusResponse(raw);
    if (parsed) {
      const actual = {
        device_id: parsed.id,
        device_type: parsed.type,
        tcp_port: parsed.tcp_port,
      };
      const expected = {
        device_id: session.device_id,
        device_type: session.device_type,
        tcp_port: session.port,
      };
      if (!identityMatches(expected, actual)) {
        const payload = buildMismatchError(session.host, session.port, expected, actual);
        console.error(`[bridge] GET_STATUS identity mismatch, invalidating session: ${payload.error}`);
        destroySession(session, payload.error);
        const err = new Error(payload.error);
        err.status = 409;
        err.code = payload.code;
        err.payload = payload;
        throw err;
      }
      session.status = parsed;
      session.device_id = parsed.id;
      session.device_type = parsed.type;
      session.device_name = parsed.name;
      syncPondDeviceState(parsed, session);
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

      if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
        return sendJson(res, 400, { ok: false, error: 'Valid host and port are required' });
      }
      if (!password) {
        return sendJson(res, 400, { ok: false, error: 'Password is required' });
      }
      if (/[\s|]/.test(password)) {
        return sendJson(res, 400, { ok: false, error: 'Mật khẩu không được chứa khoảng trắng hoặc ký tự |' });
      }

      const expected = extractExpectedIdentity(body, host, port);
      const key = `${host}:${port}`;
      const existing = sessions.get(key);
      if (existing) {
        destroySession(existing, 'Replaced by new connect attempt');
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
        verified_identity: false,
        app_id: appId,
        token: null,
        last_error: null,
        status: null,
        client,
      };

      try {
        await client.connect(5000);
        session.state = 'TCP_CONNECTED';

        // Always query INFO BEFORE AUTH and verify ID, Type, and advertised TCP Port
        const infoRaw = await client.sendCommand('INFO');
        const info = parseInfoResponse(infoRaw);
        if (!info) {
          client.close();
          const msg = `Không thể xác minh danh tính thiết bị tại ${host}:${port} (phản hồi INFO không hợp lệ).`;
          console.error(`[bridge] ${msg}`);
          return sendJson(res, 502, {
            ok: false,
            error: msg,
            code: 'INVALID_INFO_RESPONSE',
            state: 'FAILED',
          });
        }

        const actual = {
          device_id: info.id,
          device_type: info.type,
          tcp_port: info.tcp_port,
        };

        if (!identityMatches(expected, actual)) {
          client.close();
          const payload = buildMismatchError(host, port, expected, actual);
          console.error(`[bridge] Identity mismatch on connect: ${payload.error}`);
          return sendJson(res, 409, { ...payload, state: 'FAILED' });
        }

        session.device_id = info.id;
        session.device_type = info.type;
        session.device_name = info.name;
        session.verified_identity = true;

        session.state = 'AUTHENTICATING';
        const authRaw = await client.sendCommand(`AUTH ${appId} ${password}`);
        const authRes = parseAuthResponse(authRaw);
        if (!authRes.ok) {
          client.close();
          return sendJson(res, 401, {
            ok: false,
            error: authRes.error,
            code: 'AUTH_FAIL',
            state: 'FAILED',
          });
        }

        session.token = authRes.token;
        session.state = 'CONNECTED';
        session.last_error = null;

        // Only store session in map AFTER identity verification and AUTH succeed
        sessions.set(key, session);
        client.onCloseCallback = () => {
          if (sessions.get(key) === session) {
            session.state = 'DISCONNECTED';
            session.token = null;
            session.verified_identity = false;
            sessions.delete(key);
          }
        };

        await refreshSessionStatus(session);

        return sendJson(res, 200, { ok: true, session: serializeSession(session) });
      } catch (err) {
        destroySession(session, err.message);
        if (err.payload) {
          return sendJson(res, err.status || 409, { ...err.payload, state: 'FAILED' });
        }
        return sendJson(res, err.status || 502, {
          ok: false,
          error: err.message,
          code: err.code || 'CONNECT_FAILED',
          state: 'FAILED',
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

      const queryExpected = {
        expected_device_id: urlObj.searchParams.get('expected_device_id') || urlObj.searchParams.get('device_id'),
        expected_device_type: urlObj.searchParams.get('expected_device_type') || urlObj.searchParams.get('device_type'),
        expected_tcp_port: urlObj.searchParams.get('expected_tcp_port') || urlObj.searchParams.get('tcp_port'),
      };

      if (method === 'GET' && action === 'status') {
        const session = requireConnectedSession(keyParam, queryExpected);
        const { raw, status } = await refreshSessionStatus(session);
        if (!status) {
          const parsed = parseControlResponse(raw);
          return sendJson(res, 400, { ok: false, error: parsed.error || raw, code: parsed.code, raw });
        }
        return sendJson(res, 200, { ok: true, raw, status });
      }

      if (method === 'GET' && action === 'logs') {
        const session = requireConnectedSession(keyParam, queryExpected);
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

      const body = method === 'POST' ? await readJsonBody(req) : {};
      const session = requireConnectedSession(keyParam, { ...queryExpected, ...body });

      if (method === 'POST' && action === 'power') {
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
      const existing = pondStore.findDevicePond(deviceId);
      const oldHost = existing && existing.device ? existing.device.ip_address : null;
      const oldPort = existing && existing.device ? existing.device.tcp_port : null;
      const pond = pondStore.removeDevice(pondId, deviceId);
      invalidateDeviceSessions({
        host: oldHost,
        port: oldPort,
        deviceId,
        reason: `Device '${deviceId}' removed from pond '${pondId}'`,
      });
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
      const targetId = String(body.id || '').trim();
      const prev = targetId ? pondStore.findDevicePond(targetId) : null;
      const prevDev = prev && prev.device ? { ...prev.device } : null;

      const result = pondStore.assignDevice(pondId, body);
      const nextDev = result.pond.devices.find((d) => d.id === targetId);
      const configChanged =
        !prevDev ||
        !nextDev ||
        prevDev.ip_address !== nextDev.ip_address ||
        Number(prevDev.tcp_port) !== Number(nextDev.tcp_port) ||
        prevDev.type !== nextDev.type;

      if (configChanged) {
        if (prevDev) {
          invalidateDeviceSessions({
            host: prevDev.ip_address,
            port: prevDev.tcp_port,
            deviceId: prevDev.id,
            reason: `Device '${prevDev.id}' configuration changed`,
          });
        }
        if (nextDev) {
          invalidateDeviceSessions({
            host: nextDev.ip_address,
            port: nextDev.tcp_port,
            deviceId: nextDev.id,
            reason: `Device '${nextDev.id}' added/updated in pond '${pondId}'`,
          });
        }
      }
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
        if (err.payload) {
          sendJson(res, status, err.payload);
        } else {
          sendJson(res, status, {
            ok: false,
            error: err.message || 'Internal Server Error',
            code: err.code || undefined,
          });
        }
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
