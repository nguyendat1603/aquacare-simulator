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
  parseAutoLimeLogEntry,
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

function createBridgeApp({ pondStorePath, cDbPath } = {}) {
  const appId = generateAppId();
  const pondStore = new PondStore(pondStorePath, { cDbPath });
  const sessions = new Map(); // key: `${host}:${port}` -> session object
  const pendingPhSync = new Set(); // device_id set awaiting TCP SET_PH sync on connect

  function isValidSensorPh(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 14;
  }

  function findConnectedSessionForPondDevice(dev) {
    if (!dev || !dev.ip_address || !dev.tcp_port) return null;
    const key = `${dev.ip_address}:${dev.tcp_port}`;
    const s = sessions.get(key);
    if (
      !s ||
      s.state !== 'CONNECTED' ||
      !s.verified_identity ||
      !s.token ||
      !s.client ||
      !s.client.isOpen()
    ) {
      return null;
    }
    if (dev.id && s.device_id !== dev.id) return null;
    if (dev.type && dev.type !== 'UNKNOWN' && s.device_type !== dev.type) return null;
    return s;
  }

  function getPrimaryEnvSensorForPond(pond) {
    if (!pond || !Array.isArray(pond.devices)) {
      return { device: null, session: null, connected: false, is_on: false, ph: null };
    }
    const sensors = pond.devices.filter((d) => d.type === 'ENV_SENSOR');
    if (sensors.length === 0) {
      return { device: null, session: null, connected: false, is_on: false, ph: null };
    }
    // Same selection priority as UI: first connected+ON sensor, else first connected, else first registered
    let fallbackConnected = null;
    for (const dev of sensors) {
      const s = findConnectedSessionForPondDevice(dev);
      if (s && s.status && s.status.params) {
        const phVal = Number(s.status.params.ph);
        if (s.status.is_on && isValidSensorPh(phVal)) {
          return { device: dev, session: s, connected: true, is_on: true, ph: phVal };
        }
        if (!fallbackConnected) {
          fallbackConnected = {
            device: dev,
            session: s,
            connected: true,
            is_on: Boolean(s.status.is_on),
            ph: s.status.is_on && isValidSensorPh(phVal) ? phVal : null,
          };
        }
      }
    }
    if (fallbackConnected) return fallbackConnected;
    return { device: sensors[0], session: null, connected: false, is_on: false, ph: null };
  }

  async function inspectAutoLimeLogs(session) {
    if (!session || session.device_type !== 'PH_BALANCER' || !session.client || !session.client.isOpen()) {
      return;
    }
    try {
      const raw = await session.client.sendCommand(
        `GET_LOGS ${session.app_id} ${session.token} 10`
      );
      const parsed = parseLogsResponse(raw);
      if (!parsed || !Array.isArray(parsed.entries)) return;
      let latest = null;
      let count = 0;
      for (const line of parsed.entries) {
        const entry = parseAutoLimeLogEntry(line);
        if (entry) {
          count += 1;
          latest = entry;
        }
      }
      if (latest) {
        session.last_auto_lime = {
          count,
          wca_kg: latest.wca_kg,
          ph: latest.ph,
          ph_min: latest.ph_min,
          timestamp: latest.timestamp,
        };
      }
    } catch (_) {
      // best-effort log inspection
    }
  }

  function buildPhSyncInfo(session) {
    if (!session || session.device_type !== 'PH_BALANCER') return null;
    const assigned = session.device_id ? pondStore.findDevicePond(session.device_id) : null;
    const pond = assigned ? assigned.pond : null;
    const pondPhMin = pond && Number.isFinite(Number(pond.target_ph_min)) ? Number(pond.target_ph_min) : null;
    const sensor = pond
      ? getPrimaryEnvSensorForPond(pond)
      : { device: null, session: null, connected: false, is_on: false, ph: null };

    const params = session.status && session.status.params ? session.status.params : {};
    const deviceOn = Boolean(session.status && session.status.is_on);
    const devicePhMin = Number.isFinite(Number(params.ph_min)) ? Number(params.ph_min) : null;
    const deviceCurrentPh = Number.isFinite(Number(params.current_ph)) ? Number(params.current_ph) : null;

    const phMinSynced =
      pondPhMin === null ||
      (devicePhMin !== null && Math.abs(devicePhMin - pondPhMin) < 0.005);
    const sensorPhSynced =
      sensor.connected &&
      sensor.is_on &&
      isValidSensorPh(sensor.ph) &&
      deviceCurrentPh !== null &&
      Math.abs(deviceCurrentPh - sensor.ph) < 0.005 &&
      (params.has_synced_ph === true || Boolean(session.last_synced_ph && session.last_synced_ph.has_sensor_ph));

    const pending = pendingPhSync.has(session.device_id) || !phMinSynced;

    // Dosing confirmation ONLY from Device Server status or AUTO_LIME log
    const statusDosingCount = Number.isFinite(Number(params.dosing_count)) ? Number(params.dosing_count) : 0;
    const statusLastDosedKg = Number.isFinite(Number(params.last_dosed_kg)) ? Number(params.last_dosed_kg) : 0;
    const statusLastDosedPh = Number.isFinite(Number(params.last_dosed_ph)) ? Number(params.last_dosed_ph) : null;
    const logInfo = session.last_auto_lime || null;

    const dosingCount = statusDosingCount > 0 ? statusDosingCount : (logInfo ? logInfo.count : 0);
    const lastDosedKg = statusLastDosedKg > 0 ? statusLastDosedKg : (logInfo && logInfo.wca_kg ? logInfo.wca_kg : 0);
    const lastDosedPh = statusLastDosedPh !== null ? statusLastDosedPh : (logInfo ? logInfo.ph : null);
    const lastDosedAt = logInfo ? logInfo.timestamp : null;

    const operationalError = session.last_sync_error || null;

    let operationalState = 'MONITORING';
    const effectivePhMin = pondPhMin !== null ? pondPhMin : devicePhMin;
    if (!deviceOn) {
      operationalState = 'OFF';
    } else if (!sensor.connected || !sensor.is_on || !isValidSensorPh(sensor.ph)) {
      operationalState = 'NO_SENSOR';
    } else if (operationalError && (!phMinSynced || !sensorPhSynced)) {
      operationalState = 'SYNC_ERROR';
    } else if (!phMinSynced || !sensorPhSynced) {
      operationalState = 'WAITING_SYNC';
    } else if (params.dosing_state === 'DOSING') {
      operationalState = 'DOSING';
    } else if (effectivePhMin !== null && sensor.ph < effectivePhMin) {
      const confirmedDosed =
        params.dosed_low_ph === true ||
        (params.dosed_low_ph === undefined && dosingCount > 0 && lastDosedKg > 0);
      if (confirmedDosed && lastDosedKg > 0) {
        operationalState = 'DOSED';
      } else if (params.has_synced_ph === undefined && params.dosed_low_ph === undefined) {
        operationalState = 'DEVICE_OUTDATED';
      } else {
        operationalState = 'WAITING_SYNC';
      }
    } else {
      operationalState = 'MONITORING';
    }

    return {
      pond_id: pond ? pond.id : null,
      pond_ph_min: pondPhMin,
      sensor_device_id: sensor.device ? sensor.device.id : null,
      sensor_connected: sensor.connected,
      sensor_on: sensor.is_on,
      sensor_ph: sensor.ph,
      ph_min_synced: phMinSynced,
      sensor_ph_synced: sensorPhSynced,
      pending_sync: pending,
      sync_error: operationalError,
      dosing_count: dosingCount,
      last_dosed_kg: lastDosedKg,
      last_dosed_ph: lastDosedPh,
      last_dosed_at: lastDosedAt,
      just_dosed: Boolean(session.just_dosed),
      operational_state: operationalState,
    };
  }

  async function syncPhBalancerSession(session, { force = false, overrideLimeKg = null } = {}) {
    if (
      !session ||
      session.device_type !== 'PH_BALANCER' ||
      session.state !== 'CONNECTED' ||
      !session.verified_identity ||
      !session.token ||
      !session.client ||
      !session.client.isOpen()
    ) {
      return { synced: false };
    }

    if (session.ph_sync_in_flight) {
      session.ph_sync_rerun = true;
      session.ph_sync_rerun_force = Boolean(session.ph_sync_rerun_force || force);
      return { synced: false, skipped: true, reason: 'in_flight' };
    }

    session.just_dosed = false;

    const assigned = session.device_id ? pondStore.findDevicePond(session.device_id) : null;
    const pond = assigned ? assigned.pond : null;
    const params = session.status && session.status.params ? session.status.params : {};

    const deviceLimeKg = Number.isFinite(Number(params.lime_kg)) ? Number(params.lime_kg) : null;
    const limeKg =
      overrideLimeKg !== null && Number.isFinite(Number(overrideLimeKg))
        ? Number(overrideLimeKg)
        : deviceLimeKg;

    const devicePhMin = Number.isFinite(Number(params.ph_min)) ? Number(params.ph_min) : null;
    const pondPhMin =
      pond && Number.isFinite(Number(pond.target_ph_min))
        ? Number(pond.target_ph_min)
        : null;
    const phMin = pondPhMin !== null ? pondPhMin : devicePhMin;

    if (!Number.isFinite(limeKg) || limeKg <= 0 || limeKg > 1000) {
      const errMsg = 'Chưa xác định được lượng vôi Wca hợp lệ (0 < Wca ≤ 1000 kg).';
      session.last_sync_error = errMsg;
      if (session.device_id) pendingPhSync.add(session.device_id);
      return { synced: false, error: errMsg, code: 'INVALID_LIME_KG' };
    }
    if (!Number.isFinite(phMin) || phMin <= 0 || phMin > 14) {
      const errMsg = 'Chưa xác định được ngưỡng pHmin hợp lệ từ mục tiêu ao (0 < pHmin ≤ 14).';
      session.last_sync_error = errMsg;
      if (session.device_id) pendingPhSync.add(session.device_id);
      return { synced: false, error: errMsg, code: 'INVALID_PH_MIN' };
    }

    const sensor = pond
      ? getPrimaryEnvSensorForPond(pond)
      : { connected: false, is_on: false, ph: null };
    const hasValidSensorPh = sensor.connected && sensor.is_on && isValidSensorPh(sensor.ph);
    const sensorPh = hasValidSensorPh ? sensor.ph : null;
    const deviceCurrentPh = Number.isFinite(Number(params.current_ph)) ? Number(params.current_ph) : null;
    const deviceHasSyncedPh = params.has_synced_ph === true;
    const shouldClearStalePh = !hasValidSensorPh && deviceHasSyncedPh;

    const prev = session.last_synced_ph;
    const isPending = pendingPhSync.has(session.device_id);
    const deviceOn = Boolean(session.status && session.status.is_on);
    const needsDosingTrigger =
      deviceOn &&
      hasValidSensorPh &&
      sensorPh < phMin &&
      params.dosed_low_ph === false;

    const deviceMatchesDesired =
      deviceLimeKg !== null &&
      Math.abs(deviceLimeKg - limeKg) < 0.005 &&
      devicePhMin !== null &&
      Math.abs(devicePhMin - phMin) < 0.005 &&
      (hasValidSensorPh
        ? deviceCurrentPh !== null &&
          Math.abs(deviceCurrentPh - sensorPh) < 0.005 &&
          (params.has_synced_ph === undefined ? Boolean(prev && prev.has_sensor_ph) : deviceHasSyncedPh)
        : !deviceHasSyncedPh);

    if (
      !force &&
      !isPending &&
      !needsDosingTrigger &&
      !session.last_sync_error &&
      deviceMatchesDesired &&
      prev &&
      Math.abs(prev.lime_kg - limeKg) < 0.0001 &&
      Math.abs(prev.ph_min - phMin) < 0.0001 &&
      prev.has_sensor_ph === hasValidSensorPh &&
      (!hasValidSensorPh || Math.abs(prev.current_ph - sensorPh) < 0.0001)
    ) {
      return { synced: false, skipped: true };
    }

    const cmd = hasValidSensorPh
      ? `SET_PH ${session.app_id} ${session.token} ${limeKg} ${phMin} ${sensorPh}`
      : shouldClearStalePh
      ? `SET_PH ${session.app_id} ${session.token} ${limeKg} ${phMin} 0`
      : `SET_PH ${session.app_id} ${session.token} ${limeKg} ${phMin}`;

    session.ph_sync_in_flight = true;
    try {
      const raw = await session.client.sendCommand(cmd);
      const parsed = parseControlResponse(raw);
      if (!parsed.ok) {
        const errMsg = parsed.error || raw;
        session.last_sync_error = errMsg;
        if (session.device_id) pendingPhSync.add(session.device_id);
        return { synced: false, error: errMsg, code: parsed.code, raw };
      }

      session.last_synced_ph = {
        lime_kg: limeKg,
        ph_min: phMin,
        current_ph: sensorPh,
        has_sensor_ph: hasValidSensorPh,
      };
      session.last_sync_error = null;
      pendingPhSync.delete(session.device_id);

      const prevCount =
        Number.isFinite(Number(params.dosing_count)) ? Number(params.dosing_count) : 0;

      const { status } = await refreshSessionStatus(session);
      const nextCount =
        status && status.params && Number.isFinite(Number(status.params.dosing_count))
          ? Number(status.params.dosing_count)
          : prevCount;
      session.just_dosed = nextCount > prevCount;
      if (status && status.is_on && hasValidSensorPh && sensorPh < phMin) {
        await inspectAutoLimeLogs(session);
      }
      return { synced: true, raw, status, just_dosed: session.just_dosed };
    } catch (err) {
      session.last_sync_error = err.message || 'Sync failed';
      if (session.device_id) pendingPhSync.add(session.device_id);
      throw err;
    } finally {
      session.ph_sync_in_flight = false;
      if (session.ph_sync_rerun) {
        const rerunForce = Boolean(session.ph_sync_rerun_force);
        session.ph_sync_rerun = false;
        session.ph_sync_rerun_force = false;
        // Bounded follow-up pass so concurrent events are never silently dropped
        syncPhBalancerSession(session, { force: rerunForce }).catch(() => {});
      }
    }
  }

  async function syncPondPhBalancers(pond, { force = false } = {}) {
    if (!pond || !Array.isArray(pond.devices)) return;
    const balancers = pond.devices.filter((d) => d.type === 'PH_BALANCER');
    for (const dev of balancers) {
      const s = findConnectedSessionForPondDevice(dev);
      if (s) {
        try {
          await syncPhBalancerSession(s, { force });
        } catch (err) {
          console.warn(`[bridge] Failed to sync PH_BALANCER ${dev.id}: ${err.message}`);
        }
      } else {
        pendingPhSync.add(dev.id);
      }
    }
  }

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
      ...(s.device_type === 'PH_BALANCER' ? { ph_sync: buildPhSyncInfo(s) } : {}),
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

        // Auto-sync PH_BALANCER on connect/reconnect, or propagate ENV_SENSOR pH to same-pond PH_BALANCERs
        if (session.device_type === 'PH_BALANCER') {
          try {
            await syncPhBalancerSession(session, { force: true });
          } catch (syncErr) {
            console.warn(`[bridge] Initial PH_BALANCER sync failed for ${session.device_id}: ${syncErr.message}`);
          }
        } else if (session.device_type === 'ENV_SENSOR' && session.device_id) {
          const assigned = pondStore.findDevicePond(session.device_id);
          if (assigned && assigned.pond) {
            await syncPondPhBalancers(assigned.pond, { force: false });
          }
        }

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
        if (status.type === 'ENV_SENSOR' && status.id) {
          const assigned = pondStore.findDevicePond(status.id);
          if (assigned && assigned.pond) {
            await syncPondPhBalancers(assigned.pond, { force: false });
          }
        } else if (status.type === 'PH_BALANCER') {
          await syncPhBalancerSession(session, { force: false });
          return sendJson(res, 200, {
            ok: true,
            raw,
            status: session.status || status,
            ph_sync: buildPhSyncInfo(session),
          });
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
        const prevDosingCount =
          session.device_type === 'PH_BALANCER' &&
          session.status &&
          session.status.params &&
          Number.isFinite(Number(session.status.params.dosing_count))
            ? Number(session.status.params.dosing_count)
            : 0;
        const raw = await session.client.sendCommand(
          `SET_POWER ${session.app_id} ${session.token} ${stateStr}`
        );
        const parsed = parseControlResponse(raw);
        if (!parsed.ok) {
          return sendJson(res, 400, { ok: false, error: parsed.error, code: parsed.code, raw });
        }
        const { status } = await refreshSessionStatus(session);
        if (session.device_type === 'PH_BALANCER') {
          if (stateStr === 'ON') {
            await syncPhBalancerSession(session, { force: true });
            const latestStatus = session.status || status;
            const nextDosingCount =
              latestStatus &&
              latestStatus.params &&
              Number.isFinite(Number(latestStatus.params.dosing_count))
                ? Number(latestStatus.params.dosing_count)
                : prevDosingCount;
            if (nextDosingCount > prevDosingCount) {
              session.just_dosed = true;
              await inspectAutoLimeLogs(session);
            }
          } else {
            session.just_dosed = false;
          }
          return sendJson(res, 200, {
            ok: true,
            power: stateStr,
            raw,
            status: session.status || status,
            ph_sync: buildPhSyncInfo(session),
          });
        }
        if (session.device_type === 'ENV_SENSOR' && session.device_id) {
          const assigned = pondStore.findDevicePond(session.device_id);
          if (assigned && assigned.pond) {
            await syncPondPhBalancers(assigned.pond, { force: false });
          }
        }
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
        if (!Number.isFinite(lime) || lime <= 0 || lime > 1000) {
          return sendJson(res, 400, { ok: false, error: 'lime_kg must be a number in (0, 1000]' });
        }

        const assigned = session.device_id ? pondStore.findDevicePond(session.device_id) : null;
        const pond = assigned ? assigned.pond : null;
        const currentParams = session.status && session.status.params ? session.status.params : {};

        // Resolve pHmin strictly from pond target_ph_min first, then explicit body, then device current pHmin
        const explicitPhMin =
          body.ph_min !== undefined && body.ph_min !== '' && body.ph_min !== null
            ? Number(body.ph_min)
            : null;
        const phMin =
          pond && Number.isFinite(Number(pond.target_ph_min))
            ? Number(pond.target_ph_min)
            : Number.isFinite(explicitPhMin)
            ? explicitPhMin
            : Number.isFinite(Number(currentParams.ph_min))
            ? Number(currentParams.ph_min)
            : null;

        if (!Number.isFinite(phMin) || phMin <= 0 || phMin > 14) {
          return sendJson(res, 400, { ok: false, error: 'ph_min could not be resolved from pond target or device status' });
        }

        // Resolve current_ph strictly from same-pond primary connected+ON ENV_SENSOR (never defaults)
        const sensor = pond
          ? getPrimaryEnvSensorForPond(pond)
          : { connected: false, is_on: false, ph: null };
        const hasValidSensorPh = sensor.connected && sensor.is_on && isValidSensorPh(sensor.ph);
        const explicitCurrent =
          body.current_ph !== undefined && body.current_ph !== '' && body.current_ph !== null
            ? Number(body.current_ph)
            : null;
        const currentPh = hasValidSensorPh
          ? sensor.ph
          : !pond && isValidSensorPh(explicitCurrent)
          ? explicitCurrent
          : null;
        const shouldClearStalePh =
          currentPh === null && currentParams.has_synced_ph === true;

        const cmd =
          currentPh !== null
            ? `SET_PH ${session.app_id} ${session.token} ${lime} ${phMin} ${currentPh}`
            : shouldClearStalePh
            ? `SET_PH ${session.app_id} ${session.token} ${lime} ${phMin} 0`
            : `SET_PH ${session.app_id} ${session.token} ${lime} ${phMin}`;
        const raw = await session.client.sendCommand(cmd);
        const parsed = parseControlResponse(raw);
        if (!parsed.ok) {
          session.last_sync_error = parsed.error || raw;
          if (session.device_id) pendingPhSync.add(session.device_id);
          return sendJson(res, 400, { ok: false, error: parsed.error, code: parsed.code, raw });
        }

        session.last_synced_ph = {
          lime_kg: lime,
          ph_min: phMin,
          current_ph: currentPh,
          has_sensor_ph: currentPh !== null,
        };
        session.last_sync_error = null;
        if (session.device_id) {
          pendingPhSync.delete(session.device_id);
        }

        const prevCount =
          Number.isFinite(Number(currentParams.dosing_count)) ? Number(currentParams.dosing_count) : 0;
        const { status } = await refreshSessionStatus(session);
        const nextCount =
          status && status.params && Number.isFinite(Number(status.params.dosing_count))
            ? Number(status.params.dosing_count)
            : prevCount;
        session.just_dosed = nextCount > prevCount;
        if (status && status.is_on && currentPh !== null && currentPh < phMin) {
          await inspectAutoLimeLogs(session);
        }
        return sendJson(res, 200, {
          ok: true,
          lime_kg: lime,
          ph_min: phMin,
          current_ph: currentPh,
          raw,
          status: session.status || status,
          ph_sync: buildPhSyncInfo(session),
        });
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
      if (nextDev && nextDev.type === 'PH_BALANCER') {
        const connectedPh = findConnectedSessionForPondDevice(nextDev);
        if (connectedPh) {
          try {
            await syncPhBalancerSession(connectedPh, { force: true });
          } catch (_) {
            pendingPhSync.add(nextDev.id);
          }
        } else {
          pendingPhSync.add(nextDev.id);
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
        await syncPondPhBalancers(pond, { force: true });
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
  const { server, appId, pondStore } = createBridgeApp();
  server.listen(DEFAULT_PORT, () => {
    console.log(`AquaCare Frontend & Bridge running at http://localhost:${DEFAULT_PORT}`);
    console.log(`Application ID: ${appId}`);
    console.log(`Serving static UI from: ${PUBLIC_DIR}`);
    if (pondStore.cDbPath) {
      console.log(`Synced C Pond DB: ${pondStore.cDbPath}`);
    }
  });
}

module.exports = { createBridgeApp };
