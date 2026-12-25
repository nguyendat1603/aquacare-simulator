/* AquaCare Simulator — Interactive 3D Aquaculture Pond Digital Twin (Zero-Dependency Canvas 3D Engine) */
(() => {
  'use strict';

  const TAU = Math.PI * 2;

  const CAMERA_PRESETS = {
    iso: { yaw: -0.62, pitch: 0.54, zoom: 1.0 },
    top: { yaw: 0.0, pitch: 1.38, zoom: 1.04 },
    side: { yaw: -0.05, pitch: 0.16, zoom: 1.12 },
  };

  const DEVICE_TYPE_LABELS = {
    ENV_SENSOR: 'Cảm biến môi trường',
    WATER_PUMP: 'Máy bơm nước',
    AERATOR: 'Quạt sục khí',
    PH_BALANCER: 'Bộ cân bằng pH',
    AUTO_FEEDER: 'Máy cho ăn tự động',
  };

  const DEVICE_SHORT_LABELS = {
    ENV_SENSOR: 'Cảm biến',
    WATER_PUMP: 'Máy bơm',
    AERATOR: 'Quạt sục khí',
    PH_BALANCER: 'Cân bằng pH',
    AUTO_FEEDER: 'Máy cho ăn',
  };

  // Fixed particle pool caps for guaranteed 60fps & bounded memory
  const MAX_BUBBLES = 90;
  const MAX_SPRAY = 75;
  const MAX_LIME = 110;
  const MAX_FEED = 85;
  const MAX_RIPPLES = 36;
  const MAX_CREATURES = 11;

  function clamp(v, min, max) {
    return v < min ? min : v > max ? max : v;
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function damp(curr, target, lambda, dt) {
    return lerp(curr, target, 1 - Math.exp(-lambda * dt));
  }

  function wrapAngle(a) {
    let r = (a + Math.PI) % TAU;
    if (r < 0) r += TAU;
    return r - Math.PI;
  }

  function dampAngle(curr, target, lambda, dt) {
    const diff = wrapAngle(target - curr);
    return curr + diff * (1 - Math.exp(-lambda * dt));
  }

  function deviceKey(dev) {
    if (!dev) return '';
    return `${dev.ip_address || ''}:${dev.tcp_port ?? ''}`;
  }

  function sessionMatchesDevice(sess, dev) {
    if (!sess || !dev) return false;
    const key = deviceKey(dev);
    if (sess.key && key && sess.key !== key) return false;
    if (sess.host && dev.ip_address && sess.host !== dev.ip_address) return false;
    if (sess.port !== undefined && dev.tcp_port !== undefined && Number(sess.port) !== Number(dev.tcp_port)) {
      return false;
    }
    if (dev.id && sess.device_id && sess.device_id !== dev.id) return false;
    if (dev.type && sess.device_type && sess.device_type !== dev.type) return false;
    return true;
  }

  function isSessionConnected(sess, dev) {
    if (!sess || sess.state !== 'CONNECTED' || sess.authenticated !== true) return false;
    if (sess.verified_identity === false) return false;
    if (dev && !sessionMatchesDevice(sess, dev)) return false;
    return true;
  }

  function resolveSession(dev, sessions, fallbackSensor, fallbackSensorSession) {
    if (!dev) return null;
    if (fallbackSensor && fallbackSensorSession && dev.id && fallbackSensor.id === dev.id) {
      if (sessionMatchesDevice(fallbackSensorSession, dev)) return fallbackSensorSession;
    }
    if (!sessions) return null;
    const key = deviceKey(dev);
    if (sessions instanceof Map) {
      const s = sessions.get(key);
      if (s && sessionMatchesDevice(s, dev)) return s;
      for (const candidate of sessions.values()) {
        if (sessionMatchesDevice(candidate, dev)) return candidate;
      }
      return null;
    }
    if (Array.isArray(sessions)) {
      for (let i = 0; i < sessions.length; i++) {
        if (sessionMatchesDevice(sessions[i], dev)) return sessions[i];
      }
      return null;
    }
    if (typeof sessions === 'object') {
      if (sessions[key] && sessionMatchesDevice(sessions[key], dev)) {
        return sessions[key];
      }
      const vals = Object.values(sessions);
      for (let i = 0; i < vals.length; i++) {
        if (sessionMatchesDevice(vals[i], dev)) return vals[i];
      }
    }
    return null;
  }

  function deviceIsOn(dev, sess) {
    if (isSessionConnected(sess, dev) && sess.status && typeof sess.status.is_on === 'boolean') {
      return sess.status.is_on;
    }
    return Boolean(dev && (dev.is_on ?? dev.last_known_on ?? false));
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  function createPond3D(canvasOrSelector, options = {}) {
    const canvas =
      typeof canvasOrSelector === 'string'
        ? document.querySelector(canvasOrSelector) || document.getElementById(canvasOrSelector)
        : canvasOrSelector;

    if (!canvas || typeof canvas.getContext !== 'function') {
      return {
        updateState() {},
        triggerFeed() {},
        triggerLime() {},
        setCameraPreset() {},
        resetCamera() {},
        zoomBy() {},
        setPaused() {},
        resize() {},
        destroy() {},
      };
    }

    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      return {
        updateState() {},
        triggerFeed() {},
        triggerLime() {},
        setCameraPreset() {},
        resetCamera() {},
        zoomBy() {},
        setPaused() {},
        resize() {},
        destroy() {},
      };
    }

    const onSelectDevice = typeof options.onSelectDevice === 'function' ? options.onSelectDevice : null;
    const onCameraChange = typeof options.onCameraChange === 'function' ? options.onCameraChange : null;

    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    // --- Viewport & Render State ---
    let viewW = 800;
    let viewH = 400;
    let dpr = 1;
    let destroyed = false;
    let manualPaused = false;
    let hiddenByLayout = false;
    let rafId = 0;
    let lastFrameMs = 0;
    let simTime = 0;

    // --- Camera State ---
    let activePreset = 'iso';
    const cam = {
      yaw: CAMERA_PRESETS.iso.yaw,
      pitch: CAMERA_PRESETS.iso.pitch,
      zoom: CAMERA_PRESETS.iso.zoom,
      targetYaw: CAMERA_PRESETS.iso.yaw,
      targetPitch: CAMERA_PRESETS.iso.pitch,
      targetZoom: CAMERA_PRESETS.iso.zoom,
      velYaw: 0,
      velPitch: 0,
      dist: 14.8,
      // Cached trig & position updated every frame
      cosY: 1,
      sinY: 0,
      cosP: 1,
      sinP: 0,
      focal: 500,
      cx: 400,
      cy: 200,
      targetY: -0.45,
      posX: 0,
      posY: 6,
      posZ: 12,
    };

    // --- Pointer Interaction State ---
    const pointer = {
      active: false,
      pointerId: null,
      startX: 0,
      startY: 0,
      lastX: 0,
      lastY: 0,
      dragDist: 0,
      hoverX: -9999,
      hoverY: -9999,
      inside: false,
      hoveredDeviceId: null,
      selectedPulseId: null,
      selectedPulseTime: 0,
      touches: new Map(),
      lastPinchDist: 0,
    };

    // --- Pond & Equipment State ---
    const world = {
      pond: null,
      pondId: null,
      // Target and interpolated tank dimensions in 3D world units
      targetHalfL: 3.25,
      targetHalfW: 2.2,
      targetDepth: 1.38,
      halfL: 3.25,
      halfW: 2.2,
      depth: 1.38,
      realL: 27.2,
      realW: 18.4,
      realDepth: 1.8,
      isShrimp: true,
      // Optical water health & color interpolation
      waterHealth: 'offline', // 'optimal' | 'warning' | 'offline'
      healthWarnLerp: 0,
      healthOnlineLerp: 0,
      limeBloom: 0,
      // Live telemetry values
      telemetry: {
        hasData: false,
        connected: false,
        isOn: false,
        salinity: null,
        oxygen: null,
        ph: null,
        salOk: true,
        o2Ok: true,
        phOk: true,
      },
      // Resolved device models in the pond
      deviceModels: [],
      // Event detection tracking per device
      lastDosingCounts: new Map(),
      lastManualFeedCounts: new Map(),
      lastLimeTriggerAt: new Map(),
      lastFeedTriggerAt: new Map(),
      // Screen-space hit targets refreshed every frame
      hitTargets: [],
    };

    // --- Particle Pools & Creatures ---
    const bubbles = [];
    const sprays = [];
    const limeParticles = [];
    const feedParticles = [];
    const ripples = [];
    const creatures = [];

    // Surface wave impulses (from splashes)
    const waveImpulses = [];
    const MAX_WAVE_IMPULSES = 10;

    // Directional sun light (normalized)
    const LIGHT = (() => {
      const lx = 0.42;
      const ly = 0.84;
      const lz = 0.34;
      const inv = 1 / Math.hypot(lx, ly, lz);
      return { x: lx * inv, y: ly * inv, z: lz * inv };
    })();

    // Initialize stylized swimming aquatic creatures
    function initCreatures() {
      creatures.length = 0;
      for (let i = 0; i < MAX_CREATURES; i++) {
        const angle = (i / MAX_CREATURES) * TAU + (i % 3) * 0.4;
        const rx = 0.35 + (i % 4) * 0.14;
        const rz = 0.32 + ((i + 2) % 4) * 0.14;
        creatures.push({
          x: Math.cos(angle) * world.halfL * rx,
          y: -world.depth * (0.28 + ((i * 0.19) % 0.56)),
          z: Math.sin(angle) * world.halfW * rz,
          vx: Math.cos(angle + 1.4) * 0.5,
          vy: 0,
          vz: Math.sin(angle + 1.4) * 0.5,
          heading: angle + 1.4,
          speed: 0.42 + (i % 5) * 0.09,
          phase: i * 1.17,
          size: 0.22 + (i % 4) * 0.045,
          depthPref: 0.26 + ((i * 0.17) % 0.56),
          wanderAngle: angle,
          tint: i % 3,
        });
      }
    }
    initCreatures();

    // --- 3D Projection Helpers ---
    function updateCameraMatrix() {
      cam.cosY = Math.cos(cam.yaw);
      cam.sinY = Math.sin(cam.yaw);
      cam.cosP = Math.cos(cam.pitch);
      cam.sinP = Math.sin(cam.pitch);
      cam.targetY = -world.depth * 0.32;
      cam.cx = viewW * 0.5;
      cam.cy = viewH * (0.51 + Math.max(0, (0.55 - cam.pitch) * 0.08));
      const minDim = Math.min(viewW, viewH);
      const aspectBoost = clamp(viewW / Math.max(viewH, 1), 1.0, 2.0);
      cam.focal = minDim * (1.28 + (aspectBoost - 1.0) * 0.18);

      // World-space camera position
      cam.posX = -cam.dist * cam.cosP * cam.sinY;
      cam.posY = cam.targetY + cam.dist * cam.sinP;
      cam.posZ = cam.dist * cam.cosP * cam.cosY;
    }

    function project(x, y, z) {
      const py = y - cam.targetY;
      const rx = x * cam.cosY + z * cam.sinY;
      const rz = -x * cam.sinY + z * cam.cosY;
      const ry = py * cam.cosP - rz * cam.sinP;
      const vz = py * cam.sinP + rz * cam.cosP;
      const dist = Math.max(1.5, cam.dist - vz);
      const scale = (cam.focal / dist) * cam.zoom;
      return {
        x: cam.cx + rx * scale,
        y: cam.cy - ry * scale,
        dist,
        scale,
      };
    }

    // --- Dynamic Wave Height Function ---
    function waveHeight(x, z, t) {
      if (prefersReducedMotion) return 0;
      let h =
        Math.sin(x * 1.15 + t * 1.65) * 0.032 +
        Math.cos(z * 1.45 - t * 1.35) * 0.026 +
        Math.sin((x * 0.8 + z * 0.9) * 1.4 + t * 2.2) * 0.014;

      // Extra turbulence near active aerators & pump landing spots
      for (let i = 0; i < world.deviceModels.length; i++) {
        const m = world.deviceModels[i];
        if (!m.isOn) continue;
        if (m.type === 'AERATOR') {
          const dx = x - m.x;
          const dz = z - m.z;
          const d2 = dx * dx + dz * dz;
          if (d2 < 3.4) {
            const d = Math.sqrt(d2);
            const intensity = clamp((m.rpm || 150) / 180, 0.5, 1.6);
            h += Math.sin(d * 6.5 - t * 7.8) * Math.exp(-d * 0.9) * 0.042 * intensity;
          }
        } else if (m.type === 'WATER_PUMP') {
          const dx = x - m.jetTargetX;
          const dz = z - m.jetTargetZ;
          const d2 = dx * dx + dz * dz;
          if (d2 < 2.6) {
            const d = Math.sqrt(d2);
            const flowFactor = clamp((m.flowRate || 12) / 15, 0.5, 1.5);
            h += Math.sin(d * 7.5 - t * 8.5) * Math.exp(-d * 1.1) * 0.038 * flowFactor;
          }
        }
      }

      // Transient splash impulses (from feed & lime)
      for (let i = 0; i < waveImpulses.length; i++) {
        const imp = waveImpulses[i];
        const dx = x - imp.x;
        const dz = z - imp.z;
        const d = Math.sqrt(dx * dx + dz * dz);
        const waveFront = imp.age * 2.4;
        const delta = d - waveFront;
        if (Math.abs(delta) < 1.1) {
          const fade = Math.max(0, 1 - imp.age / imp.life);
          h += Math.cos(delta * 5.2) * Math.exp(-delta * delta * 2.8) * imp.amp * fade;
        }
      }

      return h;
    }

    function addWaveImpulse(x, z, amp, life) {
      if (waveImpulses.length >= MAX_WAVE_IMPULSES) {
        waveImpulses.shift();
      }
      waveImpulses.push({ x, z, amp: amp || 0.045, age: 0, life: life || 1.6 });
    }

    // --- Particle Spawners (strictly capped) ---
    function spawnBubble(x, y, z, radius, vy) {
      if (bubbles.length >= MAX_BUBBLES) return;
      bubbles.push({
        x,
        y,
        z,
        vx: (Math.random() - 0.5) * 0.35,
        vy: vy || 0.55 + Math.random() * 0.45,
        vz: (Math.random() - 0.5) * 0.35,
        r: radius || 0.032 + Math.random() * 0.036,
        phase: Math.random() * TAU,
        age: 0,
        life: 1.5 + Math.random() * 1.6,
      });
    }

    function spawnSpray(x, y, z, vx, vy, vz, color, r, life) {
      if (sprays.length >= MAX_SPRAY) {
        sprays.shift();
      }
      sprays.push({
        x,
        y,
        z,
        vx,
        vy,
        vz,
        color: color || 'rgba(186, 245, 255, 0.85)',
        r: r || 0.034,
        age: 0,
        life: life || 0.75,
        onLandRipple: true,
      });
    }

    function spawnRipple(x, y, z, maxR, color, kind, life) {
      if (ripples.length >= MAX_RIPPLES) {
        ripples.shift();
      }
      ripples.push({
        x,
        y,
        z,
        r: 0.08,
        maxR: maxR || 1.1,
        color: color || 'rgba(148, 245, 255, 0.65)',
        kind: kind || 'surface', // 'surface' | 'sonar' | 'lime' | 'foam'
        age: 0,
        life: life || 1.6,
      });
    }

    function triggerLimeEffect(kg, deviceId) {
      const amount = clamp(Number(kg) || 2.5, 0.2, 50);
      const now = performance.now();
      const targetModel =
        (deviceId && world.deviceModels.find((m) => m.id === deviceId && m.type === 'PH_BALANCER')) ||
        world.deviceModels.find((m) => m.type === 'PH_BALANCER') ||
        null;

      const dedupeKey = targetModel ? targetModel.id : deviceId || '__default_ph__';
      const lastAt = world.lastLimeTriggerAt.get(dedupeKey) || 0;
      if (now - lastAt < 1200) return;
      world.lastLimeTriggerAt.set(dedupeKey, now);

      const ox = targetModel ? targetModel.spoutX : world.halfL * 0.28;
      const oy = targetModel ? targetModel.spoutY : 0.48;
      const oz = targetModel ? targetModel.spoutZ : -world.halfW + 0.35;
      const dropX = clamp(ox, -world.halfL * 0.75, world.halfL * 0.75);
      const dropZ = clamp(oz + (oz < 0 ? 0.45 : -0.45), -world.halfW * 0.75, world.halfW * 0.75);

      if (targetModel) {
        targetModel.actionFlash = 1.0;
        targetModel.lastActionLabel = `Phun ${amount.toFixed(1)} kg vôi`;
      }

      world.limeBloom = Math.min(1.0, world.limeBloom + 0.75);
      addWaveImpulse(dropX, dropZ, 0.065, 2.2);

      // Dramatic glowing white-cyan mineral particles sinking into water
      const count = Math.round(clamp(28 + amount * 6, 30, 68));
      for (let i = 0; i < count; i++) {
        if (limeParticles.length >= MAX_LIME) {
          limeParticles.shift();
        }
        const spread = 0.25 + Math.random() * 0.65;
        const ang = Math.random() * TAU;
        limeParticles.push({
          x: ox + (Math.random() - 0.5) * 0.14,
          y: oy - Math.random() * 0.08,
          z: oz + (Math.random() - 0.5) * 0.14,
          vx: (dropX - ox) * (0.9 + Math.random() * 0.8) + Math.cos(ang) * spread * 0.55,
          vy: -0.45 - Math.random() * 0.65,
          vz: (dropZ - oz) * (0.9 + Math.random() * 0.8) + Math.sin(ang) * spread * 0.55,
          r: 0.045 + Math.random() * 0.065,
          inWater: false,
          age: 0,
          life: 3.4 + Math.random() * 2.2,
          phase: Math.random() * TAU,
        });
      }

      // Expanding pH-neutralization halo waves at surface and mid-water
      spawnRipple(dropX, 0.02, dropZ, 2.3 + Math.min(1.2, amount * 0.15), 'rgba(205, 255, 252, 0.88)', 'lime', 2.4);
      spawnRipple(dropX, -world.depth * 0.35, dropZ, 2.6 + Math.min(1.4, amount * 0.15), 'rgba(56, 240, 224, 0.72)', 'lime', 2.9);
      spawnRipple(dropX, -world.depth * 0.72, dropZ, 2.9, 'rgba(130, 255, 240, 0.55)', 'lime', 3.3);
    }

    function triggerFeedEffect(kg, deviceId) {
      const amount = clamp(Number(kg) || 1.0, 0.1, 50);
      const now = performance.now();
      const targetModel =
        (deviceId && world.deviceModels.find((m) => m.id === deviceId && m.type === 'AUTO_FEEDER')) ||
        world.deviceModels.find((m) => m.type === 'AUTO_FEEDER') ||
        null;

      const dedupeKey = targetModel ? targetModel.id : deviceId || '__default_feed__';
      const lastAt = world.lastFeedTriggerAt.get(dedupeKey) || 0;
      if (now - lastAt < 1200) return;
      world.lastFeedTriggerAt.set(dedupeKey, now);

      const ox = targetModel ? targetModel.spinnerX : world.halfL - 0.15;
      const oy = targetModel ? targetModel.spinnerY : 0.78;
      const oz = targetModel ? targetModel.spinnerZ : -world.halfW * 0.25;

      // Aim inward toward pond interior
      const inwardAngle = Math.atan2(-oz * 0.5, -ox);

      if (targetModel) {
        targetModel.actionFlash = 1.0;
        targetModel.spinBoost = 2.6;
        targetModel.lastActionLabel = `Cho ăn ${amount.toFixed(1)} kg`;
      }

      const count = Math.round(clamp(22 + amount * 8, 24, 52));
      for (let i = 0; i < count; i++) {
        if (feedParticles.length >= MAX_FEED) {
          feedParticles.shift();
        }
        const fan = (Math.random() - 0.5) * 1.15;
        const ang = inwardAngle + fan;
        const spd = 1.85 + Math.random() * 2.15;
        feedParticles.push({
          x: ox + (Math.random() - 0.5) * 0.1,
          y: oy + (Math.random() - 0.5) * 0.05,
          z: oz + (Math.random() - 0.5) * 0.1,
          vx: Math.cos(ang) * spd,
          vy: 0.75 + Math.random() * 0.95,
          vz: Math.sin(ang) * spd,
          r: 0.042 + Math.random() * 0.022,
          inWater: false,
          eaten: false,
          age: 0,
          life: 4.5 + Math.random() * 2.0,
        });
      }
    }

    // --- Layout & State Synchronization ---
    function computeDevicePositions(devices, sessions, explicitSensor, explicitSensorSession) {
      const countsByType = {
        ENV_SENSOR: 0,
        AERATOR: 0,
        WATER_PUMP: 0,
        PH_BALANCER: 0,
        AUTO_FEEDER: 0,
      };
      const prevModelsById = new Map();
      for (let i = 0; i < world.deviceModels.length; i++) {
        prevModelsById.set(world.deviceModels[i].id, world.deviceModels[i]);
      }

      const hl = world.targetHalfL;
      const hw = world.targetHalfW;
      const rimH = 0.24;

      const models = [];
      for (let i = 0; i < devices.length; i++) {
        const dev = devices[i];
        if (!dev || !dev.type) continue;
        const type = dev.type;
        const idx = countsByType[type] || 0;
        countsByType[type] = idx + 1;

        const sess = resolveSession(dev, sessions, explicitSensor, explicitSensorSession);
        const connected = isSessionConnected(sess, dev);
        const isOn = deviceIsOn(dev, sess);
        const params = (sess && sess.status && sess.status.params) || {};
        const phSync = (sess && sess.ph_sync) || null;
        const prev = prevModelsById.get(dev.id);

        let x = 0;
        let y = 0;
        let z = 0;
        let wallName = null;
        let slotFx = 0;
        let slotFz = 0;
        let extra = {};

        if (type === 'ENV_SENSOR') {
          const offsets = [
            [-0.34, -0.18],
            [-0.12, 0.34],
            [0.36, 0.36],
          ];
          const [fx, fz] = offsets[idx % offsets.length];
          slotFx = fx;
          slotFz = fz;
          x = hl * fx;
          z = hw * fz;
          y = 0;
          extra = {
            salinity: typeof params.salinity_ppt === 'number' ? params.salinity_ppt : null,
            oxygen: typeof params.oxygen_mg_l === 'number' ? params.oxygen_mg_l : null,
            ph: typeof params.ph === 'number' ? params.ph : null,
            sonarTimer: prev ? prev.sonarTimer : 0,
          };
        } else if (type === 'AERATOR') {
          const offsets = [
            [0.22, 0.16],
            [-0.22, 0.24],
            [0.0, -0.24],
          ];
          const [fx, fz] = offsets[idx % offsets.length];
          slotFx = fx;
          slotFz = fz;
          x = hl * fx;
          z = hw * fz;
          y = 0;
          extra = {
            rpm: Number(params.speed_rpm) || 150,
            scheduleCount: Array.isArray(params.schedules) ? params.schedules.length : 0,
            wheelAngle: prev ? prev.wheelAngle : Math.random() * TAU,
            bubbleTimer: prev ? prev.bubbleTimer : 0,
            foamTimer: prev ? prev.foamTimer : 0,
          };
        } else if (type === 'WATER_PUMP') {
          wallName = 'left';
          slotFz = clamp(idx === 0 ? 0.22 : -0.36 + (idx - 1) * 0.28, -0.72, 0.72);
          x = -hl - 0.32;
          z = hw * slotFz;
          y = rimH;
          const flowRate = Number(params.flow_rate_m3_per_h) || 12.5;
          const duration = Number(params.duration_hours) || 2.0;
          const jetReach = clamp(1.25 + (flowRate / 25) * 1.15, 1.15, hl * 1.15);
          extra = {
            flowRate,
            duration,
            jetReach,
            nozzleX: -hl + 0.26,
            nozzleY: rimH + 0.48,
            nozzleZ: z,
            jetTargetX: -hl + 0.26 + jetReach,
            jetTargetZ: z,
            sprayTimer: prev ? prev.sprayTimer : 0,
          };
        } else if (type === 'PH_BALANCER') {
          wallName = 'back';
          slotFx = clamp(idx === 0 ? 0.26 : -0.32 + (idx - 1) * 0.26, -0.72, 0.72);
          x = hl * slotFx;
          z = -hw - 0.34;
          y = rimH;
          const limeKg = params.lime_kg !== undefined ? Number(params.lime_kg) : null;
          const phMin =
            phSync && phSync.pond_ph_min !== null && phSync.pond_ph_min !== undefined
              ? Number(phSync.pond_ph_min)
              : params.ph_min !== undefined
                ? Number(params.ph_min)
                : null;
          const opState = !connected
            ? 'DISCONNECTED'
            : (phSync && phSync.operational_state) || (isOn ? 'MONITORING' : 'OFF');
          const dosingCount = Number(
            (phSync && phSync.dosing_count) ?? params.dosing_count ?? 0
          );
          const lastDosedKg = Number(
            (phSync && phSync.last_dosed_kg) ?? params.last_dosed_kg ?? limeKg ?? 2.5
          );
          extra = {
            limeKg,
            phMin,
            opState,
            dosingCount,
            lastDosedKg,
            justDosed: Boolean(phSync && phSync.just_dosed),
            spoutX: x,
            spoutY: rimH + 0.56,
            spoutZ: -hw + 0.22,
          };
        } else if (type === 'AUTO_FEEDER') {
          wallName = 'right';
          slotFz = clamp(idx === 0 ? -0.22 : 0.34 + (idx - 1) * 0.24, -0.72, 0.72);
          x = hl + 0.34;
          z = hw * slotFz;
          y = rimH;
          const scheds = Array.isArray(params.schedules) ? params.schedules : [];
          const manualCount = Number(params.manual_count ?? 0);
          extra = {
            scheduleCount: scheds.length,
            manualCount,
            lastFeedKg: scheds.length > 0 ? Number(scheds[0].amount_kg) || 1.0 : 1.0,
            spinnerX: hl - 0.14,
            spinnerY: rimH + 0.52,
            spinnerZ: z,
            spinnerAngle: prev ? prev.spinnerAngle : 0,
            spinBoost: prev ? prev.spinBoost : 0,
          };
        }

        models.push({
          id: dev.id || `${type}-${idx}`,
          name: dev.name || dev.id || DEVICE_SHORT_LABELS[type] || type,
          type,
          wallName,
          slotFx,
          slotFz,
          device: dev,
          session: sess,
          connected,
          isOn,
          x,
          y,
          z,
          actionFlash: prev ? prev.actionFlash : 0,
          lastActionLabel: prev ? prev.lastActionLabel : '',
          ...extra,
        });
      }

      return models;
    }

    function syncDeviceCoordinates() {
      const hl = world.halfL;
      const hw = world.halfW;
      const rimH = 0.24;
      for (let i = 0; i < world.deviceModels.length; i++) {
        const m = world.deviceModels[i];
        if (m.type === 'ENV_SENSOR' || m.type === 'AERATOR') {
          m.x = hl * m.slotFx;
          m.z = hw * m.slotFz;
        } else if (m.type === 'WATER_PUMP') {
          m.x = -hl - 0.32;
          m.z = hw * m.slotFz;
          m.y = rimH;
          const reach = clamp(m.jetReach || 1.7, 1.15, hl * 1.15);
          m.nozzleX = -hl + 0.26;
          m.nozzleY = rimH + 0.48;
          m.nozzleZ = m.z;
          m.jetTargetX = -hl + 0.26 + reach;
          m.jetTargetZ = m.z;
        } else if (m.type === 'PH_BALANCER') {
          m.x = hl * m.slotFx;
          m.z = -hw - 0.34;
          m.y = rimH;
          m.spoutX = m.x;
          m.spoutY = rimH + 0.56;
          m.spoutZ = -hw + 0.22;
        } else if (m.type === 'AUTO_FEEDER') {
          m.x = hl + 0.34;
          m.z = hw * m.slotFz;
          m.y = rimH;
          m.spinnerX = hl - 0.14;
          m.spinnerY = rimH + 0.52;
          m.spinnerZ = m.z;
        }
      }
    }

    function updateState(payload = {}) {
      const pond = payload.pond || null;
      const pondChanged = (pond ? pond.id : null) !== world.pondId;
      world.pond = pond;
      world.pondId = pond ? pond.id : null;

      if (pondChanged) {
        world.lastDosingCounts.clear();
        world.lastManualFeedCounts.clear();
        world.lastLimeTriggerAt.clear();
        world.lastFeedTriggerAt.clear();
        pointer.hoveredDeviceId = null;
      }

      // Compute proportional 3D dimensions from area_m2 and depth_m
      const area = clamp(Number(pond && pond.area_m2) || 500, 40, 4500);
      const depthM = clamp(Number(pond && pond.depth_m) || 1.8, 0.5, 4.5);
      const sizeScale = Math.pow(area / 500, 0.14);
      world.targetHalfL = clamp(3.2 * sizeScale, 2.55, 3.85);
      world.targetHalfW = clamp(2.18 * sizeScale, 1.75, 2.62);
      world.targetDepth = clamp(0.95 + (depthM - 1.0) * 0.45, 0.85, 2.25);

      const aspect = 1.48;
      world.realL = Math.sqrt(area * aspect);
      world.realW = area / world.realL;
      world.realDepth = depthM;

      const speciesStr = String((pond && pond.species) || '').toLowerCase();
      world.isShrimp = !speciesStr || speciesStr.includes('tôm') || speciesStr.includes('tom') || speciesStr.includes('shrimp');

      // Resolve devices list
      const devices = Array.isArray(payload.devices)
        ? payload.devices
        : Array.isArray(pond && pond.devices)
          ? pond.devices
          : [];
      const sessions = payload.sessions || null;
      const primarySensor = payload.sensor || devices.find((d) => d && d.type === 'ENV_SENSOR') || null;
      const primarySensorSession =
        payload.sensorSession || resolveSession(primarySensor, sessions, primarySensor, payload.sensorSession);

      // Compute live telemetry & water health
      const sensorConn = isSessionConnected(primarySensorSession, primarySensor);
      const sensorOn = primarySensor ? deviceIsOn(primarySensor, primarySensorSession) : false;
      const sParams = primarySensorSession && primarySensorSession.status && primarySensorSession.status.params;
      const hasReadings = Boolean(sensorConn && sensorOn && sParams && typeof sParams.salinity_ppt === 'number');

      const targetSal = Number((pond && pond.target_salinity) ?? 20);
      const targetO2 = Number((pond && pond.target_oxygen) ?? 6.5);
      const targetPhMin = Number((pond && pond.target_ph_min) ?? 7.0);
      const targetPhMax = Number((pond && pond.target_ph_max) ?? 8.0);

      if (hasReadings) {
        const sal = Number(sParams.salinity_ppt);
        const o2 = Number(sParams.oxygen_mg_l);
        const ph = Number(sParams.ph);
        const salOk = Math.abs(sal - targetSal) <= 5;
        const o2Ok = o2 >= targetO2;
        const phOk = ph >= targetPhMin && ph <= targetPhMax;
        world.telemetry = {
          hasData: true,
          connected: true,
          isOn: true,
          salinity: sal,
          oxygen: o2,
          ph,
          salOk,
          o2Ok,
          phOk,
        };
        world.waterHealth = salOk && o2Ok && phOk ? 'optimal' : 'warning';
      } else {
        world.telemetry = {
          hasData: false,
          connected: sensorConn,
          isOn: sensorOn,
          salinity: null,
          oxygen: null,
          ph: null,
          salOk: true,
          o2Ok: true,
          phOk: true,
        };
        world.waterHealth = 'offline';
      }

      // Build 3D device models
      world.deviceModels = computeDevicePositions(devices, sessions, primarySensor, primarySensorSession);
      syncDeviceCoordinates();

      // Auto-detect PH_BALANCER dosing_count increases & AUTO_FEEDER manual_count increases
      for (let i = 0; i < world.deviceModels.length; i++) {
        const m = world.deviceModels[i];
        if (m.type === 'PH_BALANCER' && m.connected) {
          const prevCount = world.lastDosingCounts.get(m.id);
          const nextCount = m.dosingCount || 0;
          if (prevCount === undefined) {
            world.lastDosingCounts.set(m.id, nextCount);
            if (m.justDosed && nextCount > 0) {
              triggerLimeEffect(m.lastDosedKg || m.limeKg || 2.5, m.id);
            }
          } else if (nextCount > prevCount || (m.justDosed && nextCount >= prevCount && nextCount > 0)) {
            world.lastDosingCounts.set(m.id, nextCount);
            triggerLimeEffect(m.lastDosedKg || m.limeKg || 2.5, m.id);
          }
        } else if (m.type === 'AUTO_FEEDER' && m.connected) {
          const prevCount = world.lastManualFeedCounts.get(m.id);
          const nextCount = m.manualCount || 0;
          if (prevCount === undefined) {
            world.lastManualFeedCounts.set(m.id, nextCount);
          } else if (nextCount > prevCount) {
            world.lastManualFeedCounts.set(m.id, nextCount);
            triggerFeedEffect(m.lastFeedKg || 1.0, m.id);
          }
        }
      }
    }

    // --- Physics & Simulation Step ---
    function stepSimulation(dt) {
      simTime += dt;

      // Smoothly morph tank proportions on pond switch
      world.halfL = damp(world.halfL, world.targetHalfL, 5.5, dt);
      world.halfW = damp(world.halfW, world.targetHalfW, 5.5, dt);
      world.depth = damp(world.depth, world.targetDepth, 5.5, dt);
      syncDeviceCoordinates();

      // Smoothly interpolate water optical colors
      const targetOnline = world.waterHealth === 'offline' ? 0 : 1;
      const targetWarn = world.waterHealth === 'warning' ? 1 : 0;
      world.healthOnlineLerp = damp(world.healthOnlineLerp, targetOnline, 3.0, dt);
      world.healthWarnLerp = damp(world.healthWarnLerp, targetWarn, 3.0, dt);
      world.limeBloom = Math.max(0, world.limeBloom - dt * 0.24);

      // Camera inertia & smooth preset interpolation
      if (!pointer.active) {
        if (Math.abs(cam.velYaw) > 0.0001 || Math.abs(cam.velPitch) > 0.0001) {
          cam.targetYaw += cam.velYaw * dt;
          cam.targetPitch = clamp(cam.targetPitch + cam.velPitch * dt, 0.1, 1.44);
          const decay = Math.exp(-7.5 * dt);
          cam.velYaw *= decay;
          cam.velPitch *= decay;
          if (Math.abs(cam.velYaw) < 0.001) cam.velYaw = 0;
          if (Math.abs(cam.velPitch) < 0.001) cam.velPitch = 0;
        }
        cam.yaw = dampAngle(cam.yaw, cam.targetYaw, 8.5, dt);
        cam.pitch = damp(cam.pitch, cam.targetPitch, 8.5, dt);
        cam.zoom = damp(cam.zoom, cam.targetZoom, 9.5, dt);
      } else {
        cam.yaw = dampAngle(cam.yaw, cam.targetYaw, 22, dt);
        cam.pitch = damp(cam.pitch, cam.targetPitch, 22, dt);
        cam.zoom = damp(cam.zoom, cam.targetZoom, 14, dt);
      }

      if (pointer.selectedPulseTime > 0) {
        pointer.selectedPulseTime = Math.max(0, pointer.selectedPulseTime - dt);
      }

      // Advance wave impulses
      for (let i = waveImpulses.length - 1; i >= 0; i--) {
        waveImpulses[i].age += dt;
        if (waveImpulses[i].age >= waveImpulses[i].life) {
          waveImpulses.splice(i, 1);
        }
      }

      // Equipment continuous animations & emitters
      let pumpFlowEnergy = 0;
      let aeratorEnergy = 0;

      for (let i = 0; i < world.deviceModels.length; i++) {
        const m = world.deviceModels[i];
        if (m.actionFlash > 0) {
          m.actionFlash = Math.max(0, m.actionFlash - dt * 0.55);
        }

        if (m.type === 'ENV_SENSOR') {
          if (m.connected && m.isOn) {
            m.sonarTimer = (m.sonarTimer || 0) + dt;
            if (m.sonarTimer >= 1.35) {
              m.sonarTimer = 0;
              const sonarColor =
                world.waterHealth === 'warning'
                  ? 'rgba(251, 191, 36, 0.72)'
                  : 'rgba(16, 232, 168, 0.74)';
              spawnRipple(m.x, -world.depth * 0.58, m.z, 1.55, sonarColor, 'sonar', 1.85);
            }
          }
        } else if (m.type === 'AERATOR') {
          if (m.isOn) {
            const rpm = clamp(m.rpm || 150, 20, 600);
            const omega = clamp(2.8 + (rpm / 150) * 4.8, 2.8, 18.0);
            m.wheelAngle = (m.wheelAngle || 0) + omega * dt;
            aeratorEnergy += rpm / 150;

            m.bubbleTimer = (m.bubbleTimer || 0) + dt;
            const bubbleInterval = clamp(0.11 / clamp(rpm / 150, 0.5, 2.2), 0.045, 0.14);
            if (m.bubbleTimer >= bubbleInterval) {
              m.bubbleTimer = 0;
              const side = Math.random() < 0.5 ? -0.42 : 0.42;
              spawnBubble(
                m.x + side + (Math.random() - 0.5) * 0.25,
                -0.12 - Math.random() * (world.depth * 0.62),
                m.z + (Math.random() - 0.5) * 0.36,
                0.028 + Math.random() * 0.036,
                0.48 + Math.random() * 0.42
              );
              // Surface spray droplets flung by paddle blades
              if (!prefersReducedMotion && Math.random() < 0.7) {
                spawnSpray(
                  m.x + side + (Math.random() - 0.5) * 0.2,
                  0.08,
                  m.z + (Math.random() - 0.5) * 0.22,
                  (Math.random() - 0.5) * 0.9,
                  0.95 + Math.random() * 0.85,
                  (Math.random() - 0.5) * 1.1,
                  'rgba(210, 252, 255, 0.82)',
                  0.03,
                  0.58
                );
              }
            }

            m.foamTimer = (m.foamTimer || 0) + dt;
            if (m.foamTimer >= 0.72) {
              m.foamTimer = 0;
              spawnRipple(
                m.x + (Math.random() - 0.5) * 0.35,
                0.02,
                m.z + (Math.random() - 0.5) * 0.18,
                1.35 + Math.min(0.55, rpm / 400),
                'rgba(218, 252, 255, 0.62)',
                'foam',
                1.55
              );
            }
          }
        } else if (m.type === 'WATER_PUMP') {
          if (m.isOn) {
            const flowFactor = clamp((m.flowRate || 12.5) / 14, 0.45, 2.0);
            pumpFlowEnergy += flowFactor;
            m.sprayTimer = (m.sprayTimer || 0) + dt;
            if (m.sprayTimer >= 0.1) {
              m.sprayTimer = 0;
              // Splash droplets bouncing at water impact zone
              spawnSpray(
                m.jetTargetX + (Math.random() - 0.5) * 0.16,
                0.04,
                m.jetTargetZ + (Math.random() - 0.5) * 0.16,
                0.35 + Math.random() * 0.65,
                0.75 + Math.random() * 0.75 * flowFactor,
                (Math.random() - 0.5) * 0.75,
                'rgba(120, 240, 255, 0.86)',
                0.032,
                0.55
              );
              if (Math.random() < 0.45) {
                spawnRipple(
                  m.jetTargetX,
                  0.02,
                  m.jetTargetZ,
                  0.9 + flowFactor * 0.35,
                  'rgba(105, 238, 255, 0.72)',
                  'surface',
                  1.15
                );
              }
              if (Math.random() < 0.35) {
                spawnBubble(
                  m.jetTargetX + (Math.random() - 0.5) * 0.25,
                  -0.1 - Math.random() * 0.4,
                  m.jetTargetZ + (Math.random() - 0.5) * 0.25,
                  0.026 + Math.random() * 0.025,
                  0.45
                );
              }
            }
          }
        } else if (m.type === 'AUTO_FEEDER') {
          if (m.spinBoost > 0) {
            m.spinBoost = Math.max(0, m.spinBoost - dt * 1.1);
          }
          const baseSpin = m.isOn ? 1.4 : 0;
          m.spinnerAngle = (m.spinnerAngle || 0) + (baseSpin + (m.spinBoost || 0) * 6.5) * dt;
        } else if (m.type === 'PH_BALANCER') {
          if (m.opState === 'DOSING' && Math.random() < dt * 2.5) {
            triggerLimeEffect(m.limeKg || 2.5, m.id);
          }
        }
      }

      // Update bubbles
      for (let i = bubbles.length - 1; i >= 0; i--) {
        const b = bubbles[i];
        b.age += dt;
        b.y += b.vy * dt;
        b.x += (b.vx + Math.sin(simTime * 4.2 + b.phase) * 0.18) * dt;
        b.z += (b.vz + Math.cos(simTime * 3.7 + b.phase) * 0.18) * dt;
        b.x = clamp(b.x, -world.halfL + 0.15, world.halfL - 0.15);
        b.z = clamp(b.z, -world.halfW + 0.15, world.halfW - 0.15);
        if (b.y >= -0.02 || b.age >= b.life) {
          bubbles.splice(i, 1);
        }
      }

      // Update airborne sprays
      for (let i = sprays.length - 1; i >= 0; i--) {
        const s = sprays[i];
        s.age += dt;
        s.vy -= 4.8 * dt;
        s.x += s.vx * dt;
        s.y += s.vy * dt;
        s.z += s.vz * dt;
        if (s.y <= 0.0 || s.age >= s.life) {
          sprays.splice(i, 1);
        }
      }

      // Update lime mineral particles
      for (let i = limeParticles.length - 1; i >= 0; i--) {
        const p = limeParticles[i];
        p.age += dt;
        if (!p.inWater) {
          p.vy -= 3.6 * dt;
          p.x += p.vx * dt;
          p.y += p.vy * dt;
          p.z += p.vz * dt;
          if (p.y <= 0.0) {
            p.inWater = true;
            p.vx *= 0.28;
            p.vz *= 0.28;
            p.vy = -0.22 - Math.random() * 0.16;
          }
        } else {
          // Billowing underwater sink & drift
          p.vx *= Math.exp(-1.1 * dt);
          p.vz *= Math.exp(-1.1 * dt);
          p.x += (p.vx + Math.sin(simTime * 2.1 + p.phase) * 0.14) * dt;
          p.z += (p.vz + Math.cos(simTime * 1.9 + p.phase) * 0.14) * dt;
          p.y = Math.max(-world.depth + 0.06, p.y + p.vy * dt);
          p.x = clamp(p.x, -world.halfL + 0.18, world.halfL - 0.18);
          p.z = clamp(p.z, -world.halfW + 0.18, world.halfW - 0.18);
        }
        if (p.age >= p.life) {
          limeParticles.splice(i, 1);
        }
      }

      // Update feed pellets
      for (let i = feedParticles.length - 1; i >= 0; i--) {
        const f = feedParticles[i];
        f.age += dt;
        if (!f.inWater) {
          f.vy -= 4.9 * dt;
          f.x += f.vx * dt;
          f.y += f.vy * dt;
          f.z += f.vz * dt;
          if (f.y <= 0.0) {
            f.inWater = true;
            f.y = -0.02;
            f.x = clamp(f.x, -world.halfL + 0.18, world.halfL - 0.18);
            f.z = clamp(f.z, -world.halfW + 0.18, world.halfW - 0.18);
            f.vx *= 0.12;
            f.vz *= 0.12;
            f.vy = -0.14 - Math.random() * 0.12;
            if (Math.random() < 0.32) {
              spawnRipple(f.x, 0.02, f.z, 0.45, 'rgba(255, 224, 130, 0.72)', 'surface', 0.85);
            }
            if (Math.random() < 0.18) {
              addWaveImpulse(f.x, f.z, 0.028, 0.9);
            }
          }
        } else {
          f.vx *= Math.exp(-2.2 * dt);
          f.vz *= Math.exp(-2.2 * dt);
          f.x += f.vx * dt;
          f.z += f.vz * dt;
          f.y = Math.max(-world.depth + 0.08, f.y + f.vy * dt);
        }
        if (f.eaten || f.age >= f.life) {
          feedParticles.splice(i, 1);
        }
      }

      // Update expanding ripples & halos
      for (let i = ripples.length - 1; i >= 0; i--) {
        const r = ripples[i];
        r.age += dt;
        const p = r.age / r.life;
        r.r = 0.08 + (r.maxR - 0.08) * (1 - Math.pow(1 - clamp(p, 0, 1), 2.1));
        if (r.age >= r.life) {
          ripples.splice(i, 1);
        }
      }

      // Update stylized swimming shrimp & fish
      const currentBoost = 1 + clamp((pumpFlowEnergy + aeratorEnergy) * 0.15, 0, 0.45);
      const maxX = world.halfL * 0.84;
      const maxZ = world.halfW * 0.84;

      for (let i = 0; i < creatures.length; i++) {
        const c = creatures[i];
        // Look for nearest underwater feed pellet
        let targetFeed = null;
        let bestDist2 = 5.5;
        for (let j = 0; j < feedParticles.length; j++) {
          const fp = feedParticles[j];
          if (!fp.inWater || fp.eaten) continue;
          const dx = fp.x - c.x;
          const dy = fp.y - c.y;
          const dz = fp.z - c.z;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < bestDist2) {
            bestDist2 = d2;
            targetFeed = fp;
          }
        }

        const targetY = targetFeed
          ? clamp(targetFeed.y, -world.depth * 0.88, -0.14)
          : -world.depth * c.depthPref + Math.sin(simTime * 0.9 + c.phase) * 0.08;

        if (targetFeed) {
          const dx = targetFeed.x - c.x;
          const dz = targetFeed.z - c.z;
          const dist = Math.hypot(dx, dz) + 0.001;
          const dartSpeed = c.speed * 2.15;
          c.vx = damp(c.vx, (dx / dist) * dartSpeed, 5.2, dt);
          c.vz = damp(c.vz, (dz / dist) * dartSpeed, 5.2, dt);
          c.vy = damp(c.vy, (targetY - c.y) * 2.2, 4.0, dt);
          if (bestDist2 < 0.075) {
            targetFeed.eaten = true;
            spawnBubble(c.x, c.y + 0.04, c.z, 0.024, 0.5);
          }
        } else {
          // Graceful curved schooling / wandering
          c.wanderAngle += (Math.sin(simTime * 0.55 + c.phase) * 0.7 + 0.25) * dt;
          let desiredVx = Math.cos(c.wanderAngle) * c.speed * currentBoost;
          let desiredVz = Math.sin(c.wanderAngle) * c.speed * currentBoost;

          // Gentle wall avoidance steering
          if (c.x > maxX * 0.85) desiredVx -= (c.x - maxX * 0.85) * 1.8;
          if (c.x < -maxX * 0.85) desiredVx -= (c.x + maxX * 0.85) * 1.8;
          if (c.z > maxZ * 0.85) desiredVz -= (c.z - maxZ * 0.85) * 1.8;
          if (c.z < -maxZ * 0.85) desiredVz -= (c.z + maxZ * 0.85) * 1.8;

          c.vx = damp(c.vx, desiredVx, 2.4, dt);
          c.vz = damp(c.vz, desiredVz, 2.4, dt);
          c.vy = damp(c.vy, (targetY - c.y) * 1.4, 2.5, dt);
        }

        const motionScale = prefersReducedMotion ? 0.3 : 1.0;
        c.x = clamp(c.x + c.vx * dt * motionScale, -maxX, maxX);
        c.z = clamp(c.z + c.vz * dt * motionScale, -maxZ, maxZ);
        c.y = clamp(c.y + c.vy * dt * motionScale, -world.depth * 0.88, -0.14);
        if (Math.hypot(c.vx, c.vz) > 0.05) {
          c.heading = dampAngle(c.heading, Math.atan2(c.vz, c.vx), 6.5, dt);
        }
      }
    }

    // --- 3D Primitive Helpers (Faces, Boxes, Cylinders) ---
    function fillPoly(pts, fillStyle, strokeStyle, lineWidth) {
      if (pts.length < 3) return;
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) {
        ctx.lineTo(pts[i].x, pts[i].y);
      }
      ctx.closePath();
      if (fillStyle) {
        ctx.fillStyle = fillStyle;
        ctx.fill();
      }
      if (strokeStyle) {
        ctx.strokeStyle = strokeStyle;
        ctx.lineWidth = lineWidth || 1;
        ctx.stroke();
      }
    }

    function drawBox3D(cx, cy, cz, sx, sy, sz, palette, stroke) {
      const hx = sx * 0.5;
      const hy = sy * 0.5;
      const hz = sz * 0.5;
      const v = [
        [cx - hx, cy - hy, cz - hz], // 0
        [cx + hx, cy - hy, cz - hz], // 1
        [cx + hx, cy + hy, cz - hz], // 2
        [cx - hx, cy + hy, cz - hz], // 3
        [cx - hx, cy - hy, cz + hz], // 4
        [cx + hx, cy - hy, cz + hz], // 5
        [cx + hx, cy + hy, cz + hz], // 6
        [cx - hx, cy + hy, cz + hz], // 7
      ];
      const p = v.map((pt) => project(pt[0], pt[1], pt[2]));
      const faces = [
        { idx: [3, 2, 6, 7], n: [0, 1, 0], c: palette.top, center: [cx, cy + hy, cz] },
        { idx: [0, 4, 5, 1], n: [0, -1, 0], c: palette.bottom || palette.dark, center: [cx, cy - hy, cz] },
        { idx: [4, 7, 6, 5], n: [0, 0, 1], c: palette.front, center: [cx, cy, cz + hz] },
        { idx: [0, 1, 2, 3], n: [0, 0, -1], c: palette.back || palette.side, center: [cx, cy, cz - hz] },
        { idx: [1, 5, 6, 2], n: [1, 0, 0], c: palette.right || palette.side, center: [cx + hx, cy, cz] },
        { idx: [0, 3, 7, 4], n: [-1, 0, 0], c: palette.left || palette.dark, center: [cx - hx, cy, cz] },
      ];

      // Cull backfaces using world-space camera vector and sort visible faces
      const visible = [];
      for (let i = 0; i < faces.length; i++) {
        const f = faces[i];
        const dx = cam.posX - f.center[0];
        const dy = cam.posY - f.center[1];
        const dz = cam.posZ - f.center[2];
        if (dx * f.n[0] + dy * f.n[1] + dz * f.n[2] > 0) {
          const avgDist =
            (p[f.idx[0]].dist + p[f.idx[1]].dist + p[f.idx[2]].dist + p[f.idx[3]].dist) * 0.25;
          visible.push({ f, avgDist });
        }
      }
      visible.sort((a, b) => b.avgDist - a.avgDist);
      for (let i = 0; i < visible.length; i++) {
        const { f } = visible[i];
        fillPoly(
          [p[f.idx[0]], p[f.idx[1]], p[f.idx[2]], p[f.idx[3]]],
          f.c,
          stroke || 'rgba(15, 30, 46, 0.25)',
          0.75
        );
      }
    }

    function drawCylinder3D(cx, yBot, yTop, cz, rBot, rTop, segs, bodyColor, topColor, rimStroke) {
      const topPts = [];
      const botPts = [];
      for (let i = 0; i < segs; i++) {
        const a = (i / segs) * TAU;
        const ca = Math.cos(a);
        const sa = Math.sin(a);
        topPts.push(project(cx + ca * rTop, yTop, cz + sa * rTop));
        botPts.push(project(cx + ca * rBot, yBot, cz + sa * rBot));
      }

      const quads = [];
      for (let i = 0; i < segs; i++) {
        const j = (i + 1) % segs;
        const aMid = ((i + 0.5) / segs) * TAU;
        const nx = Math.cos(aMid);
        const nz = Math.sin(aMid);
        const mx = cx + nx * (rTop + rBot) * 0.5;
        const my = (yTop + yBot) * 0.5;
        const mz = cz + nz * (rTop + rBot) * 0.5;
        const facing = (cam.posX - mx) * nx + (cam.posZ - mz) * nz;
        if (facing > -0.15) {
          const lit = clamp(0.55 + (nx * LIGHT.x + nz * LIGHT.z) * 0.45, 0.28, 1.0);
          const d = (topPts[i].dist + topPts[j].dist + botPts[i].dist + botPts[j].dist) * 0.25;
          quads.push({ i, j, d, lit });
        }
      }
      quads.sort((a, b) => b.d - a.d);

      for (let k = 0; k < quads.length; k++) {
        const q = quads[k];
        fillPoly([botPts[q.i], botPts[q.j], topPts[q.j], topPts[q.i]], bodyColor(q.lit), null, 0);
      }
      if (cam.posY >= yTop - 0.1) {
        fillPoly(topPts, topColor, rimStroke || 'rgba(255,255,255,0.22)', 0.9);
      }
    }

    function drawHorizontalRing3D(cx, cy, cz, r, strokeStyle, lineWidth, fillStyle, segs) {
      const n = segs || 28;
      ctx.beginPath();
      for (let i = 0; i <= n; i++) {
        const a = (i / n) * TAU;
        const pt = project(cx + Math.cos(a) * r, cy, cz + Math.sin(a) * r);
        if (i === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      }
      ctx.closePath();
      if (fillStyle) {
        ctx.fillStyle = fillStyle;
        ctx.fill();
      }
      if (strokeStyle) {
        ctx.strokeStyle = strokeStyle;
        ctx.lineWidth = lineWidth || 1.5;
        ctx.stroke();
      }
    }

    // --- Background & Atmospheric Stage ---
    function drawBackground() {
      const bg = ctx.createRadialGradient(
        viewW * 0.62,
        viewH * 0.18,
        viewW * 0.04,
        viewW * 0.5,
        viewH * 0.55,
        Math.max(viewW, viewH) * 0.82
      );
      bg.addColorStop(0, '#10314b');
      bg.addColorStop(0.45, '#0a1f33');
      bg.addColorStop(1, '#06111e');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, viewW, viewH);

      // Soft top-right aquatic ambient light glow
      const glow = ctx.createRadialGradient(
        viewW * 0.68,
        viewH * 0.12,
        10,
        viewW * 0.68,
        viewH * 0.18,
        viewW * 0.48
      );
      const warn = world.healthWarnLerp;
      const gR = Math.round(lerp(20, 215, warn * 0.45));
      const gG = Math.round(lerp(184, 155, warn * 0.45));
      const gB = Math.round(lerp(196, 70, warn * 0.55));
      glow.addColorStop(0, `rgba(${gR}, ${gG}, ${gB}, 0.15)`);
      glow.addColorStop(1, 'rgba(14, 165, 164, 0)');
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, viewW, viewH);

      // Subtle architectural 3D floor grid plane below the tank
      const floorY = -world.depth - 0.18;
      const gridSpan = Math.max(world.halfL, world.halfW) + 2.4;
      ctx.save();
      ctx.strokeStyle = 'rgba(56, 189, 212, 0.065)';
      ctx.lineWidth = 1;
      const step = 1.0;
      for (let g = -Math.floor(gridSpan); g <= Math.floor(gridSpan); g += step) {
        const a1 = project(g, floorY, -gridSpan);
        const a2 = project(g, floorY, gridSpan);
        ctx.beginPath();
        ctx.moveTo(a1.x, a1.y);
        ctx.lineTo(a2.x, a2.y);
        ctx.stroke();

        const b1 = project(-gridSpan, floorY, g);
        const b2 = project(gridSpan, floorY, g);
        ctx.beginPath();
        ctx.moveTo(b1.x, b1.y);
        ctx.lineTo(b2.x, b2.y);
        ctx.stroke();
      }
      ctx.restore();

      // Soft grounding shadow beneath tank
      const hl = world.halfL + 0.55;
      const hw = world.halfW + 0.55;
      const shPts = [
        project(-hl, floorY, -hw),
        project(hl, floorY, -hw),
        project(hl, floorY, hw),
        project(-hl, floorY, hw),
      ];
      fillPoly(shPts, 'rgba(2, 8, 16, 0.52)', 'rgba(14, 165, 164, 0.14)', 1);
    }

    // --- Tank Walls, Deck Rim, Pond Floor & Caustics ---
    function getTankWallSpecs() {
      const hl = world.halfL;
      const hw = world.halfW;
      const d = world.depth;
      const rim = 0.24;
      const walls = [
        {
          name: 'back',
          nx: 0,
          nz: -1,
          cx: 0,
          cz: -hw,
          c0: [-hl, -d, -hw],
          c1: [hl, -d, -hw],
          c2: [hl, rim, -hw],
          c3: [-hl, rim, -hw],
          w0: [-hl, 0, -hw],
          w1: [hl, 0, -hw],
          rimOuter: [
            [-hl - 0.58, rim, -hw - 0.58],
            [hl + 0.58, rim, -hw - 0.58],
            [hl, rim, -hw],
            [-hl, rim, -hw],
          ],
          rimOuterBase: [
            [-hl - 0.58, -d, -hw - 0.58],
            [hl + 0.58, -d, -hw - 0.58],
          ],
        },
        {
          name: 'front',
          nx: 0,
          nz: 1,
          cx: 0,
          cz: hw,
          c0: [-hl, -d, hw],
          c1: [hl, -d, hw],
          c2: [hl, rim, hw],
          c3: [-hl, rim, hw],
          w0: [-hl, 0, hw],
          w1: [hl, 0, hw],
          rimOuter: [
            [-hl, rim, hw],
            [hl, rim, hw],
            [hl + 0.58, rim, hw + 0.58],
            [-hl - 0.58, rim, hw + 0.58],
          ],
        },
        {
          name: 'left',
          nx: -1,
          nz: 0,
          cx: -hl,
          cz: 0,
          c0: [-hl, -d, -hw],
          c1: [-hl, -d, hw],
          c2: [-hl, rim, hw],
          c3: [-hl, rim, -hw],
          w0: [-hl, 0, -hw],
          w1: [-hl, 0, hw],
          rimOuter: [
            [-hl - 0.58, rim, -hw - 0.58],
            [-hl, rim, -hw],
            [-hl, rim, hw],
            [-hl - 0.58, rim, hw + 0.58],
          ],
        },
        {
          name: 'right',
          nx: 1,
          nz: 0,
          cx: hl,
          cz: 0,
          c0: [hl, -d, -hw],
          c1: [hl, -d, hw],
          c2: [hl, rim, hw],
          c3: [hl, rim, -hw],
          w0: [hl, 0, -hw],
          w1: [hl, 0, hw],
          rimOuter: [
            [hl, rim, -hw],
            [hl + 0.58, rim, -hw - 0.58],
            [hl + 0.58, rim, hw + 0.58],
            [hl, rim, hw],
          ],
        },
      ];

      for (let i = 0; i < walls.length; i++) {
        const w = walls[i];
        const dot = (cam.posX - w.cx) * w.nx + (cam.posZ - w.cz) * w.nz;
        w.isFront = dot > 0;
        const mid = project(w.cx, -d * 0.45, w.cz);
        w.dist = mid.dist;
      }
      return walls;
    }

    function drawBackWall(w) {
      const p0 = project(w.c0[0], w.c0[1], w.c0[2]);
      const p1 = project(w.c1[0], w.c1[1], w.c1[2]);
      const p2 = project(w.c2[0], w.c2[1], w.c2[2]);
      const p3 = project(w.c3[0], w.c3[1], w.c3[2]);

      const grad = ctx.createLinearGradient(p3.x, p3.y, p0.x, p0.y);
      const isDarkerSide = w.name === 'left' || w.name === 'front';
      grad.addColorStop(0, isDarkerSide ? '#10324a' : '#153e59');
      grad.addColorStop(0.2, isDarkerSide ? '#0c2c42' : '#113852');
      grad.addColorStop(1, isDarkerSide ? '#061a2a' : '#082235');
      fillPoly([p0, p1, p2, p3], grad, 'rgba(65, 196, 212, 0.22)', 1);

      // Subtle depth ruler grid lines inside back liner wall
      ctx.save();
      ctx.strokeStyle = 'rgba(110, 226, 238, 0.13)';
      ctx.lineWidth = 0.85;
      const steps = 3;
      for (let s = 1; s < steps; s++) {
        const frac = s / steps;
        const y = -world.depth * frac;
        const ga = project(w.c0[0], y, w.c0[2]);
        const gb = project(w.c1[0], y, w.c1[2]);
        ctx.beginPath();
        ctx.moveTo(ga.x, ga.y);
        ctx.lineTo(gb.x, gb.y);
        ctx.stroke();
      }
      // Waterline meniscus stripe
      const wa = project(w.w0[0], 0, w.w0[2]);
      const wb = project(w.w1[0], 0, w.w1[2]);
      ctx.strokeStyle = 'rgba(130, 245, 255, 0.36)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(wa.x, wa.y);
      ctx.lineTo(wb.x, wb.y);
      ctx.stroke();
      ctx.restore();

      // Pond deck / concrete coping ledge on back walls
      const deckPts = w.rimOuter.map((pt) => project(pt[0], pt[1], pt[2]));
      fillPoly(
        deckPts,
        isDarkerSide ? '#1c354c' : '#24425c',
        'rgba(148, 226, 238, 0.26)',
        1
      );
    }

    function drawPondFloorAndCaustics() {
      const hl = world.halfL;
      const hw = world.halfW;
      const d = world.depth;

      const f0 = project(-hl, -d, -hw);
      const f1 = project(hl, -d, -hw);
      const f2 = project(hl, -d, hw);
      const f3 = project(-hl, -d, hw);

      const floorGrad = ctx.createLinearGradient(f0.x, f0.y, f2.x, f2.y);
      const online = world.healthOnlineLerp;
      const warn = world.healthWarnLerp;
      const r0 = Math.round(lerp(12, lerp(11, 38, warn), online));
      const g0 = Math.round(lerp(48, lerp(86, 80, warn), online));
      const b0 = Math.round(lerp(72, lerp(104, 62, warn), online));
      floorGrad.addColorStop(0, `rgb(${r0}, ${g0}, ${b0})`);
      floorGrad.addColorStop(1, `rgb(${Math.max(4, r0 - 6)}, ${Math.max(20, g0 - 30)}, ${Math.max(30, b0 - 34)})`);
      fillPoly([f0, f1, f2, f3], floorGrad, 'rgba(65, 210, 224, 0.28)', 1.1);

      // Subtle pond bed metric grid lines
      ctx.save();
      ctx.strokeStyle = 'rgba(105, 232, 242, 0.11)';
      ctx.lineWidth = 0.8;
      const gxCount = 5;
      const gzCount = 4;
      for (let i = 1; i < gxCount; i++) {
        const x = lerp(-hl, hl, i / gxCount);
        const a = project(x, -d, -hw);
        const b = project(x, -d, hw);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
      for (let j = 1; j < gzCount; j++) {
        const z = lerp(-hw, hw, j / gzCount);
        const a = project(-hl, -d, z);
        const b = project(hl, -d, z);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }

      // Dancing procedural caustic light polygons on the pond floor
      const cols = 6;
      const rows = 4;
      const cellW = (hl * 1.92) / cols;
      const cellH = (hw * 1.92) / rows;
      const t = prefersReducedMotion ? 0 : simTime;
      const bloomBoost = world.limeBloom * 0.16;

      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const cx = -hl * 0.96 + (c + 0.5) * cellW;
          const cz = -hw * 0.96 + (r + 0.5) * cellH;
          const phase = c * 1.3 + r * 2.1;
          const ox = Math.sin(t * 1.25 + phase) * cellW * 0.22;
          const oz = Math.cos(t * 1.05 + phase * 1.3) * cellH * 0.22;
          const pulse = 0.5 + 0.5 * Math.sin(t * 1.9 + phase * 1.7);
          const rx = cellW * (0.28 + pulse * 0.16);
          const rz = cellH * (0.26 + (1 - pulse) * 0.16);

          const pts = [];
          for (let k = 0; k < 5; k++) {
            const a = (k / 5) * TAU + t * 0.35 + phase;
            const jitter = 0.8 + 0.25 * Math.sin(t * 2.1 + k * 2.4 + phase);
            const px = clamp(cx + ox + Math.cos(a) * rx * jitter, -hl + 0.08, hl - 0.08);
            const pz = clamp(cz + oz + Math.sin(a) * rz * jitter, -hw + 0.08, hw - 0.08);
            pts.push(project(px, -d + 0.005, pz));
          }
          const alpha = (0.045 + pulse * 0.075 + bloomBoost) * (0.7 + online * 0.3);
          const cCol =
            world.limeBloom > 0.1
              ? `rgba(195, 255, 248, ${alpha.toFixed(3)})`
              : `rgba(110, 242, 252, ${alpha.toFixed(3)})`;
          const sCol = `rgba(165, 250, 255, ${(alpha * 1.55).toFixed(3)})`;
          fillPoly(pts, cCol, sCol, 0.85);
        }
      }

      // Soft floor shadows under floating devices & creatures
      for (let i = 0; i < world.deviceModels.length; i++) {
        const m = world.deviceModels[i];
        if (m.type === 'AERATOR' || m.type === 'ENV_SENSOR') {
          drawHorizontalRing3D(
            m.x,
            -d + 0.01,
            m.z,
            m.type === 'AERATOR' ? 0.62 : 0.34,
            null,
            0,
            'rgba(2, 12, 22, 0.28)',
            16
          );
        }
      }
      ctx.restore();
    }

    // --- Underwater Objects (Creatures, Probes, Bubbles, Lime, Sinking Feed, Pump Currents) ---
    function collectAndDrawUnderwater() {
      const drawList = [];
      const hl = world.halfL;
      const hw = world.halfW;
      const d = world.depth;

      // 1. Underwater sonar & pH-neutralization halo ripples
      for (let i = 0; i < ripples.length; i++) {
        const rp = ripples[i];
        if (rp.kind === 'sonar' || (rp.kind === 'lime' && rp.y < -0.05)) {
          const p = project(rp.x, rp.y, rp.z);
          drawList.push({
            dist: p.dist,
            draw() {
              const fade = Math.max(0, 1 - rp.age / rp.life);
              ctx.save();
              ctx.globalAlpha = fade * (rp.kind === 'lime' ? 0.78 : 0.68);
              drawHorizontalRing3D(
                rp.x,
                rp.y,
                rp.z,
                rp.r,
                rp.color,
                rp.kind === 'lime' ? 2.4 : 1.7,
                rp.kind === 'lime' ? 'rgba(130, 255, 244, 0.08)' : null,
                28
              );
              ctx.restore();
            },
          });
        }
      }

      // 2. Submerged ENV_SENSOR probe & tether + WATER_PUMP intake pipe & currents
      for (let i = 0; i < world.deviceModels.length; i++) {
        const m = world.deviceModels[i];
        if (m.type === 'ENV_SENSOR') {
          const probeY = -d * 0.58;
          const pProbe = project(m.x, probeY, m.z);
          drawList.push({
            dist: pProbe.dist,
            draw() {
              const topP = project(m.x, 0, m.z);
              const botP = project(m.x, probeY, m.z);
              ctx.save();
              ctx.strokeStyle = 'rgba(148, 178, 198, 0.75)';
              ctx.lineWidth = Math.max(1.5, botP.scale * 0.035);
              ctx.beginPath();
              ctx.moveTo(topP.x, topP.y);
              ctx.lineTo(botP.x, botP.y);
              ctx.stroke();

              // Submerged glowing titanium sensor probe
              drawCylinder3D(
                m.x,
                probeY - 0.14,
                probeY + 0.1,
                m.z,
                0.085,
                0.085,
                10,
                (lit) => `rgb(${Math.round(45 * lit + 25)}, ${Math.round(90 * lit + 35)}, ${Math.round(115 * lit + 45)})`,
                '#94a3b8'
              );
              const tipP = project(m.x, probeY - 0.14, m.z);
              const glowColor = !m.connected || !m.isOn
                ? 'rgba(148, 163, 184, 0.55)'
                : world.waterHealth === 'warning'
                  ? 'rgba(251, 191, 36, 0.95)'
                  : 'rgba(16, 232, 168, 0.95)';
              const pulse = 1 + 0.25 * Math.sin(simTime * 4.5);
              const rGlow = Math.max(4, tipP.scale * 0.13 * pulse);
              const grad = ctx.createRadialGradient(tipP.x, tipP.y, 1, tipP.x, tipP.y, rGlow * 2.1);
              grad.addColorStop(0, glowColor);
              grad.addColorStop(1, 'rgba(16, 232, 168, 0)');
              ctx.fillStyle = grad;
              ctx.beginPath();
              ctx.arc(tipP.x, tipP.y, rGlow * 2.1, 0, TAU);
              ctx.fill();
              ctx.restore();
            },
          });
        } else if (m.type === 'WATER_PUMP') {
          const intakeX = -hl + 0.18;
          const intakeBotY = -d * 0.66;
          const pIn = project(intakeX, intakeBotY * 0.5, m.z);
          drawList.push({
            dist: pIn.dist,
            draw() {
              const pTop = project(intakeX, 0.02, m.z);
              const pBot = project(intakeX, intakeBotY, m.z);
              ctx.save();
              ctx.strokeStyle = '#365872';
              ctx.lineWidth = Math.max(3, pBot.scale * 0.11);
              ctx.lineCap = 'round';
              ctx.beginPath();
              ctx.moveTo(pTop.x, pTop.y);
              ctx.lineTo(pBot.x, pBot.y);
              ctx.stroke();

              // Strainer cage at bottom of intake pipe
              drawCylinder3D(
                intakeX,
                intakeBotY - 0.12,
                intakeBotY + 0.04,
                m.z,
                0.11,
                0.09,
                10,
                (lit) => `rgb(${Math.round(55 * lit + 25)}, ${Math.round(105 * lit + 35)}, ${Math.round(135 * lit + 40)})`,
                '#7dd3fc'
              );

              // Underwater current streaks when pump is ON
              if (m.isOn) {
                const flowScale = clamp((m.flowRate || 12.5) / 14, 0.5, 1.8);
                ctx.lineWidth = 1.6;
                for (let s = 0; s < 5; s++) {
                  const prog = ((simTime * (0.9 + flowScale * 0.35) + s * 0.21) % 1);
                  const sx0 = m.jetTargetX - 0.15 + prog * (1.2 + flowScale * 0.8);
                  const sy0 = -0.14 - Math.sin(prog * Math.PI) * (d * 0.42) - (s % 2) * 0.14;
                  const sz0 = m.jetTargetZ + Math.sin(prog * 5 + s * 1.4) * 0.32;
                  const sx1 = sx0 + 0.42;
                  const sy1 = sy0 - 0.04;
                  const sz1 = sz0 + Math.cos(prog * 5 + s) * 0.12;
                  if (sx1 < hl - 0.15) {
                    const a = project(sx0, sy0, sz0);
                    const b = project(sx1, sy1, sz1);
                    const alpha = Math.sin(prog * Math.PI) * 0.55;
                    ctx.strokeStyle = `rgba(105, 240, 255, ${alpha.toFixed(3)})`;
                    ctx.beginPath();
                    ctx.moveTo(a.x, a.y);
                    ctx.lineTo(b.x, b.y);
                    ctx.stroke();
                  }
                }
              }
              ctx.restore();
            },
          });
        }
      }

      // 3. Stylized Swimming Shrimp & Fish
      for (let i = 0; i < creatures.length; i++) {
        const c = creatures[i];
        const pHead = project(c.x, c.y, c.z);
        drawList.push({
          dist: pHead.dist,
          draw() {
            const cosH = Math.cos(c.heading);
            const sinH = Math.sin(c.heading);
            const wag = Math.sin(simTime * (6.2 + c.speed * 3) + c.phase) * 0.12;
            const len = c.size;

            const head = project(c.x + cosH * len * 0.55, c.y, c.z + sinH * len * 0.55);
            const mid = project(
              c.x - sinH * wag * len * 0.4,
              c.y + (world.isShrimp ? 0.02 : 0),
              c.z + cosH * wag * len * 0.4
            );
            const tail = project(
              c.x - cosH * len * 0.72 + sinH * wag * len,
              c.y - (world.isShrimp ? 0.025 : 0),
              c.z - sinH * len * 0.72 - cosH * wag * len
            );

            ctx.save();
            // Subtle floor shadow for depth cue
            const shadowP = project(c.x, -d + 0.015, c.z);
            ctx.fillStyle = 'rgba(2, 12, 24, 0.24)';
            ctx.beginPath();
            ctx.ellipse(
              shadowP.x,
              shadowP.y,
              Math.max(2.5, shadowP.scale * len * 0.45),
              Math.max(1.2, shadowP.scale * len * 0.18),
              0,
              0,
              TAU
            );
            ctx.fill();

            const bodyWidth = Math.max(2.4, pHead.scale * len * (world.isShrimp ? 0.24 : 0.34));
            const colors = world.isShrimp
              ? ['rgba(255, 198, 165, 0.86)', 'rgba(244, 178, 148, 0.82)', 'rgba(180, 244, 242, 0.82)']
              : ['rgba(186, 236, 250, 0.88)', 'rgba(148, 224, 240, 0.84)', 'rgba(255, 214, 152, 0.85)'];

            ctx.strokeStyle = colors[c.tint % colors.length];
            ctx.lineWidth = bodyWidth;
            ctx.lineCap = 'round';
            ctx.beginPath();
            ctx.moveTo(head.x, head.y);
            ctx.quadraticCurveTo(mid.x, mid.y, tail.x, tail.y);
            ctx.stroke();

            // Delicate highlight spine & tail fan
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
            ctx.lineWidth = Math.max(1, bodyWidth * 0.32);
            ctx.beginPath();
            ctx.moveTo(head.x, head.y);
            ctx.quadraticCurveTo(mid.x, mid.y, tail.x, tail.y);
            ctx.stroke();

            if (world.isShrimp) {
              // Fine whisker antennae
              const ant1 = project(
                c.x + cosH * len * 0.95 - sinH * len * 0.28,
                c.y + 0.01,
                c.z + sinH * len * 0.95 + cosH * len * 0.28
              );
              const ant2 = project(
                c.x + cosH * len * 0.95 + sinH * len * 0.28,
                c.y + 0.01,
                c.z + sinH * len * 0.95 - cosH * len * 0.28
              );
              ctx.strokeStyle = 'rgba(255, 220, 196, 0.45)';
              ctx.lineWidth = 0.9;
              ctx.beginPath();
              ctx.moveTo(head.x, head.y);
              ctx.lineTo(ant1.x, ant1.y);
              ctx.moveTo(head.x, head.y);
              ctx.lineTo(ant2.x, ant2.y);
              ctx.stroke();
            }
            ctx.restore();
          },
        });
      }

      // 4. Rising 3D Oxygen Bubbles
      for (let i = 0; i < bubbles.length; i++) {
        const b = bubbles[i];
        const pb = project(b.x, b.y, b.z);
        drawList.push({
          dist: pb.dist,
          draw() {
            const r = Math.max(1.4, pb.scale * b.r * (1 + b.age * 0.25));
            const alpha = clamp(1 - b.age / b.life, 0.15, 0.85);
            ctx.save();
            ctx.fillStyle = `rgba(186, 248, 255, ${(alpha * 0.34).toFixed(3)})`;
            ctx.strokeStyle = `rgba(225, 253, 255, ${(alpha * 0.85).toFixed(3)})`;
            ctx.lineWidth = 0.9;
            ctx.beginPath();
            ctx.arc(pb.x, pb.y, r, 0, TAU);
            ctx.fill();
            ctx.stroke();
            // Specular bubble highlight dot
            ctx.fillStyle = `rgba(255, 255, 255, ${(alpha * 0.9).toFixed(3)})`;
            ctx.beginPath();
            ctx.arc(pb.x - r * 0.32, pb.y - r * 0.32, Math.max(0.7, r * 0.28), 0, TAU);
            ctx.fill();
            ctx.restore();
          },
        });
      }

      // 5. Sinking Lime Mineral Particles (underwater portion)
      for (let i = 0; i < limeParticles.length; i++) {
        const lp = limeParticles[i];
        if (!lp.inWater) continue;
        const pl = project(lp.x, lp.y, lp.z);
        drawList.push({
          dist: pl.dist,
          draw() {
            const fade = clamp(1 - lp.age / lp.life, 0, 1);
            const r = Math.max(1.8, pl.scale * lp.r * (1 + (1 - fade) * 1.4));
            const grad = ctx.createRadialGradient(pl.x, pl.y, 0.4, pl.x, pl.y, r * 2.2);
            grad.addColorStop(0, `rgba(242, 255, 255, ${(fade * 0.85).toFixed(3)})`);
            grad.addColorStop(0.5, `rgba(128, 248, 240, ${(fade * 0.42).toFixed(3)})`);
            grad.addColorStop(1, 'rgba(128, 248, 240, 0)');
            ctx.fillStyle = grad;
            ctx.beginPath();
            ctx.arc(pl.x, pl.y, r * 2.2, 0, TAU);
            ctx.fill();
          },
        });
      }

      // 6. Sinking Golden Feed Pellets (underwater portion)
      for (let i = 0; i < feedParticles.length; i++) {
        const fp = feedParticles[i];
        if (!fp.inWater || fp.eaten) continue;
        const pf = project(fp.x, fp.y, fp.z);
        drawList.push({
          dist: pf.dist,
          draw() {
            const fade = clamp(1 - fp.age / fp.life, 0.2, 1);
            const r = Math.max(1.7, pf.scale * fp.r);
            ctx.fillStyle = `rgba(251, 191, 36, ${(fade * 0.92).toFixed(3)})`;
            ctx.beginPath();
            ctx.arc(pf.x, pf.y, r, 0, TAU);
            ctx.fill();
            ctx.fillStyle = `rgba(255, 246, 200, ${(fade * 0.8).toFixed(3)})`;
            ctx.beginPath();
            ctx.arc(pf.x - r * 0.28, pf.y - r * 0.28, r * 0.35, 0, TAU);
            ctx.fill();
          },
        });
      }

      drawList.sort((a, b) => b.dist - a.dist);
      for (let i = 0; i < drawList.length; i++) {
        drawList[i].draw();
      }
    }

    // --- Animated 3D Water Surface Mesh with Specular Shimmer ---
    function drawWaterSurface() {
      const nx = 12;
      const nz = 9;
      const hl = world.halfL;
      const hw = world.halfW;
      const t = simTime;

      // Precompute 3D grid vertices & projected positions
      const gridW = [];
      const gridP = [];
      for (let j = 0; j <= nz; j++) {
        const z = lerp(-hw, hw, j / nz);
        const rowW = [];
        const rowP = [];
        for (let i = 0; i <= nx; i++) {
          const x = lerp(-hl, hl, i / nx);
          const y = waveHeight(x, z, t);
          rowW.push([x, y, z]);
          rowP.push(project(x, y, z));
        }
        gridW.push(rowW);
        gridP.push(rowP);
      }

      // Compute view direction from tank center to camera for specular reflection
      const vx = cam.posX;
      const vy = cam.posY;
      const vz = cam.posZ;
      const vInv = 1 / (Math.hypot(vx, vy, vz) || 1);
      // Blinn-Phong half-vector
      let hx = LIGHT.x + vx * vInv;
      let hy = LIGHT.y + vy * vInv;
      let hz = LIGHT.z + vz * vInv;
      const hInv = 1 / (Math.hypot(hx, hy, hz) || 1);
      hx *= hInv;
      hy *= hInv;
      hz *= hInv;

      const online = world.healthOnlineLerp;
      const warn = world.healthWarnLerp;
      const bloom = world.limeBloom;

      // Base turquoise / warning / offline water color
      const baseR = lerp(24, lerp(14, 72, warn), online) + bloom * 45;
      const baseG = lerp(118, lerp(176, 152, warn), online) + bloom * 55;
      const baseB = lerp(148, lerp(196, 118, warn), online) + bloom * 42;

      const quads = [];
      for (let j = 0; j < nz; j++) {
        for (let i = 0; i < nx; i++) {
          const w00 = gridW[j][i];
          const w10 = gridW[j][i + 1];
          const w11 = gridW[j + 1][i + 1];
          const w01 = gridW[j + 1][i];

          // Face normal via cross product
          const e1x = w10[0] - w00[0];
          const e1y = w10[1] - w00[1];
          const e1z = w10[2] - w00[2];
          const e2x = w01[0] - w00[0];
          const e2y = w01[1] - w00[1];
          const e2z = w01[2] - w00[2];
          // cross(e2, e1) points UP (+Y)
          let nmx = e2y * e1z - e2z * e1y;
          let nmy = e2z * e1x - e2x * e1z;
          let nmz = e2x * e1y - e2y * e1x;
          const nInv = 1 / (Math.hypot(nmx, nmy, nmz) || 1);
          nmx *= nInv;
          nmy *= nInv;
          nmz *= nInv;

          const diff = clamp(nmx * LIGHT.x + nmy * LIGHT.y + nmz * LIGHT.z, 0.25, 1.0);
          const ndh = Math.max(0, nmx * hx + nmy * hy + nmz * hz);
          const spec = Math.pow(ndh, 22);

          const p00 = gridP[j][i];
          const p10 = gridP[j][i + 1];
          const p11 = gridP[j + 1][i + 1];
          const p01 = gridP[j + 1][i];
          const dist = (p00.dist + p10.dist + p11.dist + p01.dist) * 0.25;

          quads.push({ p00, p10, p11, p01, dist, diff, spec });
        }
      }

      quads.sort((a, b) => b.dist - a.dist);

      for (let k = 0; k < quads.length; k++) {
        const q = quads[k];
        const shade = 0.62 + q.diff * 0.44;
        const r = clamp(Math.round(baseR * shade + q.spec * 185), 0, 255);
        const g = clamp(Math.round(baseG * shade + q.spec * 210), 0, 255);
        const b = clamp(Math.round(baseB * shade + q.spec * 215), 0, 255);
        const alpha = clamp(0.42 + q.spec * 0.34, 0.38, 0.78);
        const strokeAlpha = 0.08 + q.spec * 0.26;
        fillPoly(
          [q.p00, q.p10, q.p11, q.p01],
          `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`,
          `rgba(186, 250, 255, ${strokeAlpha.toFixed(3)})`,
          0.65
        );
      }

      // Surface foam rings, splash ripples, and lime surface rings
      for (let i = 0; i < ripples.length; i++) {
        const rp = ripples[i];
        if (rp.kind === 'sonar' || (rp.kind === 'lime' && rp.y < -0.05)) continue;
        const fade = clamp(1 - rp.age / rp.life, 0, 1);
        ctx.save();
        ctx.globalAlpha = fade * (rp.kind === 'foam' ? 0.72 : 0.85);
        drawHorizontalRing3D(
          rp.x,
          0.025,
          rp.z,
          rp.r,
          rp.color,
          rp.kind === 'lime' ? 2.5 : rp.kind === 'foam' ? 2.0 : 1.5,
          rp.kind === 'foam' ? 'rgba(220, 254, 255, 0.07)' : null,
          24
        );
        ctx.restore();
      }

      return { gridW, gridP, nx, nz };
    }

    // --- 5 Equipment 3D Renderers (Multi-Part Projected Geometry) ---
    function registerHitTarget(m, sx, sy, radius, topY) {
      world.hitTargets.push({
        model: m,
        sx,
        sy,
        radius: Math.max(22, radius),
        topY,
        dist: project(m.x, m.y, m.z).dist,
      });
    }

    function drawDeviceSelectionHalo(m, radius3D, yLevel) {
      const isHovered = pointer.hoveredDeviceId === m.id;
      const isPulsed = pointer.selectedPulseId === m.id && pointer.selectedPulseTime > 0;
      if (!isHovered && !isPulsed) return;

      const pulse = 1 + 0.09 * Math.sin(simTime * 7.0);
      ctx.save();
      drawHorizontalRing3D(
        m.x,
        yLevel,
        m.z,
        radius3D * pulse,
        isPulsed ? 'rgba(56, 245, 224, 0.95)' : 'rgba(125, 245, 255, 0.9)',
        isPulsed ? 2.8 : 2.2,
        'rgba(14, 165, 164, 0.14)',
        28
      );
      ctx.restore();
    }

    function drawEnvSensor3D(m) {
      const bob = waveHeight(m.x, m.z, simTime);
      const y0 = bob;
      drawDeviceSelectionHalo(m, 0.56, y0 + 0.02);

      // Ring status color reacts live to pond water health
      let ringStroke = '#94a3b8';
      let ringGlow = 'rgba(148, 163, 184, 0.35)';
      if (m.connected && m.isOn) {
        if (world.waterHealth === 'warning') {
          ringStroke = '#fbbf24';
          ringGlow = 'rgba(251, 191, 36, 0.62)';
        } else {
          ringStroke = '#10e8a8';
          ringGlow = 'rgba(16, 232, 168, 0.62)';
        }
      }

      // Luminous glowing water-health status ring around buoy
      drawHorizontalRing3D(m.x, y0 + 0.05, m.z, 0.38, ringStroke, 3.0, ringGlow.replace('0.62', '0.16'), 20);

      // Buoy octagonal collar
      drawCylinder3D(
        m.x,
        y0 - 0.06,
        y0 + 0.11,
        m.z,
        0.32,
        0.34,
        12,
        (lit) => `rgb(${Math.round(215 * lit + 25)}, ${Math.round(230 * lit + 18)}, ${Math.round(240 * lit + 12)})`,
        '#e2eef5',
        'rgba(15, 30, 46, 0.35)'
      );

      // Teal instrument core housing
      drawCylinder3D(
        m.x,
        y0 + 0.11,
        y0 + 0.28,
        m.z,
        0.2,
        0.16,
        12,
        (lit) => `rgb(${Math.round(14 * lit + 8)}, ${Math.round(145 * lit + 25)}, ${Math.round(150 * lit + 30)})`,
        '#14b8a6',
        'rgba(255, 255, 255, 0.35)'
      );

      // Telemetry dome & antenna mast
      const pBase = project(m.x, y0 + 0.28, m.z);
      const pTop = project(m.x, y0 + 0.68, m.z);
      ctx.save();
      ctx.strokeStyle = '#cbd5e1';
      ctx.lineWidth = Math.max(1.5, pBase.scale * 0.028);
      ctx.beginPath();
      ctx.moveTo(pBase.x, pBase.y);
      ctx.lineTo(pTop.x, pTop.y);
      ctx.stroke();

      // Blinking beacon tip
      const beaconR = Math.max(3, pTop.scale * 0.06);
      const bGrad = ctx.createRadialGradient(pTop.x, pTop.y, 0.5, pTop.x, pTop.y, beaconR * 2.6);
      bGrad.addColorStop(0, ringStroke);
      bGrad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = bGrad;
      ctx.beginPath();
      ctx.arc(pTop.x, pTop.y, beaconR * 2.6, 0, TAU);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(pTop.x, pTop.y, beaconR * 0.55, 0, TAU);
      ctx.fill();
      ctx.restore();

      const pCenter = project(m.x, y0 + 0.18, m.z);
      registerHitTarget(m, pCenter.x, pCenter.y, pCenter.scale * 0.45, pTop.y);
    }

    function drawAerator3D(m) {
      const bob = waveHeight(m.x, m.z, simTime) * 0.7;
      const y0 = bob;
      drawDeviceSelectionHalo(m, 0.88, y0 + 0.02);

      // Twin catamaran pontoon floats (front & back along Z)
      const pontoonPalette = {
        top: '#f0f9ff',
        front: '#0ea5a4',
        back: '#0d7e82',
        right: '#0c8e90',
        left: '#0a6d70',
        dark: '#085256',
      };
      drawBox3D(m.x, y0 + 0.05, m.z - 0.34, 1.08, 0.14, 0.18, pontoonPalette);
      drawBox3D(m.x, y0 + 0.05, m.z + 0.34, 1.08, 0.14, 0.18, pontoonPalette);

      // Cross bridge & central motor unit
      const framePalette = {
        top: '#cbd5e1',
        front: '#64748b',
        back: '#475569',
        right: '#52647a',
        left: '#3e4e62',
        dark: '#2b3847',
      };
      drawBox3D(m.x, y0 + 0.14, m.z, 0.34, 0.1, 0.78, framePalette);

      const motorPalette = {
        top: m.isOn ? '#14d2d0' : '#64748b',
        front: m.isOn ? '#0c8a8c' : '#475569',
        back: m.isOn ? '#096d70' : '#334155',
        right: m.isOn ? '#0b7b7e' : '#3f4e63',
        left: m.isOn ? '#085b5e' : '#2d3948',
        dark: '#1e293b',
      };
      drawBox3D(m.x, y0 + 0.28, m.z, 0.34, 0.22, 0.36, motorPalette);

      // Drive shaft
      const shL = project(m.x - 0.56, y0 + 0.16, m.z);
      const shR = project(m.x + 0.56, y0 + 0.16, m.z);
      ctx.save();
      ctx.strokeStyle = '#e2e8f0';
      ctx.lineWidth = Math.max(2, shL.scale * 0.045);
      ctx.beginPath();
      ctx.moveTo(shL.x, shL.y);
      ctx.lineTo(shR.x, shR.y);
      ctx.stroke();

      // Dual rotating 6-blade 3D paddle wheels (left at -0.42, right at +0.42)
      const wheelOffsets = [-0.42, 0.42];
      const angle = m.wheelAngle || 0;
      for (let wIdx = 0; wIdx < wheelOffsets.length; wIdx++) {
        const wx = m.x + wheelOffsets[wIdx];
        const hub = project(wx, y0 + 0.16, m.z);
        for (let b = 0; b < 6; b++) {
          const a = angle + (b / 6) * TAU;
          const r = 0.26;
          const by = y0 + 0.16 + Math.sin(a) * r;
          const bz = m.z + Math.cos(a) * r;
          const b1 = project(wx - 0.08, by, bz);
          const b2 = project(wx + 0.08, by, bz);
          const h1 = project(wx - 0.08, y0 + 0.16, m.z);
          const h2 = project(wx + 0.08, y0 + 0.16, m.z);
          const aboveWater = by > -0.02;
          const col = m.isOn
            ? aboveWater
              ? 'rgba(56, 232, 240, 0.92)'
              : 'rgba(14, 155, 175, 0.55)'
            : aboveWater
              ? 'rgba(148, 163, 184, 0.85)'
              : 'rgba(71, 85, 105, 0.45)';
          fillPoly([h1, h2, b2, b1], col, 'rgba(15, 30, 46, 0.35)', 0.7);
        }
        // Hub cap
        ctx.fillStyle = m.isOn ? '#e0fcfc' : '#94a3b8';
        ctx.beginPath();
        ctx.arc(hub.x, hub.y, Math.max(2.5, hub.scale * 0.055), 0, TAU);
        ctx.fill();
      }

      // Glowing power LED atop motor housing
      const ledP = project(m.x, y0 + 0.41, m.z);
      const ledColor = m.isOn ? '#10f0a8' : '#64748b';
      if (m.isOn) {
        const g = ctx.createRadialGradient(ledP.x, ledP.y, 0.5, ledP.x, ledP.y, Math.max(8, ledP.scale * 0.18));
        g.addColorStop(0, 'rgba(16, 240, 168, 0.85)');
        g.addColorStop(1, 'rgba(16, 240, 168, 0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(ledP.x, ledP.y, Math.max(8, ledP.scale * 0.18), 0, TAU);
        ctx.fill();
      }
      ctx.fillStyle = ledColor;
      ctx.beginPath();
      ctx.arc(ledP.x, ledP.y, Math.max(2.5, ledP.scale * 0.045), 0, TAU);
      ctx.fill();
      ctx.restore();

      const pCenter = project(m.x, y0 + 0.2, m.z);
      registerHitTarget(m, pCenter.x, pCenter.y, pCenter.scale * 0.65, ledP.y);
    }

    function drawRimDeckPad(m) {
      const y0 = m.y;
      const deckPalette = {
        top: '#2b4a66',
        front: '#193146',
        back: '#162b3d',
        right: '#1e3a52',
        left: '#15293b',
        dark: '#0f1e2e',
      };
      // Cantilevered structural platform pad sitting flush with pond rim
      drawBox3D(m.x, y0 - 0.045, m.z, 0.72, 0.09, 0.72, deckPalette, 'rgba(125, 226, 238, 0.28)');

      // Diagonal support brace tying platform cleanly into the tank outer wall
      const hl = world.halfL;
      const hw = world.halfW;
      let anchorX = m.x;
      let anchorZ = m.z;
      if (m.wallName === 'right') anchorX = hl;
      else if (m.wallName === 'left') anchorX = -hl;
      else if (m.wallName === 'back') anchorZ = -hw;
      else if (m.wallName === 'front') anchorZ = hw;

      const pTop = project(m.x, y0 - 0.09, m.z);
      const pWall = project(anchorX, Math.max(-world.depth * 0.55, y0 - 0.52), anchorZ);
      ctx.save();
      ctx.strokeStyle = 'rgba(100, 152, 185, 0.75)';
      ctx.lineWidth = Math.max(2.2, pTop.scale * 0.055);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(pTop.x, pTop.y);
      ctx.lineTo(pWall.x, pWall.y);
      ctx.stroke();
      ctx.restore();
    }

    function drawWaterPump3D(m) {
      const y0 = m.y;
      drawRimDeckPad(m);
      drawDeviceSelectionHalo(m, 0.62, y0 + 0.02);

      // Concrete base plinth
      drawBox3D(m.x, y0 + 0.05, m.z, 0.58, 0.1, 0.56, {
        top: '#94a3b8',
        front: '#64748b',
        back: '#475569',
        right: '#526378',
        left: '#3c4a5c',
        dark: '#334155',
      });

      // Industrial pump motor housing
      drawBox3D(m.x - 0.04, y0 + 0.28, m.z, 0.44, 0.34, 0.36, {
        top: m.isOn ? '#38bdf8' : '#7c8ea4',
        front: m.isOn ? '#0284c7' : '#536478',
        back: m.isOn ? '#0369a1' : '#3f4e60',
        right: m.isOn ? '#0ea5e9' : '#64748b',
        left: m.isOn ? '#075985' : '#334155',
        dark: '#1e293b',
      });

      // Pump volute head on pond side
      drawCylinder3D(
        m.x + 0.2,
        y0 + 0.12,
        y0 + 0.46,
        m.z,
        0.14,
        0.13,
        10,
        (lit) =>
          m.isOn
            ? `rgb(${Math.round(14 * lit + 10)}, ${Math.round(140 * lit + 35)}, ${Math.round(190 * lit + 45)})`
            : `rgb(${Math.round(70 * lit + 30)}, ${Math.round(85 * lit + 30)}, ${Math.round(105 * lit + 30)})`,
        m.isOn ? '#7dd3fc' : '#94a3b8'
      );

      // Outflow pipe arcing over pond edge
      const pPipe0 = project(m.x + 0.2, y0 + 0.44, m.z);
      const pPipe1 = project(m.x + 0.36, y0 + 0.54, m.z);
      const pPipe2 = project(m.nozzleX, m.nozzleY, m.nozzleZ);
      ctx.save();
      ctx.strokeStyle = '#cbd5e1';
      ctx.lineWidth = Math.max(4, pPipe2.scale * 0.11);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(pPipe0.x, pPipe0.y);
      ctx.lineTo(pPipe1.x, pPipe1.y);
      ctx.lineTo(pPipe2.x, pPipe2.y);
      ctx.stroke();

      // Intake riser connecting down into pond edge
      const pIn0 = project(m.x + 0.22, y0 + 0.2, m.z);
      const pIn1 = project(-world.halfL + 0.18, y0 + 0.15, m.z);
      const pIn2 = project(-world.halfL + 0.18, 0.0, m.z);
      ctx.strokeStyle = '#475569';
      ctx.lineWidth = Math.max(3, pIn1.scale * 0.085);
      ctx.beginPath();
      ctx.moveTo(pIn0.x, pIn0.y);
      ctx.lineTo(pIn1.x, pIn1.y);
      ctx.lineTo(pIn2.x, pIn2.y);
      ctx.stroke();

      // Pressurized cyan water jet stream arc when pump is ON!
      if (m.isOn) {
        const flowFactor = clamp((m.flowRate || 12.5) / 14, 0.5, 1.9);
        const segs = 14;
        const pts = [];
        for (let s = 0; s <= segs; s++) {
          const u = s / segs;
          const jx = lerp(m.nozzleX, m.jetTargetX, u);
          const arcLift = Math.sin(u * Math.PI) * (0.28 + flowFactor * 0.12);
          const jy = lerp(m.nozzleY, 0.01, u * u) + arcLift;
          const jz = m.nozzleZ + Math.sin(u * 6 - simTime * 14) * 0.018;
          pts.push(project(jx, jy, jz));
        }

        // Outer luminous cyan jet glow
        ctx.strokeStyle = 'rgba(34, 211, 238, 0.42)';
        ctx.lineWidth = Math.max(6, pPipe2.scale * (0.11 + flowFactor * 0.045));
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let s = 1; s < pts.length; s++) ctx.lineTo(pts[s].x, pts[s].y);
        ctx.stroke();

        // Inner high-pressure white-cyan water core
        ctx.strokeStyle = 'rgba(215, 252, 255, 0.92)';
        ctx.lineWidth = Math.max(2.5, pPipe2.scale * (0.048 + flowFactor * 0.02));
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let s = 1; s < pts.length; s++) ctx.lineTo(pts[s].x, pts[s].y);
        ctx.stroke();

        // Animated flowing pressure streaks along the jet
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
        ctx.setLineDash([7, 11]);
        ctx.lineDashOffset = -simTime * 85 * flowFactor;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let s = 1; s < pts.length; s++) ctx.lineTo(pts[s].x, pts[s].y);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // Status LED
      const ledP = project(m.x - 0.04, y0 + 0.47, m.z);
      ctx.fillStyle = m.isOn ? '#38f8ff' : '#64748b';
      ctx.beginPath();
      ctx.arc(ledP.x, ledP.y, Math.max(2.6, ledP.scale * 0.045), 0, TAU);
      ctx.fill();
      ctx.restore();

      const pCenter = project(m.x, y0 + 0.28, m.z);
      registerHitTarget(m, pCenter.x, pCenter.y, pCenter.scale * 0.56, pPipe1.y);
    }

    function drawPhBalancer3D(m) {
      const y0 = m.y;
      const activeGlow = m.actionFlash > 0 || m.opState === 'DOSING';
      drawRimDeckPad(m);
      drawDeviceSelectionHalo(m, 0.62, y0 + 0.02);

      // Pedestal cabinet
      drawBox3D(m.x, y0 + 0.16, m.z, 0.54, 0.32, 0.44, {
        top: '#cbd5e1',
        front: '#64748b',
        back: '#475569',
        right: '#52637a',
        left: '#3b4a5e',
        dark: '#263241',
      });

      // Cylindrical white-mineral lime dosing silo tank
      drawCylinder3D(
        m.x,
        y0 + 0.32,
        y0 + 0.88,
        m.z,
        0.22,
        0.24,
        14,
        (lit) =>
          activeGlow
            ? `rgb(${Math.round(185 * lit + 60)}, ${Math.round(235 * lit + 20)}, ${Math.round(240 * lit + 15)})`
            : `rgb(${Math.round(200 * lit + 35)}, ${Math.round(215 * lit + 30)}, ${Math.round(225 * lit + 25)})`,
        activeGlow ? '#a7f3d0' : '#f1f5f9',
        'rgba(14, 165, 164, 0.45)'
      );

      // Teal control collar band
      drawCylinder3D(
        m.x,
        y0 + 0.72,
        y0 + 0.82,
        m.z,
        0.245,
        0.245,
        14,
        (lit) =>
          m.isOn
            ? `rgb(${Math.round(14 * lit + 10)}, ${Math.round(170 * lit + 30)}, ${Math.round(170 * lit + 30)})`
            : `rgb(${Math.round(75 * lit + 30)}, ${Math.round(90 * lit + 30)}, ${Math.round(105 * lit + 30)})`,
        m.isOn ? '#2dd4bf' : '#64748b'
      );

      // Cantilevered dosing chute extending over pond rim
      const c0 = project(m.x, y0 + 0.62, m.z + 0.16);
      const c1 = project(m.spoutX, m.spoutY, m.spoutZ);
      ctx.save();
      ctx.strokeStyle = activeGlow ? '#99f6e4' : '#cbd5e1';
      ctx.lineWidth = Math.max(4, c1.scale * 0.11);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(c0.x, c0.y);
      ctx.lineTo(c1.x, c1.y);
      ctx.stroke();

      // Glowing mineral pulse at spout during dosing
      if (activeGlow) {
        const g = ctx.createRadialGradient(c1.x, c1.y, 1, c1.x, c1.y, Math.max(12, c1.scale * 0.28));
        g.addColorStop(0, 'rgba(235, 255, 255, 0.95)');
        g.addColorStop(0.45, 'rgba(56, 240, 224, 0.6)');
        g.addColorStop(1, 'rgba(56, 240, 224, 0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(c1.x, c1.y, Math.max(12, c1.scale * 0.28), 0, TAU);
        ctx.fill();
      }

      // Top status dome LED
      const topLed = project(m.x, y0 + 0.93, m.z);
      const ledColor = activeGlow
        ? '#5eead4'
        : m.isOn && m.connected
          ? m.opState === 'DOSED'
            ? '#34d399'
            : '#2dd4bf'
          : '#64748b';
      ctx.fillStyle = ledColor;
      ctx.beginPath();
      ctx.arc(topLed.x, topLed.y, Math.max(3, topLed.scale * 0.055), 0, TAU);
      ctx.fill();
      ctx.restore();

      const pCenter = project(m.x, y0 + 0.48, m.z);
      registerHitTarget(m, pCenter.x, pCenter.y, pCenter.scale * 0.56, topLed.y);
    }

    function drawAutoFeeder3D(m) {
      const y0 = m.y;
      const firing = m.actionFlash > 0 || (m.spinBoost || 0) > 0.2;
      drawRimDeckPad(m);
      drawDeviceSelectionHalo(m, 0.62, y0 + 0.02);

      // Stand legs
      const legOffsets = [
        [-0.18, -0.18],
        [0.18, -0.18],
        [0.18, 0.18],
        [-0.18, 0.18],
      ];
      ctx.save();
      ctx.strokeStyle = '#64748b';
      ctx.lineWidth = Math.max(2, project(m.x, y0, m.z).scale * 0.042);
      for (let i = 0; i < legOffsets.length; i++) {
        const [lx, lz] = legOffsets[i];
        const a = project(m.x + lx, y0, m.z + lz);
        const b = project(m.x + lx * 0.55, y0 + 0.44, m.z + lz * 0.55);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
      ctx.restore();

      // Rotary broadcast spinner plate beneath hopper
      drawHorizontalRing3D(
        m.spinnerX,
        m.spinnerY,
        m.spinnerZ,
        0.19,
        firing ? '#fde047' : '#fbbf24',
        2.2,
        firing ? 'rgba(251, 191, 36, 0.45)' : 'rgba(217, 119, 6, 0.25)',
        14
      );
      // Spinning vane lines on rotary plate
      const sa = m.spinnerAngle || 0;
      const spC = project(m.spinnerX, m.spinnerY, m.spinnerZ);
      ctx.save();
      ctx.strokeStyle = firing ? '#fef08a' : '#f59e0b';
      ctx.lineWidth = 1.6;
      for (let k = 0; k < 3; k++) {
        const ang = sa + (k * TAU) / 3;
        const pTip = project(m.spinnerX + Math.cos(ang) * 0.18, m.spinnerY, m.spinnerZ + Math.sin(ang) * 0.18);
        ctx.beginPath();
        ctx.moveTo(spC.x, spC.y);
        ctx.lineTo(pTip.x, pTip.y);
        ctx.stroke();
      }
      ctx.restore();

      // Conical feed hopper
      drawCylinder3D(
        m.x,
        y0 + 0.42,
        y0 + 0.88,
        m.z,
        0.12,
        0.28,
        14,
        (lit) =>
          firing
            ? `rgb(${Math.round(230 * lit + 25)}, ${Math.round(165 * lit + 35)}, ${Math.round(35 * lit + 15)})`
            : `rgb(${Math.round(190 * lit + 30)}, ${Math.round(135 * lit + 25)}, ${Math.round(38 * lit + 15)})`,
        '#fde68a',
        'rgba(120, 53, 15, 0.4)'
      );

      // Hopper top cap & solar/controller lid
      drawCylinder3D(
        m.x,
        y0 + 0.88,
        y0 + 0.96,
        m.z,
        0.3,
        0.24,
        14,
        (lit) => `rgb(${Math.round(25 * lit + 15)}, ${Math.round(45 * lit + 20)}, ${Math.round(68 * lit + 25)})`,
        '#1e3a5f',
        'rgba(251, 191, 36, 0.45)'
      );

      // Status beacon on top
      const topP = project(m.x, y0 + 0.99, m.z);
      ctx.save();
      if (firing) {
        const g = ctx.createRadialGradient(topP.x, topP.y, 1, topP.x, topP.y, Math.max(11, topP.scale * 0.25));
        g.addColorStop(0, 'rgba(253, 224, 71, 0.92)');
        g.addColorStop(1, 'rgba(253, 224, 71, 0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(topP.x, topP.y, Math.max(11, topP.scale * 0.25), 0, TAU);
        ctx.fill();
      }
      ctx.fillStyle = m.isOn ? '#fbbf24' : '#64748b';
      ctx.beginPath();
      ctx.arc(topP.x, topP.y, Math.max(2.8, topP.scale * 0.05), 0, TAU);
      ctx.fill();
      ctx.restore();

      const pCenter = project(m.x, y0 + 0.56, m.z);
      registerHitTarget(m, pCenter.x, pCenter.y, pCenter.scale * 0.58, topP.y);
    }

    // --- Front Cutaway Translucent Glass Walls & Depth Scale ---
    function drawFrontCutawayWall(w, surface) {
      const hl = world.halfL;
      const hw = world.halfW;
      const d = world.depth;

      // Build wavy top waterline polygon matching exact water surface edge!
      const waterEdgeTop = [];
      if (w.name === 'front') {
        for (let i = 0; i <= surface.nx; i++) waterEdgeTop.push(surface.gridP[surface.nz][i]);
      } else if (w.name === 'back') {
        for (let i = 0; i <= surface.nx; i++) waterEdgeTop.push(surface.gridP[0][i]);
      } else if (w.name === 'right') {
        for (let j = 0; j <= surface.nz; j++) waterEdgeTop.push(surface.gridP[j][surface.nx]);
      } else if (w.name === 'left') {
        for (let j = 0; j <= surface.nz; j++) waterEdgeTop.push(surface.gridP[j][0]);
      }

      const b0 = project(w.c0[0], w.c0[1], w.c0[2]);
      const b1 = project(w.c1[0], w.c1[1], w.c1[2]);
      const t1 = project(w.c2[0], w.c2[1], w.c2[2]);
      const t0 = project(w.c3[0], w.c3[1], w.c3[2]);

      // Translucent water volume cutaway side face (from pond floor up to wavy waterline!)
      const online = world.healthOnlineLerp;
      const warn = world.healthWarnLerp;
      const bloom = world.limeBloom;
      const wr = Math.round(lerp(18, lerp(12, 62, warn), online) + bloom * 40);
      const wg = Math.round(lerp(108, lerp(155, 134, warn), online) + bloom * 50);
      const wb = Math.round(lerp(138, lerp(182, 102, warn), online) + bloom * 38);

      const waterGrad = ctx.createLinearGradient(t0.x, t0.y, b0.x, b0.y);
      waterGrad.addColorStop(0, `rgba(${wr + 18}, ${wg + 26}, ${wb + 24}, 0.28)`);
      waterGrad.addColorStop(0.55, `rgba(${wr}, ${wg}, ${wb}, 0.24)`);
      waterGrad.addColorStop(1, `rgba(${Math.max(4, wr - 10)}, ${Math.max(24, wg - 62)}, ${Math.max(40, wb - 65)}, 0.34)`);

      const waterFacePts = [b0, b1];
      for (let k = waterEdgeTop.length - 1; k >= 0; k--) {
        waterFacePts.push(waterEdgeTop[k]);
      }
      fillPoly(waterFacePts, waterGrad, null, 0);

      // Luminous waterline meniscus highlight curve along glass cutaway
      ctx.save();
      ctx.strokeStyle = 'rgba(186, 250, 255, 0.72)';
      ctx.lineWidth = 1.65;
      ctx.beginPath();
      for (let k = 0; k < waterEdgeTop.length; k++) {
        const pt = waterEdgeTop[k];
        if (k === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      }
      ctx.stroke();

      // Subtle acrylic glass top rim frame above waterline
      fillPoly([t0, t1, b1, b0], 'rgba(195, 244, 255, 0.035)', 'rgba(130, 234, 248, 0.32)', 1.15);

      // Subtle diagonal glass specular reflection band
      const g1 = project(lerp(w.c3[0], w.c2[0], 0.14), 0.2, lerp(w.c3[2], w.c2[2], 0.14));
      const g2 = project(lerp(w.c3[0], w.c2[0], 0.25), 0.2, lerp(w.c3[2], w.c2[2], 0.25));
      const g3 = project(lerp(w.c0[0], w.c1[0], 0.16), -d, lerp(w.c0[2], w.c1[2], 0.16));
      const g4 = project(lerp(w.c0[0], w.c1[0], 0.06), -d, lerp(w.c0[2], w.c1[2], 0.06));
      fillPoly([g1, g2, g3, g4], 'rgba(220, 252, 255, 0.065)', null, 0);

      // Subtle dimension caption along lower edge
      if (cam.pitch < 1.25) {
        const midBot = project((w.c0[0] + w.c1[0]) * 0.5, -d - 0.14, (w.c0[2] + w.c1[2]) * 0.5);
        const dimLabel =
          w.name === 'front' || w.name === 'back'
            ? `${world.realL.toFixed(1)} m`
            : `${world.realW.toFixed(1)} m`;
        ctx.font = '600 10.5px "JetBrains Mono", monospace';
        ctx.fillStyle = 'rgba(158, 206, 224, 0.72)';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(dimLabel, midBot.x, midBot.y);
      }
      ctx.restore();
    }

    // --- Depth Ruler Ticks on Closest Front Corner ---
    function drawDepthRuler() {
      if (cam.pitch > 1.2) return;
      const hl = world.halfL;
      const hw = world.halfW;
      const d = world.depth;
      const corners = [
        [hl, hw],
        [-hl, hw],
        [hl, -hw],
        [-hl, -hw],
      ];
      let bestCorner = corners[0];
      let minDist = Infinity;
      for (let i = 0; i < corners.length; i++) {
        const p = project(corners[i][0], -d * 0.5, corners[i][1]);
        if (p.dist < minDist) {
          minDist = p.dist;
          bestCorner = corners[i];
        }
      }

      const [cx, cz] = bestCorner;
      const sx = cx > 0 ? 1 : -1;
      const sz = cz > 0 ? 1 : -1;
      const ticks = [0, 0.5, 1.0];

      ctx.save();
      ctx.font = '500 10px "JetBrains Mono", monospace';
      ctx.fillStyle = 'rgba(166, 226, 240, 0.78)';
      ctx.strokeStyle = 'rgba(166, 226, 240, 0.55)';
      ctx.lineWidth = 1;
      ctx.textBaseline = 'middle';

      for (let i = 0; i < ticks.length; i++) {
        const frac = ticks[i];
        const y = -d * frac;
        const pA = project(cx, y, cz);
        const pB = project(cx + sx * 0.14, y, cz + sz * 0.14);
        ctx.beginPath();
        ctx.moveTo(pA.x, pA.y);
        ctx.lineTo(pB.x, pB.y);
        ctx.stroke();

        const label = frac === 0 ? '0.0m' : `-${(world.realDepth * frac).toFixed(1)}m`;
        ctx.textAlign = pB.x >= pA.x ? 'left' : 'right';
        ctx.fillText(label, pB.x + (pB.x >= pA.x ? 4 : -4), pB.y);
      }
      ctx.restore();
    }

    // --- Airborne Particles (Sprays, Falling Lime, Arcing Golden Feed Pellets) ---
    function drawAirborneParticles() {
      // Airborne lime cloud particles
      for (let i = 0; i < limeParticles.length; i++) {
        const lp = limeParticles[i];
        if (lp.inWater) continue;
        const p = project(lp.x, lp.y, lp.z);
        const r = Math.max(2, p.scale * lp.r * 1.15);
        const grad = ctx.createRadialGradient(p.x, p.y, 0.5, p.x, p.y, r * 2.1);
        grad.addColorStop(0, 'rgba(255, 255, 255, 0.95)');
        grad.addColorStop(0.5, 'rgba(165, 252, 246, 0.65)');
        grad.addColorStop(1, 'rgba(165, 252, 246, 0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r * 2.1, 0, TAU);
        ctx.fill();
      }

      // Airborne sprays (aerator & pump splash droplets)
      for (let i = 0; i < sprays.length; i++) {
        const s = sprays[i];
        const p = project(s.x, s.y, s.z);
        const fade = clamp(1 - s.age / s.life, 0, 1);
        const r = Math.max(1.4, p.scale * s.r);
        ctx.save();
        ctx.globalAlpha = fade;
        ctx.fillStyle = s.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, TAU);
        ctx.fill();
        ctx.restore();
      }

      // Arcing golden feed pellets with subtle motion trail
      for (let i = 0; i < feedParticles.length; i++) {
        const f = feedParticles[i];
        if (f.inWater || f.eaten) continue;
        const p = project(f.x, f.y, f.z);
        const pPrev = project(f.x - f.vx * 0.04, f.y - f.vy * 0.04, f.z - f.vz * 0.04);
        const r = Math.max(2.1, p.scale * f.r);
        ctx.save();
        ctx.strokeStyle = 'rgba(253, 224, 71, 0.55)';
        ctx.lineWidth = Math.max(1.2, r * 0.7);
        ctx.beginPath();
        ctx.moveTo(pPrev.x, pPrev.y);
        ctx.lineTo(p.x, p.y);
        ctx.stroke();

        ctx.fillStyle = '#fbbf24';
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, TAU);
        ctx.fill();
        ctx.fillStyle = '#fef9c3';
        ctx.beginPath();
        ctx.arc(p.x - r * 0.25, p.y - r * 0.25, r * 0.4, 0, TAU);
        ctx.fill();
        ctx.restore();
      }
    }

    // --- Compact Device Pins & Crisp Floating Glass Hover Tooltip ---
    function getDeviceMetricSummary(m) {
      if (m.type === 'ENV_SENSOR') {
        if (world.telemetry.hasData && m.connected && m.isOn) {
          return `pH ${world.telemetry.ph.toFixed(2)} · O₂ ${world.telemetry.oxygen.toFixed(1)} mg/L · ${world.telemetry.salinity.toFixed(1)} ppt`;
        }
        return m.connected ? (m.isOn ? 'Đang đọc cảm biến...' : 'Cảm biến đang tắt') : 'Chưa kết nối cảm biến';
      }
      if (m.type === 'WATER_PUMP') {
        return `Lưu lượng: ${Number(m.flowRate || 0).toFixed(1)} m³/h · ${Number(m.duration || 0).toFixed(1)} h`;
      }
      if (m.type === 'AERATOR') {
        return `Tốc độ: ${m.rpm || 0} rpm · ${m.scheduleCount || 0} lịch chạy`;
      }
      if (m.type === 'PH_BALANCER') {
        const wca = m.limeKg !== null && m.limeKg !== undefined ? `${Number(m.limeKg).toFixed(1)} kg` : '--';
        const opMap = {
          DISCONNECTED: 'Chưa kết nối',
          OFF: 'Đang tắt',
          NO_SENSOR: 'Chờ cảm biến',
          WAITING_SYNC: 'Chờ đồng bộ',
          MONITORING: 'Đang giám sát',
          DOSING: 'Đang phun vôi',
          DOSED: `Đã phun ${Number(m.lastDosedKg || 0).toFixed(1)} kg`,
          SYNC_ERROR: 'Lỗi đồng bộ',
          DEVICE_OUTDATED: 'Cần cập nhật server',
        };
        return `Vôi Wca: ${wca} · ${opMap[m.opState] || 'Sẵn sàng'}`;
      }
      if (m.type === 'AUTO_FEEDER') {
        return `${m.scheduleCount || 0} lịch ăn · ${m.manualCount || 0} lần thủ công`;
      }
      return '';
    }

    function drawDevicePinsAndTooltip() {
      let hoveredHit = null;
      ctx.save();
      for (let i = 0; i < world.hitTargets.length; i++) {
        const h = world.hitTargets[i];
        const m = h.model;
        if (pointer.hoveredDeviceId === m.id) {
          hoveredHit = h;
          continue;
        }
        // Subtle compact floating pill tag above each 3D device
        const label = m.id;
        ctx.font = '600 10px "JetBrains Mono", monospace';
        const tw = ctx.measureText(label).width;
        const pw = tw + 18;
        const ph = 18;
        const px = clamp(h.sx - pw * 0.5, 8, viewW - pw - 8);
        const py = clamp(h.topY - ph - 8, 8, viewH - ph - 8);

        roundRectPath(ctx, px, py, pw, ph, 9);
        ctx.fillStyle = 'rgba(10, 24, 40, 0.72)';
        ctx.fill();
        ctx.strokeStyle = m.isOn && m.connected ? 'rgba(45, 212, 191, 0.48)' : 'rgba(148, 163, 184, 0.3)';
        ctx.lineWidth = 1;
        ctx.stroke();

        // Status LED dot
        ctx.fillStyle = !m.connected
          ? '#94a3b8'
          : m.isOn
            ? m.type === 'ENV_SENSOR' && world.waterHealth === 'warning'
              ? '#fbbf24'
              : '#10e8a8'
            : '#64748b';
        ctx.beginPath();
        ctx.arc(px + 8, py + ph * 0.5, 3, 0, TAU);
        ctx.fill();

        ctx.fillStyle = '#e2edf7';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, px + 14, py + ph * 0.5 + 0.5);
      }

      // Rich floating glass tooltip for hovered 3D device
      if (hoveredHit) {
        const m = hoveredHit.model;
        const title = m.name || m.id;
        const subtitle = `${DEVICE_TYPE_LABELS[m.type] || m.type} · ${m.id}`;
        const statusText = `${m.connected ? 'ĐÃ KẾT NỐI' : 'CHƯA KẾT NỐI'} · ${m.isOn ? 'BẬT' : 'TẮT'}`;
        const metricText = getDeviceMetricSummary(m);

        ctx.font = '700 12.5px "Plus Jakarta Sans", "Inter", sans-serif';
        const w1 = ctx.measureText(title).width;
        ctx.font = '500 10.5px "JetBrains Mono", monospace';
        const w2 = ctx.measureText(subtitle).width;
        ctx.font = '600 11px "Inter", sans-serif';
        const w3 = ctx.measureText(metricText).width;
        const w4 = ctx.measureText(statusText).width + 20;

        const padX = 13;
        const padY = 10;
        const cardW = clamp(Math.max(w1, w2, w3, w4) + padX * 2, 188, Math.min(310, viewW - 24));
        const cardH = 88;

        let tx = hoveredHit.sx - cardW * 0.5;
        let ty = hoveredHit.topY - cardH - 16;
        if (ty < 12) ty = hoveredHit.sy + hoveredHit.radius + 14;
        tx = clamp(tx, 12, viewW - cardW - 12);
        ty = clamp(ty, 12, viewH - cardH - 12);

        // Soft ambient drop shadow
        ctx.shadowColor = 'rgba(2, 10, 22, 0.55)';
        ctx.shadowBlur = 18;
        ctx.shadowOffsetY = 6;
        roundRectPath(ctx, tx, ty, cardW, cardH, 12);
        const cardGrad = ctx.createLinearGradient(tx, ty, tx, ty + cardH);
        cardGrad.addColorStop(0, 'rgba(15, 34, 54, 0.94)');
        cardGrad.addColorStop(1, 'rgba(9, 22, 36, 0.94)');
        ctx.fillStyle = cardGrad;
        ctx.fill();
        ctx.shadowColor = 'transparent';
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;

        // Luminous top specular rim border
        ctx.strokeStyle = m.isOn && m.connected ? 'rgba(45, 212, 191, 0.72)' : 'rgba(148, 178, 206, 0.45)';
        ctx.lineWidth = 1.25;
        ctx.stroke();

        // Title
        ctx.fillStyle = '#f4f8fc';
        ctx.font = '700 12.5px "Plus Jakarta Sans", "Inter", sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillText(title, tx + padX, ty + padY, cardW - padX * 2);

        // Subtitle (type + ID)
        ctx.fillStyle = '#94adc4';
        ctx.font = '500 10.5px "JetBrains Mono", monospace';
        ctx.fillText(subtitle, tx + padX, ty + padY + 17, cardW - padX * 2);

        // Status dot & text
        const pillY = ty + padY + 35;
        const dotCol = !m.connected ? '#94a3b8' : m.isOn ? '#10e8a8' : '#f59e0b';
        ctx.fillStyle = dotCol;
        ctx.beginPath();
        ctx.arc(tx + padX + 4, pillY + 6, 3.5, 0, TAU);
        ctx.fill();
        ctx.fillStyle = m.isOn && m.connected ? '#6ee7b7' : '#cbd5e1';
        ctx.font = '600 10.5px "JetBrains Mono", monospace';
        ctx.fillText(statusText, tx + padX + 13, pillY + 1, cardW - padX * 2 - 14);

        // Key live metric
        ctx.fillStyle = '#e0f2fe';
        ctx.font = '500 11px "Inter", sans-serif';
        ctx.fillText(metricText, tx + padX, ty + padY + 53, cardW - padX * 2);

        // Click affordance hint
        ctx.fillStyle = 'rgba(45, 212, 191, 0.86)';
        ctx.font = '500 9.5px "Inter", sans-serif';
        ctx.fillText('Nhấn để chọn thiết bị →', tx + padX, ty + cardH - 14, cardW - padX * 2);
      }

      // Empty pond helper message (only when no pond loaded)
      if (!world.pond) {
        ctx.font = '600 13px "Plus Jakarta Sans", "Inter", sans-serif';
        ctx.fillStyle = 'rgba(203, 224, 240, 0.78)';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('Chọn hoặc tạo ao nuôi để xem mô phỏng 3D trực tiếp', viewW * 0.5, viewH * 0.86);
      }
      ctx.restore();
    }

    // --- Main Frame Render Pipeline ---
    function renderFrame() {
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      updateCameraMatrix();
      drawBackground();

      const walls = getTankWallSpecs();
      const backWalls = walls.filter((w) => !w.isFront).sort((a, b) => b.dist - a.dist);
      const frontWalls = walls.filter((w) => w.isFront).sort((a, b) => b.dist - a.dist);

      // 1. Back inner liner walls & coping deck
      for (let i = 0; i < backWalls.length; i++) {
        drawBackWall(backWalls[i]);
      }

      // 2. Pond bed & dancing caustics
      drawPondFloorAndCaustics();

      // 3. Underwater volume contents (depth-sorted)
      collectAndDrawUnderwater();

      // 4. Animated 3D water surface mesh & surface ripples
      const surface = drawWaterSurface();

      // 5. Wall-aware depth-sorted foreground:
      //    5a) Back-rim & floating interior devices (behind front cutaway glass)
      //    5b) Front translucent cutaway glass walls
      //    5c) Front-rim cantilevered devices (always crisply in front of glass)
      world.hitTargets.length = 0;
      const frontWallNames = new Set(frontWalls.map((fw) => fw.name));
      const innerAndBackDevices = [];
      const outerFrontDevices = [];

      function renderDeviceModel(m) {
        if (m.type === 'ENV_SENSOR') drawEnvSensor3D(m);
        else if (m.type === 'AERATOR') drawAerator3D(m);
        else if (m.type === 'WATER_PUMP') drawWaterPump3D(m);
        else if (m.type === 'PH_BALANCER') drawPhBalancer3D(m);
        else if (m.type === 'AUTO_FEEDER') drawAutoFeeder3D(m);
      }

      for (let i = 0; i < world.deviceModels.length; i++) {
        const m = world.deviceModels[i];
        const p = project(m.x, m.y + 0.2, m.z);
        const item = { dist: p.dist, m };
        if (m.wallName && frontWallNames.has(m.wallName)) {
          outerFrontDevices.push(item);
        } else {
          innerAndBackDevices.push(item);
        }
      }

      innerAndBackDevices.sort((a, b) => b.dist - a.dist);
      for (let i = 0; i < innerAndBackDevices.length; i++) {
        renderDeviceModel(innerAndBackDevices[i].m);
      }

      for (let i = 0; i < frontWalls.length; i++) {
        drawFrontCutawayWall(frontWalls[i], surface);
      }

      outerFrontDevices.sort((a, b) => b.dist - a.dist);
      for (let i = 0; i < outerFrontDevices.length; i++) {
        renderDeviceModel(outerFrontDevices[i].m);
      }

      // 6. Front corner depth scale ruler
      drawDepthRuler();

      // 7. Airborne sprays, mineral lime clouds & arcing golden feed pellets
      drawAirborneParticles();

      // 8. Compact device tags & floating glass hover tooltip
      drawDevicePinsAndTooltip();

      ctx.restore();
    }

    // --- Hit-Testing & Pointer Interaction ---
    function hitTest(clientX, clientY) {
      const rect = canvas.getBoundingClientRect();
      const x = clientX - rect.left;
      const y = clientY - rect.top;
      let best = null;
      let bestScore = Infinity;
      for (let i = 0; i < world.hitTargets.length; i++) {
        const h = world.hitTargets[i];
        const dx = x - h.sx;
        const dy = y - h.sy;
        const dist2D = Math.hypot(dx, dy);
        if (dist2D <= h.radius) {
          // Prefer closer camera depth when hit circles overlap
          const score = h.dist * 0.4 + dist2D * 0.04;
          if (score < bestScore) {
            bestScore = score;
            best = h;
          }
        }
      }
      return best;
    }

    function updateCursor() {
      if (pointer.active) {
        canvas.style.cursor = 'grabbing';
      } else if (pointer.hoveredDeviceId) {
        canvas.style.cursor = 'pointer';
      } else {
        canvas.style.cursor = 'grab';
      }
    }

    function notifyCameraChange(presetName) {
      activePreset = presetName;
      if (onCameraChange) {
        try {
          onCameraChange({
            preset: activePreset,
            yaw: cam.targetYaw,
            pitch: cam.targetPitch,
            zoom: cam.targetZoom,
          });
        } catch (_) {
          // ignore consumer callback errors
        }
      }
    }

    function onPointerDown(e) {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      pointer.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (pointer.touches.size === 2) {
        const pts = Array.from(pointer.touches.values());
        pointer.lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        pointer.active = false;
        return;
      }

      pointer.active = true;
      pointer.pointerId = e.pointerId;
      pointer.startX = e.clientX;
      pointer.startY = e.clientY;
      pointer.lastX = e.clientX;
      pointer.lastY = e.clientY;
      pointer.dragDist = 0;
      cam.velYaw = 0;
      cam.velPitch = 0;
      if (typeof canvas.setPointerCapture === 'function') {
        try {
          canvas.setPointerCapture(e.pointerId);
        } catch (_) {}
      }
      updateCursor();
    }

    function onPointerMove(e) {
      pointer.inside = true;
      if (pointer.touches.has(e.pointerId)) {
        pointer.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }

      // Two-finger pinch zoom on touch screens
      if (pointer.touches.size === 2) {
        const pts = Array.from(pointer.touches.values());
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        if (pointer.lastPinchDist > 0) {
          const factor = dist / pointer.lastPinchDist;
          cam.targetZoom = clamp(cam.targetZoom * factor, 0.65, 1.8);
        }
        pointer.lastPinchDist = dist;
        return;
      }

      if (pointer.active && e.pointerId === pointer.pointerId) {
        const dx = e.clientX - pointer.lastX;
        const dy = e.clientY - pointer.lastY;
        pointer.lastX = e.clientX;
        pointer.lastY = e.clientY;
        pointer.dragDist += Math.hypot(dx, dy);

        if (pointer.dragDist > 3) {
          const sens = 0.0072;
          cam.targetYaw = wrapAngle(cam.targetYaw + dx * sens);
          cam.targetPitch = clamp(cam.targetPitch + dy * sens, 0.1, 1.44);
          cam.velYaw = dx * sens * 26;
          cam.velPitch = dy * sens * 26;
          if (activePreset !== 'custom') {
            notifyCameraChange('custom');
          }
        }
      } else {
        const hit = hitTest(e.clientX, e.clientY);
        pointer.hoveredDeviceId = hit ? hit.model.id : null;
      }
      updateCursor();
    }

    function onPointerUp(e) {
      pointer.touches.delete(e.pointerId);
      if (pointer.touches.size < 2) {
        pointer.lastPinchDist = 0;
      }

      if (pointer.active && e.pointerId === pointer.pointerId) {
        const wasClick = pointer.dragDist < 6;
        pointer.active = false;
        pointer.pointerId = null;
        if (typeof canvas.releasePointerCapture === 'function') {
          try {
            canvas.releasePointerCapture(e.pointerId);
          } catch (_) {}
        }
        if (wasClick) {
          const hit = hitTest(e.clientX, e.clientY);
          if (hit && hit.model) {
            pointer.selectedPulseId = hit.model.id;
            pointer.selectedPulseTime = 0.95;
            if (onSelectDevice) {
              try {
                onSelectDevice(hit.model.device);
              } catch (_) {
                // ignore consumer callback errors
              }
            }
          }
        }
        updateCursor();
      }
    }

    function onPointerLeave() {
      pointer.inside = false;
      if (!pointer.active) {
        pointer.hoveredDeviceId = null;
        updateCursor();
      }
    }

    function onWheel(e) {
      e.preventDefault();
      const delta = clamp(-e.deltaY * 0.0011, -0.22, 0.22);
      cam.targetZoom = clamp(cam.targetZoom + delta, 0.65, 1.8);
    }

    function onDblClick() {
      setCameraPreset('iso');
    }

    // --- Camera Controls API ---
    function setCameraPreset(preset) {
      const key = CAMERA_PRESETS[preset] ? preset : 'iso';
      const p = CAMERA_PRESETS[key];
      cam.velYaw = 0;
      cam.velPitch = 0;
      cam.targetYaw = p.yaw;
      cam.targetPitch = p.pitch;
      cam.targetZoom = p.zoom;
      notifyCameraChange(key);
    }

    function resetCamera() {
      setCameraPreset('iso');
    }

    function zoomBy(delta) {
      cam.targetZoom = clamp(cam.targetZoom + (Number(delta) || 0), 0.65, 1.8);
    }

    // --- Lifecycle, HiDPI ResizeObserver & Auto-Pause RAF ---
    function shouldRun() {
      if (destroyed || manualPaused || hiddenByLayout) return false;
      if (typeof document !== 'undefined' && document.hidden) return false;
      return true;
    }

    function scheduleNextFrame() {
      if (!shouldRun() || rafId) return;
      lastFrameMs = performance.now();
      rafId = requestAnimationFrame(tick);
    }

    function stopLoop() {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    }

    function tick(nowMs) {
      rafId = 0;
      if (!shouldRun()) return;
      const rawDt = (nowMs - lastFrameMs) * 0.001;
      lastFrameMs = nowMs;
      const dt = clamp(rawDt > 0 ? rawDt : 0.016, 0.001, 0.05);

      stepSimulation(dt);
      renderFrame();

      if (shouldRun()) {
        rafId = requestAnimationFrame(tick);
      }
    }

    function resize() {
      if (destroyed) return;
      const rect = canvas.getBoundingClientRect();
      const w = Math.floor(rect.width);
      const h = Math.floor(rect.height);
      if (w < 4 || h < 4) {
        hiddenByLayout = true;
        stopLoop();
        return;
      }
      hiddenByLayout = false;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      const pixelW = Math.round(w * dpr);
      const pixelH = Math.round(h * dpr);
      viewW = w;
      viewH = h;
      if (canvas.width !== pixelW || canvas.height !== pixelH) {
        canvas.width = pixelW;
        canvas.height = pixelH;
      }
      renderFrame();
      scheduleNextFrame();
    }

    function setPaused(paused) {
      manualPaused = Boolean(paused);
      if (manualPaused) {
        stopLoop();
      } else {
        resize();
        scheduleNextFrame();
      }
    }

    function onVisibilityChange() {
      if (document.hidden) {
        stopLoop();
      } else if (shouldRun()) {
        scheduleNextFrame();
      }
    }

    // Bind events
    canvas.style.cursor = 'grab';
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);
    canvas.addEventListener('pointerleave', onPointerLeave);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('dblclick', onDblClick);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    let resizeObserver = null;
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(() => resize());
      resizeObserver.observe(canvas);
      if (canvas.parentElement) {
        resizeObserver.observe(canvas.parentElement);
      }
    } else if (typeof window !== 'undefined') {
      window.addEventListener('resize', resize);
    }

    // Initial size & start loop
    resize();

    function destroy() {
      destroyed = true;
      stopLoop();
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('dblclick', onDblClick);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      } else if (typeof window !== 'undefined') {
        window.removeEventListener('resize', resize);
      }
      world.hitTargets.length = 0;
      world.deviceModels.length = 0;
    }

    return {
      updateState,
      triggerFeed: triggerFeedEffect,
      triggerLime: triggerLimeEffect,
      setCameraPreset,
      resetCamera,
      zoomBy,
      setPaused,
      resize,
      destroy,
    };
  }

  window.AquaCarePond3D = {
    create: createPond3D,
    CAMERA_PRESETS: Object.freeze({ ...CAMERA_PRESETS }),
  };
})();
