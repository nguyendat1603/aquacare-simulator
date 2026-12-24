'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { createBridgeApp } = require('../server/server');
const { encodeFrame } = require('../server/protocol');

function createMockDevice(opts) {
  const state = {
    type: opts.type,
    id: opts.id,
    name: opts.name || opts.id,
    password: opts.password || 'aquacare123',
    is_on: Boolean(opts.is_on),
    discovery_port: 9100,
    salinity: opts.salinity ?? 15.5,
    oxygen: opts.oxygen ?? 6.8,
    ph: opts.ph ?? 7.5,
    flow_v: opts.flow_v ?? 10.0,
    duration_t: opts.duration_t ?? 2.0,
    speed_c: opts.speed_c ?? 1200,
    aerator_schedules: opts.aerator_schedules || '06:00-08:00',
    lime_wca: opts.lime_wca ?? 2.5,
    ph_min: opts.ph_min ?? 7.5,
    current_ph: opts.current_ph ?? 7.5,
    has_synced_ph: Boolean(opts.has_synced_ph),
    dosed_low_ph: Boolean(opts.dosed_low_ph),
    dosing_count: opts.dosing_count ?? 0,
    last_dosed_kg: opts.last_dosed_kg ?? 0,
    last_dosed_ph: opts.last_dosed_ph ?? 0,
    legacy_ph_status: Boolean(opts.legacy_ph_status),
    feed_wf: opts.feed_wf ?? 3.0,
    feed_schedules: opts.feed_schedules || '07:00@3',
    manual_count: opts.manual_count ?? 0,
    last_manual_wf: opts.last_manual_wf ?? 0,
    bad_info: Boolean(opts.bad_info),
    force_status_id: null,
    logs: [],
  };

  let port = 0;

  function maybeAutoLime() {
    if (state.type !== 'PH_BALANCER' || state.legacy_ph_status) return;
    if (!state.is_on) {
      state.dosed_low_ph = false;
      return;
    }
    if (state.has_synced_ph && state.current_ph > 0 && state.current_ph <= 14) {
      if (state.current_ph < state.ph_min) {
        if (!state.dosed_low_ph) {
          state.dosed_low_ph = true;
          state.dosing_count += 1;
          state.last_dosed_kg = state.lime_wca;
          state.last_dosed_ph = state.current_ph;
          state.logs.push(
            `[2026-12-24 22:00:00] [${state.id}] [AUTO_LIME] ${state.id} | AUTO_LIME | pH=${state.current_ph.toFixed(2)} | pHmin=${state.ph_min.toFixed(2)} | Wca=${state.lime_wca.toFixed(2)}kg | SUCCESS`
          );
        }
      } else {
        state.dosed_low_ph = false;
      }
    }
  }

  function formatStatus() {
    const id = state.force_status_id || state.id;
    const prefix = `OK|STATUS|${state.type}|${id}|${state.is_on ? 'ON' : 'OFF'}|${port}|${state.discovery_port}|${state.name}|`;
    if (state.type === 'ENV_SENSOR') {
      return `${prefix}salinity=${state.salinity}|oxygen=${state.oxygen}|ph=${state.ph}`;
    }
    if (state.type === 'WATER_PUMP') {
      return `${prefix}flow_v=${state.flow_v}|duration_t=${state.duration_t}`;
    }
    if (state.type === 'AERATOR') {
      return `${prefix}speed_c=${state.speed_c}|schedules=${state.aerator_schedules}`;
    }
    if (state.type === 'PH_BALANCER') {
      const base = `${prefix}lime_wca=${state.lime_wca}|ph_min=${state.ph_min}|current_ph=${state.current_ph}`;
      if (state.legacy_ph_status) return base;
      return `${base}|has_synced_ph=${state.has_synced_ph ? 1 : 0}|dosed_low_ph=${state.dosed_low_ph ? 1 : 0}|dosing_count=${state.dosing_count}|last_dosed_kg=${state.last_dosed_kg}|last_dosed_ph=${state.last_dosed_ph}`;
    }
    if (state.type === 'AUTO_FEEDER') {
      return `${prefix}feed_wf=${state.feed_wf}|schedules=${state.feed_schedules}|manual_count=${state.manual_count}|last_manual_wf=${state.last_manual_wf}`;
    }
    return 'ERR|UNSUPPORTED_COMMAND';
  }

  const server = net.createServer((socket) => {
    let rx = Buffer.alloc(0);
    let authedToken = null;
    let authedApp = null;

    socket.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      while (rx.length >= 4) {
        const len = rx.readUInt32BE(0);
        if (rx.length < 4 + len) return;
        const msg = rx.subarray(4, 4 + len).toString('utf8');
        rx = rx.subarray(4 + len);

        const tokens = msg.split(' ');
        const cmd = tokens[0];

        if (cmd === 'INFO') {
          if (state.bad_info) {
            socket.write(encodeFrame('GARBAGE_INFO'));
          } else {
            const info = [
              `Device: ${state.type} (${state.type})`,
              `  ID             : ${state.id}`,
              `  Name           : ${state.name}`,
              `  State          : ${state.is_on ? 'ON' : 'OFF'}`,
              `  TCP Port       : ${port}`,
              `  Discovery Port : ${state.discovery_port}`,
            ].join('\n');
            socket.write(encodeFrame(info));
          }
          continue;
        }

        if (cmd === 'AUTH') {
          if (tokens.length === 3 && tokens[2] === state.password) {
            authedApp = tokens[1];
            authedToken = crypto.randomBytes(32).toString('hex');
            socket.write(encodeFrame(`AUTH_OK ${authedToken}`));
          } else {
            socket.write(encodeFrame('AUTH_FAIL'));
          }
          continue;
        }

        if (!authedToken || tokens[1] !== authedApp || tokens[2] !== authedToken) {
          socket.write(encodeFrame('ERR|UNAUTHENTICATED'));
          continue;
        }

        if (cmd === 'GET_STATUS') {
          socket.write(encodeFrame(formatStatus()));
        } else if (cmd === 'GET_LOGS') {
          const count = Number(tokens[3] || 10);
          const slice = state.logs.slice(-count);
          socket.write(encodeFrame(`OK|LOGS|${slice.length}|${state.logs.length}\n${slice.join('\n')}`));
        } else if (cmd === 'SET_POWER') {
          state.is_on = tokens[3] === 'ON';
          maybeAutoLime();
          socket.write(encodeFrame(`OK|POWER|${state.is_on ? 'ON' : 'OFF'}`));
        } else if (cmd === 'CHANGE_PASS') {
          if (tokens[3] !== state.password) {
            socket.write(encodeFrame('ERR|WRONG_PASSWORD'));
          } else {
            state.password = tokens[4];
            socket.write(encodeFrame('OK|PASSWORD_CHANGED'));
          }
        } else if (cmd === 'SET_PUMP') {
          if (state.type !== 'WATER_PUMP') {
            socket.write(encodeFrame('ERR|WRONG_DEVICE_TYPE'));
          } else {
            state.flow_v = Number(tokens[3]);
            state.duration_t = Number(tokens[4]);
            socket.write(encodeFrame(`OK|PUMP|${state.flow_v.toFixed(2)}|${state.duration_t.toFixed(2)}`));
          }
        } else if (cmd === 'SET_AERATOR') {
          if (state.type !== 'AERATOR') {
            socket.write(encodeFrame('ERR|WRONG_DEVICE_TYPE'));
          } else {
            state.speed_c = Number(tokens[3]);
            state.aerator_schedules = tokens[4];
            socket.write(encodeFrame(`OK|AERATOR|${state.speed_c.toFixed(2)}|${state.aerator_schedules}`));
          }
        } else if (cmd === 'SET_PH') {
          if (state.type !== 'PH_BALANCER') {
            socket.write(encodeFrame('ERR|WRONG_DEVICE_TYPE'));
          } else {
            state.lime_wca = Number(tokens[3]);
            state.ph_min = Number(tokens[4]);
            if (tokens.length >= 6) {
              const cph = Number(tokens[5]);
              state.current_ph = cph;
              state.has_synced_ph = cph > 0 && cph <= 14;
            }
            maybeAutoLime();
            socket.write(encodeFrame(`OK|PH_BALANCER|${state.lime_wca.toFixed(2)}|${state.ph_min.toFixed(2)}`));
          }
        } else if (cmd === 'SET_FEED') {
          if (state.type !== 'AUTO_FEEDER') {
            socket.write(encodeFrame('ERR|WRONG_DEVICE_TYPE'));
          } else {
            state.feed_wf = Number(tokens[4]);
            state.feed_schedules = `${tokens[3]}@${tokens[4]}`;
            socket.write(encodeFrame(`OK|FEED|${tokens[3]}|${state.feed_wf.toFixed(2)}`));
          }
        } else if (cmd === 'FEED_NOW') {
          if (state.type !== 'AUTO_FEEDER') {
            socket.write(encodeFrame('ERR|WRONG_DEVICE_TYPE'));
          } else {
            state.manual_count += 1;
            state.last_manual_wf = Number(tokens[3]);
            socket.write(encodeFrame(`OK|FEED_NOW|${state.last_manual_wf.toFixed(2)}`));
          }
        } else {
          socket.write(encodeFrame('ERR|UNSUPPORTED_COMMAND'));
        }
      }
    });
  });

  return {
    state,
    start: () =>
      new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          port = server.address().port;
          resolve(port);
        });
      }),
    getPort: () => port,
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}

function httpRequest(port, method, urlPath, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (_) {
            // non-JSON
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('Bridge HTTP API end-to-end: health, ponds, all 5 devices, identity guards, PH_BALANCER sync, and static files', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aquacare-server-test-'));
  const pondPath = path.join(tmpDir, 'ponds.json');
  const { server: httpServer, sessions } = createBridgeApp({ pondStorePath: pondPath });

  const envDev = createMockDevice({ type: 'ENV_SENSOR', id: 'SEN-T1', is_on: true, ph: 7.5 });
  const pumpDev = createMockDevice({ type: 'WATER_PUMP', id: 'PMP-T1', is_on: false });
  const aerDev = createMockDevice({ type: 'AERATOR', id: 'AER-T1', is_on: false });
  const phDev = createMockDevice({ type: 'PH_BALANCER', id: 'PHB-T1', is_on: false, lime_wca: 2.5, ph_min: 7.0 });
  const feedDev = createMockDevice({ type: 'AUTO_FEEDER', id: 'FDR-T1', is_on: true });
  const badInfoDev = createMockDevice({ type: 'ENV_SENSOR', id: 'BAD-1', bad_info: true });
  const legacyPhDev = createMockDevice({ type: 'PH_BALANCER', id: 'PHB-OLD', is_on: true, lime_wca: 2.0, ph_min: 8.0, legacy_ph_status: true });

  await Promise.all([
    new Promise((r) => httpServer.listen(0, '127.0.0.1', r)),
    envDev.start(),
    pumpDev.start(),
    aerDev.start(),
    phDev.start(),
    feedDev.start(),
    badInfoDev.start(),
    legacyPhDev.start(),
  ]);
  const apiPort = httpServer.address().port;

  try {
    // 1. OPTIONS CORS + Health + 404 API + Invalid JSON
    const opt = await httpRequest(apiPort, 'OPTIONS', '/api/health');
    assert.equal(opt.status, 204);

    const health = await httpRequest(apiPort, 'GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.match(health.json.app_id, /^[0-9a-f]{32}$/);

    const notFound = await httpRequest(apiPort, 'GET', '/api/nonexistent');
    assert.equal(notFound.status, 404);

    const badJson = await httpRequest(apiPort, 'POST', '/api/ponds', '{invalid');
    assert.equal(badJson.status, 400);

    // 2. Static file serving (index.html, app.js, path traversal)
    const rootRes = await httpRequest(apiPort, 'GET', '/');
    assert.equal(rootRes.status, 200);
    assert.match(rootRes.headers['content-type'], /text\/html/);

    const appJsRes = await httpRequest(apiPort, 'GET', '/app.js');
    assert.equal(appJsRes.status, 200);
    assert.match(appJsRes.headers['content-type'], /application\/javascript/);

    const badUrl = await httpRequest(apiPort, 'GET', '/%E0%A4%A');
    assert.equal(badUrl.status, 400);

    // 3. Discovery endpoint (with short timeout)
    const disc = await httpRequest(apiPort, 'POST', '/api/discover', {
      discovery_port: 19999,
      timeout_ms: 200,
      target_ip: '127.0.0.1',
    });
    assert.equal(disc.status, 200);
    assert.equal(disc.json.ok, true);
    assert.ok(Array.isArray(disc.json.devices));

    // 4. Ponds CRUD + Device assignment
    const createPond = await httpRequest(apiPort, 'POST', '/api/ponds', {
      id: 'POND-1',
      name: 'Ao 1',
      species: 'Tom',
      location: 'Khu A',
      area_m2: 500,
      depth_m: 1.8,
      target_ph_min: 8.0,
      target_ph_max: 9.0,
    });
    assert.equal(createPond.status, 201);

    const listPonds = await httpRequest(apiPort, 'GET', '/api/ponds');
    assert.equal(listPonds.json.ponds.length, 1);

    const getPond = await httpRequest(apiPort, 'GET', '/api/ponds/POND-1');
    assert.equal(getPond.status, 200);
    assert.equal((await httpRequest(apiPort, 'GET', '/api/ponds/NOPE')).status, 404);

    // Assign all 5 devices to POND-1
    for (const d of [
      { id: 'SEN-T1', type: 'ENV_SENSOR', ip_address: '127.0.0.1', tcp_port: envDev.getPort() },
      { id: 'PMP-T1', type: 'WATER_PUMP', ip_address: '127.0.0.1', tcp_port: pumpDev.getPort() },
      { id: 'AER-T1', type: 'AERATOR', ip_address: '127.0.0.1', tcp_port: aerDev.getPort() },
      { id: 'PHB-T1', type: 'PH_BALANCER', ip_address: '127.0.0.1', tcp_port: phDev.getPort() },
      { id: 'FDR-T1', type: 'AUTO_FEEDER', ip_address: '127.0.0.1', tcp_port: feedDev.getPort() },
    ]) {
      const r = await httpRequest(apiPort, 'POST', '/api/ponds/POND-1/devices', d);
      assert.equal(r.status, 200);
    }

    // 5. Connect validation, wrong password (401), invalid INFO (502), identity mismatch (409)
    assert.equal((await httpRequest(apiPort, 'POST', '/api/connect', { host: '', port: 0, password: 'x' })).status, 400);
    assert.equal((await httpRequest(apiPort, 'POST', '/api/connect', { host: '127.0.0.1', port: envDev.getPort(), password: '' })).status, 400);
    assert.equal((await httpRequest(apiPort, 'POST', '/api/connect', { host: '127.0.0.1', port: envDev.getPort(), password: 'bad pass' })).status, 400);

    const wrongPass = await httpRequest(apiPort, 'POST', '/api/connect', {
      host: '127.0.0.1',
      port: envDev.getPort(),
      password: 'wrong',
      expected_device_id: 'SEN-T1',
      expected_device_type: 'ENV_SENSOR',
      expected_tcp_port: envDev.getPort(),
    });
    assert.equal(wrongPass.status, 401);
    assert.equal(wrongPass.json.code, 'AUTH_FAIL');

    const badInfoRes = await httpRequest(apiPort, 'POST', '/api/connect', {
      host: '127.0.0.1',
      port: badInfoDev.getPort(),
      password: 'aquacare123',
    });
    assert.equal(badInfoRes.status, 502);
    assert.equal(badInfoRes.json.code, 'INVALID_INFO_RESPONSE');

    // Identity mismatch: expecting AUTO_FEEDER FDR-T1 on WATER_PUMP port -> 409
    const mismatch = await httpRequest(apiPort, 'POST', '/api/connect', {
      host: '127.0.0.1',
      port: pumpDev.getPort(),
      password: 'aquacare123',
      expected_device_id: 'FDR-T1',
      expected_device_type: 'AUTO_FEEDER',
      expected_tcp_port: pumpDev.getPort(),
    });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.json.code, 'DEVICE_IDENTITY_MISMATCH');

    // 6. Connect ENV_SENSOR + PH_BALANCER + WATER_PUMP + AERATOR + AUTO_FEEDER
    for (const [dev, expectedType] of [
      [envDev, 'ENV_SENSOR'],
      [phDev, 'PH_BALANCER'],
      [pumpDev, 'WATER_PUMP'],
      [aerDev, 'AERATOR'],
      [feedDev, 'AUTO_FEEDER'],
    ]) {
      const res = await httpRequest(apiPort, 'POST', '/api/connect', {
        host: '127.0.0.1',
        port: dev.getPort(),
        password: 'aquacare123',
        expected_device_id: dev.state.id,
        expected_device_type: expectedType,
        expected_tcp_port: dev.getPort(),
      });
      assert.equal(res.status, 200, `connect failed for ${dev.state.id}: ${res.text}`);
      assert.equal(res.json.session.authenticated, true);
    }

    // 7. PH_BALANCER auto-lime sync: PHB-T1 is OFF -> operational_state OFF
    const phKey = `127.0.0.1:${phDev.getPort()}`;
    const phStatusOff = await httpRequest(apiPort, 'GET', `/api/devices/${encodeURIComponent(phKey)}/status`);
    assert.equal(phStatusOff.status, 200);
    assert.equal(phStatusOff.json.ph_sync.operational_state, 'OFF');
    assert.equal(phStatusOff.json.ph_sync.pond_ph_min, 8.0);
    assert.equal(phStatusOff.json.ph_sync.sensor_ph, 7.5);

    // Turn PH_BALANCER ON -> triggers auto-lime on device_server (7.5 < 8.0), just_dosed=true, DOSED
    const phPowerOn = await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(phKey)}/power`, {
      power: true,
    });
    assert.equal(phPowerOn.status, 200);
    assert.equal(phPowerOn.json.ph_sync.operational_state, 'DOSED');
    assert.equal(phPowerOn.json.ph_sync.dosing_count, 1);
    assert.equal(phPowerOn.json.ph_sync.last_dosed_kg, 2.5);
    assert.equal(phPowerOn.json.ph_sync.just_dosed, true);

    // Wca-only update via POST /ph preserves pHmin=8.0 & sensor_ph=7.5 (anti-spam: no second dose)
    const phUpdateWca = await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(phKey)}/ph`, {
      lime_kg: 3.5,
    });
    assert.equal(phUpdateWca.status, 200);
    assert.equal(phUpdateWca.json.ph_min, 8.0);
    assert.equal(phUpdateWca.json.current_ph, 7.5);
    assert.equal(phUpdateWca.json.ph_sync.dosing_count, 1);
    assert.equal(phUpdateWca.json.ph_sync.just_dosed, false);

    // Invalid lime_kg -> 400
    assert.equal((await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(phKey)}/ph`, { lime_kg: 0 })).status, 400);

    // GET_LOGS retrieves AUTO_LIME log
    const phLogs = await httpRequest(apiPort, 'GET', `/api/devices/${encodeURIComponent(phKey)}/logs?count=5`);
    assert.equal(phLogs.status, 200);
    assert.ok(phLogs.json.entries.some((e) => e.includes('[AUTO_LIME]')));

    // Update pond target_ph_min to 7.0 (below sensor pH 7.5) -> operational_state MONITORING
    const updatePond = await httpRequest(apiPort, 'PUT', '/api/ponds/POND-1', { target_ph_min: 7.0 });
    assert.equal(updatePond.status, 200);
    const phStatusMon = await httpRequest(apiPort, 'GET', `/api/devices/${encodeURIComponent(phKey)}/status`);
    assert.equal(phStatusMon.json.ph_sync.operational_state, 'MONITORING');

    // Turn ENV_SENSOR OFF -> PH_BALANCER operational_state NO_SENSOR
    const envKey = `127.0.0.1:${envDev.getPort()}`;
    await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(envKey)}/power`, { power: 'OFF' });
    const phStatusNoSensor = await httpRequest(apiPort, 'GET', `/api/devices/${encodeURIComponent(phKey)}/status`);
    assert.equal(phStatusNoSensor.json.ph_sync.operational_state, 'NO_SENSOR');

    // 8. Control endpoints for WATER_PUMP, AERATOR, AUTO_FEEDER, INFO, PASSWORD
    const pumpKey = `127.0.0.1:${pumpDev.getPort()}`;
    assert.equal((await httpRequest(apiPort, 'GET', `/api/devices/${encodeURIComponent(pumpKey)}/info`)).status, 200);
    const pumpSet = await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(pumpKey)}/pump`, {
      flow_rate_m3_per_h: 15,
      duration_hours: 3,
    });
    assert.equal(pumpSet.status, 200);
    assert.equal((await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(pumpKey)}/pump`, {})).status, 400);

    const aerKey = `127.0.0.1:${aerDev.getPort()}`;
    const aerSet = await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(aerKey)}/aerator`, {
      speed_rpm: 1500,
      schedules: [{ start: '06:00', end: '09:00' }],
    });
    assert.equal(aerSet.status, 200);
    assert.equal((await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(aerKey)}/aerator`, {})).status, 400);

    const feedKey = `127.0.0.1:${feedDev.getPort()}`;
    const feedSet = await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(feedKey)}/feed`, {
      time: '08:30',
      feed_kg: 4.5,
    });
    assert.equal(feedSet.status, 200);
    const feedNow = await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(feedKey)}/feed-now`, {
      feed_kg: 1.5,
    });
    assert.equal(feedNow.status, 200);
    assert.equal((await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(feedKey)}/feed-now`, {})).status, 400);

    // Change password success & wrong old password
    assert.equal(
      (await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(pumpKey)}/password`, {
        old_password: 'wrong',
        new_password: 'newpass123',
      })).status,
      400
    );
    assert.equal(
      (await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(pumpKey)}/password`, {
        old_password: 'aquacare123',
        new_password: 'newpass123',
      })).status,
      200
    );

    // 9. GET /api/sessions & GET_STATUS identity mismatch invalidation
    const sessRes = await httpRequest(apiPort, 'GET', '/api/sessions');
    assert.equal(sessRes.status, 200);
    assert.equal(sessRes.json.sessions.length, 5);

    pumpDev.state.force_status_id = 'SPOOFED-ID';
    const spoofRes = await httpRequest(apiPort, 'GET', `/api/devices/${encodeURIComponent(pumpKey)}/status`);
    assert.equal(spoofRes.status, 409);
    assert.equal(spoofRes.json.code, 'DEVICE_IDENTITY_MISMATCH');
    pumpDev.state.force_status_id = null;

    // 10. Remove device from pond invalidates session, disconnect, delete pond
    const rmDev = await httpRequest(apiPort, 'DELETE', '/api/ponds/POND-1/devices/AER-T1');
    assert.equal(rmDev.status, 200);
    assert.equal(sessions.has(aerKey), false);

    const discRes = await httpRequest(apiPort, 'POST', '/api/disconnect', { key: feedKey });
    assert.equal(discRes.status, 200);
    assert.equal((await httpRequest(apiPort, 'POST', '/api/disconnect', {})).status, 400);

    // Unauthenticated device call -> 401
    assert.equal((await httpRequest(apiPort, 'GET', `/api/devices/${encodeURIComponent(feedKey)}/status`)).status, 401);

    // Delete pond
    const delPond = await httpRequest(apiPort, 'DELETE', '/api/ponds/POND-1');
    assert.equal(delPond.status, 200);

    // 11. Edge cases: DEVICE_OUTDATED (legacy PH_BALANCER), unauthenticated INFO via host:port,
    // wrong-type control errors, resolveSession by device_id, and connect to closed port (502)
    await httpRequest(apiPort, 'POST', '/api/ponds', {
      id: 'POND-OLD',
      name: 'Ao Old',
      species: 'Tom',
      location: 'Khu B',
      area_m2: 200,
      depth_m: 1.5,
      target_ph_min: 8.0,
      target_ph_max: 9.0,
    });
    await httpRequest(apiPort, 'POST', '/api/ponds/POND-OLD/devices', {
      id: 'SEN-T1',
      type: 'ENV_SENSOR',
      ip_address: '127.0.0.1',
      tcp_port: envDev.getPort(),
    });
    await httpRequest(apiPort, 'POST', '/api/ponds/POND-OLD/devices', {
      id: 'PHB-OLD',
      type: 'PH_BALANCER',
      ip_address: '127.0.0.1',
      tcp_port: legacyPhDev.getPort(),
    });

    // Reconnect ENV_SENSOR and turn it ON
    const envReconn = await httpRequest(apiPort, 'POST', '/api/connect', {
      host: '127.0.0.1',
      port: envDev.getPort(),
      password: 'aquacare123',
      expected_device_id: 'SEN-T1',
      expected_device_type: 'ENV_SENSOR',
      expected_tcp_port: envDev.getPort(),
    });
    assert.equal(envReconn.status, 200);
    await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(envKey)}/power`, { power: 'ON' });

    // Connect legacy PH_BALANCER -> operational_state === 'DEVICE_OUTDATED'
    const oldConn = await httpRequest(apiPort, 'POST', '/api/connect', {
      host: '127.0.0.1',
      port: legacyPhDev.getPort(),
      password: 'aquacare123',
      expected_device_id: 'PHB-OLD',
      expected_device_type: 'PH_BALANCER',
      expected_tcp_port: legacyPhDev.getPort(),
    });
    assert.equal(oldConn.status, 200);
    const oldKey = `127.0.0.1:${legacyPhDev.getPort()}`;
    const oldStatus = await httpRequest(apiPort, 'GET', `/api/devices/${encodeURIComponent(oldKey)}/status`);
    assert.equal(oldStatus.status, 200);
    assert.equal(oldStatus.json.ph_sync.operational_state, 'DEVICE_OUTDATED');

    // Device lookup by device_id (resolveSession fallback)
    const byIdStatus = await httpRequest(apiPort, 'GET', '/api/devices/PHB-OLD/status');
    assert.equal(byIdStatus.status, 200);

    // Wrong device type control errors (send pump/aerator/feed/feed-now to PH_BALANCER)
    assert.equal(
      (await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(oldKey)}/pump`, {
        flow_rate_m3_per_h: 5,
        duration_hours: 1,
      })).status,
      400
    );
    assert.equal(
      (await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(oldKey)}/aerator`, {
        speed_rpm: 500,
        schedules: '06:00-07:00',
      })).status,
      400
    );
    assert.equal(
      (await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(oldKey)}/feed`, {
        time: '07:00',
        feed_kg: 1,
      })).status,
      400
    );
    assert.equal(
      (await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(oldKey)}/feed-now`, {
        feed_kg: 1,
      })).status,
      400
    );

    // Invalid power / password / feed inputs -> 400
    assert.equal((await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(oldKey)}/power`, { power: 'MAYBE' })).status, 400);
    assert.equal((await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(oldKey)}/password`, { old_password: '' })).status, 400);
    assert.equal((await httpRequest(apiPort, 'POST', `/api/devices/${encodeURIComponent(oldKey)}/feed`, {})).status, 400);

    // Unconnected INFO via host:port succeeds, unknown session INFO -> 404
    const directInfo = await httpRequest(apiPort, 'GET', `/api/devices/${encodeURIComponent(feedKey)}/info`);
    assert.equal(directInfo.status, 200);
    assert.match(directInfo.json.raw, /AUTO_FEEDER/);
    assert.equal((await httpRequest(apiPort, 'GET', '/api/devices/NO-SUCH-ID/info')).status, 404);

    // Connect to unreachable port -> 502
    const connFail = await httpRequest(apiPort, 'POST', '/api/connect', {
      host: '127.0.0.1',
      port: 1,
      password: 'aquacare123',
    });
    assert.equal(connFail.status, 502);

    // Control with mismatched expected_device_id -> 409 DEVICE_IDENTITY_MISMATCH + invalidates session
    const ctrlMismatch = await httpRequest(
      apiPort,
      'GET',
      `/api/devices/${encodeURIComponent(oldKey)}/status?expected_device_id=WRONG-ID`
    );
    assert.equal(ctrlMismatch.status, 409);
    assert.equal(ctrlMismatch.json.code, 'DEVICE_IDENTITY_MISMATCH');

    // Re-assign device with changed port invalidates old session
    await httpRequest(apiPort, 'POST', '/api/ponds/POND-OLD/devices', {
      id: 'SEN-T1',
      type: 'ENV_SENSOR',
      ip_address: '127.0.0.1',
      tcp_port: envDev.getPort() + 1,
    });
    assert.equal(sessions.has(envKey), false);

    // Trigger direct INFO failure (unreachable port -> 502)
    assert.equal((await httpRequest(apiPort, 'GET', '/api/devices/127.0.0.1:1/info')).status, 502);

    // Invalid pond ID encoding on device assign -> 400
    assert.equal((await httpRequest(apiPort, 'POST', '/api/ponds/%E0%A4%A/devices', { id: 'X' })).status, 400);

    // Path traversal static request -> falls back safely (never 500)
    const trav = await httpRequest(apiPort, 'GET', '/../../package.json');
    assert.notEqual(trav.status, 500);
  } finally {
    for (const s of sessions.values()) {
      if (s.client) s.client.close();
    }
    await Promise.all([
      new Promise((r) => httpServer.close(r)),
      envDev.stop(),
      pumpDev.stop(),
      aerDev.stop(),
      phDev.stop(),
      feedDev.stop(),
      badInfoDev.stop(),
      legacyPhDev.stop(),
    ]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
