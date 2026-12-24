'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const dgram = require('node:dgram');

const {
  TCP_STREAM_MAX_MESSAGE_SIZE,
  generateAppId,
  encodeFrame,
  TcpFramedClient,
  discoverDevices,
  parseScanResponse,
  parseInfoResponse,
  parseInfoDeviceId,
  parseAuthResponse,
  parseStatusResponse,
  parseAutoLimeLogEntry,
  parseLogsResponse,
  parseControlResponse,
  formatAeratorSchedules,
} = require('../server/protocol');

test('generateAppId returns 32-char lowercase hex string', () => {
  const id1 = generateAppId();
  const id2 = generateAppId();
  assert.match(id1, /^[0-9a-f]{32}$/);
  assert.match(id2, /^[0-9a-f]{32}$/);
  assert.notEqual(id1, id2);
});

test('encodeFrame encodes string and Buffer with 4-byte BE length and rejects oversized', () => {
  const f1 = encodeFrame('PING');
  assert.equal(f1.readUInt32BE(0), 4);
  assert.equal(f1.subarray(4).toString('utf8'), 'PING');

  const buf = Buffer.from('HELLO', 'utf8');
  const f2 = encodeFrame(buf);
  assert.equal(f2.readUInt32BE(0), 5);
  assert.equal(f2.subarray(4).toString('utf8'), 'HELLO');

  const huge = Buffer.alloc(TCP_STREAM_MAX_MESSAGE_SIZE + 1);
  assert.throws(() => encodeFrame(huge), /exceeds max size/);
});

test('TcpFramedClient handles normal, chunked, multi-frame, timeout, oversized, and close', async () => {
  let mode = 'normal';
  const server = net.createServer((socket) => {
    let rx = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      while (rx.length >= 4) {
        const len = rx.readUInt32BE(0);
        if (rx.length < 4 + len) return;
        const msg = rx.subarray(4, 4 + len).toString('utf8');
        rx = rx.subarray(4 + len);

        if (mode === 'normal') {
          socket.write(encodeFrame(`ECHO:${msg}`));
        } else if (mode === 'chunked') {
          const frame = encodeFrame(`CHUNKED:${msg}`);
          socket.write(frame.subarray(0, 2));
          setTimeout(() => socket.write(frame.subarray(2, 6)), 10);
          setTimeout(() => socket.write(frame.subarray(6)), 20);
        } else if (mode === 'multi') {
          const f1 = encodeFrame('R1');
          const f2 = encodeFrame('R2');
          socket.write(Buffer.concat([f1, f2]));
        } else if (mode === 'oversized') {
          const bad = Buffer.alloc(4);
          bad.writeUInt32BE(TCP_STREAM_MAX_MESSAGE_SIZE + 10, 0);
          socket.write(bad);
        } else if (mode === 'timeout') {
          // intentionally no reply
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // 1. Not connected sendCommand rejects
    const disconnected = new TcpFramedClient('127.0.0.1', port);
    await assert.rejects(() => disconnected.sendCommand('PING'), /not connected/);

    // 2. Normal + idempotent connect + chunked + multi-frame
    const client = new TcpFramedClient('127.0.0.1', port);
    let closedCalled = false;
    client.onCloseCallback = () => {
      closedCalled = true;
    };
    await client.connect(2000);
    await client.connect(2000); // already open
    assert.equal(client.isOpen(), true);

    assert.equal(await client.sendCommand('PING'), 'ECHO:PING');

    mode = 'chunked';
    assert.equal(await client.sendCommand('INFO'), 'CHUNKED:INFO');

    mode = 'multi';
    const p1 = client.sendCommand('A');
    const p2 = client.sendCommand('B');
    // Server sends R1+R2 on first command; second command receives R1 from second batch if needed
    assert.equal(await p1, 'R1');
    assert.equal(await p2, 'R2');

    // 3. Timeout
    mode = 'timeout';
    await assert.rejects(() => client.sendCommand('SLOW', 80), /Timeout waiting/);

    // 4. Oversized frame closes client and rejects waiter
    mode = 'oversized';
    await assert.rejects(() => client.sendCommand('BIG', 500), /Invalid frame length|Connection closed/);
    assert.equal(client.isOpen(), false);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(closedCalled, true);

    // 5. Connect to closed/invalid port fails
    const badClient = new TcpFramedClient('127.0.0.1', 1);
    await assert.rejects(() => badClient.connect(500));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('parseScanResponse parses valid responses and rejects invalid ones', () => {
  const valid = parseScanResponse(
    'AQUACARE_HERE|1|deadbeef|WATER_PUMP|PMP-01|9002|1|Main|Pump\r\n',
    'deadbeef',
    '127.0.0.1'
  );
  assert.deepEqual(valid, {
    type: 'WATER_PUMP',
    id: 'PMP-01',
    name: 'Main|Pump',
    ip_address: '127.0.0.1',
    tcp_port: 9002,
    is_on: true,
  });

  const offRes = parseScanResponse(
    'AQUACARE_HERE|1|aabbccdd|ENV_SENSOR|SEN-01|9001|0|Sensor 1',
    'aabbccdd',
    '10.0.0.5'
  );
  assert.equal(offRes.is_on, false);

  assert.equal(parseScanResponse('SHORT|1|2', 'deadbeef', '127.0.0.1'), null);
  assert.equal(parseScanResponse('WRONG|1|deadbeef|ENV_SENSOR|S1|9001|1|N', 'deadbeef', '127.0.0.1'), null);
  assert.equal(parseScanResponse('AQUACARE_HERE|2|deadbeef|ENV_SENSOR|S1|9001|1|N', 'deadbeef', '127.0.0.1'), null);
  assert.equal(parseScanResponse('AQUACARE_HERE|1|other|ENV_SENSOR|S1|9001|1|N', 'deadbeef', '127.0.0.1'), null);
  assert.equal(parseScanResponse('AQUACARE_HERE|1|deadbeef|ENV_SENSOR|S1|99999|1|N', 'deadbeef', '127.0.0.1'), null);
});

test('discoverDevices discovers local UDP responder', async () => {
  const responder = dgram.createSocket('udp4');
  responder.on('message', (msg, rinfo) => {
    const text = msg.toString('utf8').trim();
    const parts = text.split('|');
    if (parts[0] === 'AQUACARE_SCAN' && parts[1] === '1' && parts[2]) {
      const reply = Buffer.from(
        `AQUACARE_HERE|1|${parts[2]}|ENV_SENSOR|SEN-UDP-1|9011|1|UDP Sensor`,
        'utf8'
      );
      responder.send(reply, rinfo.port, rinfo.address);
    }
  });

  await new Promise((resolve) => responder.bind(0, '127.0.0.1', resolve));
  const { port } = responder.address();

  try {
    const devices = await discoverDevices({
      discoveryPort: port,
      timeoutMs: 300,
      targetIp: '127.0.0.1',
    });
    assert.equal(devices.length, 1);
    assert.equal(devices[0].id, 'SEN-UDP-1');
    assert.equal(devices[0].type, 'ENV_SENSOR');
    assert.equal(devices[0].tcp_port, 9011);
    assert.equal(devices[0].is_on, true);
  } finally {
    responder.close();
  }
});

test('parseInfoResponse and parseInfoDeviceId parse INFO summary', () => {
  const raw = [
    'Device: PH_BALANCER (pH Balancer)',
    '  ID             : PHB-POND-01',
    '  Name           : Can bang pH Ao 1',
    '  State          : ON',
    '  TCP Port       : 9004',
    '  Discovery Port : 9100',
    '  Lime (Wca)     : 2.50 kg',
  ].join('\n');

  assert.deepEqual(parseInfoResponse(raw), {
    type: 'PH_BALANCER',
    id: 'PHB-POND-01',
    name: 'Can bang pH Ao 1',
    is_on: true,
    tcp_port: 9004,
    discovery_port: 9100,
  });
  assert.equal(parseInfoDeviceId(raw), 'PHB-POND-01');

  const offRaw = raw.replace('State          : ON', 'State          : OFF');
  assert.equal(parseInfoResponse(offRaw).is_on, false);

  assert.equal(parseInfoResponse(''), null);
  assert.equal(parseInfoResponse(null), null);
  assert.equal(parseInfoResponse('Device: ENV_SENSOR\n  ID             : SEN-1'), null);
  assert.equal(parseInfoDeviceId('invalid'), null);
});

test('parseAuthResponse handles AUTH_OK, malformed token, AUTH_FAIL, and empty', () => {
  const token = 'a'.repeat(64);
  assert.deepEqual(parseAuthResponse(`AUTH_OK ${token}`), { ok: true, token });
  assert.equal(parseAuthResponse('AUTH_OK short').ok, false);
  assert.equal(parseAuthResponse('AUTH_FAIL').ok, false);
  assert.equal(parseAuthResponse('ERR|OTHER').ok, false);
  assert.equal(parseAuthResponse(null).ok, false);
});

test('parseStatusResponse parses all 5 device types (legacy + extended PH_BALANCER) and rejects invalid', () => {
  const env = parseStatusResponse(
    'OK|STATUS|ENV_SENSOR|SEN-01|ON|9001|9100|Sensor 1|salinity=15.5|oxygen=6.8|ph=7.5'
  );
  assert.equal(env.type, 'ENV_SENSOR');
  assert.equal(env.is_on, true);
  assert.deepEqual(env.params, { salinity_ppt: 15.5, oxygen_mg_l: 6.8, ph: 7.5 });

  const pump = parseStatusResponse(
    'OK|STATUS|WATER_PUMP|PMP-01|OFF|9002|9100|Pump 1|flow_v=12.5|duration_t=2.5'
  );
  assert.equal(pump.is_on, false);
  assert.deepEqual(pump.params, { flow_rate_m3_per_h: 12.5, duration_hours: 2.5 });

  const aer = parseStatusResponse(
    'OK|STATUS|AERATOR|AER-01|ON|9003|9100|Aerator 1|speed_c=1200|schedules=06:00-08:00,18:00-20:00'
  );
  assert.equal(aer.params.speed_rpm, 1200);
  assert.deepEqual(aer.params.schedules, [
    { start: '06:00', end: '08:00' },
    { start: '18:00', end: '20:00' },
  ]);

  // Legacy 11-field PH_BALANCER
  const phLegacy = parseStatusResponse(
    'OK|STATUS|PH_BALANCER|PHB-01|ON|9004|9100|pH 1|lime_wca=2.5|ph_min=8|current_ph=7.5'
  );
  assert.deepEqual(phLegacy.params, { lime_kg: 2.5, ph_min: 8, current_ph: 7.5 });

  // Extended 16-field PH_BALANCER
  const phExt = parseStatusResponse(
    'OK|STATUS|PH_BALANCER|PHB-01|ON|9004|9100|pH 1|lime_wca=2.5|ph_min=8|current_ph=7.5|has_synced_ph=1|dosed_low_ph=1|dosing_count=2|last_dosed_kg=2.5|last_dosed_ph=7.5'
  );
  assert.deepEqual(phExt.params, {
    lime_kg: 2.5,
    ph_min: 8,
    current_ph: 7.5,
    has_synced_ph: true,
    dosed_low_ph: true,
    dosing_count: 2,
    last_dosed_kg: 2.5,
    last_dosed_ph: 7.5,
  });

  const feeder = parseStatusResponse(
    'OK|STATUS|AUTO_FEEDER|FDR-01|ON|9005|9100|Feeder 1|feed_wf=3.5|schedules=07:00@1.5,17:00@2|manual_count=4|last_manual_wf=1.2'
  );
  assert.equal(feeder.params.feed_kg, 3.5);
  assert.equal(feeder.params.manual_count, 4);
  assert.equal(feeder.params.last_manual_wf, 1.2);
  assert.deepEqual(feeder.params.schedules, [
    { time: '07:00', amount_kg: 1.5 },
    { time: '17:00', amount_kg: 2 },
  ]);

  const unknown = parseStatusResponse(
    'OK|STATUS|CUSTOM_DEV|CUS-01|ON|9099|9100|Custom|foo=bar'
  );
  assert.deepEqual(unknown.params, { foo: 'bar' });

  assert.equal(parseStatusResponse('ERR|UNAUTHENTICATED'), null);
  assert.equal(parseStatusResponse('OK|STATUS|SHORT'), null);
  assert.equal(parseStatusResponse(null), null);
});

test('parseLogsResponse, parseAutoLimeLogEntry, parseControlResponse, and formatAeratorSchedules', () => {
  const logRaw = [
    'OK|LOGS|2|5',
    '[2026-12-24 20:30:00] [PHB-01] [CONTROL] power state changed to ON',
    '[2026-12-24 20:30:01] [PHB-01] [AUTO_LIME] PHB-01 | AUTO_LIME | pH=7.50 | pHmin=8.00 | Wca=2.50kg | SUCCESS',
  ].join('\n');

  const logs = parseLogsResponse(logRaw);
  assert.equal(logs.count, 2);
  assert.equal(logs.total_logged, 5);
  assert.equal(logs.entries.length, 2);
  assert.equal(parseLogsResponse('ERR|LOGS_UNAVAILABLE'), null);

  const lime = parseAutoLimeLogEntry(logs.entries[1]);
  assert.deepEqual(lime, {
    timestamp: '2026-12-24 20:30:01',
    ph: 7.5,
    ph_min: 8.0,
    wca_kg: 2.5,
    raw: logs.entries[1],
  });
  assert.equal(parseAutoLimeLogEntry(logs.entries[0]), null);
  assert.equal(parseAutoLimeLogEntry('[2026] [PHB] [AUTO_LIME] FAILED'), null);
  assert.equal(parseAutoLimeLogEntry(null), null);

  assert.deepEqual(parseControlResponse('OK|POWER|ON'), {
    ok: true,
    fields: ['POWER', 'ON'],
    raw: 'OK|POWER|ON',
  });
  assert.equal(parseControlResponse('ERR|WRONG_DEVICE_TYPE').code, 'WRONG_DEVICE_TYPE');
  assert.equal(parseControlResponse('WEIRD').code, 'UNKNOWN_RESPONSE');
  assert.equal(parseControlResponse(null).code, 'EMPTY_RESPONSE');

  assert.equal(formatAeratorSchedules(' 06:00-08:00 '), '06:00-08:00');
  assert.equal(
    formatAeratorSchedules([{ start: '06:00', end: '08:00' }, '18:00-20:00']),
    '06:00-08:00,18:00-20:00'
  );
  assert.equal(formatAeratorSchedules(null), '');
});
