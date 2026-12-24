'use strict';

const net = require('net');
const dgram = require('dgram');
const crypto = require('crypto');

const TCP_STREAM_MAX_MESSAGE_SIZE = 1024 * 1024;
const DISCOVERY_DEFAULT_PORT = 9100;
const DISCOVERY_MULTICAST_ADDR = '239.255.42.99';
const DISCOVERY_PROTOCOL_VERSION = 1;
const DISCOVERY_DEFAULT_TIMEOUT_MS = 1500;

function generateAppId() {
  return crypto.randomBytes(16).toString('hex');
}

function encodeFrame(payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  if (body.length > TCP_STREAM_MAX_MESSAGE_SIZE) {
    throw new Error(`Message exceeds max size (${TCP_STREAM_MAX_MESSAGE_SIZE} bytes)`);
  }
  const frame = Buffer.allocUnsafe(4 + body.length);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

class TcpFramedClient {
  constructor(host, port) {
    this.host = host;
    this.port = Number(port);
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.pending = [];
    this.closed = true;
    this.onCloseCallback = null;
  }

  isOpen() {
    return !this.closed && this.socket !== null && !this.socket.destroyed;
  }

  connect(timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      if (this.isOpen()) {
        resolve();
        return;
      }

      const socket = new net.Socket();
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new Error(`TCP connect timeout to ${this.host}:${this.port}`));
        }
      }, timeoutMs);

      socket.once('connect', () => {
        clearTimeout(timer);
        if (settled) {
          socket.destroy();
          return;
        }
        settled = true;
        this.socket = socket;
        this.closed = false;
        this.buffer = Buffer.alloc(0);
        this._attachListeners(socket);
        resolve();
      });

      socket.once('error', (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      socket.connect(this.port, this.host);
    });
  }

  _attachListeners(socket) {
    socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this._drainFrames();
    });

    socket.on('error', (err) => {
      this._failAllPending(err);
    });

    socket.on('close', () => {
      this.closed = true;
      this.socket = null;
      this._failAllPending(new Error('TCP connection closed'));
      if (typeof this.onCloseCallback === 'function') {
        this.onCloseCallback();
      }
    });
  }

  _drainFrames() {
    while (this.buffer.length >= 4) {
      const msgLen = this.buffer.readUInt32BE(0);
      if (msgLen > TCP_STREAM_MAX_MESSAGE_SIZE) {
        const err = new Error(`Invalid frame length: ${msgLen}`);
        this.close();
        this._failAllPending(err);
        return;
      }
      if (this.buffer.length < 4 + msgLen) {
        return;
      }
      const payload = this.buffer.subarray(4, 4 + msgLen).toString('utf8');
      this.buffer = this.buffer.subarray(4 + msgLen);

      const waiter = this.pending.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(payload);
      }
    }
  }

  _failAllPending(err) {
    while (this.pending.length > 0) {
      const waiter = this.pending.shift();
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
  }

  sendCommand(command, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      if (!this.isOpen()) {
        reject(new Error('TCP socket is not connected'));
        return;
      }
      let frame;
      try {
        frame = encodeFrame(command);
      } catch (err) {
        reject(err);
        return;
      }

      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const idx = this.pending.indexOf(waiter);
        if (idx !== -1) {
          this.pending.splice(idx, 1);
        }
        reject(new Error(`Timeout waiting for response to ${command.split(' ')[0]}`));
      }, timeoutMs);

      this.pending.push(waiter);
      this.socket.write(frame, (err) => {
        if (err) {
          const idx = this.pending.indexOf(waiter);
          if (idx !== -1) {
            this.pending.splice(idx, 1);
          }
          clearTimeout(waiter.timer);
          reject(err);
        }
      });
    });
  }

  close() {
    this.closed = true;
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch (_) {
        // ignore
      }
      this.socket = null;
    }
    this._failAllPending(new Error('Connection closed'));
  }
}

function parseScanResponse(packetText, expectedNonce, remoteAddress) {
  const cleaned = packetText.replace(/[\r\n]+$/, '');
  const parts = cleaned.split('|');
  if (parts.length < 8) {
    return null;
  }
  const [magic, version, nonce, type, id, tcpPortStr, isOnStr, ...nameParts] = parts;
  if (magic !== 'AQUACARE_HERE') return null;
  if (Number(version) !== DISCOVERY_PROTOCOL_VERSION) return null;
  if (nonce !== expectedNonce) return null;

  const tcpPort = Number(tcpPortStr);
  if (!Number.isInteger(tcpPort) || tcpPort <= 0 || tcpPort > 65535) return null;

  const isOn = isOnStr === '1' || isOnStr.toUpperCase() === 'ON' || isOnStr.toLowerCase() === 'true';
  const name = nameParts.join('|');

  return {
    type,
    id,
    name,
    ip_address: remoteAddress,
    tcp_port: tcpPort,
    is_on: isOn,
  };
}

function discoverDevices({
  discoveryPort = DISCOVERY_DEFAULT_PORT,
  timeoutMs = DISCOVERY_DEFAULT_TIMEOUT_MS,
  targetIp = null,
} = {}) {
  return new Promise((resolve, reject) => {
    const port = Number(discoveryPort) || DISCOVERY_DEFAULT_PORT;
    const timeout = Math.max(200, Math.min(10000, Number(timeoutMs) || DISCOVERY_DEFAULT_TIMEOUT_MS));
    const nonce = crypto.randomBytes(4).toString('hex');
    const scanPacket = Buffer.from(`AQUACARE_SCAN|${DISCOVERY_PROTOCOL_VERSION}|${nonce}`, 'utf8');

    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const found = new Map();
    let finished = false;

    const finish = () => {
      if (finished) return;
      finished = true;
      try {
        socket.close();
      } catch (_) {
        // ignore
      }
      resolve(Array.from(found.values()));
    };

    socket.on('error', (err) => {
      if (!finished) {
        finished = true;
        try {
          socket.close();
        } catch (_) {
          // ignore
        }
        reject(err);
      }
    });

    socket.on('message', (msg, rinfo) => {
      const parsed = parseScanResponse(msg.toString('utf8'), nonce, rinfo.address);
      if (parsed) {
        const key = parsed.id || `${parsed.ip_address}:${parsed.tcp_port}`;
        found.set(key, parsed);
      }
    });

    socket.bind(0, () => {
      try {
        socket.setBroadcast(true);
      } catch (_) {
        // ignore if unsupported
      }
      try {
        socket.setMulticastTTL(1);
        socket.setMulticastLoopback(true);
      } catch (_) {
        // ignore
      }

      const targets = [];
      if (targetIp && String(targetIp).trim()) {
        targets.push(String(targetIp).trim());
      } else {
        targets.push(DISCOVERY_MULTICAST_ADDR);
        targets.push('255.255.255.255');
        targets.push('127.255.255.255');
        targets.push('127.0.0.1');
      }

      const sendProbes = () => {
        if (finished) return;
        for (const addr of targets) {
          socket.send(scanPacket, 0, scanPacket.length, port, addr, () => {
            // ignore individual send errors (e.g. broadcast disabled on some interfaces)
          });
        }
      };

      sendProbes();
      if (timeout >= 400) {
        setTimeout(sendProbes, Math.floor(timeout / 2));
      }
      setTimeout(finish, timeout);
    });
  });
}

function parseInfoResponse(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const lines = raw.split(/\r?\n/);
  const info = {
    type: null,
    id: null,
    name: null,
    is_on: null,
    tcp_port: null,
    discovery_port: null,
  };

  for (const line of lines) {
    if (line.startsWith('Device: ')) {
      const rest = line.slice('Device: '.length).trim();
      const match = rest.match(/^([A-Z0-9_]+)/);
      if (match) info.type = match[1];
    } else if (line.startsWith('  ID             : ')) {
      info.id = line.slice('  ID             : '.length).trim() || null;
    } else if (line.startsWith('  Name           : ')) {
      info.name = line.slice('  Name           : '.length).trim() || null;
    } else if (line.startsWith('  State          : ')) {
      const stateStr = line.slice('  State          : '.length).trim().toUpperCase();
      if (stateStr === 'ON') info.is_on = true;
      else if (stateStr === 'OFF') info.is_on = false;
    } else if (line.startsWith('  TCP Port       : ')) {
      const p = Number(line.slice('  TCP Port       : '.length).trim());
      if (Number.isInteger(p) && p > 0 && p <= 65535) info.tcp_port = p;
    } else if (line.startsWith('  Discovery Port : ')) {
      const p = Number(line.slice('  Discovery Port : '.length).trim());
      if (Number.isInteger(p) && p > 0 && p <= 65535) info.discovery_port = p;
    }
  }

  if (!info.id || !info.type || !info.tcp_port) {
    return null;
  }
  return info;
}

function parseInfoDeviceId(raw) {
  const parsed = parseInfoResponse(raw);
  return parsed ? parsed.id : null;
}

function parseAuthResponse(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Empty auth response' };
  }
  if (raw.startsWith('AUTH_OK ')) {
    const token = raw.slice(8).trim();
    if (/^[0-9a-fA-F]{64}$/.test(token)) {
      return { ok: true, token };
    }
    return { ok: false, error: 'Malformed token in AUTH_OK' };
  }
  if (raw === 'AUTH_FAIL') {
    return { ok: false, error: 'Authentication failed (wrong password)' };
  }
  return { ok: false, error: raw };
}

function parseKeyValueFields(fields) {
  const map = {};
  for (const field of fields) {
    const eq = field.indexOf('=');
    if (eq !== -1) {
      map[field.slice(0, eq)] = field.slice(eq + 1);
    }
  }
  return map;
}

function parseStatusResponse(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('OK|STATUS|')) {
    return null;
  }
  const parts = raw.split('|');
  // OK|STATUS|<type>|<id>|<ON|OFF>|<tcp_port>|<discovery_port>|<name>|<kv...>
  if (parts.length < 9) {
    return null;
  }

  const type = parts[2];
  const id = parts[3];
  const isOn = parts[4] === 'ON';
  const tcpPort = Number(parts[5]);
  const discoveryPort = Number(parts[6]);
  const name = parts[7];
  const kv = parseKeyValueFields(parts.slice(8));

  let params = {};
  if (type === 'ENV_SENSOR') {
    params = {
      salinity_ppt: Number(kv.salinity),
      oxygen_mg_l: Number(kv.oxygen),
      ph: Number(kv.ph),
    };
  } else if (type === 'WATER_PUMP') {
    params = {
      flow_rate_m3_per_h: Number(kv.flow_v),
      duration_hours: Number(kv.duration_t),
    };
  } else if (type === 'AERATOR') {
    const schedules = (kv.schedules || '')
      .split(',')
      .filter(Boolean)
      .map((item) => {
        const [start, end] = item.split('-');
        return { start: start || '', end: end || '' };
      });
    params = {
      speed_rpm: Number(kv.speed_c),
      schedules,
      schedules_raw: kv.schedules || '',
    };
  } else if (type === 'PH_BALANCER') {
    const hasDosingCount = kv.dosing_count !== undefined && kv.dosing_count !== '';
    const hasLastDosedKg = kv.last_dosed_kg !== undefined && kv.last_dosed_kg !== '';
    const hasLastDosedPh = kv.last_dosed_ph !== undefined && kv.last_dosed_ph !== '';
    const hasSyncedPh = kv.has_synced_ph !== undefined && kv.has_synced_ph !== '';
    const hasDosedLowPh = kv.dosed_low_ph !== undefined && kv.dosed_low_ph !== '';
    params = {
      lime_kg: Number(kv.lime_wca),
      ph_min: Number(kv.ph_min),
      current_ph: Number(kv.current_ph),
      ...(hasSyncedPh ? { has_synced_ph: kv.has_synced_ph === '1' } : {}),
      ...(hasDosedLowPh ? { dosed_low_ph: kv.dosed_low_ph === '1' } : {}),
      ...(hasDosingCount ? { dosing_count: Number(kv.dosing_count) } : {}),
      ...(hasLastDosedKg ? { last_dosed_kg: Number(kv.last_dosed_kg) } : {}),
      ...(hasLastDosedPh ? { last_dosed_ph: Number(kv.last_dosed_ph) } : {}),
      ...(kv.dosing_state ? { dosing_state: kv.dosing_state } : {}),
    };
  } else if (type === 'AUTO_FEEDER') {
    const schedules = (kv.schedules || '')
      .split(',')
      .filter(Boolean)
      .map((item) => {
        const [time, amount] = item.split('@');
        return { time: time || '', amount_kg: Number(amount) };
      });
    params = {
      feed_kg: Number(kv.feed_wf),
      schedules,
      schedules_raw: kv.schedules || '',
      manual_count: Number(kv.manual_count || 0),
      last_manual_wf: Number(kv.last_manual_wf || 0),
    };
  } else {
    params = kv;
  }

  return {
    type,
    id,
    is_on: isOn,
    tcp_port: tcpPort,
    discovery_port: discoveryPort,
    name,
    params,
  };
}

function parseAutoLimeLogEntry(entry) {
  if (typeof entry !== 'string' || !entry.includes('[AUTO_LIME]')) {
    return null;
  }
  const tsMatch = entry.match(/^\[([^\]]+)\]/);
  const phMatch = entry.match(/\bpH=([0-9]+(?:\.[0-9]+)?)/i);
  const phMinMatch = entry.match(/\bpHmin=([0-9]+(?:\.[0-9]+)?)/i);
  const wcaMatch = entry.match(/\bWca=([0-9]+(?:\.[0-9]+)?)/i);
  const okMatch = /\bSUCCESS\b/i.test(entry);
  if (!okMatch) return null;
  return {
    timestamp: tsMatch ? tsMatch[1] : null,
    ph: phMatch ? Number(phMatch[1]) : null,
    ph_min: phMinMatch ? Number(phMinMatch[1]) : null,
    wca_kg: wcaMatch ? Number(wcaMatch[1]) : null,
    raw: entry,
  };
}

function parseLogsResponse(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('OK|LOGS|')) {
    return null;
  }
  const lines = raw.split(/\r?\n/);
  const header = lines[0].split('|');
  const count = Number(header[2] || 0);
  const totalLogged = Number(header[3] || 0);
  const entries = lines.slice(1).filter((line) => line.length > 0);
  return {
    count,
    total_logged: totalLogged,
    entries,
  };
}

function parseControlResponse(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, code: 'EMPTY_RESPONSE', raw: '' };
  }
  if (raw.startsWith('OK|')) {
    return { ok: true, fields: raw.split('|').slice(1), raw };
  }
  if (raw.startsWith('ERR|')) {
    return { ok: false, code: raw.slice(4), error: raw.slice(4), raw };
  }
  return { ok: false, code: 'UNKNOWN_RESPONSE', error: raw, raw };
}

function formatAeratorSchedules(schedules) {
  if (typeof schedules === 'string') {
    return schedules.trim();
  }
  if (Array.isArray(schedules)) {
    return schedules
      .map((w) => {
        if (typeof w === 'string') return w.trim();
        return `${w.start}-${w.end}`;
      })
      .filter(Boolean)
      .join(',');
  }
  return '';
}

module.exports = {
  TCP_STREAM_MAX_MESSAGE_SIZE,
  DISCOVERY_DEFAULT_PORT,
  DISCOVERY_MULTICAST_ADDR,
  DISCOVERY_PROTOCOL_VERSION,
  DISCOVERY_DEFAULT_TIMEOUT_MS,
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
};
