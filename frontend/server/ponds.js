'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_STORE_PATH = path.join(__dirname, 'ponds.json');
const DEFAULT_C_DB_PATH = path.resolve(__dirname, '..', '..', 'aquacare_ponds.db');

const C_DB_MAGIC = 'AQUACARE_PONDS';
const C_DB_VERSION = '1';
const C_MAX_PONDS = 32;
const C_MAX_DEVICES = 32;
const C_VALID_DEVICE_TYPES = new Set([
  'ENV_SENSOR',
  'WATER_PUMP',
  'AERATOR',
  'PH_BALANCER',
  'AUTO_FEEDER',
]);

function isValidHexAppId(value) {
  return typeof value === 'string' && /^[0-9a-fA-F]{32}$/.test(value);
}

function sanitizeCId(value, maxLen, fallback) {
  const cleaned = String(value || '')
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .slice(0, maxLen - 1);
  return cleaned || fallback;
}

function sanitizeCText(value, maxLen, fallback) {
  const ascii = String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[|\x00-\x1f\x7f-\uffff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen - 1);
  return ascii || fallback;
}

function normalizeIPv4(ip) {
  const raw = String(ip || '').trim();
  if (!raw || raw === 'localhost' || raw === '::1' || raw === '::ffff:127.0.0.1') {
    return '127.0.0.1';
  }
  const stripped = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  const parts = stripped.split('.');
  if (
    parts.length === 4 &&
    parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) >= 0 && Number(p) <= 255)
  ) {
    return stripped;
  }
  return '127.0.0.1';
}

function clamp(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function formatCNumber(val) {
  return Number(Number(val).toPrecision(6)).toString();
}

function serializeCDbContent(ponds, appId) {
  const effectiveAppId = isValidHexAppId(appId)
    ? appId.toLowerCase()
    : crypto.randomBytes(16).toString('hex');
  const lines = [`${C_DB_MAGIC}|${C_DB_VERSION}|${effectiveAppId}`];
  const seenPondIds = new Set();
  const seenDeviceIds = new Set();

  for (const pond of ponds) {
    if (seenPondIds.size >= C_MAX_PONDS) break;
    const pondId = sanitizeCId(pond.id, 32, `POND-${seenPondIds.size + 1}`);
    if (seenPondIds.has(pondId)) continue;
    seenPondIds.add(pondId);

    const name = sanitizeCText(pond.name, 64, pondId);
    const species = sanitizeCText(pond.species, 64, 'Unknown');
    const location = sanitizeCText(pond.location, 64, 'Unknown');
    const area = clamp(pond.area_m2, 0.0001, 1000000, 100);
    const depth = clamp(pond.depth_m, 0.0001, 50, 1.5);
    const salinity = clamp(pond.target_salinity, 0, 50, 15);
    const oxygen = clamp(pond.target_oxygen, 0, 20, 6);
    const phMin = clamp(pond.target_ph_min, 0, 14, 7.5);
    let phMax = clamp(pond.target_ph_max, 0, 14, 8.5);
    if (phMax < phMin) phMax = phMin;

    lines.push(
      [
        'POND',
        pondId,
        name,
        species,
        location,
        formatCNumber(area),
        formatCNumber(depth),
        formatCNumber(salinity),
        formatCNumber(oxygen),
        formatCNumber(phMin),
        formatCNumber(phMax),
      ].join('|')
    );

    const devices = Array.isArray(pond.devices) ? pond.devices : [];
    let devCount = 0;
    for (const dev of devices) {
      if (devCount >= C_MAX_DEVICES) break;
      const type = String(dev.type || '').trim().toUpperCase();
      if (!C_VALID_DEVICE_TYPES.has(type)) continue;
      const devId = sanitizeCId(dev.id, 32, '');
      if (!devId || seenDeviceIds.has(devId)) continue;
      const port = Number(dev.tcp_port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;

      seenDeviceIds.add(devId);
      devCount += 1;

      const devName = sanitizeCText(dev.name, 64, devId);
      const ip = normalizeIPv4(dev.ip_address);
      const isOn = dev.last_known_on ? '1' : '0';
      lines.push(['DEV', pondId, type, devId, devName, ip, String(port), isOn].join('|'));
    }
  }

  return `${lines.join('\n')}\n`;
}

function parseCDbContent(raw) {
  if (typeof raw !== 'string') return null;
  const rawLines = raw.split(/\r?\n/);
  let sawHeader = false;
  let appId = null;
  const ponds = [];
  const pondById = new Map();

  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line) continue;
    const fields = line.split('|');

    if (!sawHeader) {
      if (
        fields.length !== 3 ||
        fields[0] !== C_DB_MAGIC ||
        fields[1] !== C_DB_VERSION ||
        !isValidHexAppId(fields[2])
      ) {
        return null;
      }
      appId = fields[2];
      sawHeader = true;
      continue;
    }

    if (fields[0] === 'POND') {
      if (fields.length !== 11 || pondById.has(fields[1])) return null;
      const area_m2 = Number(fields[5]);
      const depth_m = Number(fields[6]);
      const target_salinity = Number(fields[7]);
      const target_oxygen = Number(fields[8]);
      const target_ph_min = Number(fields[9]);
      const target_ph_max = Number(fields[10]);
      if (
        !Number.isFinite(area_m2) ||
        area_m2 <= 0 ||
        !Number.isFinite(depth_m) ||
        depth_m <= 0 ||
        !Number.isFinite(target_salinity) ||
        !Number.isFinite(target_oxygen) ||
        !Number.isFinite(target_ph_min) ||
        !Number.isFinite(target_ph_max)
      ) {
        return null;
      }
      const pond = {
        id: fields[1],
        name: fields[2],
        species: fields[3],
        location: fields[4],
        area_m2,
        depth_m,
        target_salinity,
        target_oxygen,
        target_ph_min,
        target_ph_max,
        devices: [],
      };
      ponds.push(pond);
      pondById.set(pond.id, pond);
    } else if (fields[0] === 'DEV') {
      if (fields.length !== 8) return null;
      const pond = pondById.get(fields[1]);
      if (!pond) return null;
      const tcp_port = Number(fields[6]);
      if (!Number.isInteger(tcp_port) || tcp_port < 1 || tcp_port > 65535) return null;
      if (fields[7] !== '0' && fields[7] !== '1') return null;
      pond.devices.push({
        id: fields[3],
        type: fields[2],
        name: fields[4],
        ip_address: fields[5],
        tcp_port,
        last_known_on: fields[7] === '1',
      });
    } else {
      return null;
    }
  }

  if (!sawHeader) return null;
  return { appId, ponds };
}

function mergeWithExistingLabels(loadedPonds, existingPonds) {
  if (!Array.isArray(existingPonds) || existingPonds.length === 0) {
    return loadedPonds;
  }
  const existingById = new Map(existingPonds.map((p) => [p.id, p]));
  return loadedPonds.map((pond) => {
    const prev = existingById.get(pond.id);
    if (!prev) return pond;
    const prevDevById = new Map((prev.devices || []).map((d) => [d.id, d]));
    return {
      ...pond,
      name: sanitizeCText(prev.name, 64, prev.id) === pond.name ? prev.name : pond.name,
      species:
        sanitizeCText(prev.species, 64, 'Unknown') === pond.species ? prev.species : pond.species,
      location:
        sanitizeCText(prev.location, 64, 'Unknown') === pond.location
          ? prev.location
          : pond.location,
      devices: pond.devices.map((dev) => {
        const prevDev = prevDevById.get(dev.id);
        if (!prevDev) return dev;
        return {
          ...dev,
          name: sanitizeCText(prevDev.name, 64, prevDev.id) === dev.name ? prevDev.name : dev.name,
        };
      }),
    };
  });
}

class PondStore {
  constructor(filePath = DEFAULT_STORE_PATH, options = {}) {
    this.filePath = filePath;
    if (options && options.cDbPath !== undefined) {
      this.cDbPath = options.cDbPath;
    } else if (filePath === DEFAULT_STORE_PATH) {
      this.cDbPath = process.env.AQUACARE_PONDS_DB || DEFAULT_C_DB_PATH;
    } else {
      this.cDbPath = null;
    }
    this.cAppId = null;
    this._lastCDbMtimeMs = 0;
    this.ponds = [];
    this.load();
  }

  _readJsonFile() {
    if (!fs.existsSync(this.filePath)) return null;
    const raw = fs.readFileSync(this.filePath, 'utf8');
    const data = JSON.parse(raw);
    if (Array.isArray(data)) {
      return data;
    }
    if (data && Array.isArray(data.ponds)) {
      return data.ponds;
    }
    return [];
  }

  _writeJsonFile() {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(this.filePath, JSON.stringify({ ponds: this.ponds }, null, 2), 'utf8');
  }

  _writeCDbFile() {
    if (!this.cDbPath) return;
    try {
      const dir = path.dirname(this.cDbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      if (!isValidHexAppId(this.cAppId)) {
        this.cAppId = crypto.randomBytes(16).toString('hex');
      }
      const content = serializeCDbContent(this.ponds, this.cAppId);
      const tmpPath = `${this.cDbPath}.tmp`;
      fs.writeFileSync(tmpPath, content, 'utf8');
      fs.renameSync(tmpPath, this.cDbPath);
      this._lastCDbMtimeMs = fs.statSync(this.cDbPath).mtimeMs;
    } catch (_) {
      // Best-effort sync to C DB; do not crash JSON persistence
    }
  }

  _readCDbFile() {
    if (!this.cDbPath || !fs.existsSync(this.cDbPath)) return null;
    try {
      const raw = fs.readFileSync(this.cDbPath, 'utf8');
      return parseCDbContent(raw);
    } catch (_) {
      return null;
    }
  }

  load() {
    let jsonPonds = null;
    let jsonMtimeMs = 0;
    try {
      if (fs.existsSync(this.filePath)) {
        jsonMtimeMs = fs.statSync(this.filePath).mtimeMs;
        jsonPonds = this._readJsonFile();
      }
    } catch (_) {
      jsonPonds = [];
    }

    let cDbData = null;
    let cDbMtimeMs = 0;
    if (this.cDbPath && fs.existsSync(this.cDbPath)) {
      try {
        cDbMtimeMs = fs.statSync(this.cDbPath).mtimeMs;
        cDbData = this._readCDbFile();
      } catch (_) {
        cDbData = null;
      }
    }

    if (cDbData && cDbData.appId) {
      this.cAppId = cDbData.appId;
    }

    if (cDbData && (jsonPonds === null || cDbMtimeMs > jsonMtimeMs)) {
      this.ponds = mergeWithExistingLabels(cDbData.ponds, jsonPonds);
      this._lastCDbMtimeMs = cDbMtimeMs;
      this._writeJsonFile();
      return;
    }

    this.ponds = Array.isArray(jsonPonds) ? jsonPonds : [];
    if (this.cDbPath && (this.ponds.length > 0 || cDbData === null)) {
      this._writeCDbFile();
    } else if (cDbData) {
      this._lastCDbMtimeMs = cDbMtimeMs;
    }
  }

  syncFromCDbIfNewer() {
    if (!this.cDbPath) return false;
    try {
      if (!fs.existsSync(this.cDbPath)) return false;
      const mtimeMs = fs.statSync(this.cDbPath).mtimeMs;
      if (mtimeMs <= this._lastCDbMtimeMs) return false;
      const parsed = this._readCDbFile();
      if (!parsed) return false;
      if (parsed.appId) {
        this.cAppId = parsed.appId;
      }
      this.ponds = mergeWithExistingLabels(parsed.ponds, this.ponds);
      this._lastCDbMtimeMs = mtimeMs;
      this._writeJsonFile();
      return true;
    } catch (_) {
      return false;
    }
  }

  save() {
    this._writeJsonFile();
    this._writeCDbFile();
  }

  list() {
    this.syncFromCDbIfNewer();
    return this.ponds;
  }

  find(pondId) {
    this.syncFromCDbIfNewer();
    return this.ponds.find((p) => p.id === pondId) || null;
  }

  findDevicePond(deviceId) {
    this.syncFromCDbIfNewer();
    for (const pond of this.ponds) {
      const dev = pond.devices.find((d) => d.id === deviceId);
      if (dev) {
        return { pond, device: dev };
      }
    }
    return null;
  }

  _generateId() {
    return `POND-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  }

  create(input) {
    const name = String(input.name || '').trim();
    const species = String(input.species || '').trim();
    const location = String(input.location || '').trim();
    const area_m2 = Number(input.area_m2);
    const depth_m = Number(input.depth_m);

    if (!name || !species || !location) {
      const err = new Error('name, species, and location are required');
      err.status = 400;
      throw err;
    }
    if (!Number.isFinite(area_m2) || area_m2 <= 0) {
      const err = new Error('area_m2 must be a positive number');
      err.status = 400;
      throw err;
    }
    if (!Number.isFinite(depth_m) || depth_m <= 0) {
      const err = new Error('depth_m must be a positive number');
      err.status = 400;
      throw err;
    }

    const id = input.id ? String(input.id).trim() : this._generateId();
    if (this.find(id)) {
      const err = new Error(`Pond with id '${id}' already exists`);
      err.status = 409;
      throw err;
    }

    const target_salinity =
      input.target_salinity !== undefined ? Number(input.target_salinity) : 15.0;
    const target_oxygen =
      input.target_oxygen !== undefined ? Number(input.target_oxygen) : 6.0;
    const target_ph_min =
      input.target_ph_min !== undefined ? Number(input.target_ph_min) : 7.5;
    const target_ph_max =
      input.target_ph_max !== undefined ? Number(input.target_ph_max) : 8.5;

    if (
      !Number.isFinite(target_salinity) ||
      !Number.isFinite(target_oxygen) ||
      !Number.isFinite(target_ph_min) ||
      !Number.isFinite(target_ph_max) ||
      target_ph_min >= target_ph_max
    ) {
      const err = new Error('Invalid target water quality thresholds');
      err.status = 400;
      throw err;
    }

    const pond = {
      id,
      name,
      species,
      location,
      area_m2,
      depth_m,
      target_salinity,
      target_oxygen,
      target_ph_min,
      target_ph_max,
      devices: [],
    };

    this.ponds.push(pond);
    this.save();
    return pond;
  }

  update(pondId, input) {
    const pond = this.find(pondId);
    if (!pond) {
      const err = new Error(`Pond '${pondId}' not found`);
      err.status = 404;
      throw err;
    }

    if (input.name !== undefined) {
      const name = String(input.name).trim();
      if (!name) {
        const err = new Error('name cannot be empty');
        err.status = 400;
        throw err;
      }
      pond.name = name;
    }
    if (input.species !== undefined) {
      const species = String(input.species).trim();
      if (!species) {
        const err = new Error('species cannot be empty');
        err.status = 400;
        throw err;
      }
      pond.species = species;
    }
    if (input.location !== undefined) {
      const location = String(input.location).trim();
      if (!location) {
        const err = new Error('location cannot be empty');
        err.status = 400;
        throw err;
      }
      pond.location = location;
    }
    if (input.area_m2 !== undefined) {
      const area_m2 = Number(input.area_m2);
      if (!Number.isFinite(area_m2) || area_m2 <= 0) {
        const err = new Error('area_m2 must be a positive number');
        err.status = 400;
        throw err;
      }
      pond.area_m2 = area_m2;
    }
    if (input.depth_m !== undefined) {
      const depth_m = Number(input.depth_m);
      if (!Number.isFinite(depth_m) || depth_m <= 0) {
        const err = new Error('depth_m must be a positive number');
        err.status = 400;
        throw err;
      }
      pond.depth_m = depth_m;
    }
    if (input.target_salinity !== undefined) {
      const val = Number(input.target_salinity);
      if (!Number.isFinite(val) || val < 0) {
        const err = new Error('target_salinity must be >= 0');
        err.status = 400;
        throw err;
      }
      pond.target_salinity = val;
    }
    if (input.target_oxygen !== undefined) {
      const val = Number(input.target_oxygen);
      if (!Number.isFinite(val) || val < 0) {
        const err = new Error('target_oxygen must be >= 0');
        err.status = 400;
        throw err;
      }
      pond.target_oxygen = val;
    }

    const nextPhMin =
      input.target_ph_min !== undefined ? Number(input.target_ph_min) : pond.target_ph_min;
    const nextPhMax =
      input.target_ph_max !== undefined ? Number(input.target_ph_max) : pond.target_ph_max;
    if (!Number.isFinite(nextPhMin) || !Number.isFinite(nextPhMax) || nextPhMin >= nextPhMax) {
      const err = new Error('target_ph_min must be less than target_ph_max');
      err.status = 400;
      throw err;
    }
    pond.target_ph_min = nextPhMin;
    pond.target_ph_max = nextPhMax;

    this.save();
    return pond;
  }

  remove(pondId) {
    this.syncFromCDbIfNewer();
    const idx = this.ponds.findIndex((p) => p.id === pondId);
    if (idx === -1) {
      const err = new Error(`Pond '${pondId}' not found`);
      err.status = 404;
      throw err;
    }
    this.ponds.splice(idx, 1);
    this.save();
    return true;
  }

  assignDevice(pondId, deviceInput) {
    const pond = this.find(pondId);
    if (!pond) {
      const err = new Error(`Pond '${pondId}' not found`);
      err.status = 404;
      throw err;
    }
    const id = String(deviceInput.id || '').trim();
    if (!id) {
      const err = new Error('device id is required');
      err.status = 400;
      throw err;
    }

    const existing = this.findDevicePond(id);
    if (existing && existing.pond.id !== pondId) {
      const err = new Error(
        `Device '${id}' is already assigned to pond '${existing.pond.name}' (${existing.pond.id})`
      );
      err.status = 409;
      throw err;
    }

    const entry = {
      id,
      type: String(deviceInput.type || 'UNKNOWN'),
      name: String(deviceInput.name || id),
      ip_address: String(deviceInput.ip_address || deviceInput.host || '127.0.0.1'),
      tcp_port: Number(deviceInput.tcp_port || deviceInput.port || 9000),
      last_known_on: Boolean(deviceInput.is_on ?? deviceInput.last_known_on ?? false),
    };

    const existingIdx = pond.devices.findIndex((d) => d.id === id);
    let updated = false;
    if (existingIdx !== -1) {
      pond.devices[existingIdx] = entry;
      updated = true;
    } else {
      pond.devices.push(entry);
    }

    this.save();
    return { pond, updated };
  }

  removeDevice(pondId, deviceId) {
    const pond = this.find(pondId);
    if (!pond) {
      const err = new Error(`Pond '${pondId}' not found`);
      err.status = 404;
      throw err;
    }
    const idx = pond.devices.findIndex((d) => d.id === deviceId);
    if (idx === -1) {
      const err = new Error(`Device '${deviceId}' not found in pond '${pondId}'`);
      err.status = 404;
      throw err;
    }
    pond.devices.splice(idx, 1);
    this.save();
    return pond;
  }
}

module.exports = {
  PondStore,
  DEFAULT_STORE_PATH,
  DEFAULT_C_DB_PATH,
  serializeCDbContent,
  parseCDbContent,
};
