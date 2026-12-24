'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');

const { createBridgeApp } = require('../server/server');
const { encodeFrame } = require('../server/protocol');

const DEFAULT_PASSWORD = 'loadtest_pass_123';
const SLA_MAX_P99_MS = 1000;

/**
 * Lightweight 4-byte-framed mock AquaCare TCP device server supporting all 5 device types.
 */
class MockAquaCareDevice {
  constructor({ id, type, name, password = DEFAULT_PASSWORD, isOn = true, params = {} }) {
    this.id = id;
    this.type = type;
    this.name = name;
    this.password = password;
    this.isOn = isOn;
    this.port = 0;
    this.discoveryPort = 9100;
    this.server = null;
    this.sockets = new Set();
    this.logs = [`[2026-01-01 00:00:00] [SYSTEM] Device ${id} (${type}) started`];

    if (type === 'ENV_SENSOR') {
      this.params = { salinity: 15.2, oxygen: 6.4, ph: 7.1, ...params };
    } else if (type === 'WATER_PUMP') {
      this.params = { flow_v: 25.0, duration_t: 2.0, ...params };
    } else if (type === 'AERATOR') {
      this.params = { speed_c: 120, schedules: '06:00-09:00,18:00-21:00', ...params };
    } else if (type === 'PH_BALANCER') {
      this.params = {
        lime_wca: 4.5,
        ph_min: 7.5,
        current_ph: 7.5,
        has_synced_ph: false,
        dosed_low_ph: false,
        dosing_count: 0,
        last_dosed_kg: 0,
        last_dosed_ph: 0,
        dosing_state: 'IDLE',
        ...params,
      };
    } else if (type === 'AUTO_FEEDER') {
      this.params = {
        feed_wf: 3.0,
        schedules: '07:00@2.50,17:00@3.00',
        manual_count: 0,
        last_manual_wf: 0,
        ...params,
      };
    } else {
      this.params = { ...params };
    }
  }

  _appendLog(tag, text) {
    this.logs.push(`[2026-01-01 12:00:00] [${tag}] ${text}`);
    if (this.logs.length > 64) {
      this.logs.shift();
    }
  }

  _evaluateAutoLime() {
    if (this.type !== 'PH_BALANCER') return;
    if (!this.isOn || !this.params.has_synced_ph) {
      this.params.dosing_state = 'IDLE';
      return;
    }
    if (this.params.current_ph < this.params.ph_min) {
      if (!this.params.dosed_low_ph) {
        this.params.dosed_low_ph = true;
        this.params.dosing_count += 1;
        this.params.last_dosed_kg = this.params.lime_wca;
        this.params.last_dosed_ph = this.params.current_ph;
        this.params.dosing_state = 'DOSED';
        this._appendLog(
          'AUTO_LIME',
          `pH=${this.params.current_ph.toFixed(2)} pHmin=${this.params.ph_min.toFixed(2)} Wca=${this.params.lime_wca.toFixed(2)} SUCCESS`
        );
      }
    } else {
      this.params.dosed_low_ph = false;
      this.params.dosing_state = 'IDLE';
    }
  }

  _formatInfo() {
    return [
      `Device: ${this.type} (${this.type})`,
      `  ID             : ${this.id}`,
      `  Name           : ${this.name}`,
      `  State          : ${this.isOn ? 'ON' : 'OFF'}`,
      `  TCP Port       : ${this.port}`,
      `  Discovery Port : ${this.discoveryPort}`,
    ].join('\n');
  }

  _formatStatus() {
    const base = `OK|STATUS|${this.type}|${this.id}|${this.isOn ? 'ON' : 'OFF'}|${this.port}|${this.discoveryPort}|${this.name}`;
    if (this.type === 'ENV_SENSOR') {
      return `${base}|salinity=${this.params.salinity.toFixed(2)}|oxygen=${this.params.oxygen.toFixed(2)}|ph=${this.params.ph.toFixed(2)}`;
    }
    if (this.type === 'WATER_PUMP') {
      return `${base}|flow_v=${this.params.flow_v.toFixed(2)}|duration_t=${this.params.duration_t.toFixed(2)}`;
    }
    if (this.type === 'AERATOR') {
      return `${base}|speed_c=${this.params.speed_c.toFixed(2)}|schedules=${this.params.schedules}`;
    }
    if (this.type === 'PH_BALANCER') {
      return (
        `${base}|lime_wca=${this.params.lime_wca.toFixed(2)}` +
        `|ph_min=${this.params.ph_min.toFixed(2)}` +
        `|current_ph=${this.params.current_ph.toFixed(2)}` +
        `|has_synced_ph=${this.params.has_synced_ph ? '1' : '0'}` +
        `|dosed_low_ph=${this.params.dosed_low_ph ? '1' : '0'}` +
        `|dosing_count=${this.params.dosing_count}` +
        `|last_dosed_kg=${this.params.last_dosed_kg.toFixed(2)}` +
        `|last_dosed_ph=${this.params.last_dosed_ph.toFixed(2)}` +
        `|dosing_state=${this.params.dosing_state}`
      );
    }
    if (this.type === 'AUTO_FEEDER') {
      return (
        `${base}|feed_wf=${this.params.feed_wf.toFixed(2)}` +
        `|schedules=${this.params.schedules}` +
        `|manual_count=${this.params.manual_count}` +
        `|last_manual_wf=${this.params.last_manual_wf.toFixed(2)}`
      );
    }
    return base;
  }

  _handleCommand(raw, state) {
    if (raw === 'INFO') {
      return this._formatInfo();
    }
    if (raw === 'PING') {
      return 'PONG';
    }
    if (raw.startsWith('AUTH ')) {
      const parts = raw.split(' ');
      if (parts.length === 3 && parts[2] === this.password) {
        state.appId = parts[1];
        state.token = crypto.randomBytes(32).toString('hex');
        state.authenticated = true;
        return `AUTH_OK ${state.token}`;
      }
      state.authenticated = false;
      return 'AUTH_FAIL';
    }

    const parts = raw.split(' ');
    const cmd = parts[0];
    if (!state.authenticated || parts[1] !== state.appId || parts[2] !== state.token) {
      return 'ERR|UNAUTHENTICATED';
    }

    if (cmd === 'GET_STATUS') {
      return this._formatStatus();
    }
    if (cmd === 'GET_LOGS') {
      const n = Math.max(1, Math.min(32, Number(parts[3]) || 10));
      const slice = this.logs.slice(-n);
      return `OK|LOGS|${slice.length}|${this.logs.length}\n${slice.join('\n')}`;
    }
    if (cmd === 'SET_POWER') {
      const val = parts[3];
      if (val !== 'ON' && val !== 'OFF') return 'ERR|INVALID_ARG';
      this.isOn = val === 'ON';
      this._appendLog('CONTROL', `power changed to ${val}`);
      if (this.type === 'PH_BALANCER' && this.isOn) {
        this._evaluateAutoLime();
      }
      return `OK|POWER|${val}`;
    }
    if (cmd === 'SET_PUMP') {
      if (this.type !== 'WATER_PUMP') return 'ERR|UNSUPPORTED_DEVICE';
      const v = Number(parts[3]);
      const t = Number(parts[4]);
      if (!Number.isFinite(v) || !Number.isFinite(t) || v <= 0 || t <= 0) {
        return 'ERR|INVALID_ARG';
      }
      this.params.flow_v = v;
      this.params.duration_t = t;
      this._appendLog('CONTROL', `pump updated V=${v.toFixed(2)} T=${t.toFixed(2)}`);
      return `OK|PUMP|${v.toFixed(2)}|${t.toFixed(2)}`;
    }
    if (cmd === 'SET_AERATOR') {
      if (this.type !== 'AERATOR') return 'ERR|UNSUPPORTED_DEVICE';
      const rpm = Number(parts[3]);
      const sched = parts[4];
      if (!Number.isFinite(rpm) || rpm <= 0 || !sched) return 'ERR|INVALID_ARG';
      this.params.speed_c = rpm;
      this.params.schedules = sched;
      this._appendLog('CONTROL', `aerator updated C=${rpm.toFixed(2)}`);
      return `OK|AERATOR|${rpm.toFixed(2)}|${sched}`;
    }
    if (cmd === 'SET_PH') {
      if (this.type !== 'PH_BALANCER') return 'ERR|UNSUPPORTED_DEVICE';
      const lime = Number(parts[3]);
      const phMin = Number(parts[4]);
      if (!Number.isFinite(lime) || lime <= 0 || !Number.isFinite(phMin) || phMin <= 0 || phMin > 14) {
        return 'ERR|INVALID_ARG';
      }
      this.params.lime_wca = lime;
      this.params.ph_min = phMin;
      if (parts.length >= 6) {
        const cur = Number(parts[5]);
        if (cur === 0) {
          this.params.has_synced_ph = false;
          this.params.dosed_low_ph = false;
        } else if (Number.isFinite(cur) && cur > 0 && cur <= 14) {
          this.params.current_ph = cur;
          this.params.has_synced_ph = true;
        }
      }
      this._evaluateAutoLime();
      return `OK|PH_BALANCER|${lime.toFixed(2)}|${phMin.toFixed(2)}`;
    }
    if (cmd === 'SET_FEED') {
      if (this.type !== 'AUTO_FEEDER') return 'ERR|UNSUPPORTED_DEVICE';
      const time = parts[3];
      const kg = Number(parts[4]);
      if (!time || !Number.isFinite(kg) || kg <= 0) return 'ERR|INVALID_ARG';
      this.params.feed_wf = kg;
      this.params.schedules = `${time}@${kg.toFixed(2)}`;
      return `OK|FEED|${time}|${kg.toFixed(2)}`;
    }
    if (cmd === 'FEED_NOW') {
      if (this.type !== 'AUTO_FEEDER') return 'ERR|UNSUPPORTED_DEVICE';
      const kg = Number(parts[3]);
      if (!Number.isFinite(kg) || kg <= 0) return 'ERR|INVALID_ARG';
      this.params.manual_count += 1;
      this.params.last_manual_wf = kg;
      this._appendLog('CONTROL', `direct feed Wf=${kg.toFixed(2)} kg`);
      return `OK|FEED_NOW|${kg.toFixed(2)}`;
    }
    return 'ERR|UNSUPPORTED_COMMAND';
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = net.createServer((socket) => {
        this.sockets.add(socket);
        let buf = Buffer.alloc(0);
        const state = { authenticated: false, appId: null, token: null };

        socket.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          while (buf.length >= 4) {
            const len = buf.readUInt32BE(0);
            if (buf.length < 4 + len) break;
            const msg = buf.subarray(4, 4 + len).toString('utf8');
            buf = buf.subarray(4 + len);
            const reply = this._handleCommand(msg, state);
            if (!socket.destroyed) {
              socket.write(encodeFrame(reply));
            }
          }
        });

        socket.on('close', () => this.sockets.delete(socket));
        socket.on('error', () => this.sockets.delete(socket));
      });

      this.server.on('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.port = this.server.address().port;
        resolve(this.port);
      });
    });
  }

  stop() {
    return new Promise((resolve) => {
      for (const s of this.sockets) {
        try {
          s.destroy();
        } catch (_) {
          // ignore
        }
      }
      this.sockets.clear();
      if (!this.server) {
        resolve();
        return;
      }
      this.server.close(() => resolve());
    });
  }
}

/**
 * Lightweight zero-dependency HTTP JSON client using keep-alive agent.
 */
function createHttpClient(basePort) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });

  function request(method, reqPath, body = null) {
    return new Promise((resolve, reject) => {
      const payload = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
      const headers = {};
      if (payload) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = payload.length;
      }

      const t0 = performance.now();
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: basePort,
          path: reqPath,
          method,
          headers,
          agent,
          timeout: 10000,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const latencyMs = performance.now() - t0;
            const raw = Buffer.concat(chunks).toString('utf8');
            let json = null;
            try {
              json = raw ? JSON.parse(raw) : null;
            } catch (_) {
              // non-JSON
            }
            resolve({ status: res.statusCode, json, raw, latencyMs });
          });
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error(`HTTP timeout on ${method} ${reqPath}`));
      });
      req.on('error', (err) => {
        err.latencyMs = performance.now() - t0;
        reject(err);
      });
      if (payload) {
        req.write(payload);
      }
      req.end();
    });
  }

  return {
    request,
    destroy: () => agent.destroy(),
  };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

async function runScenario(name, concurrency, tasksPerWorker, workerFn) {
  const latencies = [];
  let success = 0;
  let fail = 0;
  let peakRss = process.memoryUsage().rss;
  const errors = [];

  const tStart = performance.now();
  const workers = [];
  for (let w = 0; w < concurrency; w += 1) {
    workers.push(
      (async () => {
        for (let i = 0; i < tasksPerWorker; i += 1) {
          try {
            const stepLatencies = await workerFn(w, i);
            if (Array.isArray(stepLatencies)) {
              for (const ms of stepLatencies) {
                latencies.push(ms);
                success += 1;
              }
            } else {
              latencies.push(stepLatencies);
              success += 1;
            }
          } catch (err) {
            fail += 1;
            if (typeof err.latencyMs === 'number') {
              latencies.push(err.latencyMs);
            }
            if (errors.length < 5) {
              errors.push(err.message || String(err));
            }
          }
          if ((i & 7) === 0) {
            const rss = process.memoryUsage().rss;
            if (rss > peakRss) peakRss = rss;
          }
        }
      })()
    );
  }

  await Promise.all(workers);
  const elapsedMs = Math.max(0.001, performance.now() - tStart);
  const rssAfter = process.memoryUsage().rss;
  if (rssAfter > peakRss) peakRss = rssAfter;

  latencies.sort((a, b) => a - b);
  const total = success + fail;
  const errorPct = total > 0 ? (fail / total) * 100 : 100;
  const throughput = (total * 1000) / elapsedMs;

  return {
    name,
    total,
    concurrency,
    success,
    fail,
    errorPct,
    elapsedMs,
    throughput,
    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
    p99: percentile(latencies, 99),
    max: latencies.length ? latencies[latencies.length - 1] : 0,
    peakRssMb: peakRss / (1024 * 1024),
    errors,
  };
}

function pad(str, width, alignRight = false) {
  const s = String(str);
  if (s.length >= width) return s.slice(0, width);
  return alignRight ? s.padStart(width) : s.padEnd(width);
}

function printBenchmarkTable(results) {
  const cols = [
    { label: 'Scenario', width: 32, right: false },
    { label: 'Reqs', width: 6, right: true },
    { label: 'Conc', width: 5, right: true },
    { label: 'Ok/Fail', width: 10, right: true },
    { label: 'Err %', width: 7, right: true },
    { label: 'Req/s', width: 9, right: true },
    { label: 'p50/p95/p99/max (ms)', width: 28, right: true },
    { label: 'Peak RSS', width: 10, right: true },
  ];

  const sep = '+' + cols.map((c) => '-'.repeat(c.width + 2)).join('+') + '+';
  const header =
    '|' + cols.map((c) => ' ' + pad(c.label, c.width, c.right) + ' ').join('|') + '|';

  console.log('\n' + sep);
  console.log(header);
  console.log(sep);

  for (const r of results) {
    const latStr = `${r.p50.toFixed(1)}/${r.p95.toFixed(1)}/${r.p99.toFixed(1)}/${r.max.toFixed(1)}`;
    const row = [
      pad(r.name, cols[0].width, false),
      pad(r.total, cols[1].width, true),
      pad(r.concurrency, cols[2].width, true),
      pad(`${r.success}/${r.fail}`, cols[3].width, true),
      pad(`${r.errorPct.toFixed(2)}%`, cols[4].width, true),
      pad(r.throughput.toFixed(1), cols[5].width, true),
      pad(latStr, cols[6].width, true),
      pad(`${r.peakRssMb.toFixed(1)} MB`, cols[7].width, true),
    ];
    console.log('| ' + row.join(' | ') + ' |');
  }
  console.log(sep + '\n');
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aquacare-load-'));
  const pondStorePath = path.join(tmpDir, 'ponds.json');
  const mockDevices = [
    new MockAquaCareDevice({ id: 'SEN-LOAD-01', type: 'ENV_SENSOR', name: 'Load Sensor 1', params: { ph: 7.1 } }),
    new MockAquaCareDevice({ id: 'PMP-LOAD-01', type: 'WATER_PUMP', name: 'Load Pump 1' }),
    new MockAquaCareDevice({ id: 'AER-LOAD-01', type: 'AERATOR', name: 'Load Aerator 1' }),
    new MockAquaCareDevice({ id: 'PHB-LOAD-01', type: 'PH_BALANCER', name: 'Load pH Balancer 1' }),
    new MockAquaCareDevice({ id: 'FDR-LOAD-01', type: 'AUTO_FEEDER', name: 'Load Auto Feeder 1' }),
  ];

  // Dedicated mock devices for Scenario 3 (10 concurrent churn workers, 1 per worker)
  const churnDevices = Array.from({ length: 10 }, (_, idx) =>
    new MockAquaCareDevice({
      id: `PMP-CHURN-${String(idx + 1).padStart(2, '0')}`,
      type: 'WATER_PUMP',
      name: `Churn Pump ${idx + 1}`,
    })
  );

  const bridge = createBridgeApp({ pondStorePath });
  let bridgePort = 0;
  let httpClient = null;

  // Silence expected mismatch stderr logs during Scenario 3 negative checks
  const origConsoleError = console.error;

  try {
    await Promise.all([...mockDevices, ...churnDevices].map((d) => d.start()));

    await new Promise((resolve, reject) => {
      bridge.server.on('error', reject);
      bridge.server.listen(0, '127.0.0.1', () => {
        bridgePort = bridge.server.address().port;
        resolve();
      });
    });

    httpClient = createHttpClient(bridgePort);

    // Setup pond with target_ph_min = 7.5 and assign + connect all 5 primary mock devices
    const pondRes = await httpClient.request('POST', '/api/ponds', {
      id: 'POND-LOAD-01',
      name: 'Load Test Pond 1',
      species: 'Tom The Chan Trang',
      location: 'Khu A - Load Test',
      area_m2: 1200,
      depth_m: 1.5,
      target_salinity: 15.0,
      target_oxygen: 6.0,
      target_ph_min: 7.5,
      target_ph_max: 8.5,
    });
    assert.strictEqual(pondRes.status, 201, `Create pond failed: ${pondRes.raw}`);

    for (const dev of mockDevices) {
      const assignRes = await httpClient.request('POST', '/api/ponds/POND-LOAD-01/devices', {
        id: dev.id,
        type: dev.type,
        name: dev.name,
        ip_address: '127.0.0.1',
        tcp_port: dev.port,
      });
      assert.strictEqual(assignRes.status, 200, `Assign ${dev.id} failed: ${assignRes.raw}`);

      const connRes = await httpClient.request('POST', '/api/connect', {
        host: '127.0.0.1',
        port: dev.port,
        password: DEFAULT_PASSWORD,
        expected_device_id: dev.id,
        expected_device_type: dev.type,
        expected_tcp_port: dev.port,
      });
      assert.strictEqual(connRes.status, 200, `Connect ${dev.id} failed: ${connRes.raw}`);
      assert.strictEqual(connRes.json.ok, true);
    }

    const keys = mockDevices.map((d) => encodeURIComponent(`127.0.0.1:${d.port}`));
    const [senKey, pmpKey, aerKey, phbKey, fdrKey] = keys;

    console.log(
      `AquaCare Node.js Bridge Load Test (bridge=127.0.0.1:${bridgePort}, mock_devices=${mockDevices.length + churnDevices.length})`
    );

    // Scenario 1 — Concurrent HTTP API Burst (30 workers x 25 reqs = 750 reqs)
    const s1 = await runScenario('1. HTTP API Burst', 30, 25, async (w, i) => {
      const op = (w + i) % 8;
      let endpoint;
      if (op === 0) endpoint = '/api/health';
      else if (op === 1) endpoint = '/api/ponds';
      else if (op === 2) endpoint = '/api/sessions';
      else endpoint = `/api/devices/${keys[(w + i) % keys.length]}/status`;

      const res = await httpClient.request('GET', endpoint);
      if (res.status !== 200 || !res.json || res.json.ok !== true) {
        throw new Error(`GET ${endpoint} -> HTTP ${res.status}: ${res.raw.slice(0, 120)}`);
      }
      return res.latencyMs;
    });

    // Scenario 2 — Authenticated Control & Sync Load (15 workers x 24 cmds = 360 cmds)
    const s2 = await runScenario('2. Auth Control & Sync Load', 15, 24, async (w, i) => {
      const op = (w + i) % 6;
      let res;
      if (op === 0) {
        const targetKey = [pmpKey, aerKey, fdrKey][(w + i) % 3];
        res = await httpClient.request('POST', `/api/devices/${targetKey}/power`, {
          power: i % 2 === 0 ? 'ON' : 'OFF',
        });
      } else if (op === 1) {
        res = await httpClient.request('POST', `/api/devices/${pmpKey}/pump`, {
          flow_rate_m3_per_h: 15 + ((w + i) % 20),
          duration_hours: 1.5 + ((i % 4) * 0.5),
        });
      } else if (op === 2) {
        res = await httpClient.request('POST', `/api/devices/${aerKey}/aerator`, {
          speed_rpm: 100 + ((w + i) % 50),
          schedules: [{ start: '06:00', end: '09:00' }, { start: '18:00', end: '21:00' }],
        });
      } else if (op === 3) {
        res = await httpClient.request('POST', `/api/devices/${phbKey}/ph`, {
          lime_kg: 3.5 + ((w + i) % 5) * 0.5,
        });
        if (res.status === 200 && res.json && res.json.ph_sync) {
          assert.strictEqual(res.json.ph_sync.sensor_connected, true);
        }
      } else if (op === 4) {
        res = await httpClient.request('POST', `/api/devices/${fdrKey}/feed-now`, {
          feed_kg: 1.0 + ((i % 5) * 0.25),
        });
      } else {
        const targetKey = keys[(w + i) % keys.length];
        res = await httpClient.request('GET', `/api/devices/${targetKey}/logs?count=5`);
      }

      if (res.status !== 200 || !res.json || res.json.ok !== true) {
        throw new Error(`Scenario 2 op=${op} -> HTTP ${res.status}: ${res.raw.slice(0, 120)}`);
      }
      return res.latencyMs;
    });

    // Verify ENV_SENSOR -> PH_BALANCER auto-lime sync actually triggered during load
    const phDevice = mockDevices[3];
    assert.ok(
      phDevice.params.dosing_count >= 1,
      `Expected PH_BALANCER auto-lime dosing_count >= 1, got ${phDevice.params.dosing_count}`
    );

    // Scenario 3 — Rapid Connect / Auth / Disconnect Churn (10 workers x 5 cycles = 50 cycles = 200 reqs)
    console.error = (...args) => {
      const msg = String(args[0] || '');
      if (msg.includes('Identity mismatch on connect')) return;
      origConsoleError(...args);
    };

    const s3 = await runScenario('3. Connect/Auth/Churn + 409', 10, 5, async (w) => {
      const dev = churnDevices[w];
      const key = encodeURIComponent(`127.0.0.1:${dev.port}`);
      const lats = [];

      // 3a. Negative check: identity mismatch MUST be rejected with 409 DEVICE_IDENTITY_MISMATCH
      const badConn = await httpClient.request('POST', '/api/connect', {
        host: '127.0.0.1',
        port: dev.port,
        password: DEFAULT_PASSWORD,
        expected_device_id: 'WRONG-ID-999',
        expected_device_type: dev.type,
        expected_tcp_port: dev.port,
      });
      if (badConn.status !== 409 || !badConn.json || badConn.json.code !== 'DEVICE_IDENTITY_MISMATCH') {
        throw new Error(`Expected 409 DEVICE_IDENTITY_MISMATCH, got HTTP ${badConn.status}: ${badConn.raw}`);
      }
      lats.push(badConn.latencyMs);

      // 3b. Valid Connect (INFO + AUTH + initial GET_STATUS)
      const conn = await httpClient.request('POST', '/api/connect', {
        host: '127.0.0.1',
        port: dev.port,
        password: DEFAULT_PASSWORD,
        expected_device_id: dev.id,
        expected_device_type: dev.type,
        expected_tcp_port: dev.port,
      });
      if (conn.status !== 200 || !conn.json || conn.json.ok !== true) {
        throw new Error(`Connect ${dev.id} failed: HTTP ${conn.status}: ${conn.raw}`);
      }
      lats.push(conn.latencyMs);

      // 3c. Authenticated GET_STATUS
      const st = await httpClient.request('GET', `/api/devices/${key}/status`);
      if (st.status !== 200 || !st.json || st.json.ok !== true) {
        throw new Error(`Status ${dev.id} failed: HTTP ${st.status}: ${st.raw}`);
      }
      lats.push(st.latencyMs);

      // 3d. Disconnect
      const disc = await httpClient.request('POST', '/api/disconnect', {
        host: '127.0.0.1',
        port: dev.port,
      });
      if (disc.status !== 200 || !disc.json || disc.json.ok !== true) {
        throw new Error(`Disconnect ${dev.id} failed: HTTP ${disc.status}: ${disc.raw}`);
      }
      lats.push(disc.latencyMs);

      return lats;
    });

    console.error = origConsoleError;

    const results = [s1, s2, s3];
    printBenchmarkTable(results);

    // SLA Assertions
    for (const r of results) {
      if (r.errors.length > 0) {
        console.error(`Errors in ${r.name}:`, r.errors);
      }
      assert.strictEqual(r.fail, 0, `${r.name} had ${r.fail} unexpected errors`);
      assert.ok(
        r.p99 < SLA_MAX_P99_MS,
        `${r.name} p99 latency ${r.p99.toFixed(2)}ms exceeded SLA (${SLA_MAX_P99_MS}ms)`
      );
    }

    console.log(
      `ALL LOAD SCENARIOS PASSED (0.00% unexpected errors, all p99 < ${SLA_MAX_P99_MS}ms, PH auto-lime synced=${phDevice.params.dosing_count}).`
    );
  } finally {
    console.error = origConsoleError;
    if (httpClient) httpClient.destroy();
    for (const s of bridge.sessions.values()) {
      if (s.client) s.client.close();
    }
    bridge.sessions.clear();
    await new Promise((resolve) => bridge.server.close(() => resolve()));
    await Promise.all([...mockDevices, ...churnDevices].map((d) => d.stop()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('LOAD TEST FAILED:', err);
  process.exit(1);
});
