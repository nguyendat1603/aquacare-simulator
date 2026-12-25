/* AquaCare Simulator — Web Frontend Controller */
(() => {
  'use strict';

  const SETTINGS_KEY = 'aquacare_ui_settings_v1';

  const defaultSettings = {
    pollMs: 5000,
    scanMs: 1500,
    udpPort: 9100,
    autoPoll: true,
  };

  function loadSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
      return {
        pollMs: Math.max(1000, Number(saved.pollMs) || defaultSettings.pollMs),
        scanMs: Math.max(500, Math.min(10000, Number(saved.scanMs) || defaultSettings.scanMs)),
        udpPort: Math.max(1, Math.min(65535, Number(saved.udpPort) || defaultSettings.udpPort)),
        autoPoll: saved.autoPoll !== undefined ? Boolean(saved.autoPoll) : defaultSettings.autoPoll,
      };
    } catch (_) {
      return { ...defaultSettings };
    }
  }

  function saveSettings(settings) {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch (_) {
      // ignore storage errors
    }
  }

  const state = {
    appId: 'APP-LOCAL',
    ponds: [],
    selectedPondId: null,
    sessions: new Map(), // key "host:port" -> session object
    logs: [],
    seenDeviceLogs: new Set(),
    openDrawers: new Set(),
    lastScanDevices: [],
    settings: loadSettings(),
    pollTimer: null,
    activeView: 'dashboard', // 'dashboard' | 'settings'
    authTarget: null, // { id, host, port }
    changePassTarget: null, // { id, key }
    editingPondId: null, // null = create mode
    manualDevicePondId: null, // pond ID captured when opening manual add modal
    lastNotifiedAutoLime: new Map(), // device_id -> dosing_count
    deviceDrafts: new Map(), // deviceKey -> { [field]: value }
    gridSignature: '',
    sensorActionsSig: '',
    pond3d: null,
    pond3dCollapsed: false,
    lastKpiVals: { sal: null, o2: null, ph: null },
  };

  // --- Utilities ---
  const DEVICE_TYPE_LABELS = {
    ENV_SENSOR: 'Cảm biến môi trường',
    WATER_PUMP: 'Máy bơm nước',
    AERATOR: 'Quạt sục khí',
    PH_BALANCER: 'Bộ cân bằng pH',
    AUTO_FEEDER: 'Máy cho ăn tự động',
  };

  function deviceTypeLabel(type) {
    return DEVICE_TYPE_LABELS[type] || String(type || 'Không xác định');
  }

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function nowTs() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function deviceKey(dev) {
    return `${dev.ip_address}:${dev.tcp_port}`;
  }

  function expectedIdentityFields(dev) {
    if (!dev) return {};
    return {
      expected_device_id: dev.id,
      expected_device_type: dev.type,
      expected_tcp_port: Number(dev.tcp_port),
    };
  }

  function expectedIdentityQuery(dev) {
    if (!dev) return '';
    const params = new URLSearchParams();
    if (dev.id) params.set('expected_device_id', dev.id);
    if (dev.type) params.set('expected_device_type', dev.type);
    if (dev.tcp_port !== undefined && dev.tcp_port !== null) {
      params.set('expected_tcp_port', String(Number(dev.tcp_port)));
    }
    const qs = params.toString();
    return qs ? `?${qs}` : '';
  }

  function sessionMatchesDevice(sess, dev) {
    if (!sess || !dev) return false;
    if (sess.key !== deviceKey(dev)) return false;
    if (sess.host && sess.host !== dev.ip_address) return false;
    if (sess.port !== undefined && Number(sess.port) !== Number(dev.tcp_port)) return false;
    if (dev.id && sess.device_id !== dev.id) return false;
    if (dev.type && sess.device_type !== dev.type) return false;
    return true;
  }

  function getSession(dev) {
    if (!dev) return null;
    const key = deviceKey(dev);
    const sess = state.sessions.get(key);
    if (!sess) return null;
    return sessionMatchesDevice(sess, dev) ? sess : null;
  }

  function isDeviceConnected(sess, dev = null) {
    if (!sess || sess.state !== 'CONNECTED' || sess.authenticated !== true) return false;
    if (sess.verified_identity === false) return false;
    if (dev && !sessionMatchesDevice(sess, dev)) return false;
    return true;
  }

  function clearDeviceUiCache(devId, key = null) {
    if (key) {
      state.sessions.delete(key);
      state.openDrawers.delete(key);
      state.deviceDrafts.delete(key);
    }
    for (const [sessKey, sess] of state.sessions.entries()) {
      if (devId && sess.device_id === devId) {
        state.sessions.delete(sessKey);
        state.openDrawers.delete(sessKey);
        state.deviceDrafts.delete(sessKey);
      }
    }
  }

  // --- Per-Device Dirty Draft Store (Layer A: never lose user edits during polling) ---
  function isFieldDirty(key, field) {
    const draft = state.deviceDrafts.get(key);
    return Boolean(draft && Object.prototype.hasOwnProperty.call(draft, field));
  }

  function hasDirtyDraft(key) {
    const draft = state.deviceDrafts.get(key);
    return Boolean(draft && Object.keys(draft).length > 0);
  }

  function getDraftValue(key, field, fallback) {
    const draft = state.deviceDrafts.get(key);
    if (draft && Object.prototype.hasOwnProperty.call(draft, field)) {
      return draft[field];
    }
    return fallback;
  }

  function setDraftValue(key, field, value, cardEl = null) {
    let draft = state.deviceDrafts.get(key);
    if (!draft) {
      draft = {};
      state.deviceDrafts.set(key, draft);
    }
    draft[field] = value;
    if (cardEl) {
      cardEl.classList.add('has-dirty-draft');
      const badge = cardEl.querySelector('[data-role="draft-badge"]');
      if (badge) badge.hidden = false;
      const inp = cardEl.querySelector(`[data-field="${CSS.escape(field)}"]`);
      if (inp) inp.classList.add('is-dirty');
    }
  }

  function clearDeviceDraft(key, fields = null, cardEl = null) {
    if (!fields) {
      state.deviceDrafts.delete(key);
    } else {
      const draft = state.deviceDrafts.get(key);
      if (draft) {
        for (const f of fields) delete draft[f];
        if (Object.keys(draft).length === 0) state.deviceDrafts.delete(key);
      }
    }
    const stillDirty = hasDirtyDraft(key);
    const el = cardEl || document.querySelector(`article[data-device-key="${CSS.escape(key)}"]`);
    if (el) {
      el.classList.toggle('has-dirty-draft', stillDirty);
      const badge = el.querySelector('[data-role="draft-badge"]');
      if (badge) badge.hidden = !stillDirty;
      if (!fields) {
        el.querySelectorAll('.is-dirty').forEach((inp) => inp.classList.remove('is-dirty'));
      } else {
        for (const f of fields) {
          el.querySelector(`[data-field="${CSS.escape(f)}"]`)?.classList.remove('is-dirty');
        }
      }
    }
  }

  function syncInputIfClean(cardEl, key, field, serverVal) {
    const inp = cardEl.querySelector(`[data-field="${CSS.escape(field)}"]`);
    if (!inp) return;
    if (document.activeElement === inp || isFieldDirty(key, field)) return;
    const nextStr = serverVal === undefined || serverVal === null ? '' : String(serverVal);
    if (inp.value !== nextStr) inp.value = nextStr;
  }

  function triggerValuePop(el, prevVal, nextVal) {
    if (!el || prevVal === nextVal) return;
    el.classList.remove('value-pop');
    void el.offsetWidth;
    el.classList.add('value-pop');
  }

  // --- 3D Pond Digital Twin Sync ---
  function syncPond3D() {
    if (!state.pond3d) return;
    const pond = getSelectedPond();
    if (!pond) return;
    const devices = pond.devices || [];
    const sensor = devices.find((d) => d.type === 'ENV_SENSOR') || null;
    const sensorSession = sensor ? getSession(sensor) : null;
    state.pond3d.updateState({
      pond,
      sensor,
      sensorSession,
      devices,
      sessions: state.sessions,
    });
    const sub = document.getElementById('pond3d-subtitle');
    if (sub) {
      sub.textContent = `${pond.name} · ${Number(pond.area_m2 || 0)} m² × ${Number(pond.depth_m || 0).toFixed(1)} m · ${devices.length} thiết bị`;
    }
    const hud = document.getElementById('pond3d-hud-status');
    if (hud) {
      const warn = pondHasWarning(pond);
      const onCount = devices.filter((d) => deviceIsOn(d, getSession(d))).length;
      hud.className = `pond3d-chip ${warn ? 'pond3d-chip--warn' : 'pond3d-chip--live'}`;
      hud.textContent = warn ? `CẢNH BÁO · ${onCount}/${devices.length} BẬT` : `3D TRỰC TIẾP · ${onCount}/${devices.length} BẬT`;
    }
  }

  // --- rAF-throttled 3D Mouse Tilt (auto-flattens when editing/focused) ---
  function attachCard3DTilt(container) {
    if (!container || container.dataset.tiltBound === '1') return;
    container.dataset.tiltBound = '1';
    let rafId = 0;
    let activeCard = null;
    let lastEvent = null;

    function updateTilt() {
      rafId = 0;
      if (!activeCard || !lastEvent) return;
      if (
        activeCard.matches(':focus-within') ||
        activeCard.classList.contains('has-open-drawer') ||
        activeCard.classList.contains('has-dirty-draft') ||
        activeCard.classList.contains('is-editing')
      ) {
        activeCard.classList.remove('is-tilting');
        activeCard.style.setProperty('--rx', '0deg');
        activeCard.style.setProperty('--ry', '0deg');
        return;
      }
      const rect = activeCard.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const px = (lastEvent.clientX - rect.left) / rect.width;
      const py = (lastEvent.clientY - rect.top) / rect.height;
      const ry = ((px - 0.5) * 6).toFixed(2);
      const rx = ((0.5 - py) * 5).toFixed(2);
      activeCard.classList.add('is-tilting');
      activeCard.style.setProperty('--rx', `${rx}deg`);
      activeCard.style.setProperty('--ry', `${ry}deg`);
      activeCard.style.setProperty('--gx', `${Math.round(px * 100)}%`);
      activeCard.style.setProperty('--gy', `${Math.round(py * 100)}%`);
    }

    container.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch') return;
      const card = e.target.closest('.card-3d');
      if (activeCard && activeCard !== card) {
        activeCard.classList.remove('is-tilting');
        activeCard.style.setProperty('--rx', '0deg');
        activeCard.style.setProperty('--ry', '0deg');
      }
      activeCard = card;
      lastEvent = e;
      if (card && !rafId) {
        rafId = requestAnimationFrame(updateTilt);
      }
    });

    container.addEventListener('pointerleave', () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (activeCard) {
        activeCard.classList.remove('is-tilting');
        activeCard.style.setProperty('--rx', '0deg');
        activeCard.style.setProperty('--ry', '0deg');
        activeCard = null;
      }
    });
  }

  function deviceIsOn(dev, sess) {
    if (isDeviceConnected(sess) && sess.status && typeof sess.status.is_on === 'boolean') {
      return sess.status.is_on;
    }
    return Boolean(dev.is_on ?? dev.last_known_on ?? false);
  }

  function getSelectedPond() {
    return state.ponds.find((p) => p.id === state.selectedPondId) || null;
  }

  function isValidPassword(pw) {
    return typeof pw === 'string' && pw.length >= 1 && pw.length <= 63 && /^[\x21-\x7E]+$/.test(pw) && !pw.includes('|');
  }

  function isValidTimePoint(str) {
    const m = /^(\d{2}):(\d{2})$/.exec(str);
    if (!m) return false;
    const h = Number(m[1]);
    const min = Number(m[2]);
    return h >= 0 && h <= 23 && min >= 0 && min <= 59;
  }

  function isValidAeratorScheduleList(str) {
    if (!str || !str.trim()) return false;
    const parts = str.trim().split(',');
    if (parts.length === 0 || parts.length > 8) return false;
    for (const part of parts) {
      const m = /^(\d{2}:\d{2})-(\d{2}:\d{2})$/.exec(part.trim());
      if (!m) return false;
      if (!isValidTimePoint(m[1]) || !isValidTimePoint(m[2])) return false;
      if (m[1] >= m[2]) return false;
    }
    return true;
  }

  function showToast(kind, message) {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const styles = {
      success: 'bg-success-container text-on-success-container border-success/40',
      error: 'bg-error-container text-on-error-container border-error/40',
      warning: 'bg-warning-container text-on-warning-container border-warning/40',
      info: 'bg-ocean-navy text-on-ocean-navy border-teal-accent/50',
    };
    const icons = {
      success: 'check_circle',
      error: 'error',
      warning: 'warning',
      info: 'info',
    };
    const el = document.createElement('div');
    el.className = `pointer-events-auto flex items-start gap-2.5 px-4 py-3 rounded-md border shadow-lg font-body text-body-sm transition-opacity duration-state-change ${styles[kind] || styles.info}`;
    el.innerHTML = `
      <span class="material-symbols-outlined text-title-md shrink-0" aria-hidden="true">${icons[kind] || 'info'}</span>
      <span class="flex-1 leading-snug">${esc(message)}</span>
    `;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      setTimeout(() => el.remove(), 220);
    }, kind === 'error' ? 4500 : 2800);
  }

  function showBoxMessage(id, kind, message) {
    const el = document.getElementById(id);
    if (!el) return;
    if (!message) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    const styles = {
      success: 'bg-success-container text-on-success-container border-success/30',
      error: 'bg-error-container text-on-error-container border-error/30',
      info: 'bg-primary-container text-on-primary-container border-teal-accent/30',
    };
    el.className = `px-3.5 py-2.5 rounded-md font-body text-body-sm border ${styles[kind] || styles.info}`;
    el.textContent = message;
    el.hidden = false;
  }

  async function api(method, url, body) {
    const opts = { method, headers: {} };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(url, opts);
    let data = {};
    try {
      data = await res.json();
    } catch (_) {
      data = { ok: false, error: `HTTP ${res.status}` };
    }
    if (!res.ok || data.ok === false) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = data.code;
      throw err;
    }
    return data;
  }

  async function handleDeviceApiError(err, dev, contextLabel) {
    const devId = dev?.id || 'Thiết bị';
    appendLog('ERROR', devId, `${contextLabel}: ${err.message}`);
    showToast('error', `${contextLabel}: ${err.message}`);
    if (err.status === 409 || err.code === 'DEVICE_IDENTITY_MISMATCH') {
      if (dev) clearDeviceUiCache(dev.id, deviceKey(dev));
      await loadSessions();
      renderAll();
      return;
    }
    if (err.status === 401 || err.code === 'UNAUTHENTICATED') {
      await loadSessions();
      renderAll();
      if (dev) openAuthModal(dev);
    }
  }

  function appendLog(cat, dev, msg, ts = nowTs(), dedupeKey = null) {
    if (dedupeKey) {
      if (state.seenDeviceLogs.has(dedupeKey)) return false;
      state.seenDeviceLogs.add(dedupeKey);
    }
    state.logs.unshift({ ts, dev, cat, msg });
    if (state.logs.length > 400) state.logs.length = 400;
    renderLogs();
    return true;
  }

  function parseDeviceLogLine(line, fallbackDevId) {
    const m = /^\[([^\]]+)\]\s+\[([^\]]+)\]\s+\[([^\]]+)\]\s*(.*)$/.exec(line);
    if (!m) {
      return { ts: nowTs(), dev: fallbackDevId, cat: 'DEVICE', msg: line };
    }
    return { ts: m[1], dev: m[2], cat: m[3], msg: m[4] };
  }

  // --- Data Sync ---
  async function loadHealth() {
    try {
      const res = await api('GET', '/api/health');
      state.appId = res.app_id || 'APP-LOCAL';
      document.getElementById('controller-app-id').textContent = state.appId;
      document.getElementById('settings-app-id').value = state.appId;
    } catch (err) {
      appendLog('ERROR', 'SYS-CTRL', `Không thể kết nối bridge: ${err.message}`);
      showToast('error', `Không thể kết nối bridge: ${err.message}`);
    }
  }

  async function loadPonds() {
    const res = await api('GET', '/api/ponds');
    state.ponds = Array.isArray(res.ponds) ? res.ponds : [];
    if (!state.selectedPondId || !state.ponds.some((p) => p.id === state.selectedPondId)) {
      state.selectedPondId = state.ponds.length > 0 ? state.ponds[0].id : null;
    }
    updateScannerPondOptions();
  }

  function notifyPhAutoLimeIfNew(devId, phSync) {
    if (!devId || !phSync || phSync.operational_state !== 'DOSED') return false;
    const count = Number(phSync.dosing_count) || 0;
    const kg = Number(phSync.last_dosed_kg) || 0;
    if (count <= 0 || kg <= 0) return false;
    const prevCount = state.lastNotifiedAutoLime.get(devId) || 0;
    if (!phSync.just_dosed && count <= prevCount) return false;
    if (count <= prevCount && prevCount > 0) return false;
    state.lastNotifiedAutoLime.set(devId, count);
    const phText = typeof phSync.last_dosed_ph === 'number' ? phSync.last_dosed_ph.toFixed(2) : (typeof phSync.sensor_ph === 'number' ? phSync.sensor_ph.toFixed(2) : '--');
    const phMinText = typeof phSync.pond_ph_min === 'number' ? phSync.pond_ph_min.toFixed(2) : '--';
    const msg = `Tự động phun ${kg.toFixed(1)} kg vôi (pH=${phText} < pHmin=${phMinText}, lần #${count})`;
    appendLog('AUTO_LIME', devId, msg, phSync.last_dosed_at || nowTs());
    showToast('success', `${devId}: ${msg}`);
    if (state.pond3d) {
      state.pond3d.triggerLime(kg, devId);
    }
    return true;
  }

  async function loadSessions() {
    try {
      const res = await api('GET', '/api/sessions');
      state.sessions.clear();
      for (const s of res.sessions || []) {
        state.sessions.set(s.key, s);
        if (s.device_type === 'PH_BALANCER' && s.ph_sync) {
          notifyPhAutoLimeIfNew(s.device_id, s.ph_sync);
        }
      }
    } catch (_) {
      // ignore transient errors
    }
  }

  async function refreshDeviceStatus(key, silent = false, dev = null) {
    try {
      const qs = expectedIdentityQuery(dev);
      const res = await api('GET', `/api/devices/${encodeURIComponent(key)}/status${qs}`);
      const sess = state.sessions.get(key);
      if (sess) {
        if (res.status) sess.status = res.status;
        if (res.ph_sync !== undefined) {
          sess.ph_sync = res.ph_sync;
          notifyPhAutoLimeIfNew(sess.device_id || dev?.id, res.ph_sync);
        }
      }
      if (dev?.type === 'ENV_SENSOR') {
        await loadSessions();
      }
      renderTelemetry();
      renderDevicesGrid();
      renderSidebar();
      if (!silent) {
        const msg = `Đã đồng bộ trạng thái (${res.status?.is_on ? 'BẬT' : 'TẮT'})`;
        appendLog('STATUS', res.status?.id || key, msg);
        showToast('success', `${res.status?.id || key}: ${msg}`);
      }
      return res.status;
    } catch (err) {
      if (!silent) {
        await handleDeviceApiError(err, dev, 'Lỗi đọc trạng thái');
      } else if (err.status === 401 || err.status === 409 || err.code === 'DEVICE_IDENTITY_MISMATCH') {
        if (err.status === 409 || err.code === 'DEVICE_IDENTITY_MISMATCH') {
          appendLog('ERROR', dev?.id || key, `Phiên bị hủy do sai danh tính thiết bị: ${err.message}`);
          if (dev) clearDeviceUiCache(dev.id, key);
        }
        await loadSessions();
        renderTelemetry();
        renderDevicesGrid();
        renderSidebar();
      }
      return null;
    }
  }

  async function pollConnectedDevices() {
    if (!state.settings.autoPoll) return;
    const pond = getSelectedPond();
    if (!pond) return;
    await loadSessions();
    const sensor = (pond.devices || []).find((d) => d.type === 'ENV_SENSOR');
    if (sensor) {
      const sess = getSession(sensor);
      if (isDeviceConnected(sess, sensor)) {
        await refreshDeviceStatus(sess.key, true, sensor);
        return;
      }
    }
    renderTelemetry();
    renderDevicesGrid();
    renderSidebar();
  }

  function restartPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    if (state.settings.autoPoll) {
      state.pollTimer = setInterval(pollConnectedDevices, Math.max(1000, state.settings.pollMs));
    }
  }

  // --- View Switching ---
  function switchView(view) {
    state.activeView = view;
    document.getElementById('view-dashboard').hidden = view !== 'dashboard';
    document.getElementById('view-settings').hidden = view !== 'settings';
    if (state.pond3d) {
      state.pond3d.setPaused(view !== 'dashboard' || state.pond3dCollapsed);
      if (view === 'dashboard' && !state.pond3dCollapsed) {
        requestAnimationFrame(() => state.pond3d?.resize());
      }
    }
    const navSettings = document.getElementById('nav-settings');
    if (view === 'settings') {
      syncSettingsInputs();
      navSettings.classList.add('is-active', 'bg-ocean-navy-hover', 'border', 'border-teal-accent/50', 'text-on-ocean-navy');
      navSettings.classList.remove('text-ocean-navy-muted');
    } else {
      navSettings.classList.remove('is-active', 'bg-ocean-navy-hover', 'border', 'border-teal-accent/50', 'text-on-ocean-navy');
      navSettings.classList.add('text-ocean-navy-muted');
    }
  }

  function syncSettingsInputs() {
    document.getElementById('settings-poll-ms').value = state.settings.pollMs;
    document.getElementById('settings-scan-ms').value = state.settings.scanMs;
    document.getElementById('settings-udp-port').value = state.settings.udpPort;
    document.getElementById('settings-auto-poll').checked = state.settings.autoPoll;
  }

  // --- Rendering ---
  function renderAll() {
    renderSidebar();
    const pond = getSelectedPond();
    const hasPond = Boolean(pond);
    document.getElementById('empty-pond-state').hidden = hasPond;
    const pond3dSec = document.getElementById('pond3d-section');
    if (pond3dSec) pond3dSec.hidden = !hasPond;
    document.getElementById('telemetry-section').hidden = !hasPond;
    document.getElementById('devices-section').hidden = !hasPond;

    if (hasPond) {
      renderHeader();
      renderTelemetry();
      renderDevicesGrid();
      updateLogFilterOptions();
      syncPond3D();
    } else {
      document.title = 'AquaCare Simulator — Bộ Điều Khiển Ao Nuôi';
      document.getElementById('pond-title').textContent = 'Chưa có ao nuôi';
      document.getElementById('pond-id').textContent = '—';
      document.getElementById('pond-location').textContent = '—';
      document.getElementById('pond-dims').textContent = '—';
      document.getElementById('thresh-salinity').textContent = '—';
      document.getElementById('thresh-oxygen').textContent = '—';
      document.getElementById('thresh-ph').textContent = '—';
      updateLogFilterOptions();
    }
    renderLogs();
  }

  function pondHasWarning(pond) {
    const sensor = (pond.devices || []).find((d) => d.type === 'ENV_SENSOR');
    if (sensor) {
      const sess = getSession(sensor);
      const params = sess?.status?.params;
      if (params) {
        const o2Low = typeof params.oxygen_mg_l === 'number' && params.oxygen_mg_l < (pond.target_oxygen ?? 5.0);
        const phBad = typeof params.ph === 'number' && (params.ph < (pond.target_ph_min ?? 7.0) || params.ph > (pond.target_ph_max ?? 8.5));
        if (o2Low || phBad) return true;
      }
    }
    for (const d of pond.devices || []) {
      if (d.type === 'PH_BALANCER') {
        const sess = getSession(d);
        const p = sess?.status?.params;
        if (p && typeof p.current_ph === 'number' && typeof p.ph_min === 'number' && p.current_ph < p.ph_min) {
          return true;
        }
      }
    }
    return false;
  }

  function renderSidebar() {
    const nav = document.getElementById('pond-list');
    if (state.ponds.length === 0) {
      nav.innerHTML = `<p class="px-2 py-2 font-body text-body-sm text-ocean-navy-muted">Chưa có ao nào.</p>`;
      return;
    }
    nav.innerHTML = state.ponds.map((p) => {
      const active = p.id === state.selectedPondId && state.activeView === 'dashboard';
      const warn = pondHasWarning(p);
      const dotClass = warn ? 'bg-warning' : 'bg-success';
      const btnClass = active
        ? 'bg-ocean-navy-hover border-teal-accent/50'
        : 'border-transparent hover:bg-ocean-navy-hover';
      const badgeClass = active
        ? 'bg-ocean-navy border border-ocean-navy-border text-on-ocean-navy'
        : 'bg-ocean-navy-hover text-ocean-navy-muted';
      const devCount = (p.devices || []).length;
      return `
        <button type="button" data-pond-id="${esc(p.id)}" class="pond-nav-btn pond-nav-pill ${active ? 'is-active' : ''} w-full text-left px-3 py-2.5 rounded border ${btnClass} flex items-center justify-between gap-2 transition-colors duration-state-change cursor-pointer">
          <div class="flex items-center gap-2.5 min-w-0">
            <span class="status-orb ${warn ? 'status-orb--warn' : 'status-orb--ok'} w-2.5 h-2.5 rounded-full ${dotClass} shrink-0"></span>
            <div class="flex flex-col min-w-0">
              <span class="font-title text-title-sm text-on-ocean-navy truncate">${esc(p.name)}</span>
              <span class="font-body text-body-sm text-ocean-navy-muted truncate">${esc(p.species || '—')}</span>
            </div>
          </div>
          <span class="px-2 py-0.5 rounded-full ${badgeClass} font-mono text-mono-sm tabular-nums shrink-0">${devCount}</span>
        </button>
      `;
    }).join('');

    nav.querySelectorAll('.pond-nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selectedPondId = btn.dataset.pondId;
        updateScannerPondOptions(state.selectedPondId);
        switchView('dashboard');
        renderAll();
        const pond = getSelectedPond();
        if (pond) appendLog('SYSTEM', pond.id, `Đã chuyển ngữ cảnh sang ${pond.name}`);
      });
    });
  }

  function renderHeader() {
    const p = getSelectedPond();
    if (!p) return;
    const area = Number(p.area_m2 || 0);
    const depth = Number(p.depth_m || 0);
    const vol = Math.round(area * depth);
    document.title = `${p.name} — AquaCare Simulator`;
    document.getElementById('pond-title').textContent = `${p.name} — ${p.species || 'Ao nuôi'}`;
    document.getElementById('pond-id').textContent = p.id;
    document.getElementById('pond-location').textContent = p.location || 'Chưa cập nhật vị trí';
    document.getElementById('pond-dims').textContent = `${area} m² · sâu ${depth.toFixed(1)} m · ${vol} m³`;
    document.getElementById('thresh-salinity').textContent = `${Number(p.target_salinity ?? 20).toFixed(1)} ppt`;
    document.getElementById('thresh-oxygen').textContent = `≥ ${Number(p.target_oxygen ?? 6.5).toFixed(1)} mg/L`;
    document.getElementById('thresh-ph').textContent = `${Number(p.target_ph_min ?? 7.0).toFixed(1)} – ${Number(p.target_ph_max ?? 8.0).toFixed(1)}`;
  }

  function setKpiBadge(el, ok, okText, warnText) {
    if (ok === null) {
      el.className = 'px-2 py-0.5 rounded-full bg-surface-subtle text-on-surface-muted font-label text-label-sm';
      el.textContent = 'Chờ dữ liệu';
    } else if (ok) {
      el.className = 'px-2 py-0.5 rounded-full bg-success-container text-on-success-container font-label text-label-sm';
      el.textContent = okText;
    } else {
      el.className = 'px-2 py-0.5 rounded-full bg-warning-container text-on-warning-container font-label text-label-sm';
      el.textContent = warnText;
    }
  }

  function renderTelemetry() {
    const p = getSelectedPond();
    if (!p) return;
    const targetSal = Number(p.target_salinity ?? 20);
    const targetO2 = Number(p.target_oxygen ?? 6.5);
    const targetPhMin = Number(p.target_ph_min ?? 7.0);
    const targetPhMax = Number(p.target_ph_max ?? 8.0);

    document.getElementById('kpi-salinity-target').textContent = `Mục tiêu: ${targetSal.toFixed(1)} ppt`;
    document.getElementById('kpi-oxygen-target').textContent = `Mục tiêu: ≥ ${targetO2.toFixed(1)} mg/L`;
    document.getElementById('kpi-ph-target').textContent = `Mục tiêu: ${targetPhMin.toFixed(1)} – ${targetPhMax.toFixed(1)}`;

    const sensor = (p.devices || []).find((d) => d.type === 'ENV_SENSOR');
    const badgeEl = document.getElementById('sensor-badge');
    const statusEl = document.getElementById('sensor-status-badge');
    const actionsEl = document.getElementById('sensor-actions');

    if (!sensor) {
      badgeEl.textContent = `${deviceTypeLabel('ENV_SENSOR')} · Chưa gán`;
      if (state.sensorActionsSig !== 'NONE') {
        state.sensorActionsSig = 'NONE';
        actionsEl.innerHTML = '';
      }
      statusEl.className = 'status-pill-3d inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-surface-subtle text-on-surface-muted';
      statusEl.innerHTML = `<span class="w-2 h-2 rounded-full bg-on-surface-muted"></span><span class="font-label text-label-sm">CHƯA CÓ CẢM BIẾN</span>`;
      document.getElementById('kpi-salinity').textContent = '-- ppt';
      document.getElementById('kpi-oxygen').textContent = '-- mg/L';
      document.getElementById('kpi-ph').textContent = '--';
      document.getElementById('kpi-salinity-bar').style.width = '0%';
      document.getElementById('kpi-oxygen-bar').style.width = '0%';
      document.getElementById('kpi-ph-bar').style.width = '0%';
      setKpiBadge(document.getElementById('kpi-salinity-badge'), null);
      setKpiBadge(document.getElementById('kpi-oxygen-badge'), null);
      setKpiBadge(document.getElementById('kpi-ph-badge'), null);
      syncPond3D();
      return;
    }

    const sess = getSession(sensor);
    const connected = isDeviceConnected(sess);
    const isOn = deviceIsOn(sensor, sess);
    const key = sess ? sess.key : deviceKey(sensor);

    badgeEl.textContent = `${deviceTypeLabel(sensor.type)} · ${sensor.id} · ${sensor.ip_address}:${sensor.tcp_port}` +
      (connected && sess.token_prefix ? ` · token ${sess.token_prefix}` : '');

    const sensorSig = `${p.id}|${sensor.id}|${key}|${connected}|${isOn}`;
    if (sensorSig !== state.sensorActionsSig) {
      state.sensorActionsSig = sensorSig;
      actionsEl.innerHTML = `
      <div class="flex items-center gap-1.5 mr-1">
        <span class="font-mono text-mono-sm ${isOn ? 'text-success' : 'text-on-surface-muted'}">${isOn ? 'BẬT' : 'TẮT'}</span>
        <button type="button" role="switch" aria-checked="${isOn}" data-action="sensor-power" title="Bật/Tắt cảm biến" class="switch-3d relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent ${isOn ? 'bg-success is-on' : 'bg-outline'} transition-colors duration-state-change">
          <span class="switch-3d-thumb pointer-events-none inline-block h-5 w-5 transform rounded-full bg-surface-card shadow-sm transition-transform duration-state-change ${isOn ? 'translate-x-5' : 'translate-x-0'}"></span>
        </button>
      </div>
      ${connected
        ? `
          <button type="button" data-action="sensor-refresh" title="Đọc thông số ngay (GET_STATUS)" class="btn-3d inline-flex items-center gap-1 px-2.5 py-1 rounded bg-surface-card border border-outline text-on-surface hover:bg-surface-subtle font-label text-label-sm cursor-pointer">
            <span class="material-symbols-outlined text-body-md">refresh</span><span>Đọc Ngay</span>
          </button>
          <button type="button" data-action="sensor-disconnect" title="Ngắt kết nối" class="btn-3d-icon inline-flex items-center justify-center w-8 h-8 rounded bg-surface-subtle text-on-surface-muted hover:text-error hover:bg-error-container cursor-pointer">
            <span class="material-symbols-outlined text-body-lg">link_off</span>
          </button>
        `
        : `
          <button type="button" data-action="sensor-connect" class="btn-3d-primary inline-flex items-center gap-1 px-3 py-1 rounded bg-primary text-on-primary hover:bg-on-primary-container font-label text-label-sm cursor-pointer">
            <span class="material-symbols-outlined text-body-md">lan</span><span>Kết Nối Cảm Biến</span>
          </button>
        `
      }
      <button type="button" data-action="sensor-detail" title="Xem chi tiết INFO & STATUS" class="btn-3d-icon inline-flex items-center justify-center w-8 h-8 rounded bg-surface-subtle text-on-surface-muted hover:text-on-surface hover:bg-outline-variant cursor-pointer">
        <span class="material-symbols-outlined text-body-lg">info</span>
      </button>
      <button type="button" data-action="sensor-pass" title="Đổi mật khẩu" class="btn-3d-icon inline-flex items-center justify-center w-8 h-8 rounded bg-surface-subtle text-on-surface-muted hover:text-on-surface hover:bg-outline-variant cursor-pointer">
        <span class="material-symbols-outlined text-body-lg">key</span>
      </button>
      <button type="button" data-action="sensor-logs" title="Xem nhật ký" class="btn-3d-icon inline-flex items-center justify-center w-8 h-8 rounded bg-surface-subtle text-on-surface-muted hover:text-on-surface hover:bg-outline-variant cursor-pointer">
        <span class="material-symbols-outlined text-body-lg">terminal</span>
      </button>
      <button type="button" data-action="sensor-remove" title="Gỡ khỏi ao" class="btn-3d-icon inline-flex items-center justify-center w-8 h-8 rounded bg-surface-subtle text-on-surface-muted hover:text-error hover:bg-error-container cursor-pointer">
        <span class="material-symbols-outlined text-body-lg">delete_outline</span>
      </button>
    `;

      const findLivePrimarySensor = () => (getSelectedPond()?.devices || []).find((x) => x.type === 'ENV_SENSOR') || null;

      actionsEl.querySelector('[data-action="sensor-connect"]')?.addEventListener('click', () => {
        const liveSensor = findLivePrimarySensor();
        if (liveSensor) openAuthModal(liveSensor);
      });
      actionsEl.querySelector('[data-action="sensor-refresh"]')?.addEventListener('click', () => {
        const liveSensor = findLivePrimarySensor();
        if (!liveSensor) return;
        const liveSess = getSession(liveSensor);
        const liveKey = liveSess ? liveSess.key : deviceKey(liveSensor);
        refreshDeviceStatus(liveKey, false, liveSensor);
      });
      actionsEl.querySelector('[data-action="sensor-disconnect"]')?.addEventListener('click', () => {
        const liveSensor = findLivePrimarySensor();
        if (!liveSensor) return;
        const liveSess = getSession(liveSensor);
        const liveKey = liveSess ? liveSess.key : deviceKey(liveSensor);
        disconnectDevice(liveKey, liveSensor.id);
      });
      actionsEl.querySelector('[data-action="sensor-power"]')?.addEventListener('click', async () => {
        const liveSensor = findLivePrimarySensor();
        if (!liveSensor) return;
        const liveSess = getSession(liveSensor);
        const liveConnected = isDeviceConnected(liveSess, liveSensor);
        if (!liveConnected) {
          showToast('warning', 'Cần kết nối & xác thực cảm biến trước khi bật/tắt.');
          openAuthModal(liveSensor);
          return;
        }
        const liveIsOn = deviceIsOn(liveSensor, liveSess);
        const nextPower = liveIsOn ? 'OFF' : 'ON';
        try {
          const res = await api('POST', `/api/devices/${encodeURIComponent(liveSess.key)}/power`, {
            power: nextPower,
            ...expectedIdentityFields(liveSensor),
          });
          if (res.status) liveSess.status = res.status;
          liveSensor.last_known_on = nextPower === 'ON';
          appendLog('CONTROL', liveSensor.id, `Đã chuyển nguồn cảm biến sang ${nextPower === 'ON' ? 'BẬT' : 'TẮT'}`);
          showToast('success', `${liveSensor.id}: ${nextPower === 'ON' ? 'Đã BẬT' : 'Đã TẮT'}`);
          await loadSessions();
          renderTelemetry();
          renderDevicesGrid();
          renderSidebar();
        } catch (err) {
          await handleDeviceApiError(err, liveSensor, 'Lỗi bật/tắt cảm biến');
        }
      });
      actionsEl.querySelector('[data-action="sensor-detail"]')?.addEventListener('click', () => {
        const liveSensor = findLivePrimarySensor();
        if (liveSensor) openDeviceDetailModal(liveSensor, getSession(liveSensor));
      });
      actionsEl.querySelector('[data-action="sensor-pass"]')?.addEventListener('click', () => {
        const liveSensor = findLivePrimarySensor();
        if (!liveSensor) return;
        const liveSess = getSession(liveSensor);
        if (!isDeviceConnected(liveSess, liveSensor)) {
          showToast('warning', 'Cần kết nối cảm biến trước khi đổi mật khẩu.');
          openAuthModal(liveSensor);
          return;
        }
        openChangePassModal(liveSensor, liveSess.key);
      });
      actionsEl.querySelector('[data-action="sensor-logs"]')?.addEventListener('click', async () => {
        const liveSensor = findLivePrimarySensor();
        if (!liveSensor) return;
        const liveSess = getSession(liveSensor);
        document.getElementById('log-device-filter').value = liveSensor.id;
        toggleLogsPanel(true);
        document.getElementById('activity-logs-panel').scrollIntoView({ behavior: 'smooth' });
        if (isDeviceConnected(liveSess, liveSensor)) {
          await fetchDeviceLogs(liveSess.key, liveSensor.id, liveSensor);
        } else {
          showToast('warning', 'Cần kết nối cảm biến để tải nhật ký từ thiết bị.');
        }
        renderLogs();
      });
      actionsEl.querySelector('[data-action="sensor-remove"]')?.addEventListener('click', async () => {
        const livePond = getSelectedPond();
        const liveSensor = findLivePrimarySensor();
        if (livePond && liveSensor) await removeDeviceFromPond(livePond, liveSensor.id);
      });
    }

    if (connected) {
      statusEl.className = 'status-pill-3d inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-success-container text-on-success-container';
      statusEl.innerHTML = `<span class="w-2 h-2 rounded-full bg-success"></span><span class="font-label text-label-sm">ĐÃ KẾT NỐI</span>`;
    } else {
      statusEl.className = 'status-pill-3d inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-surface-subtle text-on-surface-muted';
      statusEl.innerHTML = `<span class="w-2 h-2 rounded-full bg-on-surface-muted"></span><span class="font-label text-label-sm">CHƯA KẾT NỐI</span>`;
    }

    const params = sess?.status?.params;
    if (connected && params && typeof params.salinity_ppt === 'number') {
      const sal = params.salinity_ppt;
      const o2 = params.oxygen_mg_l;
      const ph = params.ph;
      const salStr = `${sal.toFixed(1)} ppt`;
      const o2Str = `${o2.toFixed(1)} mg/L`;
      const phStr = ph.toFixed(2);

      const salEl = document.getElementById('kpi-salinity');
      const o2El = document.getElementById('kpi-oxygen');
      const phEl = document.getElementById('kpi-ph');
      salEl.textContent = salStr;
      o2El.textContent = o2Str;
      phEl.textContent = phStr;
      triggerValuePop(salEl, state.lastKpiVals.sal, salStr);
      triggerValuePop(o2El, state.lastKpiVals.o2, o2Str);
      triggerValuePop(phEl, state.lastKpiVals.ph, phStr);
      state.lastKpiVals = { sal: salStr, o2: o2Str, ph: phStr };

      document.getElementById('kpi-salinity-bar').style.width = `${Math.max(0, Math.min(100, (sal / 40) * 100))}%`;
      document.getElementById('kpi-oxygen-bar').style.width = `${Math.max(0, Math.min(100, (o2 / 12) * 100))}%`;
      document.getElementById('kpi-ph-bar').style.width = `${Math.max(0, Math.min(100, ((ph - 5) / 5) * 100))}%`;

      const salOk = Math.abs(sal - targetSal) <= 5;
      const o2Ok = o2 >= targetO2;
      const phOk = ph >= targetPhMin && ph <= targetPhMax;
      setKpiBadge(document.getElementById('kpi-salinity-badge'), salOk, 'Đạt Ngưỡng', 'Lệch Ngưỡng');
      setKpiBadge(document.getElementById('kpi-oxygen-badge'), o2Ok, 'Tối Ưu', 'O₂ Thấp');
      setKpiBadge(document.getElementById('kpi-ph-badge'), phOk, 'Cân Bằng', 'Cảnh Báo pH');
      document.getElementById('kpi-card-salinity')?.classList.toggle('kpi-3d--warn', !salOk);
      document.getElementById('kpi-card-oxygen')?.classList.toggle('kpi-3d--warn', !o2Ok);
      document.getElementById('kpi-card-ph')?.classList.toggle('kpi-3d--warn', !phOk);
    } else {
      document.getElementById('kpi-salinity').textContent = '-- ppt';
      document.getElementById('kpi-oxygen').textContent = '-- mg/L';
      document.getElementById('kpi-ph').textContent = '--';
      state.lastKpiVals = { sal: null, o2: null, ph: null };
      document.getElementById('kpi-salinity-bar').style.width = '0%';
      document.getElementById('kpi-oxygen-bar').style.width = '0%';
      document.getElementById('kpi-ph-bar').style.width = '0%';
      setKpiBadge(document.getElementById('kpi-salinity-badge'), null);
      setKpiBadge(document.getElementById('kpi-oxygen-badge'), null);
      setKpiBadge(document.getElementById('kpi-ph-badge'), null);
      document.getElementById('kpi-card-salinity')?.classList.remove('kpi-3d--warn');
      document.getElementById('kpi-card-oxygen')?.classList.remove('kpi-3d--warn');
      document.getElementById('kpi-card-ph')?.classList.remove('kpi-3d--warn');
    }
    syncPond3D();
  }

  function computePhCardModel(dev, sess, connected, isOn, params) {
    const pond = getSelectedPond();
    const phSync = sess?.ph_sync || null;
    const wca = params.lime_kg;
    const phMin = phSync?.pond_ph_min !== undefined && phSync?.pond_ph_min !== null
      ? Number(phSync.pond_ph_min)
      : (pond?.target_ph_min !== undefined ? Number(pond.target_ph_min) : params.ph_min);

    const primarySensor = (pond?.devices || []).find((d) => d.type === 'ENV_SENSOR');
    const sensorSess = primarySensor ? getSession(primarySensor) : null;
    const sensorConnected = phSync ? Boolean(phSync.sensor_connected) : isDeviceConnected(sensorSess, primarySensor);
    const sensorOn = phSync ? Boolean(phSync.sensor_on) : (sensorConnected && deviceIsOn(primarySensor, sensorSess));
    const sensorPh = phSync && typeof phSync.sensor_ph === 'number'
      ? phSync.sensor_ph
      : (sensorConnected && sensorOn && typeof sensorSess?.status?.params?.ph === 'number'
          ? sensorSess.status.params.ph
          : null);

    const opState = !connected
      ? 'DISCONNECTED'
      : (phSync?.operational_state || (!isOn ? 'OFF' : (!sensorConnected || !sensorOn || sensorPh === null ? 'NO_SENSOR' : 'WAITING_SYNC')));
    let opBadgeClass = 'bg-surface-subtle text-on-surface-muted border-outline-variant';
    let opIcon = 'pause_circle';
    let opText = 'Thiết bị đang tắt';
    if (opState === 'DISCONNECTED') {
      opBadgeClass = 'bg-surface-subtle text-on-surface-muted border-outline-variant';
      opIcon = 'link_off';
      opText = 'Chưa kết nối thiết bị';
    } else if (opState === 'OFF') {
      opBadgeClass = 'bg-surface-subtle text-on-surface-muted border-outline-variant';
      opIcon = 'power_settings_new';
      opText = 'Thiết bị đang tắt';
    } else if (opState === 'NO_SENSOR') {
      opBadgeClass = 'bg-surface-subtle text-on-surface-muted border-outline-variant';
      opIcon = 'sensors_off';
      opText = 'Chưa có dữ liệu cảm biến';
    } else if (opState === 'DEVICE_OUTDATED') {
      opBadgeClass = 'bg-warning-container text-on-warning-container border-warning/40';
      opIcon = 'warning';
      opText = 'device_server đang chạy bản cũ — cần biên dịch & khởi động lại';
    } else if (opState === 'SYNC_ERROR') {
      opBadgeClass = 'bg-error-container text-on-error-container border-error/30';
      opIcon = 'error';
      opText = `Lỗi đồng bộ: ${phSync?.sync_error || 'Không xác định'}`;
    } else if (opState === 'WAITING_SYNC') {
      opBadgeClass = 'bg-primary-container/60 text-on-primary-container border-teal-accent/30';
      opIcon = 'sync';
      opText = 'Đang chờ đồng bộ thông số';
    } else if (opState === 'MONITORING') {
      opBadgeClass = 'bg-success-container text-on-success-container border-success/30';
      opIcon = 'verified';
      opText = 'Đang giám sát — chưa cần phun vôi';
    } else if (opState === 'DOSING') {
      opBadgeClass = 'bg-primary-container text-on-primary-container border-teal-accent/40';
      opIcon = 'science';
      opText = 'Đang phun vôi';
    } else if (opState === 'DOSED' && phSync && Number(phSync.dosing_count) > 0 && Number(phSync.last_dosed_kg) > 0) {
      opBadgeClass = 'bg-success-container text-on-success-container border-success/40';
      opIcon = 'check_circle';
      opText = `Đã phun ${Number(phSync.last_dosed_kg).toFixed(1)} kg vôi`;
    } else {
      opBadgeClass = 'bg-primary-container/60 text-on-primary-container border-teal-accent/30';
      opIcon = 'sync';
      opText = 'Đang chờ đồng bộ thông số';
    }
    return { wca, phMin, sensorPh, opState, opBadgeClass, opIcon, opText };
  }

  function renderDevicesGrid() {
    const pond = getSelectedPond();
    const grid = document.getElementById('devices-grid');
    const countEl = document.getElementById('devices-count');
    if (!pond) return;

    const allDevices = pond.devices || [];
    const primarySensor = allDevices.find((d) => d.type === 'ENV_SENSOR');
    const gridDevices = allDevices.filter((d) => d !== primarySensor);

    countEl.textContent = `${gridDevices.length} thiết bị điều khiển đã gán`;

    if (gridDevices.length === 0) {
      state.gridSignature = 'EMPTY';
      grid.innerHTML = `
        <div class="lg:col-span-2 bg-surface-card border border-dashed border-outline rounded-md p-8 text-center flex flex-col items-center gap-2">
          <span class="material-symbols-outlined text-headline-lg text-on-surface-muted">devices_other</span>
          <p class="font-body text-body-md text-on-surface-muted">Chưa có thiết bị chấp hành nào trong ao này. Dùng "Quét Thiết Bị (UDP)" hoặc "Thêm Thủ Công" để thêm thiết bị.</p>
        </div>
      `;
      syncPond3D();
      return;
    }

    const sig = `${pond.id}::` + gridDevices.map((d) => `${deviceKey(d)}|${d.type}`).join(';;');
    const existingCards = grid.querySelectorAll('article[data-device-key]');
    if (sig === state.gridSignature && existingCards.length === gridDevices.length) {
      // Layer B: Surgical in-place DOM patching — ZERO grid.innerHTML teardown!
      for (const dev of gridDevices) {
        const k = deviceKey(dev);
        const cardEl = grid.querySelector(`article[data-device-key="${CSS.escape(k)}"]`);
        if (cardEl) patchDeviceCard(cardEl, dev);
      }
      syncPond3D();
      return;
    }

    state.gridSignature = sig;
    grid.innerHTML = gridDevices.map((dev) => renderDeviceCard(dev)).join('');
    bindDeviceCardEvents(grid);
    attachCard3DTilt(grid);
    syncPond3D();
  }

  function patchDeviceCard(cardEl, dev) {
    const sess = getSession(dev);
    const connected = isDeviceConnected(sess, dev);
    const key = deviceKey(dev);
    const isOn = deviceIsOn(dev, sess);
    const params = sess?.status?.params || {};
    const drawerOpen = state.openDrawers.has(key);
    const dirty = hasDirtyDraft(key);

    cardEl.classList.toggle('is-device-on', isOn);
    cardEl.classList.toggle('has-open-drawer', drawerOpen);
    cardEl.classList.toggle('has-dirty-draft', dirty);

    const drawerEl = cardEl.querySelector(`[data-drawer="${CSS.escape(key)}"]`);
    if (drawerEl) drawerEl.hidden = !drawerOpen;

    const draftBadge = cardEl.querySelector('[data-role="draft-badge"]');
    if (draftBadge) draftBadge.hidden = !dirty;

    // Animated icon state
    const iconBadge = cardEl.querySelector('[data-role="device-icon-badge"]');
    if (iconBadge) {
      iconBadge.classList.toggle('is-active', isOn);
      if (dev.type === 'AERATOR') {
        const rpm = Number(params.speed_rpm) || 150;
        const dur = Math.max(0.45, Math.min(2.4, 240 / Math.max(40, rpm))).toFixed(2);
        iconBadge.style.setProperty('--spin-dur', `${dur}s`);
      }
      if (dev.type === 'PH_BALANCER') {
        const phModel = computePhCardModel(dev, sess, connected, isOn, params);
        iconBadge.classList.toggle('is-dosing', phModel.opState === 'DOSING' || phModel.opState === 'DOSED');
      }
    }

    // Connection badge
    const connSlot = cardEl.querySelector('[data-role="conn-badge"]');
    if (connSlot) {
      const nextConnHtml = connected
        ? `<div class="flex flex-wrap items-center gap-2">
             <span class="status-pill-3d inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-success-container text-on-success-container"><span class="w-1.5 h-1.5 rounded-full bg-success"></span><span class="font-label text-label-sm">ĐÃ KẾT NỐI</span></span>
             ${sess.token_prefix ? `<span title="Token phiên xác thực" class="px-2 py-0.5 rounded bg-surface-subtle border border-outline-variant font-mono text-mono-sm text-on-surface-muted">token ${esc(sess.token_prefix)}</span>` : ''}
           </div>`
        : `<span class="status-pill-3d inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-surface-subtle text-on-surface-muted"><span class="w-1.5 h-1.5 rounded-full bg-on-surface-muted"></span><span class="font-label text-label-sm">CHƯA KẾT NỐI</span></span>`;
      if (connSlot.dataset.sig !== `${connected}|${sess?.token_prefix || ''}`) {
        connSlot.dataset.sig = `${connected}|${sess?.token_prefix || ''}`;
        connSlot.innerHTML = nextConnHtml;
      }
    }

    // Connect/Disconnect header icon & footer connect/refresh button visibility
    cardEl.querySelectorAll('[data-conn-only="true"]').forEach((el) => { el.hidden = !connected; });
    cardEl.querySelectorAll('[data-disconn-only="true"]').forEach((el) => { el.hidden = connected; });

    // Power switch & label
    const pwrLbl = cardEl.querySelector('[data-role="power-label"]');
    if (pwrLbl) {
      pwrLbl.textContent = isOn ? 'BẬT' : 'TẮT';
      pwrLbl.className = `font-mono text-mono-sm ${isOn ? 'text-success' : 'text-on-surface-muted'}`;
    }
    const sw = cardEl.querySelector('[data-action="toggle-power"]');
    if (sw) {
      sw.setAttribute('aria-checked', String(isOn));
      sw.classList.toggle('bg-success', isOn);
      sw.classList.toggle('is-on', isOn);
      sw.classList.toggle('bg-outline', !isOn);
      const thumb = sw.querySelector('span');
      if (thumb) {
        thumb.classList.toggle('translate-x-5', isOn);
        thumb.classList.toggle('translate-x-0', !isOn);
      }
    }

    // Type-specific metric readouts + clean-only input sync
    if (dev.type === 'WATER_PUMP') {
      const v = params.flow_rate_m3_per_h;
      const t = params.duration_hours;
      const flowEl = cardEl.querySelector('[data-role="pump-flow"]');
      const durEl = cardEl.querySelector('[data-role="pump-dur"]');
      if (flowEl) flowEl.textContent = v !== undefined ? `${Number(v).toFixed(1)} m³/h` : '--';
      if (durEl) durEl.textContent = t !== undefined ? `${Number(t).toFixed(1)} h` : '--';
      syncInputIfClean(cardEl, key, 'pump-v', Number(v) || 12.5);
      syncInputIfClean(cardEl, key, 'pump-t', Number(t) || 2.0);
    } else if (dev.type === 'AERATOR') {
      const rpm = params.speed_rpm;
      const scheds = Array.isArray(params.schedules) ? params.schedules : [];
      const schedStr = scheds.map((s) => `${s.start}-${s.end}`).join(',');
      const spdEl = cardEl.querySelector('[data-role="aerator-speed"]');
      const cntEl = cardEl.querySelector('[data-role="aerator-count"]');
      const pillsEl = cardEl.querySelector('[data-role="aerator-scheds"]');
      if (spdEl) spdEl.textContent = rpm !== undefined ? `${rpm} rpm` : '--';
      if (cntEl) cntEl.textContent = `${scheds.length} / 8 khung giờ`;
      if (pillsEl) {
        const nextSig = `${connected}|${schedStr}`;
        if (pillsEl.dataset.sig !== nextSig) {
          pillsEl.dataset.sig = nextSig;
          pillsEl.innerHTML = scheds.length
            ? scheds.map((s) => `<span class="schedule-pill-3d px-2.5 py-0.5 rounded-full bg-surface-card border border-outline-variant font-mono text-mono-sm text-on-surface tabular-nums">${esc(s.start)}–${esc(s.end)}</span>`).join('')
            : `<span class="font-body text-body-sm text-on-surface-muted">${connected ? 'Chưa có lịch chạy' : 'Kết nối để xem lịch'}</span>`;
        }
      }
      syncInputIfClean(cardEl, key, 'aer-rpm', Number(rpm) || 150);
      syncInputIfClean(cardEl, key, 'aer-sched', schedStr || '05:00-07:00,17:00-19:00');
    } else if (dev.type === 'PH_BALANCER') {
      const m = computePhCardModel(dev, sess, connected, isOn, params);
      const wcaEl = cardEl.querySelector('[data-role="ph-wca-val"]');
      const minEl = cardEl.querySelector('[data-role="ph-min-val"]');
      const curEl = cardEl.querySelector('[data-role="ph-cur-val"]');
      const bannerEl = cardEl.querySelector('[data-role="ph-op-banner"]');
      if (wcaEl) wcaEl.textContent = m.wca !== undefined ? `${Number(m.wca).toFixed(1)} kg` : '--';
      if (minEl) minEl.textContent = m.phMin !== undefined ? Number(m.phMin).toFixed(1) : '--';
      if (curEl) curEl.textContent = m.sensorPh !== null ? Number(m.sensorPh).toFixed(2) : 'Chờ dữ liệu';
      if (bannerEl) {
        bannerEl.className = `flex items-center justify-between gap-2 px-3 py-2 rounded border ${m.opBadgeClass}`;
        const iconSpan = bannerEl.querySelector('[data-role="ph-op-icon"]');
        const textSpan = bannerEl.querySelector('[data-role="ph-op-text"]');
        const retryBtn = bannerEl.querySelector('[data-role="ph-op-retry"]');
        if (iconSpan) iconSpan.textContent = m.opIcon;
        if (textSpan) textSpan.textContent = m.opText;
        if (retryBtn) retryBtn.hidden = m.opState !== 'SYNC_ERROR';
      }
      syncInputIfClean(cardEl, key, 'ph-wca', Number(m.wca) || 2.5);
    } else if (dev.type === 'AUTO_FEEDER') {
      const scheds = Array.isArray(params.schedules) ? params.schedules : [];
      const manualCount = params.manual_count ?? 0;
      const cntEl = cardEl.querySelector('[data-role="feed-count"]');
      const manEl = cardEl.querySelector('[data-role="feed-manual-count"]');
      const pillsEl = cardEl.querySelector('[data-role="feed-pills"]');
      if (cntEl) cntEl.textContent = `${scheds.length} / 8 khung giờ`;
      if (manEl) manEl.textContent = `${manualCount} lần thủ công`;
      if (pillsEl) {
        const nextSig = `${connected}|` + scheds.map((s) => `${s.time}=${s.amount_kg}`).join(',');
        if (pillsEl.dataset.sig !== nextSig) {
          pillsEl.dataset.sig = nextSig;
          pillsEl.innerHTML = scheds.length
            ? scheds.map((s) => `<button type="button" data-action="edit-feed-pill" data-key="${esc(key)}" data-time="${esc(s.time)}" data-wf="${esc(s.amount_kg)}" title="Nhấn để sửa lịch này" class="schedule-pill-3d px-2.5 py-1 rounded bg-surface-card border border-outline-variant hover:border-teal-accent font-mono text-mono-sm text-on-surface tabular-nums cursor-pointer">${esc(s.time)} → ${Number(s.amount_kg).toFixed(1)} kg</button>`).join('')
            : `<span class="font-body text-body-sm text-on-surface-muted">${connected ? 'Chưa có lịch cho ăn' : 'Kết nối để xem lịch'}</span>`;
        }
      }
    } else {
      const salEl = cardEl.querySelector('[data-role="sensor-sal"]');
      const o2El = cardEl.querySelector('[data-role="sensor-o2"]');
      const phEl = cardEl.querySelector('[data-role="sensor-ph"]');
      if (salEl) salEl.textContent = params.salinity_ppt !== undefined ? `${Number(params.salinity_ppt).toFixed(1)} ppt` : '--';
      if (o2El) o2El.textContent = params.oxygen_mg_l !== undefined ? `${Number(params.oxygen_mg_l).toFixed(1)} mg/L` : '--';
      if (phEl) phEl.textContent = params.ph !== undefined ? Number(params.ph).toFixed(2) : '--';
    }
  }

  function deviceIconMeta(type, params) {
    if (type === 'WATER_PUMP') return { icon: 'water_pump', cls: 'icon-flow-pump', style: '' };
    if (type === 'AERATOR') {
      const rpm = Number(params?.speed_rpm) || 150;
      const dur = Math.max(0.45, Math.min(2.4, 240 / Math.max(40, rpm))).toFixed(2);
      return { icon: 'toys_fan', cls: 'icon-spin-aerator', style: `--spin-dur:${dur}s;` };
    }
    if (type === 'PH_BALANCER') return { icon: 'science', cls: 'icon-glow-ph', style: '' };
    if (type === 'AUTO_FEEDER') return { icon: 'set_meal', cls: 'icon-bounce-feed', style: '' };
    return { icon: 'sensors', cls: 'icon-pulse-sensor', style: '' };
  }

  function renderDeviceCard(dev) {
    const sess = getSession(dev);
    const connected = isDeviceConnected(sess, dev);
    const key = deviceKey(dev);
    const isOn = deviceIsOn(dev, sess);
    const params = sess?.status?.params || {};
    const drawerOpen = state.openDrawers.has(key);
    const dirty = hasDirtyDraft(key);
    const iconMeta = deviceIconMeta(dev.type, params);

    const connBadge = connected
      ? `<div class="flex flex-wrap items-center gap-2">
           <span class="status-pill-3d inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-success-container text-on-success-container"><span class="w-1.5 h-1.5 rounded-full bg-success"></span><span class="font-label text-label-sm">ĐÃ KẾT NỐI</span></span>
           ${sess.token_prefix ? `<span title="Token phiên xác thực" class="px-2 py-0.5 rounded bg-surface-subtle border border-outline-variant font-mono text-mono-sm text-on-surface-muted">token ${esc(sess.token_prefix)}</span>` : ''}
         </div>`
      : `<span class="status-pill-3d inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-surface-subtle text-on-surface-muted"><span class="w-1.5 h-1.5 rounded-full bg-on-surface-muted"></span><span class="font-label text-label-sm">CHƯA KẾT NỐI</span></span>`;

    let bodyHtml = '';
    let footerBtnLabel = 'Cấu Hình';

    if (dev.type === 'WATER_PUMP') {
      footerBtnLabel = 'Cấu Hình Bơm';
      const v = params.flow_rate_m3_per_h;
      const t = params.duration_hours;
      const vVal = getDraftValue(key, 'pump-v', Number(v) || 12.5);
      const tVal = getDraftValue(key, 'pump-t', Number(t) || 2.0);
      bodyHtml = `
        <div class="card-3d-subpanel grid grid-cols-2 gap-3 bg-surface rounded p-3 border border-outline-variant">
          <div class="flex flex-col gap-0.5">
            <span class="font-body text-body-sm text-on-surface-muted">Lưu Lượng (V)</span>
            <span data-role="pump-flow" class="font-mono text-mono-md text-on-surface tabular-nums">${v !== undefined ? `${Number(v).toFixed(1)} m³/h` : '--'}</span>
          </div>
          <div class="flex flex-col gap-0.5">
            <span class="font-body text-body-sm text-on-surface-muted">Thời Gian (T)</span>
            <span data-role="pump-dur" class="font-mono text-mono-md text-on-surface tabular-nums">${t !== undefined ? `${Number(t).toFixed(1)} h` : '--'}</span>
          </div>
        </div>
        <div data-drawer="${esc(key)}" ${drawerOpen ? '' : 'hidden'} class="drawer-3d bg-surface-subtle rounded p-3 border border-outline flex flex-wrap items-end gap-3">
          <label class="flex flex-col gap-1">
            <span class="font-label text-label-sm text-on-surface">Lưu lượng V (m³/h)</span>
            <input data-field="pump-v" type="number" step="0.5" min="0.1" max="10000" value="${esc(vVal)}" class="input-3d ${isFieldDirty(key, 'pump-v') ? 'is-dirty' : ''} w-28 rounded border-outline bg-surface-card font-mono text-mono-sm px-2.5 py-1.5">
          </label>
          <label class="flex flex-col gap-1">
            <span class="font-label text-label-sm text-on-surface">Thời gian T (h)</span>
            <input data-field="pump-t" type="number" step="0.5" min="0.1" max="168" value="${esc(tVal)}" class="input-3d ${isFieldDirty(key, 'pump-t') ? 'is-dirty' : ''} w-24 rounded border-outline bg-surface-card font-mono text-mono-sm px-2.5 py-1.5">
          </label>
          <button type="button" data-action="save-pump" data-key="${esc(key)}" class="btn-3d-primary px-3 py-1.5 rounded bg-primary text-on-primary hover:bg-on-primary-container font-label text-label-md cursor-pointer">Áp Dụng</button>
          <button type="button" data-action="reset-draft" data-key="${esc(key)}" class="btn-3d px-2.5 py-1.5 rounded bg-surface-card border border-outline text-on-surface-muted hover:text-on-surface font-label text-label-sm cursor-pointer">Hủy</button>
        </div>
      `;
    } else if (dev.type === 'AERATOR') {
      footerBtnLabel = 'Cấu Hình Quạt';
      const rpm = params.speed_rpm;
      const scheds = Array.isArray(params.schedules) ? params.schedules : [];
      const schedStr = scheds.map((s) => `${s.start}-${s.end}`).join(',');
      const rpmVal = getDraftValue(key, 'aer-rpm', Number(rpm) || 150);
      const schedVal = getDraftValue(key, 'aer-sched', schedStr || '05:00-07:00,17:00-19:00');
      const pills = scheds.length
        ? scheds.map((s) => `<span class="schedule-pill-3d px-2.5 py-0.5 rounded-full bg-surface-card border border-outline-variant font-mono text-mono-sm text-on-surface tabular-nums">${esc(s.start)}–${esc(s.end)}</span>`).join('')
        : `<span class="font-body text-body-sm text-on-surface-muted">${connected ? 'Chưa có lịch chạy' : 'Kết nối để xem lịch'}</span>`;
      bodyHtml = `
        <div class="card-3d-subpanel bg-surface rounded p-3 border border-outline-variant flex flex-col gap-2.5">
          <div class="flex items-center justify-between">
            <span class="font-body text-body-sm text-on-surface-muted">Tốc Độ Quay (C)</span>
            <span data-role="aerator-speed" class="font-mono text-mono-md text-on-surface tabular-nums">${rpm !== undefined ? `${rpm} rpm` : '--'}</span>
          </div>
          <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-outline-variant">
            <div data-role="aerator-scheds" data-sig="${esc(`${connected}|${schedStr}`)}" class="flex flex-wrap items-center gap-1.5">${pills}</div>
            <span data-role="aerator-count" class="font-mono text-mono-sm text-on-surface-muted tabular-nums">${scheds.length} / 8 khung giờ</span>
          </div>
        </div>
        <div data-drawer="${esc(key)}" ${drawerOpen ? '' : 'hidden'} class="drawer-3d bg-surface-subtle rounded p-3 border border-outline flex flex-col gap-3">
          <div class="flex flex-wrap items-end gap-3">
            <label class="flex flex-col gap-1">
              <span class="font-label text-label-sm text-on-surface">Tốc độ C (rpm)</span>
              <input data-field="aer-rpm" type="number" step="10" min="1" max="10000" value="${esc(rpmVal)}" class="input-3d ${isFieldDirty(key, 'aer-rpm') ? 'is-dirty' : ''} w-28 rounded border-outline bg-surface-card font-mono text-mono-sm px-2.5 py-1.5">
            </label>
            <label class="flex-1 min-w-[200px] flex flex-col gap-1">
              <span class="font-label text-label-sm text-on-surface">Khung giờ (HH:MM-HH:MM, tối đa 8)</span>
              <input data-field="aer-sched" type="text" placeholder="05:00-07:30,17:30-19:30" value="${esc(schedVal)}" class="input-3d ${isFieldDirty(key, 'aer-sched') ? 'is-dirty' : ''} w-full rounded border-outline bg-surface-card font-mono text-mono-sm px-2.5 py-1.5">
            </label>
            <button type="button" data-action="save-aerator" data-key="${esc(key)}" class="btn-3d-primary px-3 py-1.5 rounded bg-primary text-on-primary hover:bg-on-primary-container font-label text-label-md cursor-pointer">Áp Dụng</button>
            <button type="button" data-action="reset-draft" data-key="${esc(key)}" class="btn-3d px-2.5 py-1.5 rounded bg-surface-card border border-outline text-on-surface-muted hover:text-on-surface font-label text-label-sm cursor-pointer">Hủy</button>
          </div>
        </div>
      `;
    } else if (dev.type === 'PH_BALANCER') {
      footerBtnLabel = 'Cấu Hình Vôi';
      const m = computePhCardModel(dev, sess, connected, isOn, params);
      const wcaVal = getDraftValue(key, 'ph-wca', Number(m.wca) || 2.5);
      bodyHtml = `
        <div class="card-3d-subpanel grid grid-cols-3 gap-3 bg-surface rounded p-3 border border-outline-variant">
          <div class="flex flex-col gap-0.5">
            <span class="font-body text-body-sm text-on-surface-muted">Lượng Vôi (Wca)</span>
            <span data-role="ph-wca-val" class="font-mono text-mono-md text-on-surface tabular-nums">${m.wca !== undefined ? `${Number(m.wca).toFixed(1)} kg` : '--'}</span>
          </div>
          <div class="flex flex-col gap-0.5">
            <span class="font-body text-body-sm text-on-surface-muted">Tối thiểu (pHmin)</span>
            <span data-role="ph-min-val" class="font-mono text-mono-md text-on-surface tabular-nums">${m.phMin !== undefined ? Number(m.phMin).toFixed(1) : '--'}</span>
            <span class="font-body text-label-sm text-on-surface-muted">Đồng bộ từ ngưỡng mục tiêu ao</span>
          </div>
          <div class="flex flex-col gap-0.5">
            <span class="font-body text-body-sm text-on-surface-muted">pH Hiện Tại</span>
            <span data-role="ph-cur-val" class="font-mono text-mono-md text-on-surface tabular-nums">${m.sensorPh !== null ? Number(m.sensorPh).toFixed(2) : 'Chờ dữ liệu'}</span>
            <span class="font-body text-label-sm text-on-surface-muted">Đồng bộ từ cảm biến môi trường</span>
          </div>
        </div>
        <div data-role="ph-op-banner" class="flex items-center justify-between gap-2 px-3 py-2 rounded border ${m.opBadgeClass}">
          <div class="flex items-center gap-2 min-w-0">
            <span data-role="ph-op-icon" class="material-symbols-outlined text-body-md shrink-0" aria-hidden="true">${m.opIcon}</span>
            <span data-role="ph-op-text" class="font-label text-label-sm">${esc(m.opText)}</span>
          </div>
          <button data-role="ph-op-retry" type="button" data-action="refresh-status" data-key="${esc(key)}" ${m.opState === 'SYNC_ERROR' ? '' : 'hidden'} class="shrink-0 px-2 py-0.5 rounded bg-surface-card border border-error/40 text-on-error-container font-label text-label-sm cursor-pointer">Thử lại</button>
        </div>
        <div data-drawer="${esc(key)}" ${drawerOpen ? '' : 'hidden'} class="drawer-3d bg-surface-subtle rounded p-3 border border-outline flex flex-wrap items-end gap-3">
          <label class="flex flex-col gap-1">
            <span class="font-label text-label-sm text-on-surface">Vôi Wca (kg)</span>
            <input data-field="ph-wca" type="number" step="0.5" min="0.1" max="1000" value="${esc(wcaVal)}" class="input-3d ${isFieldDirty(key, 'ph-wca') ? 'is-dirty' : ''} w-28 rounded border-outline bg-surface-card font-mono text-mono-sm px-2.5 py-1.5">
          </label>
          <button type="button" data-action="save-ph" data-key="${esc(key)}" class="btn-3d-primary px-3 py-1.5 rounded bg-primary text-on-primary hover:bg-on-primary-container font-label text-label-md cursor-pointer">Áp Dụng</button>
          <button type="button" data-action="reset-draft" data-key="${esc(key)}" class="btn-3d px-2.5 py-1.5 rounded bg-surface-card border border-outline text-on-surface-muted hover:text-on-surface font-label text-label-sm cursor-pointer">Hủy</button>
        </div>
      `;
    } else if (dev.type === 'AUTO_FEEDER') {
      footerBtnLabel = 'Thêm / Sửa Lịch';
      const scheds = Array.isArray(params.schedules) ? params.schedules : [];
      const manualCount = params.manual_count ?? 0;
      const feedNowVal = getDraftValue(key, 'feed-now-wf', '1.0');
      const feedTimeVal = getDraftValue(key, 'feed-time', '08:00');
      const feedWfVal = getDraftValue(key, 'feed-wf', '1.5');
      const pillsSig = `${connected}|` + scheds.map((s) => `${s.time}=${s.amount_kg}`).join(',');
      const pills = scheds.length
        ? scheds.map((s) => `<button type="button" data-action="edit-feed-pill" data-key="${esc(key)}" data-time="${esc(s.time)}" data-wf="${esc(s.amount_kg)}" title="Nhấn để sửa lịch này" class="schedule-pill-3d px-2.5 py-1 rounded bg-surface-card border border-outline-variant hover:border-teal-accent font-mono text-mono-sm text-on-surface tabular-nums cursor-pointer">${esc(s.time)} → ${Number(s.amount_kg).toFixed(1)} kg</button>`).join('')
        : `<span class="font-body text-body-sm text-on-surface-muted">${connected ? 'Chưa có lịch cho ăn' : 'Kết nối để xem lịch'}</span>`;
      bodyHtml = `
        <div class="card-3d-subpanel bg-surface rounded p-3 border border-outline-variant flex flex-col gap-2">
          <div class="flex items-center justify-between">
            <span class="font-body text-body-sm text-on-surface-muted">Lịch Cho Ăn Hàng Ngày</span>
            <span data-role="feed-count" class="font-mono text-mono-sm text-on-surface-muted tabular-nums">${scheds.length} / 8 khung giờ</span>
          </div>
          <div data-role="feed-pills" data-sig="${esc(pillsSig)}" class="flex flex-wrap items-center gap-2">${pills}</div>
        </div>
        <div class="flex flex-wrap items-center justify-between gap-2 bg-primary-container/60 border border-teal-accent/30 rounded p-2.5">
          <div class="flex items-center gap-2">
            <span class="font-label text-label-sm text-on-primary-container">Wf (kg)</span>
            <input data-field="feed-now-wf" type="number" step="0.5" value="${esc(feedNowVal)}" min="0.1" max="1000" class="input-3d ${isFieldDirty(key, 'feed-now-wf') ? 'is-dirty' : ''} w-20 rounded border-outline bg-surface-card font-mono text-mono-sm px-2 py-1">
            <button type="button" data-action="feed-now" data-key="${esc(key)}" class="btn-3d-primary inline-flex items-center gap-1 px-3 py-1.5 rounded bg-primary text-on-primary hover:bg-on-primary-container font-label text-label-sm cursor-pointer">Cho Ăn Ngay</button>
          </div>
          <span data-role="feed-manual-count" class="px-2 py-0.5 rounded-full bg-surface-card border border-outline-variant font-mono text-mono-sm text-on-surface tabular-nums">${manualCount} lần thủ công</span>
        </div>
        <div data-drawer="${esc(key)}" ${drawerOpen ? '' : 'hidden'} class="drawer-3d bg-surface-subtle rounded p-3 border border-outline flex flex-wrap items-end gap-3">
          <label class="flex flex-col gap-1">
            <span class="font-label text-label-sm text-on-surface">Giờ cho ăn (HH:MM)</span>
            <input data-field="feed-time" type="time" value="${esc(feedTimeVal)}" class="input-3d ${isFieldDirty(key, 'feed-time') ? 'is-dirty' : ''} w-32 rounded border-outline bg-surface-card font-mono text-mono-sm px-2.5 py-1.5">
          </label>
          <label class="flex flex-col gap-1">
            <span class="font-label text-label-sm text-on-surface">Lượng thức ăn Wf (kg)</span>
            <input data-field="feed-wf" type="number" step="0.5" min="0.1" max="1000" value="${esc(feedWfVal)}" class="input-3d ${isFieldDirty(key, 'feed-wf') ? 'is-dirty' : ''} w-28 rounded border-outline bg-surface-card font-mono text-mono-sm px-2.5 py-1.5">
          </label>
          <button type="button" data-action="save-feed" data-key="${esc(key)}" class="btn-3d-primary px-3 py-1.5 rounded bg-primary text-on-primary hover:bg-on-primary-container font-label text-label-md cursor-pointer">Lưu Lịch</button>
          <button type="button" data-action="reset-draft" data-key="${esc(key)}" class="btn-3d px-2.5 py-1.5 rounded bg-surface-card border border-outline text-on-surface-muted hover:text-on-surface font-label text-label-sm cursor-pointer">Hủy</button>
        </div>
      `;
    } else {
      // Additional ENV_SENSOR
      footerBtnLabel = 'Đọc Trạng Thái';
      const sal = params.salinity_ppt !== undefined ? `${Number(params.salinity_ppt).toFixed(1)} ppt` : '--';
      const o2 = params.oxygen_mg_l !== undefined ? `${Number(params.oxygen_mg_l).toFixed(1)} mg/L` : '--';
      const ph = params.ph !== undefined ? Number(params.ph).toFixed(2) : '--';
      bodyHtml = `
        <div class="card-3d-subpanel grid grid-cols-3 gap-3 bg-surface rounded p-3 border border-outline-variant">
          <div class="flex flex-col gap-0.5"><span class="font-body text-body-sm text-on-surface-muted">Độ Mặn</span><span data-role="sensor-sal" class="font-mono text-mono-md text-on-surface">${sal}</span></div>
          <div class="flex flex-col gap-0.5"><span class="font-body text-body-sm text-on-surface-muted">Oxy (O₂)</span><span data-role="sensor-o2" class="font-mono text-mono-md text-on-surface">${o2}</span></div>
          <div class="flex flex-col gap-0.5"><span class="font-body text-body-sm text-on-surface-muted">pH</span><span data-role="sensor-ph" class="font-mono text-mono-md text-on-surface">${ph}</span></div>
        </div>
      `;
    }

    const isPhDosing = dev.type === 'PH_BALANCER' && (() => {
      const m = computePhCardModel(dev, sess, connected, isOn, params);
      return m.opState === 'DOSING' || m.opState === 'DOSED';
    })();

    return `
      <article data-device-key="${esc(key)}" class="card-3d ${isOn ? 'is-device-on' : ''} ${drawerOpen ? 'has-open-drawer' : ''} ${dirty ? 'has-dirty-draft' : ''} h-full bg-surface-card border border-outline-variant rounded-md p-5 shadow-sm flex flex-col justify-between gap-4">
        <div class="flex flex-col gap-3">
          <header class="flex items-start justify-between gap-3">
            <div class="flex items-start gap-2.5 min-w-0">
              <span data-role="device-icon-badge" class="device-icon-badge ${isOn ? 'is-active' : ''} ${isPhDosing ? 'is-dosing' : ''} shrink-0" style="${iconMeta.style}">
                <span class="material-symbols-outlined ${iconMeta.cls} text-title-md" aria-hidden="true">${iconMeta.icon}</span>
              </span>
              <div class="flex flex-col gap-1 min-w-0">
                <div class="flex flex-wrap items-center gap-2">
                  <h3 class="font-title text-title-md text-on-surface truncate">${esc(dev.name || dev.id)}</h3>
                  <span class="px-2 py-0.5 rounded bg-primary-container text-on-primary-container font-label text-label-sm">${esc(deviceTypeLabel(dev.type))}</span>
                  <span data-role="draft-badge" ${dirty ? '' : 'hidden'} class="draft-dirty-badge">Chưa lưu</span>
                </div>
                <p class="font-mono text-mono-sm text-on-surface-muted tabular-nums">${esc(dev.id)} · ${esc(dev.ip_address)}:${esc(dev.tcp_port)}</p>
              </div>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button type="button" data-action="disconnect" data-key="${esc(key)}" data-conn-only="true" ${connected ? '' : 'hidden'} title="Ngắt kết nối" class="btn-3d-icon inline-flex items-center justify-center w-8 h-8 rounded bg-surface-subtle text-on-surface-muted hover:text-error hover:bg-error-container cursor-pointer"><span class="material-symbols-outlined text-body-lg">link_off</span></button>
              <button type="button" data-action="connect" data-key="${esc(key)}" data-disconn-only="true" ${connected ? 'hidden' : ''} title="Kết nối / Xác thực" class="btn-3d-icon inline-flex items-center justify-center w-8 h-8 rounded bg-primary-container text-on-primary-container hover:bg-primary hover:text-on-primary cursor-pointer"><span class="material-symbols-outlined text-body-lg">lan</span></button>
              <button type="button" data-action="detail" data-key="${esc(key)}" title="Xem chi tiết INFO & STATUS" class="btn-3d-icon inline-flex items-center justify-center w-8 h-8 rounded bg-surface-subtle text-on-surface-muted hover:text-on-surface hover:bg-outline-variant cursor-pointer">
                <span class="material-symbols-outlined text-body-lg">info</span>
              </button>
              <button type="button" data-action="change-pass" data-key="${esc(key)}" title="Đổi mật khẩu" class="btn-3d-icon inline-flex items-center justify-center w-8 h-8 rounded bg-surface-subtle text-on-surface-muted hover:text-on-surface hover:bg-outline-variant cursor-pointer">
                <span class="material-symbols-outlined text-body-lg">key</span>
              </button>
              <button type="button" data-action="view-logs" data-key="${esc(key)}" title="Xem nhật ký" class="btn-3d-icon inline-flex items-center justify-center w-8 h-8 rounded bg-surface-subtle text-on-surface-muted hover:text-on-surface hover:bg-outline-variant cursor-pointer">
                <span class="material-symbols-outlined text-body-lg">terminal</span>
              </button>
              <button type="button" data-action="remove-device" data-id="${esc(dev.id)}" title="Gỡ khỏi ao" class="btn-3d-icon inline-flex items-center justify-center w-8 h-8 rounded bg-surface-subtle text-on-surface-muted hover:text-error hover:bg-error-container cursor-pointer">
                <span class="material-symbols-outlined text-body-lg">delete_outline</span>
              </button>
            </div>
          </header>

          <div class="flex flex-wrap items-center justify-between gap-3">
            <div data-role="conn-badge" data-sig="${esc(`${connected}|${sess?.token_prefix || ''}`)}">${connBadge}</div>
            <div class="flex items-center gap-2">
              <span data-role="power-label" class="font-mono text-mono-sm ${isOn ? 'text-success' : 'text-on-surface-muted'}">${isOn ? 'BẬT' : 'TẮT'}</span>
              <button type="button" role="switch" aria-checked="${isOn}" title="Bật/Tắt trực tiếp thiết bị" data-action="toggle-power" data-key="${esc(key)}" class="switch-3d relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent ${isOn ? 'bg-success is-on' : 'bg-outline'} transition-colors duration-state-change">
                <span class="switch-3d-thumb pointer-events-none inline-block h-5 w-5 transform rounded-full bg-surface-card shadow-sm transition-transform duration-state-change ${isOn ? 'translate-x-5' : 'translate-x-0'}"></span>
              </button>
            </div>
          </div>

          ${bodyHtml}
        </div>

        <footer class="flex items-center justify-between gap-2 pt-2 border-t border-outline-variant">
          <div>
            <button type="button" data-action="refresh-status" data-key="${esc(key)}" data-conn-only="true" ${connected ? '' : 'hidden'} class="btn-3d inline-flex items-center gap-1 px-2.5 py-1.5 rounded bg-surface-subtle text-on-surface-muted hover:text-on-surface font-label text-label-sm cursor-pointer"><span class="material-symbols-outlined text-body-md">refresh</span><span>Làm Mới</span></button>
            <button type="button" data-action="connect" data-key="${esc(key)}" data-disconn-only="true" ${connected ? 'hidden' : ''} class="btn-3d-primary inline-flex items-center gap-1 px-3 py-1.5 rounded bg-primary text-on-primary hover:bg-on-primary-container font-label text-label-sm cursor-pointer"><span class="material-symbols-outlined text-body-md">lan</span><span>Kết Nối</span></button>
          </div>
          <button type="button" data-action="${dev.type === 'ENV_SENSOR' ? 'refresh-status' : 'toggle-drawer'}" data-key="${esc(key)}" class="btn-3d inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded bg-surface-card border border-outline text-on-surface hover:bg-surface-subtle transition-colors duration-state-change cursor-pointer">
            <span class="material-symbols-outlined text-body-md">${dev.type === 'AUTO_FEEDER' ? 'calendar_clock' : 'tune'}</span>
            <span class="font-label text-label-md">${footerBtnLabel}</span>
          </button>
        </footer>
      </article>
    `;
  }

  async function removeDeviceFromPond(pond, devId) {
    const existing = (pond.devices || []).find((d) => d.id === devId);
    const oldKey = existing ? deviceKey(existing) : null;
    try {
      await api('DELETE', `/api/ponds/${encodeURIComponent(pond.id)}/devices/${encodeURIComponent(devId)}`);
      clearDeviceUiCache(devId, oldKey);
      await loadSessions();
      await loadPonds();
      appendLog('SYSTEM', devId, `Đã gỡ thiết bị khỏi ${pond.name}`);
      showToast('info', `Đã gỡ ${devId} khỏi ${pond.name}`);
      renderAll();
    } catch (err) {
      appendLog('ERROR', devId, `Lỗi gỡ thiết bị: ${err.message}`);
      showToast('error', `Lỗi gỡ thiết bị: ${err.message}`);
    }
  }

  function findLiveDeviceByKey(key) {
    const devices = getSelectedPond()?.devices || [];
    for (const d of devices) {
      if (deviceKey(d) === key) return d;
      const sess = getSession(d);
      if (sess && sess.key === key) return d;
    }
    return null;
  }

  function bindDeviceCardEvents(grid) {
    grid.querySelectorAll('[data-action="connect"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const d = findLiveDeviceByKey(btn.dataset.key);
        if (d) openAuthModal(d);
      });
    });

    grid.querySelectorAll('[data-action="disconnect"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const d = findLiveDeviceByKey(btn.dataset.key);
        const sess = d ? getSession(d) : null;
        disconnectDevice(sess ? sess.key : btn.dataset.key, d?.id || btn.dataset.key);
      });
    });

    grid.querySelectorAll('[data-action="detail"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const d = findLiveDeviceByKey(btn.dataset.key);
        if (d) openDeviceDetailModal(d, getSession(d));
      });
    });

    grid.querySelectorAll('[data-action="toggle-power"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const key = btn.dataset.key;
        const d = findLiveDeviceByKey(key);
        const sess = d ? getSession(d) : null;
        if (!isDeviceConnected(sess, d)) {
          showToast('warning', 'Cần kết nối & xác thực thiết bị trước khi bật/tắt nguồn.');
          if (d) openAuthModal(d);
          return;
        }
        const nextPower = btn.getAttribute('aria-checked') === 'true' ? 'OFF' : 'ON';
        try {
          const res = await api('POST', `/api/devices/${encodeURIComponent(sess.key)}/power`, {
            power: nextPower,
            ...expectedIdentityFields(d),
          });
          if (res.status) sess.status = res.status;
          if (res.ph_sync !== undefined) {
            sess.ph_sync = res.ph_sync;
            notifyPhAutoLimeIfNew(d.id, res.ph_sync);
          }
          d.last_known_on = nextPower === 'ON';
          appendLog('CONTROL', d.id, `Đã chuyển trạng thái nguồn sang ${nextPower === 'ON' ? 'BẬT' : 'TẮT'}`);
          showToast('success', `${d.id}: Đã ${nextPower === 'ON' ? 'BẬT' : 'TẮT'}`);
          renderDevicesGrid();
        } catch (err) {
          await handleDeviceApiError(err, d, 'Lỗi bật/tắt nguồn');
        }
      });
    });

    // Layer A: capture every input/change inside device cards into state.deviceDrafts
    grid.querySelectorAll('article[data-device-key] [data-field]').forEach((inp) => {
      const onDraftEdit = () => {
        const card = inp.closest('article[data-device-key]');
        if (!card) return;
        setDraftValue(card.dataset.deviceKey, inp.dataset.field, inp.value, card);
      };
      inp.addEventListener('input', onDraftEdit);
      inp.addEventListener('change', onDraftEdit);
    });

    grid.querySelectorAll('[data-action="reset-draft"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.key;
        const card = btn.closest('article[data-device-key]');
        const d = findLiveDeviceByKey(key);
        clearDeviceDraft(key, null, card);
        state.openDrawers.delete(key);
        if (card && d) patchDeviceCard(card, d);
      });
    });

    grid.querySelectorAll('[data-action="toggle-drawer"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.key;
        if (state.openDrawers.has(key)) state.openDrawers.delete(key);
        else state.openDrawers.add(key);
        renderDevicesGrid();
      });
    });

    // Delegate edit-feed-pill ONCE on grid so patched pills always stay interactive without leaking listeners
    if (grid.dataset.feedPillBound !== '1') {
      grid.dataset.feedPillBound = '1';
      grid.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-action="edit-feed-pill"]');
        if (!btn) return;
        const key = btn.dataset.key;
        state.openDrawers.add(key);
        const card = grid.querySelector(`article[data-device-key="${CSS.escape(key)}"]`);
        if (card) {
          const timeInp = card.querySelector('[data-field="feed-time"]');
          const wfInp = card.querySelector('[data-field="feed-wf"]');
          if (timeInp) {
            timeInp.value = btn.dataset.time;
            setDraftValue(key, 'feed-time', btn.dataset.time, card);
          }
          if (wfInp) {
            wfInp.value = btn.dataset.wf;
            setDraftValue(key, 'feed-wf', btn.dataset.wf, card);
          }
        }
        renderDevicesGrid();
      });
    }

    grid.querySelectorAll('[data-action="refresh-status"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const d = findLiveDeviceByKey(btn.dataset.key);
        const sess = d ? getSession(d) : null;
        if (!isDeviceConnected(sess, d)) {
          showToast('warning', 'Cần kết nối thiết bị trước khi đọc trạng thái.');
          if (d) openAuthModal(d);
          return;
        }
        refreshDeviceStatus(sess.key, false, d);
      });
    });

    grid.querySelectorAll('[data-action="change-pass"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const d = findLiveDeviceByKey(btn.dataset.key);
        const sess = d ? getSession(d) : null;
        if (!isDeviceConnected(sess, d)) {
          showToast('warning', 'Cần kết nối thiết bị trước khi đổi mật khẩu.');
          if (d) openAuthModal(d);
          return;
        }
        openChangePassModal(d, sess.key);
      });
    });

    grid.querySelectorAll('[data-action="view-logs"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const d = findLiveDeviceByKey(btn.dataset.key);
        if (!d) return;
        document.getElementById('log-device-filter').value = d.id;
        toggleLogsPanel(true);
        document.getElementById('activity-logs-panel').scrollIntoView({ behavior: 'smooth' });
        const sess = getSession(d);
        if (isDeviceConnected(sess, d)) {
          await fetchDeviceLogs(sess.key, d.id, d);
        } else {
          showToast('warning', 'Cần kết nối thiết bị để tải nhật ký từ thiết bị.');
        }
        renderLogs();
      });
    });

    grid.querySelectorAll('[data-action="remove-device"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const pond = getSelectedPond();
        if (!pond) return;
        await removeDeviceFromPond(pond, btn.dataset.id);
      });
    });

    // Pump config
    grid.querySelectorAll('[data-action="save-pump"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const card = btn.closest('article');
        const key = btn.dataset.key;
        const d = findLiveDeviceByKey(key);
        const sess = d ? getSession(d) : null;
        if (!isDeviceConnected(sess, d)) {
          showToast('warning', 'Cần kết nối thiết bị trước khi cấu hình.');
          if (d) openAuthModal(d);
          return;
        }
        const v = Number(card.querySelector('[data-field="pump-v"]').value);
        const t = Number(card.querySelector('[data-field="pump-t"]').value);
        if (!Number.isFinite(v) || v <= 0 || v > 10000 || !Number.isFinite(t) || t <= 0 || t > 168) {
          showToast('error', 'Thông số bơm không hợp lệ: V trong (0, 10000], T trong (0, 168].');
          return;
        }
        try {
          const res = await api('POST', `/api/devices/${encodeURIComponent(sess.key)}/pump`, {
            flow_rate_m3_per_h: v,
            duration_hours: t,
            ...expectedIdentityFields(d),
          });
          if (res.status) sess.status = res.status;
          clearDeviceDraft(key, ['pump-v', 'pump-t'], card);
          state.openDrawers.delete(key);
          appendLog('CONTROL', d.id, `Đã cập nhật bơm: V=${v} m³/h, T=${t} h`);
          showToast('success', `${d.id}: Đã lưu V=${v} m³/h, T=${t} h`);
          renderDevicesGrid();
        } catch (err) {
          await handleDeviceApiError(err, d, 'Lỗi cấu hình bơm');
        }
      });
    });

    // Aerator config
    grid.querySelectorAll('[data-action="save-aerator"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const card = btn.closest('article');
        const key = btn.dataset.key;
        const d = findLiveDeviceByKey(key);
        const sess = d ? getSession(d) : null;
        if (!isDeviceConnected(sess, d)) {
          showToast('warning', 'Cần kết nối thiết bị trước khi cấu hình.');
          if (d) openAuthModal(d);
          return;
        }
        const rpm = Number(card.querySelector('[data-field="aer-rpm"]').value);
        const schedules = card.querySelector('[data-field="aer-sched"]').value.trim();
        if (!Number.isFinite(rpm) || rpm <= 0 || rpm > 10000) {
          showToast('error', 'Tốc độ quạt C phải trong (0, 10000] rpm.');
          return;
        }
        if (!isValidAeratorScheduleList(schedules)) {
          showToast('error', 'Lịch quạt sai định dạng. Ví dụ: 05:00-07:30,17:30-19:30 (tối đa 8 khung, giờ bắt đầu < giờ kết thúc).');
          return;
        }
        try {
          const res = await api('POST', `/api/devices/${encodeURIComponent(sess.key)}/aerator`, {
            speed_rpm: rpm,
            schedules,
            ...expectedIdentityFields(d),
          });
          if (res.status) sess.status = res.status;
          clearDeviceDraft(key, ['aer-rpm', 'aer-sched'], card);
          state.openDrawers.delete(key);
          appendLog('SCHEDULE', d.id, `Đã cập nhật quạt: C=${rpm} rpm, lịch=${schedules}`);
          showToast('success', `${d.id}: Đã lưu C=${rpm} rpm & lịch chạy`);
          renderDevicesGrid();
        } catch (err) {
          await handleDeviceApiError(err, d, 'Lỗi cấu hình quạt');
        }
      });
    });

    // pH Balancer config (only Wca editable; pHmin & current_ph synced from pond & ENV_SENSOR)
    grid.querySelectorAll('[data-action="save-ph"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const card = btn.closest('article');
        const key = btn.dataset.key;
        const d = findLiveDeviceByKey(key);
        const sess = d ? getSession(d) : null;
        if (!isDeviceConnected(sess, d)) {
          showToast('warning', 'Cần kết nối thiết bị trước khi cấu hình.');
          if (d) openAuthModal(d);
          return;
        }
        const lime_kg = Number(card.querySelector('[data-field="ph-wca"]').value);
        if (!Number.isFinite(lime_kg) || lime_kg <= 0 || lime_kg > 1000) {
          showToast('error', 'Lượng vôi Wca không hợp lệ: phải nằm trong khoảng (0, 1000] kg.');
          return;
        }
        const payload = { lime_kg, ...expectedIdentityFields(d) };
        try {
          const res = await api('POST', `/api/devices/${encodeURIComponent(sess.key)}/ph`, payload);
          if (res.status) sess.status = res.status;
          if (res.ph_sync !== undefined) sess.ph_sync = res.ph_sync;
          clearDeviceDraft(key, ['ph-wca'], card);
          state.openDrawers.delete(key);
          const syncState = res.ph_sync?.operational_state;
          if (syncState === 'DOSED' && Number(res.ph_sync?.last_dosed_kg) > 0) {
            const notified = notifyPhAutoLimeIfNew(d.id, res.ph_sync);
            if (!notified) {
              const msg = `Đã lưu Wca=${lime_kg} kg, pHmin=${res.ph_min}; thiết bị xác nhận đã phun ${Number(res.ph_sync.last_dosed_kg).toFixed(1)} kg vôi`;
              appendLog('CONTROL', d.id, msg);
              showToast('success', `${d.id}: ${msg}`);
            }
          } else if (syncState === 'DEVICE_OUTDATED') {
            const msg = 'device_server đang chạy bản cũ, chưa hỗ trợ tự động phun vôi — hãy biên dịch và khởi động lại device_server';
            appendLog('ERROR', d.id, msg);
            showToast('warning', `${d.id}: ${msg}`);
          } else if (syncState === 'NO_SENSOR') {
            const msg = `Đã cập nhật Wca=${lime_kg} kg, pHmin=${res.ph_min} (chưa có dữ liệu cảm biến hợp lệ nên chưa kích hoạt phun vôi)`;
            appendLog('CONTROL', d.id, msg);
            showToast('info', `${d.id}: ${msg}`);
          } else if (syncState === 'SYNC_ERROR' || syncState === 'WAITING_SYNC') {
            const reason = res.ph_sync?.sync_error || 'Device Server chưa xác nhận đầy đủ trạng thái đồng bộ';
            appendLog('ERROR', d.id, `Đã gửi Wca=${lime_kg} kg nhưng đồng bộ chưa hoàn tất: ${reason}`);
            showToast('warning', `${d.id}: Đồng bộ chưa hoàn tất — ${reason}`);
          } else {
            appendLog('CONTROL', d.id, `Đã đồng bộ Wca=${lime_kg} kg, pHmin=${res.ph_min}`);
            showToast('success', `${d.id}: Đã đồng bộ Wca=${lime_kg} kg`);
          }
          renderDevicesGrid();
          renderSidebar();
        } catch (err) {
          await handleDeviceApiError(err, d, 'Lỗi cấu hình pH');
        }
      });
    });

    // Auto Feeder: Feed Now
    grid.querySelectorAll('[data-action="feed-now"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const card = btn.closest('article');
        const key = btn.dataset.key;
        const d = findLiveDeviceByKey(key);
        const sess = d ? getSession(d) : null;
        if (!isDeviceConnected(sess, d)) {
          showToast('warning', 'Cần kết nối thiết bị trước khi cho ăn.');
          if (d) openAuthModal(d);
          return;
        }
        const rawWf = card.querySelector('[data-field="feed-now-wf"]').value.trim();
        const feed_kg = Number(rawWf);
        if (!rawWf || !Number.isFinite(feed_kg) || feed_kg <= 0 || feed_kg > 1000) {
          showToast('error', 'Lượng thức ăn Wf phải trong khoảng (0, 1000] kg.');
          return;
        }
        try {
          const res = await api('POST', `/api/devices/${encodeURIComponent(sess.key)}/feed-now`, {
            feed_kg,
            ...expectedIdentityFields(d),
          });
          if (res.status) sess.status = res.status;
          clearDeviceDraft(key, ['feed-now-wf'], card);
          if (state.pond3d) state.pond3d.triggerFeed(feed_kg, d.id);
          appendLog('CONTROL', d.id, `Đã cho ăn thủ công: Wf=${feed_kg} kg`);
          showToast('success', `${d.id}: Đã cho ăn ngay ${feed_kg} kg!`);
          renderDevicesGrid();
        } catch (err) {
          await handleDeviceApiError(err, d, 'Lỗi cho ăn thủ công');
        }
      });
    });

    // Auto Feeder: Add/update schedule
    grid.querySelectorAll('[data-action="save-feed"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const card = btn.closest('article');
        const key = btn.dataset.key;
        const d = findLiveDeviceByKey(key);
        const sess = d ? getSession(d) : null;
        if (!isDeviceConnected(sess, d)) {
          showToast('warning', 'Cần kết nối thiết bị trước khi lập lịch.');
          if (d) openAuthModal(d);
          return;
        }
        const time = card.querySelector('[data-field="feed-time"]').value.trim();
        const feed_kg = Number(card.querySelector('[data-field="feed-wf"]').value);
        if (!isValidTimePoint(time)) {
          showToast('error', 'Giờ cho ăn phải theo định dạng HH:MM.');
          return;
        }
        if (!Number.isFinite(feed_kg) || feed_kg <= 0 || feed_kg > 1000) {
          showToast('error', 'Lượng thức ăn Wf phải trong khoảng (0, 1000] kg.');
          return;
        }
        try {
          const res = await api('POST', `/api/devices/${encodeURIComponent(sess.key)}/feed`, {
            time,
            feed_kg,
            ...expectedIdentityFields(d),
          });
          if (res.status) sess.status = res.status;
          clearDeviceDraft(key, ['feed-time', 'feed-wf'], card);
          state.openDrawers.delete(key);
          appendLog('SCHEDULE', d.id, `Đã lưu lịch cho ăn: ${time} -> ${feed_kg} kg`);
          showToast('success', `${d.id}: Đã lưu lịch ${time} → ${feed_kg} kg`);
          renderDevicesGrid();
        } catch (err) {
          await handleDeviceApiError(err, d, 'Lỗi thêm lịch cho ăn');
        }
      });
    });
  }

  // --- Device Detail / Status Modal ---
  async function openDeviceDetailModal(dev, sess) {
    const modal = document.getElementById('device-detail-modal');
    const sub = document.getElementById('detail-modal-subtitle');
    const body = document.getElementById('detail-modal-body');
    const connected = isDeviceConnected(sess);
    const key = sess ? sess.key : deviceKey(dev);

    sub.textContent = `${dev.id} · ${deviceTypeLabel(dev.type)} · ${dev.ip_address}:${dev.tcp_port}`;
    body.innerHTML = `<p class="font-body text-body-sm text-on-surface-muted">Đang tải thông tin từ thiết bị...</p>`;
    modal.showModal();

    let infoRaw = null;
    let statusObj = sess?.status || null;
    let statusRaw = null;
    const errors = [];

    try {
      const infoRes = await api('GET', `/api/devices/${encodeURIComponent(key)}/info`);
      infoRaw = infoRes.raw;
    } catch (err) {
      errors.push(`INFO: ${err.message}`);
    }

    if (connected) {
      try {
        const qs = expectedIdentityQuery(dev);
        const stRes = await api('GET', `/api/devices/${encodeURIComponent(sess.key)}/status${qs}`);
        statusObj = stRes.status;
        statusRaw = stRes.raw;
        sess.status = statusObj;
        renderTelemetry();
        renderDevicesGrid();
      } catch (err) {
        errors.push(`GET_STATUS: ${err.message}`);
        if (err.status === 409 || err.code === 'DEVICE_IDENTITY_MISMATCH') {
          clearDeviceUiCache(dev.id, deviceKey(dev));
          await loadSessions();
          renderAll();
        }
      }
    }

    const sessionHtml = connected
      ? `
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3 bg-success-container/60 border border-success/30 rounded-md p-3.5">
          <div>
            <span class="font-label text-label-sm text-on-success-container uppercase">Application ID</span>
            <p class="font-mono text-mono-sm text-on-success-container break-all">${esc(sess.app_id || state.appId)}</p>
          </div>
          <div>
            <span class="font-label text-label-sm text-on-success-container uppercase">Session Token</span>
            <p class="font-mono text-mono-sm text-on-success-container break-all">${esc(sess.token_prefix || '—')}</p>
          </div>
        </div>
      `
      : `
        <div class="px-3.5 py-2.5 rounded-md bg-warning-container text-on-warning-container border border-warning/30 font-body text-body-sm">
          Chưa xác thực TCP. Bạn đang xem thông tin công khai (<code class="font-mono">INFO</code>). Kết nối để xem <code class="font-mono">GET_STATUS</code> và điều khiển thiết bị.
        </div>
      `;

    const paramsHtml = statusObj
      ? `
        <div class="flex flex-col gap-1.5">
          <span class="font-label text-label-sm text-on-surface-muted uppercase">Thông Số Đã Xác Thực (GET_STATUS)</span>
          <pre class="bg-terminal-bg text-on-terminal p-3 rounded-md font-mono text-mono-sm overflow-x-auto whitespace-pre-wrap break-all">${esc(JSON.stringify(statusObj, null, 2))}</pre>
          ${statusRaw ? `<p class="font-mono text-mono-sm text-on-surface-muted break-all">Raw: ${esc(statusRaw)}</p>` : ''}
        </div>
      `
      : '';

    const infoHtml = infoRaw
      ? `
        <div class="flex flex-col gap-1.5">
          <span class="font-label text-label-sm text-on-surface-muted uppercase">Phản Hồi INFO Từ Device Server</span>
          <pre class="bg-surface border border-outline-variant p-3 rounded-md font-mono text-mono-sm text-on-surface overflow-x-auto whitespace-pre-wrap">${esc(infoRaw)}</pre>
        </div>
      `
      : '';

    const errHtml = errors.length
      ? `<div class="px-3.5 py-2.5 rounded-md bg-error-container text-on-error-container border border-error/30 font-body text-body-sm">${errors.map(esc).join('<br>')}</div>`
      : '';

    body.innerHTML = sessionHtml + errHtml + infoHtml + paramsHtml;
  }

  // --- Logs ---
  function updateLogFilterOptions() {
    const sel = document.getElementById('log-device-filter');
    const prev = sel.value;
    const pond = getSelectedPond();
    const devs = pond?.devices || [];
    sel.innerHTML = `<option value="ALL">Tất cả thiết bị</option>` +
      devs.map((d) => `<option value="${esc(d.id)}">${esc(d.id)} (${esc(deviceTypeLabel(d.type))})</option>`).join('');
    if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
  }

  async function fetchDeviceLogs(key, devId, dev = null) {
    const count = Number(document.getElementById('log-count-select')?.value) || 10;
    try {
      const qs = new URLSearchParams({ count: String(count) });
      if (dev?.id) qs.set('expected_device_id', dev.id);
      if (dev?.type) qs.set('expected_device_type', dev.type);
      if (dev?.tcp_port !== undefined && dev?.tcp_port !== null) {
        qs.set('expected_tcp_port', String(Number(dev.tcp_port)));
      }
      const res = await api('GET', `/api/devices/${encodeURIComponent(key)}/logs?${qs.toString()}`);
      const entries = res.entries || [];
      let added = 0;
      for (const rawLine of entries) {
        const parsed = parseDeviceLogLine(rawLine, devId);
        if (appendLog(parsed.cat, parsed.dev, parsed.msg, parsed.ts, `devlog:${devId}:${rawLine}`)) {
          added += 1;
        }
      }
      if (added > 0) {
        showToast('success', `${devId}: Đã tải thêm ${added} dòng nhật ký (${entries.length}/${res.total_logged})`);
      } else {
        showToast('info', `${devId}: Đã hiển thị đầy đủ ${entries.length} dòng nhật ký mới nhất.`);
      }
    } catch (err) {
      await handleDeviceApiError(err, dev, `Không thể tải nhật ký ${devId}`);
    }
  }

  function renderLogs() {
    const filter = document.getElementById('log-device-filter').value;
    const container = document.getElementById('logs-body');
    const filtered = filter === 'ALL' ? state.logs : state.logs.filter((l) => l.dev === filter);
    if (filtered.length === 0) {
      container.innerHTML = `<div class="text-ocean-navy-muted">Chưa có bản ghi nhật ký nào.</div>`;
      return;
    }
    container.innerHTML = filtered.map((l) => `
      <div class="flex flex-wrap items-center gap-2.5 leading-relaxed">
        <span class="text-ocean-navy-muted tabular-nums">[${esc(l.ts)}]</span>
        <span class="text-teal-accent tabular-nums">${esc(l.dev)}</span>
        <span class="px-1.5 py-0.5 rounded bg-ocean-navy-hover text-on-ocean-navy font-label text-label-sm">${esc(l.cat)}</span>
        <span class="${l.cat === 'ERROR' ? 'text-error' : 'text-on-terminal'}">${esc(l.msg)}</span>
      </div>
    `).join('');
  }

  function toggleLogsPanel(forceOpen) {
    const body = document.getElementById('logs-body');
    const btn = document.getElementById('logs-collapse-btn');
    const shouldOpen = forceOpen !== undefined ? forceOpen : body.hidden;
    body.hidden = !shouldOpen;
    btn.setAttribute('aria-expanded', String(shouldOpen));
    btn.querySelector('span:last-child').textContent = shouldOpen ? 'Thu Gọn' : 'Mở Rộng';
  }

  // --- Connection / Auth ---
  function setStepStyle(id, mode) {
    const el = document.getElementById(id);
    const icon = el.querySelector('.material-symbols-outlined');
    if (mode === 'done') {
      el.className = 'flex items-center gap-1.5 px-3 py-2 rounded bg-success-container text-on-success-container';
      icon.textContent = 'check_circle';
    } else if (mode === 'active') {
      el.className = 'flex items-center gap-1.5 px-3 py-2 rounded bg-warning-container text-on-warning-container border border-warning/30';
      icon.textContent = 'sync';
    } else if (mode === 'error') {
      el.className = 'flex items-center gap-1.5 px-3 py-2 rounded bg-error-container text-on-error-container border border-error/30';
      icon.textContent = 'error';
    } else {
      el.className = 'flex items-center gap-1.5 px-3 py-2 rounded bg-surface-card text-on-surface-muted border border-outline-variant';
      icon.textContent = 'radio_button_unchecked';
    }
  }

  function openAuthModal(devOrId, hostArg, portArg, typeArg) {
    const isObj = devOrId && typeof devOrId === 'object';
    const id = isObj ? devOrId.id : devOrId;
    const host = isObj ? devOrId.ip_address : hostArg;
    const port = Number(isObj ? devOrId.tcp_port : portArg);
    const type = isObj ? devOrId.type : (typeArg || null);
    state.authTarget = { id, host, port, type };
    document.getElementById('auth-dev-id').textContent = type ? `${id} (${type})` : id;
    document.getElementById('auth-ip-port').textContent = `${host}:${port}`;
    document.getElementById('auth-error').hidden = true;
    setStepStyle('step-conn', 'idle');
    setStepStyle('step-auth', 'idle');
    setStepStyle('step-done', 'idle');
    document.getElementById('auth-modal').showModal();
  }

  async function disconnectDevice(key, devId) {
    try {
      await api('POST', '/api/disconnect', { key });
      clearDeviceUiCache(devId, key);
      await loadSessions();
      appendLog('AUTH', devId, `Đã ngắt kết nối phiên TCP (${key})`);
      showToast('info', `Đã ngắt kết nối ${devId}`);
      renderAll();
    } catch (err) {
      appendLog('ERROR', devId, `Lỗi ngắt kết nối: ${err.message}`);
      showToast('error', `Lỗi ngắt kết nối: ${err.message}`);
    }
  }

  function openChangePassModal(devOrId, key) {
    const isObj = devOrId && typeof devOrId === 'object';
    const id = isObj ? devOrId.id : devOrId;
    const dev = isObj ? devOrId : null;
    state.changePassTarget = { id, key, dev };
    document.getElementById('change-pass-dev-id').textContent = `${id} (${key})`;
    document.getElementById('cp-old-pass').value = '';
    document.getElementById('cp-new-pass').value = '';
    document.getElementById('cp-confirm-pass').value = '';
    document.getElementById('cp-error').hidden = true;
    document.getElementById('change-pass-modal').showModal();
  }

  // --- Pond Modal ---
  function calcPondVol() {
    const a = parseFloat(document.getElementById('pond-form-area').value) || 0;
    const d = parseFloat(document.getElementById('pond-form-depth').value) || 0;
    document.getElementById('pond-form-vol').textContent = `${Math.round(a * d)} m³`;
  }

  function openPondModal(pond = null) {
    state.editingPondId = pond ? pond.id : null;
    document.getElementById('pond-editor-title').textContent = pond ? 'Chỉnh Sửa Thông Tin Ao Nuôi' : 'Tạo Ao Nuôi Mới';
    document.getElementById('pond-form-name').value = pond ? pond.name : '';
    document.getElementById('pond-form-id').value = pond ? pond.id : 'Tự động tạo';
    document.getElementById('pond-form-species').value = pond ? (pond.species || '') : 'Tôm Thẻ Chân Trắng';
    document.getElementById('pond-form-location').value = pond ? (pond.location || '') : '';
    document.getElementById('pond-form-area').value = pond ? (pond.area_m2 ?? 500) : 500;
    document.getElementById('pond-form-depth').value = pond ? (pond.depth_m ?? 1.8) : 1.8;
    document.getElementById('pond-form-salinity').value = pond ? (pond.target_salinity ?? 20.0) : 20.0;
    document.getElementById('pond-form-oxygen').value = pond ? (pond.target_oxygen ?? 6.5) : 6.5;
    document.getElementById('pond-form-ph-min').value = pond ? (pond.target_ph_min ?? 7.0) : 7.0;
    document.getElementById('pond-form-ph-max').value = pond ? (pond.target_ph_max ?? 8.0) : 8.0;
    document.getElementById('btn-delete-pond-modal').hidden = !pond;
    showBoxMessage('pond-form-error', 'error', '');
    calcPondVol();
    document.getElementById('pond-modal').showModal();
  }

  // --- UDP Scanner ---
  function updateScannerPondOptions(preferredPondId = null) {
    const sel = document.getElementById('scan-target-pond');
    if (!sel) return;
    if (state.ponds.length === 0) {
      sel.innerHTML = `<option value="">(Chưa có ao nuôi)</option>`;
      return;
    }
    const scannerOpen = Boolean(document.getElementById('scanner-modal')?.open);
    const desiredId =
      preferredPondId !== null
        ? preferredPondId
        : scannerOpen
          ? sel.value
          : state.selectedPondId;
    sel.innerHTML = state.ponds.map((p) => `<option value="${esc(p.id)}">${esc(p.name)} (${esc(p.id)})</option>`).join('');
    if (desiredId && state.ponds.some((p) => p.id === desiredId)) {
      sel.value = desiredId;
    } else if (state.selectedPondId && state.ponds.some((p) => p.id === state.selectedPondId)) {
      sel.value = state.selectedPondId;
    } else {
      sel.value = '';
    }
  }

  function openScannerModal() {
    updateScannerPondOptions(state.selectedPondId);
    document.getElementById('scan-port').value = state.settings.udpPort;
    showBoxMessage('scan-feedback', 'info', '');
    renderScanResults();
    document.getElementById('scanner-modal').showModal();
  }

  function renderScanResults() {
    const tbody = document.getElementById('scan-results-body');
    const devices = state.lastScanDevices;
    const targetPondId = document.getElementById('scan-target-pond').value;

    if (devices.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="py-8 px-4 text-center font-body text-body-sm text-on-surface-muted">Chưa có dữ liệu quét. Hãy đảm bảo device_server đang chạy và nhấn "Quét Thiết Bị".</td></tr>`;
      return;
    }

    tbody.innerHTML = devices.map((d, idx) => {
      // Find current pond assignment from live state.ponds
      let assignedPond = null;
      for (const p of state.ponds) {
        if ((p.devices || []).some((pd) => pd.id === d.id)) {
          assignedPond = p;
          break;
        }
      }

      let actionCell = '';
      if (assignedPond && assignedPond.id === targetPondId) {
        actionCell = `<span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-success-container text-on-success-container font-label text-label-sm">Đã ở ao này</span>`;
      } else if (assignedPond) {
        actionCell = `<span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-warning-container text-on-warning-container font-label text-label-sm" title="Mỗi thiết bị chỉ gán 1 ao">Đã gán: ${esc(assignedPond.name)}</span>`;
      } else {
        actionCell = `<button type="button" data-add-scan-idx="${idx}" class="px-3 py-1.5 rounded bg-primary text-on-primary hover:bg-on-primary-container font-label text-label-sm cursor-pointer">Thêm vào Ao</button>`;
      }

      return `
        <tr class="hover:bg-surface-subtle transition-colors duration-state-change">
          <td class="py-3 px-4"><span class="px-2 py-0.5 rounded bg-primary-container text-on-primary-container font-label text-label-sm whitespace-nowrap">${esc(deviceTypeLabel(d.type))}</span></td>
          <td class="py-3 px-4 font-mono text-mono-sm text-on-surface tabular-nums">${esc(d.id)}</td>
          <td class="py-3 px-4 font-mono text-mono-sm text-on-surface tabular-nums">${esc(d.ip_address)}</td>
          <td class="py-3 px-4 font-mono text-mono-sm text-on-surface tabular-nums">${esc(d.tcp_port)}</td>
          <td class="py-3 px-4"><span class="px-2 py-0.5 rounded-full ${d.is_on ? 'bg-success-container text-on-success-container' : 'bg-surface-subtle text-on-surface-muted'} font-label text-label-sm">${d.is_on ? 'BẬT' : 'TẮT'}</span></td>
          <td class="py-3 px-4 font-body text-body-sm text-on-surface">${esc(d.name || d.id)}</td>
          <td class="py-3 px-4 text-right whitespace-nowrap">
            <div class="inline-flex items-center gap-1.5">
              <button type="button" data-info-scan-idx="${idx}" title="Xem INFO thiết bị" class="inline-flex items-center justify-center w-8 h-8 rounded bg-surface-subtle text-on-surface-muted hover:text-on-surface hover:bg-outline-variant cursor-pointer">
                <span class="material-symbols-outlined text-body-md">info</span>
              </button>
              ${actionCell}
            </div>
          </td>
        </tr>
      `;
    }).join('');

    tbody.querySelectorAll('[data-info-scan-idx]').forEach((infoBtn) => {
      infoBtn.addEventListener('click', () => {
        const d = devices[Number(infoBtn.dataset.infoScanIdx)];
        if (d) openDeviceDetailModal(d, getSession(d));
      });
    });

    tbody.querySelectorAll('[data-add-scan-idx]').forEach((addBtn) => {
      addBtn.addEventListener('click', async () => {
        const pondId = document.getElementById('scan-target-pond').value;
        const pond = state.ponds.find((p) => p.id === pondId);
        if (!pondId || !pond) {
          showBoxMessage('scan-feedback', 'error', 'Hãy chọn một ao nuôi hợp lệ trước khi thêm thiết bị.');
          showToast('warning', 'Chưa chọn ao nuôi hợp lệ để thêm thiết bị.');
          return;
        }
        const d = devices[Number(addBtn.dataset.addScanIdx)];
        try {
          const res = await api('POST', `/api/ponds/${encodeURIComponent(pondId)}/devices`, {
            id: d.id,
            type: d.type,
            name: d.name || d.id,
            ip_address: d.ip_address,
            tcp_port: d.tcp_port,
            is_on: Boolean(d.is_on),
          });
          const targetPondName = res.pond?.name || pond.name;
          const targetPondId = res.pond?.id || pondId;
          clearDeviceUiCache(d.id);
          await loadSessions();
          await loadPonds();
          updateScannerPondOptions(targetPondId);
          appendLog('SYSTEM', d.id, `Đã thêm thiết bị vào ${targetPondName} (${targetPondId})`);
          showBoxMessage('scan-feedback', 'success', `Đã thêm ${d.id} (${deviceTypeLabel(d.type)}) vào ${targetPondName} (${targetPondId}). Bạn có thể tiếp tục thêm thiết bị khác.`);
          showToast('success', `Đã thêm ${d.id} vào ${targetPondName}`);
          renderScanResults();
          renderAll();
        } catch (err) {
          showBoxMessage('scan-feedback', 'error', `Lỗi thêm ${d.id}: ${err.message}`);
          appendLog('ERROR', d.id, `Lỗi thêm thiết bị: ${err.message}`);
        }
      });
    });
  }

  async function runUdpScan() {
    const statusDot = document.getElementById('scan-status-dot');
    const statusText = document.getElementById('scan-status-text');
    const tbody = document.getElementById('scan-results-body');
    const btn = document.getElementById('btn-run-scan');
    const portVal = Number(document.getElementById('scan-port').value) || state.settings.udpPort;
    const targetIp = document.getElementById('scan-target-ip').value.trim() || null;

    if (!Number.isInteger(portVal) || portVal <= 0 || portVal > 65535) {
      showBoxMessage('scan-feedback', 'error', 'Cổng UDP phải nằm trong khoảng 1–65535.');
      return;
    }

    btn.disabled = true;
    showBoxMessage('scan-feedback', 'info', '');
    statusDot.className = 'w-2 h-2 rounded-full bg-warning';
    statusText.textContent = `Đang phát gói tin AQUACARE_SCAN trên cổng UDP ${portVal}...`;
    tbody.innerHTML = `<tr><td colspan="7" class="py-8 px-4 text-center font-body text-body-sm text-on-surface-muted">Đang quét mạng nội bộ...</td></tr>`;

    try {
      const res = await api('POST', '/api/discover', {
        discovery_port: portVal,
        timeout_ms: state.settings.scanMs,
        target_ip: targetIp,
      });
      state.lastScanDevices = res.devices || [];
      statusDot.className = 'w-2 h-2 rounded-full bg-success';
      statusText.textContent = `Đã tìm thấy ${state.lastScanDevices.length} thiết bị trên cổng UDP ${portVal}.`;
      appendLog('SCAN', `UDP-${portVal}`, `Quét hoàn tất: tìm thấy ${state.lastScanDevices.length} thiết bị`);
      renderScanResults();
    } catch (err) {
      statusDot.className = 'w-2 h-2 rounded-full bg-error';
      statusText.textContent = `Lỗi quét UDP: ${err.message}`;
      showBoxMessage('scan-feedback', 'error', `Lỗi quét UDP: ${err.message}`);
      appendLog('ERROR', `UDP-${portVal}`, `Lỗi quét UDP: ${err.message}`);
    } finally {
      btn.disabled = false;
    }
  }

  // --- Wire Static Controls ---
  function bindStaticEvents() {
    document.getElementById('btn-add-pond').addEventListener('click', () => openPondModal(null));
    document.getElementById('btn-empty-add-pond').addEventListener('click', () => openPondModal(null));
    document.getElementById('btn-edit-pond').addEventListener('click', () => {
      const p = getSelectedPond();
      if (p) openPondModal(p);
    });

    document.getElementById('btn-open-scanner').addEventListener('click', openScannerModal);
    document.getElementById('nav-scan').addEventListener('click', openScannerModal);
    document.getElementById('btn-run-scan').addEventListener('click', runUdpScan);
    document.getElementById('scan-target-pond').addEventListener('change', renderScanResults);

    document.getElementById('btn-add-manual').addEventListener('click', () => {
      const pond = getSelectedPond();
      if (!pond) {
        showToast('warning', 'Hãy tạo một ao nuôi trước khi thêm thiết bị.');
        openPondModal(null);
        return;
      }
      state.manualDevicePondId = pond.id;
      const subtitle = document.getElementById('manual-dev-subtitle');
      if (subtitle) {
        subtitle.textContent = `Gán thiết bị AquaCare vào ao ${pond.name} (${pond.id}) theo địa chỉ IP và cổng TCP.`;
      }
      showBoxMessage('manual-dev-error', 'error', '');
      document.getElementById('manual-device-modal').showModal();
    });

    document.getElementById('nav-logs').addEventListener('click', () => {
      switchView('dashboard');
      toggleLogsPanel(true);
      document.getElementById('activity-logs-panel').scrollIntoView({ behavior: 'smooth' });
    });

    document.getElementById('nav-settings').addEventListener('click', () => {
      switchView(state.activeView === 'settings' ? 'dashboard' : 'settings');
      renderSidebar();
    });

    document.getElementById('btn-save-settings').addEventListener('click', () => {
      state.settings.pollMs = Math.max(1000, Number(document.getElementById('settings-poll-ms').value) || 5000);
      state.settings.scanMs = Math.max(500, Math.min(10000, Number(document.getElementById('settings-scan-ms').value) || 1500));
      state.settings.udpPort = Math.max(1, Math.min(65535, Number(document.getElementById('settings-udp-port').value) || 9100));
      state.settings.autoPoll = Boolean(document.getElementById('settings-auto-poll').checked);
      saveSettings(state.settings);
      restartPolling();
      document.getElementById('settings-saved-banner').hidden = false;
      appendLog('SYSTEM', 'SYS-CTRL', `Đã lưu cài đặt (poll=${state.settings.pollMs}ms, auto=${state.settings.autoPoll}, udp=${state.settings.udpPort}, scan=${state.settings.scanMs}ms)`);
      showToast('success', 'Đã lưu cài đặt hệ thống');
    });

    document.getElementById('log-device-filter').addEventListener('change', renderLogs);
    document.getElementById('logs-collapse-btn').addEventListener('click', () => toggleLogsPanel());
    document.getElementById('btn-clear-logs').addEventListener('click', () => {
      state.logs = [];
      state.seenDeviceLogs.clear();
      renderLogs();
      showToast('info', 'Đã xóa màn hình nhật ký (file log trên server không bị ảnh hưởng).');
    });
    document.getElementById('btn-refresh-logs').addEventListener('click', async () => {
      const pond = getSelectedPond();
      const filter = document.getElementById('log-device-filter').value;
      let queried = 0;
      if (pond) {
        const targets = (pond.devices || []).filter((d) => filter === 'ALL' || d.id === filter);
        for (const d of targets) {
          const sess = getSession(d);
          if (isDeviceConnected(sess)) {
            await fetchDeviceLogs(sess.key, d.id, d);
            queried += 1;
          }
        }
      }
      if (queried === 0) {
        showToast('warning', 'Chưa có thiết bị nào đang kết nối để tải log (GET_LOGS).');
      }
    });

    // Pond Form Submit
    document.getElementById('pond-form-area').addEventListener('input', calcPondVol);
    document.getElementById('pond-form-depth').addEventListener('input', calcPondVol);
    document.getElementById('pond-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      showBoxMessage('pond-form-error', 'error', '');
      const payload = {
        name: document.getElementById('pond-form-name').value.trim(),
        species: document.getElementById('pond-form-species').value.trim(),
        location: document.getElementById('pond-form-location').value.trim(),
        area_m2: Number(document.getElementById('pond-form-area').value),
        depth_m: Number(document.getElementById('pond-form-depth').value),
        target_salinity: Number(document.getElementById('pond-form-salinity').value),
        target_oxygen: Number(document.getElementById('pond-form-oxygen').value),
        target_ph_min: Number(document.getElementById('pond-form-ph-min').value),
        target_ph_max: Number(document.getElementById('pond-form-ph-max').value),
      };
      if (!payload.name || !payload.species || !payload.location) {
        showBoxMessage('pond-form-error', 'error', 'Vui lòng điền đầy đủ Tên ao, Đối tượng nuôi và Vị trí.');
        return;
      }
      if (payload.target_ph_min >= payload.target_ph_max) {
        showBoxMessage('pond-form-error', 'error', 'Ngưỡng pH thấp nhất phải nhỏ hơn pH cao nhất.');
        return;
      }
      try {
        if (state.editingPondId) {
          await api('PUT', `/api/ponds/${encodeURIComponent(state.editingPondId)}`, payload);
          appendLog('SYSTEM', state.editingPondId, `Đã cập nhật thông tin ${payload.name}`);
          showToast('success', `Đã cập nhật ${payload.name}`);
        } else {
          const res = await api('POST', '/api/ponds', payload);
          state.selectedPondId = res.pond.id;
          appendLog('SYSTEM', res.pond.id, `Đã tạo ao nuôi mới: ${payload.name}`);
          showToast('success', `Đã tạo ao mới: ${payload.name}`);
        }
        await loadPonds();
        await loadSessions();
        document.getElementById('pond-modal').close();
        renderAll();
      } catch (err) {
        showBoxMessage('pond-form-error', 'error', err.message);
        appendLog('ERROR', 'SYS-CTRL', `Lỗi lưu thông tin ao: ${err.message}`);
      }
    });

    document.getElementById('btn-delete-pond-modal').addEventListener('click', async () => {
      if (!state.editingPondId) return;
      try {
        await api('DELETE', `/api/ponds/${encodeURIComponent(state.editingPondId)}`);
        appendLog('SYSTEM', state.editingPondId, 'Đã xóa ao nuôi');
        showToast('info', `Đã xóa ao ${state.editingPondId}`);
        state.editingPondId = null;
        await loadPonds();
        await loadSessions();
        document.getElementById('pond-modal').close();
        renderAll();
      } catch (err) {
        showBoxMessage('pond-form-error', 'error', err.message);
        appendLog('ERROR', 'SYS-CTRL', `Lỗi xóa ao: ${err.message}`);
      }
    });

    // Manual Device Form Submit
    document.getElementById('manual-device-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      showBoxMessage('manual-dev-error', 'error', '');
      const targetPondId = state.manualDevicePondId || state.selectedPondId;
      const pond = state.ponds.find((p) => p.id === targetPondId);
      if (!targetPondId || !pond) {
        showBoxMessage('manual-dev-error', 'error', 'Không xác định được ao nuôi đích hợp lệ. Vui lòng chọn lại ao.');
        return;
      }
      const payload = {
        id: document.getElementById('manual-dev-id').value.trim(),
        type: document.getElementById('manual-dev-type').value,
        name: document.getElementById('manual-dev-name').value.trim(),
        ip_address: document.getElementById('manual-dev-ip').value.trim(),
        tcp_port: Number(document.getElementById('manual-dev-port').value),
      };
      if (payload.name.includes('|')) {
        showBoxMessage('manual-dev-error', 'error', 'Tên thiết bị không được chứa ký tự |.');
        return;
      }
      try {
        const res = await api('POST', `/api/ponds/${encodeURIComponent(targetPondId)}/devices`, payload);
        const savedPondName = res.pond?.name || pond.name;
        const savedPondId = res.pond?.id || targetPondId;
        clearDeviceUiCache(payload.id);
        await loadSessions();
        await loadPonds();
        appendLog('SYSTEM', payload.id, `Đã thêm thủ công thiết bị vào ${savedPondName} (${savedPondId})`);
        showToast('success', `Đã thêm ${payload.id} vào ${savedPondName}`);
        state.manualDevicePondId = null;
        document.getElementById('manual-device-modal').close();
        e.target.reset();
        document.getElementById('manual-dev-ip').value = '127.0.0.1';
        document.getElementById('manual-dev-port').value = '9001';
        renderAll();
      } catch (err) {
        showBoxMessage('manual-dev-error', 'error', err.message);
        appendLog('ERROR', payload.id, `Lỗi thêm thiết bị: ${err.message}`);
      }
    });

    // Auth Modal Submit
    document.getElementById('btn-toggle-auth-pass').addEventListener('click', () => {
      const inp = document.getElementById('auth-pass');
      inp.type = inp.type === 'password' ? 'text' : 'password';
    });

    document.getElementById('auth-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.authTarget) return;
      const { id, host, port, type } = state.authTarget;
      const password = document.getElementById('auth-pass').value;
      const errEl = document.getElementById('auth-error');
      const submitBtn = document.getElementById('btn-submit-auth');

      errEl.hidden = true;
      submitBtn.disabled = true;
      setStepStyle('step-conn', 'active');
      setStepStyle('step-auth', 'idle');
      setStepStyle('step-done', 'idle');

      try {
        setStepStyle('step-conn', 'done');
        setStepStyle('step-auth', 'active');
        const connectBody = {
          host,
          port,
          password,
          expected_device_id: id,
          expected_tcp_port: Number(port),
        };
        if (type) connectBody.expected_device_type = type;
        const res = await api('POST', '/api/connect', connectBody);
        setStepStyle('step-auth', 'done');
        setStepStyle('step-done', 'done');
        await loadSessions();
        await loadPonds();
        const connectedId = res.session?.device_id || id;
        appendLog('AUTH', connectedId, `Kết nối & xác thực TCP thành công (${host}:${port}, token ${res.session?.token_prefix || 'ok'})`);
        showToast('success', `Đã kết nối & xác thực ${connectedId}`);
        renderAll();
        setTimeout(() => document.getElementById('auth-modal').close(), 350);
      } catch (err) {
        if (err.status === 409 || err.code === 'DEVICE_IDENTITY_MISMATCH') {
          setStepStyle('step-conn', 'error');
          setStepStyle('step-auth', 'idle');
          setStepStyle('step-done', 'idle');
          clearDeviceUiCache(id, `${host}:${port}`);
          await loadSessions();
          renderAll();
        } else {
          setStepStyle('step-auth', 'error');
        }
        errEl.textContent = err.message;
        errEl.hidden = false;
        appendLog('ERROR', id, `Kết nối/xác thực thất bại: ${err.message}`);
        showToast('error', err.message);
      } finally {
        submitBtn.disabled = false;
      }
    });

    // Change Password Form Submit
    document.getElementById('change-pass-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.changePassTarget) return;
      const { id, key, dev } = state.changePassTarget;
      const old_password = document.getElementById('cp-old-pass').value;
      const new_password = document.getElementById('cp-new-pass').value;
      const confirm_password = document.getElementById('cp-confirm-pass').value;
      const errEl = document.getElementById('cp-error');
      errEl.hidden = true;

      if (!isValidPassword(new_password)) {
        errEl.textContent = 'Mật khẩu mới không hợp lệ (1–63 ký tự ASCII không dấu cách, không chứa |).';
        errEl.hidden = false;
        return;
      }
      if (new_password !== confirm_password) {
        errEl.textContent = 'Mật khẩu mới nhập lại không khớp.';
        errEl.hidden = false;
        return;
      }

      try {
        await api('POST', `/api/devices/${encodeURIComponent(key)}/password`, {
          old_password,
          new_password,
          ...expectedIdentityFields(dev),
        });
        appendLog('AUTH', id, 'Đã đổi mật khẩu thiết bị thành công (áp dụng cho các lần kết nối mới)');
        showToast('success', `${id}: Đổi mật khẩu thành công`);
        document.getElementById('change-pass-modal').close();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
        appendLog('ERROR', id, `Lỗi đổi mật khẩu: ${err.message}`);
        if (err.status === 409 || err.code === 'DEVICE_IDENTITY_MISMATCH') {
          clearDeviceUiCache(id, key);
          await loadSessions();
          renderAll();
        }
      }
    });
  }

  // --- 3D Pond Digital Twin Init ---
  function initPond3D() {
    const canvas = document.getElementById('pond3d-canvas');
    if (!canvas || !window.AquaCarePond3D) return;

    state.pond3d = window.AquaCarePond3D.create(canvas, {
      onSelectDevice: (device) => {
        if (!device) return;
        if (device.type === 'ENV_SENSOR') {
          const sec = document.getElementById('telemetry-section');
          if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'center' });
          return;
        }
        const key = deviceKey(device);
        const card = document.querySelector(`article[data-device-key="${CSS.escape(key)}"]`);
        if (card) {
          card.scrollIntoView({ behavior: 'smooth', block: 'center' });
          card.classList.remove('is-highlighted');
          void card.offsetWidth;
          card.classList.add('is-highlighted');
          setTimeout(() => card.classList.remove('is-highlighted'), 1600);
        }
      },
      onCameraChange: ({ preset }) => {
        document.querySelectorAll('[data-cam-preset]').forEach((btn) => {
          btn.classList.toggle('is-active', btn.dataset.camPreset === preset);
        });
      },
    });

    document.querySelectorAll('[data-cam-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!state.pond3d) return;
        const p = btn.dataset.camPreset;
        if (p === 'reset') state.pond3d.resetCamera();
        else state.pond3d.setCameraPreset(p);
      });
    });

    const collapseBtn = document.getElementById('btn-pond3d-collapse');
    const stage = document.getElementById('pond3d-stage');
    if (collapseBtn && stage) {
      collapseBtn.addEventListener('click', () => {
        state.pond3dCollapsed = !state.pond3dCollapsed;
        stage.classList.toggle('is-collapsed', state.pond3dCollapsed);
        collapseBtn.setAttribute('aria-expanded', String(!state.pond3dCollapsed));
        const icon = collapseBtn.querySelector('.material-symbols-outlined');
        const lbl = collapseBtn.querySelector('span:last-child');
        if (icon) icon.textContent = state.pond3dCollapsed ? 'expand_more' : 'expand_less';
        if (lbl) lbl.textContent = state.pond3dCollapsed ? 'Mở Mô Hình 3D' : 'Thu Gọn 3D';
        if (state.pond3d) {
          state.pond3d.setPaused(state.pond3dCollapsed || state.activeView !== 'dashboard');
          if (!state.pond3dCollapsed) {
            requestAnimationFrame(() => state.pond3d?.resize());
          }
        }
      });
    }
  }

  // --- Bootstrap ---
  async function init() {
    bindStaticEvents();
    initPond3D();
    attachCard3DTilt(document.getElementById('telemetry-section'));
    syncSettingsInputs();
    await loadHealth();
    await loadPonds();
    await loadSessions();
    appendLog('SYSTEM', state.appId, 'Bảng điều khiển AquaCare 3D đã sẵn sàng');
    renderAll();
    restartPolling();
  }

  init();
})();
