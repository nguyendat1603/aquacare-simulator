'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_STORE_PATH = path.join(__dirname, 'ponds.json');

class PondStore {
  constructor(filePath = DEFAULT_STORE_PATH) {
    this.filePath = filePath;
    this.ponds = [];
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        const data = JSON.parse(raw);
        if (Array.isArray(data)) {
          this.ponds = data;
        } else if (data && Array.isArray(data.ponds)) {
          this.ponds = data.ponds;
        }
      }
    } catch (_) {
      this.ponds = [];
    }
  }

  save() {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(this.filePath, JSON.stringify({ ponds: this.ponds }, null, 2), 'utf8');
  }

  list() {
    return this.ponds;
  }

  find(pondId) {
    return this.ponds.find((p) => p.id === pondId) || null;
  }

  findDevicePond(deviceId) {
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

module.exports = { PondStore, DEFAULT_STORE_PATH };
