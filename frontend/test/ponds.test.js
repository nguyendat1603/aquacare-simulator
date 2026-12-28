'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { PondStore, parseCDbContent } = require('../server/ponds');

function makeTempPath(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aquacare-ponds-test-'));
  return { dir, filePath: path.join(dir, name) };
}

test('PondStore CRUD, validation, persistence, and reload', () => {
  const { dir, filePath } = makeTempPath('ponds.json');
  try {
    const store = new PondStore(filePath);
    assert.deepEqual(store.list(), []);

    // Create with defaults and generated ID
    const p1 = store.create({
      name: 'Ao Tom 1',
      species: 'Tom The',
      location: 'Khu A',
      area_m2: 500,
      depth_m: 1.8,
    });
    assert.match(p1.id, /^POND-[0-9A-F]{4}$/);
    assert.equal(p1.target_salinity, 15.0);
    assert.equal(p1.target_oxygen, 6.0);
    assert.equal(p1.target_ph_min, 7.5);
    assert.equal(p1.target_ph_max, 8.5);

    // Create with custom ID & targets
    const p2 = store.create({
      id: 'POND-CUSTOM',
      name: 'Ao Tom 2',
      species: 'Tom Su',
      location: 'Khu B',
      area_m2: 300,
      depth_m: 1.5,
      target_salinity: 18,
      target_oxygen: 6.5,
      target_ph_min: 7.8,
      target_ph_max: 8.6,
    });
    assert.equal(p2.id, 'POND-CUSTOM');
    assert.equal(store.list().length, 2);
    assert.equal(store.find('POND-CUSTOM').name, 'Ao Tom 2');
    assert.equal(store.find('NOPE'), null);

    // Duplicate ID -> 409
    assert.throws(
      () => store.create({ id: 'POND-CUSTOM', name: 'X', species: 'Y', location: 'Z', area_m2: 10, depth_m: 1 }),
      (err) => err.status === 409
    );

    // Validation errors on create
    assert.throws(() => store.create({ name: '', species: 'S', location: 'L', area_m2: 10, depth_m: 1 }), (e) => e.status === 400);
    assert.throws(() => store.create({ name: 'N', species: 'S', location: 'L', area_m2: 0, depth_m: 1 }), (e) => e.status === 400);
    assert.throws(() => store.create({ name: 'N', species: 'S', location: 'L', area_m2: 10, depth_m: -1 }), (e) => e.status === 400);
    assert.throws(
      () => store.create({ name: 'N', species: 'S', location: 'L', area_m2: 10, depth_m: 1, target_ph_min: 8.5, target_ph_max: 7.5 }),
      (e) => e.status === 400
    );

    // Update pond info and targets
    const updated = store.update('POND-CUSTOM', {
      name: 'Ao Tom 2B',
      species: 'Tom Alaska',
      location: 'Khu C',
      area_m2: 400,
      depth_m: 2.0,
      target_salinity: 12,
      target_oxygen: 7.0,
      target_ph_min: 8.0,
      target_ph_max: 9.0,
    });
    assert.equal(updated.name, 'Ao Tom 2B');
    assert.equal(updated.target_ph_min, 8.0);

    // Update validation errors
    assert.throws(() => store.update('MISSING', { name: 'X' }), (e) => e.status === 404);
    assert.throws(() => store.update('POND-CUSTOM', { name: '   ' }), (e) => e.status === 400);
    assert.throws(() => store.update('POND-CUSTOM', { species: '' }), (e) => e.status === 400);
    assert.throws(() => store.update('POND-CUSTOM', { location: '' }), (e) => e.status === 400);
    assert.throws(() => store.update('POND-CUSTOM', { area_m2: -5 }), (e) => e.status === 400);
    assert.throws(() => store.update('POND-CUSTOM', { depth_m: 0 }), (e) => e.status === 400);
    assert.throws(() => store.update('POND-CUSTOM', { target_salinity: -1 }), (e) => e.status === 400);
    assert.throws(() => store.update('POND-CUSTOM', { target_oxygen: -1 }), (e) => e.status === 400);
    assert.throws(() => store.update('POND-CUSTOM', { target_ph_min: 9.5 }), (e) => e.status === 400);

    // Reload from disk
    const reloaded = new PondStore(filePath);
    assert.equal(reloaded.list().length, 2);
    assert.equal(reloaded.find('POND-CUSTOM').name, 'Ao Tom 2B');

    // Remove pond
    assert.equal(reloaded.remove('POND-CUSTOM'), true);
    assert.equal(reloaded.find('POND-CUSTOM'), null);
    assert.throws(() => reloaded.remove('POND-CUSTOM'), (e) => e.status === 404);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PondStore device assignment, uniqueness across ponds, update, and removal', () => {
  const { dir, filePath } = makeTempPath('ponds-dev.json');
  try {
    const store = new PondStore(filePath);
    const p1 = store.create({ id: 'P1', name: 'Pond 1', species: 'Shrimp', location: 'A', area_m2: 100, depth_m: 1.5 });
    const p2 = store.create({ id: 'P2', name: 'Pond 2', species: 'Fish', location: 'B', area_m2: 200, depth_m: 2.0 });

    // Assign new device
    const r1 = store.assignDevice(p1.id, {
      id: 'SEN-01',
      type: 'ENV_SENSOR',
      name: 'Sensor 1',
      ip_address: '127.0.0.1',
      tcp_port: 9001,
      is_on: true,
    });
    assert.equal(r1.updated, false);
    assert.equal(r1.pond.devices.length, 1);

    // Update same device in same pond
    const r2 = store.assignDevice(p1.id, {
      id: 'SEN-01',
      type: 'ENV_SENSOR',
      name: 'Sensor 1 Updated',
      host: '127.0.0.1',
      port: 9011,
      last_known_on: false,
    });
    assert.equal(r2.updated, true);
    assert.equal(r2.pond.devices[0].tcp_port, 9011);
    assert.equal(r2.pond.devices[0].last_known_on, false);

    // Assigning same device to another pond -> 409
    assert.throws(
      () => store.assignDevice(p2.id, { id: 'SEN-01', type: 'ENV_SENSOR', ip_address: '127.0.0.1', tcp_port: 9011 }),
      (e) => e.status === 409
    );

    // Error cases
    assert.throws(() => store.assignDevice('MISSING', { id: 'D1' }), (e) => e.status === 404);
    assert.throws(() => store.assignDevice(p1.id, { id: '' }), (e) => e.status === 400);

    // findDevicePond
    const found = store.findDevicePond('SEN-01');
    assert.equal(found.pond.id, 'P1');
    assert.equal(found.device.tcp_port, 9011);
    assert.equal(store.findDevicePond('NOPE'), null);

    // Remove device
    store.removeDevice(p1.id, 'SEN-01');
    assert.equal(store.findDevicePond('SEN-01'), null);
    assert.throws(() => store.removeDevice(p1.id, 'SEN-01'), (e) => e.status === 404);
    assert.throws(() => store.removeDevice('MISSING', 'SEN-01'), (e) => e.status === 404);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PondStore handles array JSON format and corrupt JSON gracefully', () => {
  const { dir, filePath } = makeTempPath('corrupt.json');
  try {
    fs.writeFileSync(filePath, 'not valid json {{{', 'utf8');
    const s1 = new PondStore(filePath);
    assert.deepEqual(s1.list(), []);

    fs.writeFileSync(
      filePath,
      JSON.stringify([{ id: 'P-ARR', name: 'Array Pond', species: 'S', location: 'L', area_m2: 10, depth_m: 1, target_salinity: 15, target_oxygen: 6, target_ph_min: 7.5, target_ph_max: 8.5, devices: [] }]),
      'utf8'
    );
    const s2 = new PondStore(filePath);
    assert.equal(s2.list().length, 1);
    assert.equal(s2.find('P-ARR').name, 'Array Pond');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PondStore syncs bidirectionally with C aquacare_ponds.db format', () => {
  const { dir, filePath } = makeTempPath('ponds.json');
  const cDbPath = path.join(dir, 'aquacare_ponds.db');
  try {
    const store = new PondStore(filePath, { cDbPath });
    const pond = store.create({
      id: 'POND-VN01',
      name: 'Ao Tôm Đầm Dơi',
      species: 'Tôm Thẻ Chân Trắng',
      location: 'Bắc Kì | Khu 2',
      area_m2: 500,
      depth_m: 1.8,
      target_salinity: 20,
      target_oxygen: 6.5,
      target_ph_min: 7.0,
      target_ph_max: 8.0,
    });
    store.assignDevice(pond.id, {
      id: 'PMP-01',
      type: 'WATER_PUMP',
      name: 'Bơm Nước 01',
      ip_address: 'localhost',
      tcp_port: 9001,
      is_on: true,
    });

    assert.equal(fs.existsSync(cDbPath), true);
    const rawDb = fs.readFileSync(cDbPath, 'utf8');
    const lines = rawDb.trim().split('\n');
    assert.match(lines[0], /^AQUACARE_PONDS\|1\|[0-9a-f]{32}$/);
    assert.equal(
      lines[1],
      'POND|POND-VN01|Ao Tom Dam Doi|Tom The Chan Trang|Bac Ki Khu 2|500|1.8|20|6.5|7|8'
    );
    assert.equal(lines[2], 'DEV|POND-VN01|WATER_PUMP|PMP-01|Bom Nuoc 01|127.0.0.1|9001|1');

    // Every character in the C DB must be printable ASCII so pond.c accepts it
    for (const line of lines) {
      for (let i = 0; i < line.length; i += 1) {
        const code = line.charCodeAt(i);
        assert.ok(code >= 0x20 && code <= 0x7e, `Non-ASCII char ${code} in line: ${line}`);
      }
    }

    // Simulate pond_manager appending a new pond externally to aquacare_ponds.db
    const parsed = parseCDbContent(rawDb);
    assert.equal(parsed.ponds.length, 1);
    const updatedRaw =
      `${rawDb}` +
      'POND|PND-CLI01|Ao CLI|Ca Tra|Can Tho|800|2.5|5|6|7|8.5\n' +
      'DEV|PND-CLI01|ENV_SENSOR|SEN-99|Sensor CLI|127.0.0.1|9000|1\n';
    fs.writeFileSync(cDbPath, updatedRaw, 'utf8');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(cDbPath, future, future);

    const list = store.list();
    assert.equal(list.length, 2);
    // Original Vietnamese labels are preserved for untouched pond
    const vnPond = store.find('POND-VN01');
    assert.equal(vnPond.name, 'Ao Tôm Đầm Dơi');
    assert.equal(vnPond.species, 'Tôm Thẻ Chân Trắng');
    assert.equal(vnPond.devices[0].name, 'Bơm Nước 01');
    // New pond from C CLI is synced into PondStore and ponds.json
    const cliPond = store.find('PND-CLI01');
    assert.equal(cliPond.name, 'Ao CLI');
    assert.equal(cliPond.devices.length, 1);
    assert.equal(cliPond.devices[0].id, 'SEN-99');

    // Removing a pond removes it from aquacare_ponds.db too
    store.remove('PND-CLI01');
    const afterRemove = parseCDbContent(fs.readFileSync(cDbPath, 'utf8'));
    assert.equal(afterRemove.ponds.length, 1);
    assert.equal(afterRemove.ponds[0].id, 'POND-VN01');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
