/* AquaCare Simulator — Web Frontend Controller */
(() => {
  'use strict';

  const state = {
    appId: 'APP-LOCAL',
    ponds: [],
    selectedPondId: null,
    sessions: new Map(), // key "host:port" -> session object
    logs: [],
    openDrawers: new Set(),
    settings: {
      pollMs: 3000,
      scanMs: 1500,
    },
    pollTimer: null,
    activeView: 'dashboard', // 'dashboard' | 'settings'
    authTarget: null, // { id, host, port }
    changePassTarget: null, // { id, key }
    editingPondId: null, // null = create mode
  };

  // --- Utilities ---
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
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function deviceKey(dev) {
    return `${dev.ip_address}:${dev.tcp_port}`;
  }

  function getSession(dev) {
    const key = deviceKey(dev);
    if (state.sessions.has(key)) return state.sessions.get(key);
    for (const s of state.sessions.values()) {
      if (s.device_id && s.device_id === dev.id) return s;
    }
    return null;
  }

  function getSelectedPond() {
    return state.ponds.find(p => p.id === state.selectedPondId) || null;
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
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function appendLog(cat, dev, msg, ts = nowTs()) {
    state.logs.unshift({ ts, dev, cat, msg });
    if (state.logs.length > 300) state.logs.length = 300;
    renderLogs();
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
    }
  }

  async function loadPonds() {
    const res = await api('GET', '/api/ponds');
    state.ponds = Array.isArray(res.ponds) ? res.ponds : [];
    if (!state.selectedPondId || !state.ponds.some(p => p.id === state.selectedPondId)) {
      state.selectedPondId = state.ponds.length > 0 ? state.ponds[0].id : null;
    }
  }

  async function loadSessions() {
    try {
      const res = await api('GET', '/api/sessions');
      state.sessions.clear();
      for (const s of res.sessions || []) {
        state.sessions.set(s.key, s);
      }
    } catch (_) {
      // ignore transient errors
    }
  }

  async function refreshDeviceStatus(key, silent = false) {
    try {
      const res = await api('GET', `/api/devices/${encodeURIComponent(key)}/status`);
      const sess = state.sessions.get(key);
      if (sess && res.status) {
        sess.status = res.status;
      }
      renderTelemetry();
      renderDevicesGrid();
      renderSidebar();
      if (!silent) {
        appendLog('SYSTEM', res.status?.id || key, `Đã đồng bộ trạng thái thiết bị (${res.status?.is_on ? 'BẬT' : 'TẮT'})`);
      }
    } catch (err) {
      if (!silent) appendLog('ERROR', key, `Lỗi đọc trạng thái: ${err.message}`);
    }
  }

  async function pollConnectedDevices() {
    const pond = getSelectedPond();
    if (!pond) return;
    await loadSessions();
    const sensor = (pond.devices || []).find(d => d.type === 'ENV_SENSOR');
    if (sensor) {
      const sess = getSession(sensor);
      if (sess && sess.state === 'CONNECTED') {
        await refreshDeviceStatus(sess.key, true);
      }
    }
  }

  function restartPolling() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = setInterval(pollConnectedDevices, Math.max(1000, state.settings.pollMs));
  }

  // --- View Switching ---
  function switchView(view) {
    state.activeView = view;
    document.getElementById('view-dashboard').hidden = view !== 'dashboard';
    document.getElementById('view-settings').hidden = view !== 'settings';
    const navSettings = document.getElementById('nav-settings');
    if (view === 'settings') {
      navSettings.classList.add('bg-ocean-navy-hover', 'border', 'border-teal-accent/50', 'text-on-ocean-navy');
      navSettings.classList.remove('text-ocean-navy-muted');
    } else {
      navSettings.classList.remove('bg-ocean-navy-hover', 'border', 'border-teal-accent/50', 'text-on-ocean-navy');
      navSettings.classList.add('text-ocean-navy-muted');
    }
  }

  // --- Rendering ---
  function renderAll() {
    renderSidebar();
    const pond = getSelectedPond();
    const hasPond = Boolean(pond);
    document.getElementById('empty-pond-state').hidden = hasPond;
    document.getElementById('telemetry-section').hidden = !hasPond;
    document.getElementById('devices-section').hidden = !hasPond;

    if (hasPond) {
      renderHeader();
      renderTelemetry();
      renderDevicesGrid();
      updateLogFilterOptions();
    } else {
      document.getElementById('pond-title').textContent = 'Chưa có ao nuôi';
      document.getElementById('pond-id').textContent = '—';
      document.getElementById('pond-location').textContent = '—';
      document.getElementById('pond-dims').textContent = '—';
      document.getElementById('thresh-salinity').textContent = '—';
      document.getElementById('thresh-oxygen').textContent = '—';
      document.getElementById('thresh-ph').textContent = '—';
    }
    renderLogs();
  }

  function pondHasWarning(pond) {
    const sensor = (pond.devices || []).find(d => d.type === 'ENV_SENSOR');
    if (!sensor) return false;
    const sess = getSession(sensor);
    const params = sess?.status?.params;
    if (!params) return false;
    const o2Low = typeof params.oxygen_mg_l === 'number' && params.oxygen_mg_l < (pond.target_oxygen ?? 5.0);
    const phBad = typeof params.ph === 'number' && (params.ph < (pond.target_ph_min ?? 7.0) || params.ph > (pond.target_ph_max ?? 8.5));
    return o2Low || phBad;
  }

  function renderSidebar() {
    const nav = document.getElementById('pond-list');
    if (state.ponds.length === 0) {
      nav.innerHTML = `<p class="px-2 py-2 font-body text-body-sm text-ocean-navy-muted">Chưa có ao nào.</p>`;
      return;
    }
    nav.innerHTML = state.ponds.map(p => {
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
        <button type="button" data-pond-id="${esc(p.id)}" class="pond-nav-btn w-full text-left px-3 py-2.5 rounded border ${btnClass} flex items-center justify-between gap-2 transition-colors duration-state-change cursor-pointer">
          <div class="flex items-center gap-2.5 min-w-0">
            <span class="w-2.5 h-2.5 rounded-full ${dotClass} shrink-0"></span>
            <div class="flex flex-col min-w-0">
              <span class="font-title text-title-sm text-on-ocean-navy truncate">${esc(p.name)}</span>
              <span class="font-body text-body-sm text-ocean-navy-muted truncate">${esc(p.species || '—')}</span>
            </div>
          </div>
          <span class="px-2 py-0.5 rounded-full ${badgeClass} font-mono text-mono-sm tabular-nums shrink-0">${devCount}</span>
        </button>
      `;
    }).join('');

    nav.querySelectorAll('.pond-nav-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        state.selectedPondId = btn.dataset.pondId;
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

    const sensor = (p.devices || []).find(d => d.type === 'ENV_SENSOR');
    const badgeEl = document.getElementById('sensor-badge');
    const statusEl = document.getElementById('sensor-status-badge');
    const actionsEl = document.getElementById('sensor-actions');

    if (!sensor) {
      badgeEl.textContent = 'ENV_SENSOR · Chưa gán';
      actionsEl.innerHTML = '';
      statusEl.className = 'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-surface-subtle text-on-surface-muted';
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
      return;
    }

    const sess = getSession(sensor);
    const connected = sess && sess.state === 'CONNECTED';
    const isOn = connected ? Boolean(sess.status?.is_on) : Boolean(sensor.is_on);
    const key = sess ? sess.key : deviceKey(sensor);

    badgeEl.textContent = `ENV_SENSOR · ${sensor.id} · ${sensor.ip_address}:${sensor.tcp_port}`;
    actionsEl.innerHTML = connected
      ? `
        <button type="button" data-action="sensor-refresh" data-key="${esc(key)}" title="Đọc dữ liệu ngay" class="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-surface-card border border-outline text-on-surface hover:bg-surface-subtle font-label text-label-sm cursor-pointer">
          <span class="material-symbols-outlined text-body-md">refresh</span><span>Đọc Ngay</span>
        </button>
        <button type="button" data-action="sensor-disconnect" data-key="${esc(key)}" title="Ngắt kết nối" class="inline-flex items-center justify-center w-7 h-7 rounded bg-surface-subtle text-on-surface-muted hover:text-error cursor-pointer">
          <span class="material-symbols-outlined text-body-md">link_off</span>
        </button>
      `
      : `
        <button type="button" data-action="sensor-connect" data-id="${esc(sensor.id)}" data-ip="${esc(sensor.ip_address)}" data-port="${esc(sensor.tcp_port)}" class="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-primary text-on-primary hover:bg-on-primary-container font-label text-label-sm cursor-pointer">
          <span class="material-symbols-outlined text-body-md">lan</span><span>Kết Nối Cảm Biến</span>
        </button>
      `;

    actionsEl.querySelector('[data-action="sensor-connect"]')?.addEventListener('click', () => {
      openAuthModal(sensor.id, sensor.ip_address, sensor.tcp_port);
    });
    actionsEl.querySelector('[data-action="sensor-refresh"]')?.addEventListener('click', () => {
      refreshDeviceStatus(key, false);
    });
    actionsEl.querySelector('[data-action="sensor-disconnect"]')?.addEventListener('click', () => {
      disconnectDevice(key, sensor.id);
    });

    if (connected) {
      statusEl.className = 'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-success-container text-on-success-container';
      statusEl.innerHTML = `<span class="w-2 h-2 rounded-full bg-success"></span><span class="font-label text-label-sm">ĐÃ KẾT NỐI · ${isOn ? 'BẬT' : 'TẮT'}</span>`;
    } else {
      statusEl.className = 'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-surface-subtle text-on-surface-muted';
      statusEl.innerHTML = `<span class="w-2 h-2 rounded-full bg-on-surface-muted"></span><span class="font-label text-label-sm">CHƯA KẾT NỐI</span>`;
    }

    const params = sess?.status?.params;
    if (connected && params && typeof params.salinity_ppt === 'number') {
      const sal = params.salinity_ppt;
      const o2 = params.oxygen_mg_l;
      const ph = params.ph;

      document.getElementById('kpi-salinity').textContent = `${sal.toFixed(1)} ppt`;
      document.getElementById('kpi-oxygen').textContent = `${o2.toFixed(1)} mg/L`;
      document.getElementById('kpi-ph').textContent = ph.toFixed(2);

      document.getElementById('kpi-salinity-bar').style.width = `${Math.max(0, Math.min(100, (sal / 40) * 100))}%`;
      document.getElementById('kpi-oxygen-bar').style.width = `${Math.max(0, Math.min(100, (o2 / 12) * 100))}%`;
      document.getElementById('kpi-ph-bar').style.width = `${Math.max(0, Math.min(100, ((ph - 5) / 5) * 100))}%`;

      setKpiBadge(document.getElementById('kpi-salinity-badge'), Math.abs(sal - targetSal) <= 5, 'Đạt Ngưỡng', 'Lệch Ngưỡng');
      setKpiBadge(document.getElementById('kpi-oxygen-badge'), o2 >= targetO2, 'Tối Ưu', 'O₂ Thấp');
      setKpiBadge(document.getElementById('kpi-ph-badge'), ph >= targetPhMin && ph <= targetPhMax, 'Cân Bằng', 'Cảnh Báo pH');
    } else {
      document.getElementById('kpi-salinity').textContent = '-- ppt';
      document.getElementById('kpi-oxygen').textContent = '-- mg/L';
      document.getElementById('kpi-ph').textContent = '--';
      document.getElementById('kpi-salinity-bar').style.width = '0%';
      document.getElementById('kpi-oxygen-bar').style.width = '0%';
      document.getElementById('kpi-ph-bar').style.width = '0%';
      setKpiBadge(document.getElementById('kpi-salinity-badge'), null);
      setKpiBadge(document.getElementById('kpi-oxygen-badge'), null);
      setKpiBadge(document.getElementById('kpi-ph-badge'), null);
    }
  }

  function renderDevicesGrid() {
    const pond = getSelectedPond();
    const grid = document.getElementById('devices-grid');
    const countEl = document.getElementById('devices-count');
    if (!pond) return;

    const allDevices = pond.devices || [];
    const primarySensor = allDevices.find(d => d.type === 'ENV_SENSOR');
    const gridDevices = allDevices.filter(d => d !== primarySensor);

    countEl.textContent = `${gridDevices.length} thiết bị điều khiển đã gán`;

    if (gridDevices.length === 0) {
      grid.innerHTML = `
        <div class="lg:col-span-2 bg-surface-card border border-dashed border-outline rounded-md p-8 text-center flex flex-col items-center gap-2">
          <span class="material-symbols-outlined text-headline-lg text-on-surface-muted">devices_other</span>
          <p class="font-body text-body-md text-on-surface-muted">Chưa có thiết bị chấp hành nào trong ao này. Dùng "Quét Thiết Bị (UDP)" hoặc "Thêm Thủ Công" để thêm thiết bị.</p>
        </div>
      `;
      return;
    }

    grid.innerHTML = gridDevices.map(dev => renderDeviceCard(dev)).join('');
    bindDeviceCardEvents(grid, gridDevices);
  }

  function renderDeviceCard(dev) {
    const sess = getSession(dev);
    const connected = sess && sess.state === 'CONNECTED';
    const key = sess ? sess.key : deviceKey(dev);
    const isOn = connected ? Boolean(sess.status?.is_on) : Boolean(dev.is_on);
    const params = sess?.status?.params || {};
    const drawerOpen = state.openDrawers.has(key);

    const connBadge = connected
      ? `<span class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-success-container text-on-success-container"><span class="w-1.5 h-1.5 rounded-full bg-success"></span><span class="font-label text-label-sm">ĐÃ KẾT NỐI</span></span>`
      : `<span class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-surface-subtle text-on-surface-muted"><span class="w-1.5 h-1.5 rounded-full bg-on-surface-muted"></span><span class="font-label text-label-sm">CHƯA KẾT NỐI</span></span>`;

    let bodyHtml = '';
    let footerBtnLabel = 'Cấu Hình';

    if (dev.type === 'WATER_PUMP') {
      footerBtnLabel = 'Cấu Hình Bơm';
      const v = params.flow_rate_m3_per_h ?? 0;
      const t = params.duration_hours ?? 0;
      bodyHtml = `
        <div class="grid grid-cols-2 gap-3 bg-surface rounded p-3 border border-outline-variant">
          <div class="flex flex-col gap-0.5">
            <span class="font-body text-body-sm text-on-surface-muted">Lưu Lượng (V)</span>
            <span class="font-mono text-mono-md text-on-surface tabular-nums">${Number(v).toFixed(1)} m³/h</span>
          </div>
          <div class="flex flex-col gap-0.5">
            <span class="font-body text-body-sm text-on-surface-muted">Thời Gian (T)</span>
            <span class="font-mono text-mono-md text-on-surface tabular-nums">${Number(t).toFixed(1)} h</span>
          </div>
        </div>
        <div data-drawer="${esc(key)}" ${drawerOpen ? '' : 'hidden'} class="bg-surface-subtle rounded p-3 border border-outline flex flex-wrap items-end gap-3">
          <label class="flex flex-col gap-1">
            <span class="font-label text-label-sm text-on-surface">Lưu lượng V (m³/h)</span>
            <input data-field="pump-v" type="number" step="0.5" min="0" value="${Number(v) || 12.5}" class="w-28 rounded border-outline bg-surface-card font-mono text-mono-sm px-2.5 py-1.5">
          </label>
          <label class="flex flex-col gap-1">
            <span class="font-label text-label-sm text-on-surface">Thời gian T (h)</span>
            <input data-field="pump-t" type="number" step="0.5" min="0" value="${Number(t) || 2.0}" class="w-24 rounded border-outline bg-surface-card font-mono text-mono-sm px-2.5 py-1.5">
          </label>
          <button type="button" data-action="save-pump" data-key="${esc(key)}" class="px-3 py-1.5 rounded bg-primary text-on-primary hover:bg-on-primary-container font-label text-label-md cursor-pointer">Áp Dụng</button>
        </div>
      `;
    } else if (dev.type === 'AERATOR') {
      footerBtnLabel = 'Cấu Hình Quạt';
      const rpm = params.speed_rpm ?? 0;
      const scheds = Array.isArray(params.schedules) ? params.schedules : [];
      const schedStr = scheds.map(s => `${s.start}-${s.end}`).join(',');
      const pills = scheds.length
        ? scheds.map(s => `<span class="px-2.5 py-0.5 rounded-full bg-surface-card border border-outline-variant font-mono text-mono-sm text-on-surface tabular-nums">${esc(s.start)}–${esc(s.end)}</span>`).join('')
        : `<span class="font-body text-body-sm text-on-surface-muted">Chưa có lịch chạy</span>`;
      bodyHtml = `
        <div class="bg-surface rounded p-3 border border-outline-variant flex flex-col gap-2.5">
          <div class="flex items-center justify-between">
            <span class="font-body text-body-sm text-on-surface-muted">Tốc Độ Quay (C)</span>
            <span class="font-mono text-mono-md text-on-surface tabular-nums">${rpm} rpm</span>
          </div>
          <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-outline-variant">
            <div class="flex flex-wrap items-center gap-1.5">${pills}</div>
            <span class="font-mono text-mono-sm text-on-surface-muted tabular-nums">${scheds.length} / 8 khung giờ</span>
          </div>
        </div>
        <div data-drawer="${esc(key)}" ${drawerOpen ? '' : 'hidden'} class="bg-surface-subtle rounded p-3 border border-outline flex flex-col gap-3">
          <div class="flex flex-wrap items-end gap-3">
            <label class="flex flex-col gap-1">
              <span class="font-label text-label-sm text-on-surface">Tốc độ C (rpm)</span>
              <input data-field="aer-rpm" type="number" step="10" min="0" value="${rpm || 150}" class="w-28 rounded border-outline bg-surface-card font-mono text-mono-sm px-2.5 py-1.5">
            </label>
            <label class="flex-1 min-w-[200px] flex flex-col gap-1">
              <span class="font-label text-label-sm text-on-surface">Khung giờ (tối đa 8, cách nhau dấu phẩy)</span>
              <input data-field="aer-sched" type="text" placeholder="05:00-07:30,17:30-19:30" value="${esc(schedStr)}" class="w-full rounded border-outline bg-surface-card font-mono text-mono-sm px-2.5 py-1.5">
            </label>
            <button type="button" data-action="save-aerator" data-key="${esc(key)}" class="px-3 py-1.5 rounded bg-primary text-on-primary hover:bg-on-primary-container font-label text-label-md cursor-pointer">Áp Dụng</button>
          </div>
        </div>
      `;
    } else if (dev.type === 'PH_BALANCER') {
      footerBtnLabel = 'Cấu Hình pH';
      const wca = params.lime_kg ?? 0;
      const phMin = params.ph_min ?? 7.0;
      const curPh = params.current_ph ?? 7.4;
      bodyHtml = `
        <div class="grid grid-cols-3 gap-3 bg-surface rounded p-3 border border-outline-variant">
          <div class="flex flex-col gap-0.5">
            <span class="font-body text-body-sm text-on-surface-muted">Lượng Vôi (Wca)</span>
            <span class="font-mono text-mono-md text-on-surface tabular-nums">${Number(wca).toFixed(1)} kg</span>
          </div>
          <div class="flex flex-col gap-0.5">
            <span class="font-body text-body-sm text-on-surface-muted">Tối thiểu (pHmin)</span>
            <span class="font-mono text-mono-md text-on-surface tabular-nums">${Number(phMin).toFixed(1)}</span>
          </div>
          <div class="flex flex-col gap-0.5">
            <span class="font-body text-body-sm text-on-surface-muted">pH Hiện Tại</span>
            <span class="font-mono text-mono-md ${curPh < phMin ? 'text-warning' : 'text-success'} tabular-nums">${Number(curPh).toFixed(2)}</span>
          </div>
        </div>
        <div data-drawer="${esc(key)}" ${drawerOpen ? '' : 'hidden'} class="bg-surface-subtle rounded p-3 border border-outline flex flex-wrap items-end gap-3">
          <label class="flex flex-col gap-1">
            <span class="font-label text-label-sm text-on-surface">Vôi Wca (kg)</span>
            <input data-field="ph-wca" type="number" step="0.5" min="0" value="${Number(wca) || 2.5}" class="w-24 rounded border-outline bg-surface-card font-mono text-mono-sm px-2.5 py-1.5">
          </label>
          <label class="flex flex-col gap-1">
            <span class="font-label text-label-sm text-on-surface">pHmin</span>
            <input data-field="ph-min" type="number" step="0.1" min="0" max="14" value="${Number(phMin) || 7.0}" class="w-24 rounded border-outline bg-surface-card font-mono text-mono-sm px-2.5 py-1.5">
          </label>
          <label class="flex flex-col gap-1">
            <span class="font-label text-label-sm text-on-surface">pH hiện tại (tùy chọn)</span>
            <input data-field="ph-cur" type="number" step="0.1" min="0" max="14" value="${Number(curPh) || 7.4}" class="w-24 rounded border-outline bg-surface-card font-mono text-mono-sm px-2.5 py-1.5">
          </label>
          <button type="button" data-action="save-ph" data-key="${esc(key)}" class="px-3 py-1.5 rounded bg-primary text-on-primary hover:bg-on-primary-container font-label text-label-md cursor-pointer">Áp Dụng</button>
        </div>
      `;
    } else if (dev.type === 'AUTO_FEEDER') {
      footerBtnLabel = 'Sửa Lịch';
      const scheds = Array.isArray(params.schedules) ? params.schedules : [];
      const manualCount = params.manual_count ?? 0;
      const pills = scheds.length
        ? scheds.map(s => `<span class="px-2.5 py-1 rounded bg-surface-card border border-outline-variant font-mono text-mono-sm text-on-surface tabular-nums">${esc(s.time)} → ${Number(s.amount_kg).toFixed(1)} kg</span>`).join('')
        : `<span class="font-body text-body-sm text-on-surface-muted">Chưa có lịch cho ăn</span>`;
      bodyHtml = `
        <div class="bg-surface rounded p-3 border border-outline-variant flex flex-col gap-2">
          <div class="flex items-center justify-between">
            <span class="font-body text-body-sm text-on-surface-muted">Lịch Cho Ăn Hàng Ngày</span>
            <span class="font-mono text-mono-sm text-on-surface-muted tabular-nums">${scheds.length} / 8 khung giờ</span>
          </div>
          <div class="flex flex-wrap items-center gap-2">${pills}</div>
        </div>
        <div class="flex flex-wrap items-center justify-between gap-2 bg-primary-container/60 border border-teal-accent/30 rounded p-2.5">
          <div class="flex items-center gap-2">
            <span class="font-label text-label-sm text-on-primary-container">Wf (kg)</span>
            <input data-field="feed-now-wf" type="number" step="0.5" value="1.0" min="0.1" class="w-20 rounded border-outline bg-surface-card font-mono text-mono-sm px-2 py-1">
            <button type="button" data-action="feed-now" data-key="${esc(key)}" class="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-primary text-on-primary hover:bg-on-primary-container font-label text-label-sm cursor-pointer">Cho Ăn Ngay</button>
          </div>
          <span class="px-2 py-0.5 rounded-full bg-surface-card border border-outline-variant font-mono text-mono-sm text-on-surface tabular-nums">${manualCount} lần thủ công</span>
        </div>
        <div data-drawer="${esc(key)}" ${drawerOpen ? '' : 'hidden'} class="bg-surface-subtle rounded p-3 border border-outline flex flex-wrap items-end gap-3">
          <label class="flex flex-col gap-1">
            <span class="font-label text-label-sm text-on-surface">Giờ cho ăn (HH:MM)</span>
            <input data-field="feed-time" type="text" placeholder="07:00" value="07:00" class="w-28 rounded border-outline bg-surface-card font-mono text-mono-sm px-2.5 py-1.5">
          </label>
          <label class="flex flex-col gap-1">
            <span class="font-label text-label-sm text-on-surface">Lượng thức ăn Wf (kg)</span>
            <input data-field="feed-wf" type="number" step="0.5" min="0.1" value="1.5" class="w-28 rounded border-outline bg-surface-card font-mono text-mono-sm px-2.5 py-1.5">
          </label>
          <button type="button" data-action="save-feed" data-key="${esc(key)}" class="px-3 py-1.5 rounded bg-primary text-on-primary hover:bg-on-primary-container font-label text-label-md cursor-pointer">Thêm Lịch</button>
        </div>
      `;
    } else {
      // Additional ENV_SENSOR
      footerBtnLabel = 'Đọc Trạng Thái';
      const sal = params.salinity_ppt !== undefined ? `${Number(params.salinity_ppt).toFixed(1)} ppt` : '--';
      const o2 = params.oxygen_mg_l !== undefined ? `${Number(params.oxygen_mg_l).toFixed(1)} mg/L` : '--';
      const ph = params.ph !== undefined ? Number(params.ph).toFixed(2) : '--';
      bodyHtml = `
        <div class="grid grid-cols-3 gap-3 bg-surface rounded p-3 border border-outline-variant">
          <div class="flex flex-col gap-0.5"><span class="font-body text-body-sm text-on-surface-muted">Độ Mặn</span><span class="font-mono text-mono-md text-on-surface">${sal}</span></div>
          <div class="flex flex-col gap-0.5"><span class="font-body text-body-sm text-on-surface-muted">Oxy (O₂)</span><span class="font-mono text-mono-md text-on-surface">${o2}</span></div>
          <div class="flex flex-col gap-0.5"><span class="font-body text-body-sm text-on-surface-muted">pH</span><span class="font-mono text-mono-md text-on-surface">${ph}</span></div>
        </div>
      `;
    }

    return `
      <article data-device-key="${esc(key)}" class="h-full bg-surface-card border border-outline-variant rounded-md p-5 shadow-sm flex flex-col justify-between gap-4">
        <div class="flex flex-col gap-3">
          <header class="flex items-start justify-between gap-3">
            <div class="flex flex-col gap-1 min-w-0">
              <div class="flex flex-wrap items-center gap-2">
                <h3 class="font-title text-title-md text-on-surface truncate">${esc(dev.name || dev.id)}</h3>
                <span class="px-2 py-0.5 rounded bg-primary-container text-on-primary-container font-label text-label-sm">${esc(dev.type)}</span>
              </div>
              <p class="font-mono text-mono-sm text-on-surface-muted tabular-nums">${esc(dev.id)} · ${esc(dev.ip_address)}:${esc(dev.tcp_port)}</p>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              ${connected
                ? `<button type="button" data-action="disconnect" data-key="${esc(key)}" title="Ngắt kết nối" class="inline-flex items-center justify-center w-8 h-8 rounded bg-surface-subtle text-on-surface-muted hover:text-error hover:bg-error-container cursor-pointer"><span class="material-symbols-outlined text-body-lg">link_off</span></button>`
                : `<button type="button" data-action="connect" data-key="${esc(key)}" title="Kết nối / Xác thực" class="inline-flex items-center justify-center w-8 h-8 rounded bg-primary-container text-on-primary-container hover:bg-primary hover:text-on-primary cursor-pointer"><span class="material-symbols-outlined text-body-lg">lan</span></button>`
              }
              <button type="button" data-action="change-pass" data-key="${esc(key)}" title="Đổi mật khẩu" class="inline-flex items-center justify-center w-8 h-8 rounded bg-surface-subtle text-on-surface-muted hover:text-on-surface hover:bg-outline-variant cursor-pointer">
                <span class="material-symbols-outlined text-body-lg">key</span>
              </button>
              <button type="button" data-action="view-logs" data-key="${esc(key)}" title="Xem nhật ký" class="inline-flex items-center justify-center w-8 h-8 rounded bg-surface-subtle text-on-surface-muted hover:text-on-surface hover:bg-outline-variant cursor-pointer">
                <span class="material-symbols-outlined text-body-lg">terminal</span>
              </button>
              <button type="button" data-action="remove-device" data-id="${esc(dev.id)}" title="Gỡ khỏi ao" class="inline-flex items-center justify-center w-8 h-8 rounded bg-surface-subtle text-on-surface-muted hover:text-error hover:bg-error-container cursor-pointer">
                <span class="material-symbols-outlined text-body-lg">delete_outline</span>
              </button>
            </div>
          </header>

          <div class="flex items-center justify-between gap-3">
            ${connBadge}
            <div class="flex items-center gap-2">
              <span class="font-mono text-mono-sm ${isOn ? 'text-success' : 'text-on-surface-muted'}">${isOn ? 'BẬT' : 'TẮT'}</span>
              <button type="button" role="switch" aria-checked="${isOn}" data-action="toggle-power" data-key="${esc(key)}" class="relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent ${isOn ? 'bg-success' : 'bg-outline'} transition-colors duration-state-change">
                <span class="pointer-events-none inline-block h-5 w-5 transform rounded-full bg-surface-card shadow-sm transition-transform duration-state-change ${isOn ? 'translate-x-5' : 'translate-x-0'}"></span>
              </button>
            </div>
          </div>

          ${bodyHtml}
        </div>

        <footer class="flex items-center justify-end pt-2 border-t border-outline-variant">
          <button type="button" data-action="${dev.type === 'ENV_SENSOR' ? 'refresh-status' : 'toggle-drawer'}" data-key="${esc(key)}" class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded bg-surface-card border border-outline text-on-surface hover:bg-surface-subtle transition-colors duration-state-change cursor-pointer">
            <span class="material-symbols-outlined text-body-md">${dev.type === 'AUTO_FEEDER' ? 'calendar_clock' : 'tune'}</span>
            <span class="font-label text-label-md">${footerBtnLabel}</span>
          </button>
        </footer>
      </article>
    `;
  }

  function bindDeviceCardEvents(grid, devices) {
    const devByKey = new Map(devices.map(d => [deviceKey(d), d]));

    grid.querySelectorAll('[data-action="connect"]').forEach(btn => {
      btn.addEventListener('click', () => {
        const d = devByKey.get(btn.dataset.key);
        if (d) openAuthModal(d.id, d.ip_address, d.tcp_port);
      });
    });

    grid.querySelectorAll('[data-action="disconnect"]').forEach(btn => {
      btn.addEventListener('click', () => {
        const d = devByKey.get(btn.dataset.key);
        disconnectDevice(btn.dataset.key, d?.id || btn.dataset.key);
      });
    });

    grid.querySelectorAll('[data-action="toggle-power"]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const key = btn.dataset.key;
        const d = devByKey.get(key);
        const sess = d ? getSession(d) : null;
        if (!sess || sess.state !== 'CONNECTED') {
          appendLog('ERROR', d?.id || key, 'Cần kết nối & xác thực thiết bị trước khi bật/tắt nguồn.');
          if (d) openAuthModal(d.id, d.ip_address, d.tcp_port);
          return;
        }
        const nextPower = btn.getAttribute('aria-checked') === 'true' ? 'OFF' : 'ON';
        try {
          const res = await api('POST', `/api/devices/${encodeURIComponent(sess.key)}/power`, { power: nextPower });
          if (res.status) sess.status = res.status;
          appendLog('CONTROL', d.id, `Đã chuyển trạng thái nguồn sang ${nextPower === 'ON' ? 'BẬT' : 'TẮT'}`);
          renderDevicesGrid();
        } catch (err) {
          appendLog('ERROR', d.id, `Lỗi bật/tắt nguồn: ${err.message}`);
        }
      });
    });

    grid.querySelectorAll('[data-action="toggle-drawer"]').forEach(btn => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.key;
        if (state.openDrawers.has(key)) state.openDrawers.delete(key);
        else state.openDrawers.add(key);
        renderDevicesGrid();
      });
    });

    grid.querySelectorAll('[data-action="refresh-status"]').forEach(btn => {
      btn.addEventListener('click', () => refreshDeviceStatus(btn.dataset.key, false));
    });

    grid.querySelectorAll('[data-action="change-pass"]').forEach(btn => {
      btn.addEventListener('click', () => {
        const d = devByKey.get(btn.dataset.key);
        const sess = d ? getSession(d) : null;
        if (!sess || sess.state !== 'CONNECTED') {
          appendLog('ERROR', d?.id || btn.dataset.key, 'Cần kết nối thiết bị trước khi đổi mật khẩu.');
          if (d) openAuthModal(d.id, d.ip_address, d.tcp_port);
          return;
        }
        openChangePassModal(d.id, sess.key);
      });
    });

    grid.querySelectorAll('[data-action="view-logs"]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const d = devByKey.get(btn.dataset.key);
        if (!d) return;
        document.getElementById('log-device-filter').value = d.id;
        toggleLogsPanel(true);
        const sess = getSession(d);
        if (sess && sess.state === 'CONNECTED') {
          await fetchDeviceLogs(sess.key, d.id);
        }
        renderLogs();
      });
    });

    grid.querySelectorAll('[data-action="remove-device"]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const pond = getSelectedPond();
        if (!pond) return;
        const devId = btn.dataset.id;
        try {
          await api('DELETE', `/api/ponds/${encodeURIComponent(pond.id)}/devices/${encodeURIComponent(devId)}`);
          await loadPonds();
          appendLog('SYSTEM', devId, `Đã gỡ thiết bị khỏi ${pond.name}`);
          renderAll();
        } catch (err) {
          appendLog('ERROR', devId, `Lỗi gỡ thiết bị: ${err.message}`);
        }
      });
    });

    // Pump config
    grid.querySelectorAll('[data-action="save-pump"]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const card = btn.closest('article');
        const key = btn.dataset.key;
        const d = devByKey.get(key);
        const sess = d ? getSession(d) : null;
        if (!sess || sess.state !== 'CONNECTED') return openAuthModal(d.id, d.ip_address, d.tcp_port);
        const v = Number(card.querySelector('[data-field="pump-v"]').value);
        const t = Number(card.querySelector('[data-field="pump-t"]').value);
        try {
          const res = await api('POST', `/api/devices/${encodeURIComponent(sess.key)}/pump`, {
            flow_rate_m3_per_h: v,
            duration_hours: t,
          });
          if (res.status) sess.status = res.status;
          state.openDrawers.delete(key);
          appendLog('CONTROL', d.id, `Đã cập nhật bơm: V=${v} m³/h, T=${t} h`);
          renderDevicesGrid();
        } catch (err) {
          appendLog('ERROR', d.id, `Lỗi cấu hình bơm: ${err.message}`);
        }
      });
    });

    // Aerator config
    grid.querySelectorAll('[data-action="save-aerator"]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const card = btn.closest('article');
        const key = btn.dataset.key;
        const d = devByKey.get(key);
        const sess = d ? getSession(d) : null;
        if (!sess || sess.state !== 'CONNECTED') return openAuthModal(d.id, d.ip_address, d.tcp_port);
        const rpm = Number(card.querySelector('[data-field="aer-rpm"]').value);
        const schedules = card.querySelector('[data-field="aer-sched"]').value.trim();
        try {
          const res = await api('POST', `/api/devices/${encodeURIComponent(sess.key)}/aerator`, {
            speed_rpm: rpm,
            schedules,
          });
          if (res.status) sess.status = res.status;
          state.openDrawers.delete(key);
          appendLog('SCHEDULE', d.id, `Đã cập nhật quạt: C=${rpm} rpm, lịch=${schedules || 'trống'}`);
          renderDevicesGrid();
        } catch (err) {
          appendLog('ERROR', d.id, `Lỗi cấu hình quạt: ${err.message}`);
        }
      });
    });

    // pH Balancer config
    grid.querySelectorAll('[data-action="save-ph"]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const card = btn.closest('article');
        const key = btn.dataset.key;
        const d = devByKey.get(key);
        const sess = d ? getSession(d) : null;
        if (!sess || sess.state !== 'CONNECTED') return openAuthModal(d.id, d.ip_address, d.tcp_port);
        const lime_kg = Number(card.querySelector('[data-field="ph-wca"]').value);
        const ph_min = Number(card.querySelector('[data-field="ph-min"]').value);
        const curRaw = card.querySelector('[data-field="ph-cur"]').value;
        const payload = { lime_kg, ph_min };
        if (curRaw !== '') payload.current_ph = Number(curRaw);
        try {
          const res = await api('POST', `/api/devices/${encodeURIComponent(sess.key)}/ph`, payload);
          if (res.status) sess.status = res.status;
          state.openDrawers.delete(key);
          appendLog('CONTROL', d.id, `Đã cập nhật pH: Wca=${lime_kg} kg, pHmin=${ph_min}`);
          renderDevicesGrid();
        } catch (err) {
          appendLog('ERROR', d.id, `Lỗi cấu hình pH: ${err.message}`);
        }
      });
    });

    // Auto Feeder: Feed Now
    grid.querySelectorAll('[data-action="feed-now"]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const card = btn.closest('article');
        const key = btn.dataset.key;
        const d = devByKey.get(key);
        const sess = d ? getSession(d) : null;
        if (!sess || sess.state !== 'CONNECTED') return openAuthModal(d.id, d.ip_address, d.tcp_port);
        const feed_kg = Number(card.querySelector('[data-field="feed-now-wf"]').value) || 1.0;
        try {
          const res = await api('POST', `/api/devices/${encodeURIComponent(sess.key)}/feed-now`, { feed_kg });
          if (res.status) sess.status = res.status;
          appendLog('CONTROL', d.id, `Đã cho ăn thủ công: Wf=${feed_kg} kg`);
          renderDevicesGrid();
        } catch (err) {
          appendLog('ERROR', d.id, `Lỗi cho ăn thủ công: ${err.message}`);
        }
      });
    });

    // Auto Feeder: Add schedule
    grid.querySelectorAll('[data-action="save-feed"]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const card = btn.closest('article');
        const key = btn.dataset.key;
        const d = devByKey.get(key);
        const sess = d ? getSession(d) : null;
        if (!sess || sess.state !== 'CONNECTED') return openAuthModal(d.id, d.ip_address, d.tcp_port);
        const time = card.querySelector('[data-field="feed-time"]').value.trim();
        const feed_kg = Number(card.querySelector('[data-field="feed-wf"]').value);
        try {
          const res = await api('POST', `/api/devices/${encodeURIComponent(sess.key)}/feed`, { time, feed_kg });
          if (res.status) sess.status = res.status;
          state.openDrawers.delete(key);
          appendLog('SCHEDULE', d.id, `Đã thêm lịch cho ăn: ${time} -> ${feed_kg} kg`);
          renderDevicesGrid();
        } catch (err) {
          appendLog('ERROR', d.id, `Lỗi thêm lịch cho ăn: ${err.message}`);
        }
      });
    });
  }

  // --- Logs ---
  function updateLogFilterOptions() {
    const sel = document.getElementById('log-device-filter');
    const prev = sel.value;
    const pond = getSelectedPond();
    const devs = pond?.devices || [];
    sel.innerHTML = `<option value="ALL">Tất cả thiết bị</option>` +
      devs.map(d => `<option value="${esc(d.id)}">${esc(d.id)} (${esc(d.type)})</option>`).join('');
    if ([...sel.options].some(o => o.value === prev)) sel.value = prev;
  }

  async function fetchDeviceLogs(key, devId) {
    try {
      const res = await api('GET', `/api/devices/${encodeURIComponent(key)}/logs?count=15`);
      const entries = res.entries || [];
      for (let i = entries.length - 1; i >= 0; i--) {
        appendLog('DEVICE', devId, entries[i]);
      }
    } catch (err) {
      appendLog('ERROR', devId, `Không thể tải nhật ký: ${err.message}`);
    }
  }

  function renderLogs() {
    const filter = document.getElementById('log-device-filter').value;
    const container = document.getElementById('logs-body');
    const filtered = filter === 'ALL' ? state.logs : state.logs.filter(l => l.dev === filter);
    if (filtered.length === 0) {
      container.innerHTML = `<div class="text-ocean-navy-muted">Chưa có bản ghi nhật ký nào.</div>`;
      return;
    }
    container.innerHTML = filtered.map(l => `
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

  function openAuthModal(devId, host, port) {
    state.authTarget = { id: devId, host, port: Number(port) };
    document.getElementById('auth-dev-id').textContent = devId;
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
      await loadSessions();
      appendLog('AUTH', devId, `Đã ngắt kết nối phiên TCP (${key})`);
      renderAll();
    } catch (err) {
      appendLog('ERROR', devId, `Lỗi ngắt kết nối: ${err.message}`);
    }
  }

  function openChangePassModal(devId, key) {
    state.changePassTarget = { id: devId, key };
    document.getElementById('change-pass-dev-id').textContent = `${devId} (${key})`;
    document.getElementById('cp-old-pass').value = '';
    document.getElementById('cp-new-pass').value = '';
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
    calcPondVol();
    document.getElementById('pond-modal').showModal();
  }

  // --- UDP Scanner ---
  async function runUdpScan() {
    const statusDot = document.getElementById('scan-status-dot');
    const statusText = document.getElementById('scan-status-text');
    const tbody = document.getElementById('scan-results-body');
    const btn = document.getElementById('btn-run-scan');

    btn.disabled = true;
    statusDot.className = 'w-2 h-2 rounded-full bg-warning';
    statusText.textContent = 'Đang phát gói tin AQUACARE_SCAN trên cổng UDP 9100...';
    tbody.innerHTML = `<tr><td colspan="7" class="py-8 px-4 text-center font-body text-body-sm text-on-surface-muted">Đang quét mạng nội bộ...</td></tr>`;

    try {
      const res = await api('POST', '/api/discover', {
        discovery_port: 9100,
        timeout_ms: state.settings.scanMs,
      });
      const devices = res.devices || [];
      statusDot.className = 'w-2 h-2 rounded-full bg-success';
      statusText.textContent = `Đã tìm thấy ${devices.length} thiết bị trên cổng UDP 9100.`;
      appendLog('SCAN', 'UDP-9100', `Quét hoàn tất: tìm thấy ${devices.length} thiết bị`);

      if (devices.length === 0) {
        tbody.innerHTML = `<tr><td colspan="7" class="py-8 px-4 text-center font-body text-body-sm text-on-surface-muted">Không tìm thấy thiết bị nào. Hãy đảm bảo device_server đang chạy.</td></tr>`;
        return;
      }

      tbody.innerHTML = devices.map((d, idx) => `
        <tr class="hover:bg-surface-subtle transition-colors duration-state-change">
          <td class="py-3 px-4"><span class="px-2 py-0.5 rounded bg-primary-container text-on-primary-container font-label text-label-sm">${esc(d.type)}</span></td>
          <td class="py-3 px-4 font-mono text-mono-sm text-on-surface tabular-nums">${esc(d.id)}</td>
          <td class="py-3 px-4 font-mono text-mono-sm text-on-surface tabular-nums">${esc(d.ip_address)}</td>
          <td class="py-3 px-4 font-mono text-mono-sm text-on-surface tabular-nums">${esc(d.tcp_port)}</td>
          <td class="py-3 px-4"><span class="px-2 py-0.5 rounded-full ${d.is_on ? 'bg-success-container text-on-success-container' : 'bg-surface-subtle text-on-surface-muted'} font-label text-label-sm">${d.is_on ? 'BẬT' : 'TẮT'}</span></td>
          <td class="py-3 px-4 font-body text-body-sm text-on-surface">${esc(d.name || d.id)}</td>
          <td class="py-3 px-4 text-right">
            <button type="button" data-add-scan-idx="${idx}" class="px-3 py-1.5 rounded bg-primary text-on-primary hover:bg-on-primary-container font-label text-label-sm cursor-pointer">Thêm vào Ao</button>
          </td>
        </tr>
      `).join('');

      tbody.querySelectorAll('[data-add-scan-idx]').forEach(addBtn => {
        addBtn.addEventListener('click', async () => {
          const pond = getSelectedPond();
          if (!pond) {
            appendLog('ERROR', 'SYS-CTRL', 'Hãy tạo một ao nuôi trước khi thêm thiết bị.');
            return;
          }
          const d = devices[Number(addBtn.dataset.addScanIdx)];
          try {
            await api('POST', `/api/ponds/${encodeURIComponent(pond.id)}/devices`, {
              id: d.id,
              type: d.type,
              name: d.name || d.id,
              ip_address: d.ip_address,
              tcp_port: d.tcp_port,
              is_on: Boolean(d.is_on),
            });
            await loadPonds();
            appendLog('SYSTEM', d.id, `Đã thêm thiết bị vào ${pond.name}`);
            document.getElementById('scanner-modal').close();
            renderAll();
          } catch (err) {
            appendLog('ERROR', d.id, `Lỗi thêm thiết bị: ${err.message}`);
          }
        });
      });
    } catch (err) {
      statusDot.className = 'w-2 h-2 rounded-full bg-error';
      statusText.textContent = `Lỗi quét UDP: ${err.message}`;
      appendLog('ERROR', 'UDP-9100', `Lỗi quét UDP: ${err.message}`);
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

    document.getElementById('btn-open-scanner').addEventListener('click', () => {
      document.getElementById('scanner-modal').showModal();
    });
    document.getElementById('nav-scan').addEventListener('click', () => {
      document.getElementById('scanner-modal').showModal();
    });
    document.getElementById('btn-run-scan').addEventListener('click', runUdpScan);

    document.getElementById('btn-add-manual').addEventListener('click', () => {
      if (!getSelectedPond()) {
        appendLog('ERROR', 'SYS-CTRL', 'Hãy tạo một ao nuôi trước khi thêm thiết bị.');
        return;
      }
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
      state.settings.pollMs = Math.max(1000, Number(document.getElementById('settings-poll-ms').value) || 3000);
      state.settings.scanMs = Math.max(500, Number(document.getElementById('settings-scan-ms').value) || 1500);
      restartPolling();
      document.getElementById('settings-saved-banner').hidden = false;
      appendLog('SYSTEM', 'SYS-CTRL', `Đã lưu cài đặt (poll=${state.settings.pollMs}ms, scan=${state.settings.scanMs}ms)`);
    });

    document.getElementById('log-device-filter').addEventListener('change', renderLogs);
    document.getElementById('logs-collapse-btn').addEventListener('click', () => toggleLogsPanel());
    document.getElementById('btn-refresh-logs').addEventListener('click', async () => {
      const pond = getSelectedPond();
      const filter = document.getElementById('log-device-filter').value;
      if (pond) {
        const targets = (pond.devices || []).filter(d => filter === 'ALL' || d.id === filter);
        for (const d of targets) {
          const sess = getSession(d);
          if (sess && sess.state === 'CONNECTED') {
            await fetchDeviceLogs(sess.key, d.id);
          }
        }
      }
      appendLog('SYSTEM', 'SYS-CTRL', 'Đã làm mới luồng nhật ký');
    });

    // Pond Form Submit
    document.getElementById('pond-form-area').addEventListener('input', calcPondVol);
    document.getElementById('pond-form-depth').addEventListener('input', calcPondVol);
    document.getElementById('pond-form').addEventListener('submit', async e => {
      e.preventDefault();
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
      try {
        if (state.editingPondId) {
          await api('PUT', `/api/ponds/${encodeURIComponent(state.editingPondId)}`, payload);
          appendLog('SYSTEM', state.editingPondId, `Đã cập nhật thông tin ${payload.name}`);
        } else {
          const res = await api('POST', '/api/ponds', payload);
          state.selectedPondId = res.pond.id;
          appendLog('SYSTEM', res.pond.id, `Đã tạo ao nuôi mới: ${payload.name}`);
        }
        await loadPonds();
        document.getElementById('pond-modal').close();
        renderAll();
      } catch (err) {
        appendLog('ERROR', 'SYS-CTRL', `Lỗi lưu thông tin ao: ${err.message}`);
      }
    });

    document.getElementById('btn-delete-pond-modal').addEventListener('click', async () => {
      if (!state.editingPondId) return;
      try {
        await api('DELETE', `/api/ponds/${encodeURIComponent(state.editingPondId)}`);
        appendLog('SYSTEM', state.editingPondId, 'Đã xóa ao nuôi');
        state.editingPondId = null;
        await loadPonds();
        document.getElementById('pond-modal').close();
        renderAll();
      } catch (err) {
        appendLog('ERROR', 'SYS-CTRL', `Lỗi xóa ao: ${err.message}`);
      }
    });

    // Manual Device Form Submit
    document.getElementById('manual-device-form').addEventListener('submit', async e => {
      e.preventDefault();
      const pond = getSelectedPond();
      if (!pond) return;
      const payload = {
        id: document.getElementById('manual-dev-id').value.trim(),
        type: document.getElementById('manual-dev-type').value,
        name: document.getElementById('manual-dev-name').value.trim(),
        ip_address: document.getElementById('manual-dev-ip').value.trim(),
        tcp_port: Number(document.getElementById('manual-dev-port').value),
      };
      try {
        await api('POST', `/api/ponds/${encodeURIComponent(pond.id)}/devices`, payload);
        await loadPonds();
        appendLog('SYSTEM', payload.id, `Đã thêm thủ công thiết bị vào ${pond.name}`);
        document.getElementById('manual-device-modal').close();
        e.target.reset();
        document.getElementById('manual-dev-ip').value = '127.0.0.1';
        renderAll();
      } catch (err) {
        appendLog('ERROR', payload.id, `Lỗi thêm thiết bị: ${err.message}`);
      }
    });

    // Auth Modal Submit
    document.getElementById('btn-toggle-auth-pass').addEventListener('click', () => {
      const inp = document.getElementById('auth-pass');
      inp.type = inp.type === 'password' ? 'text' : 'password';
    });

    document.getElementById('auth-form').addEventListener('submit', async e => {
      e.preventDefault();
      if (!state.authTarget) return;
      const { id, host, port } = state.authTarget;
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
        const res = await api('POST', '/api/connect', { host, port, password });
        setStepStyle('step-auth', 'done');
        setStepStyle('step-done', 'done');
        await loadSessions();
        appendLog('AUTH', res.session?.device_id || id, `Kết nối & xác thực TCP thành công (${host}:${port})`);
        renderAll();
        setTimeout(() => document.getElementById('auth-modal').close(), 300);
      } catch (err) {
        setStepStyle('step-auth', 'error');
        errEl.textContent = err.message;
        errEl.hidden = false;
        appendLog('ERROR', id, `Xác thực thất bại: ${err.message}`);
      } finally {
        submitBtn.disabled = false;
      }
    });

    // Change Password Form Submit
    document.getElementById('change-pass-form').addEventListener('submit', async e => {
      e.preventDefault();
      if (!state.changePassTarget) return;
      const { id, key } = state.changePassTarget;
      const old_password = document.getElementById('cp-old-pass').value;
      const new_password = document.getElementById('cp-new-pass').value;
      const errEl = document.getElementById('cp-error');
      errEl.hidden = true;
      try {
        await api('POST', `/api/devices/${encodeURIComponent(key)}/password`, { old_password, new_password });
        appendLog('AUTH', id, 'Đã đổi mật khẩu thiết bị thành công');
        document.getElementById('change-pass-modal').close();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
        appendLog('ERROR', id, `Lỗi đổi mật khẩu: ${err.message}`);
      }
    });
  }

  // --- Bootstrap ---
  async function init() {
    bindStaticEvents();
    await loadHealth();
    await loadPonds();
    await loadSessions();
    appendLog('SYSTEM', state.appId, 'Bảng điều khiển AquaCare đã sẵn sàng');
    renderAll();
    restartPolling();
  }

  init();
})();
