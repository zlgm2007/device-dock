// DeviceWall: Skydive 风格多设备平铺画面墙。
// 每台设备拥有独立、常驻的 DOM 面板与画面流：切换聚焦或筛选只改样式/显隐，不重建 <img>，
// 在线设备的实时流因此不会被切断重连；多台设备可同屏平铺观看并各自占用/控制。

import { bindWallGestures } from './wall-gesture.js';
import { ScrcpyPlayer, isWebCodecsSupported } from './scrcpy-player.js';
import { WorkerScrcpyPlayer, isWorkerPlayerSupported } from './scrcpy-worker-player.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const OFFLINE_FORCE_RECONNECT_MS = 30000; // 离线超过 30s（服务端会话可能已超时关闭）恢复时强制重连
const WALL_PREVIEW_INTERVAL_MS = 12000; // 左侧机池低频预览：每台设备约 12 秒刷新一帧轻量 JPEG

export class DeviceWall {
  constructor({
    wallEl,
    emptyEl,
    state,
    actions,
    toast,
    deviceIds = null,
    ignoreFilter = false,
    preview = false,
    previewIntervalMs = WALL_PREVIEW_INTERVAL_MS,
  }) {
    this.wallEl = wallEl;
    this.emptyEl = emptyEl;
    this.state = state;
    this.actions = actions;
    this.toast = toast;
    // deviceIds: 可选 (() => string[] | Set | null) 限定只渲染指定设备（单机控制窗口复用同一套流/手势逻辑）
    this.deviceIds = deviceIds;
    this.ignoreFilter = ignoreFilter;
    // preview: 左侧机池只做低频截图预览（不建常驻 scrcpy/WS 会话），把设备端编码/USB/解码资源留给右侧单机实时控制
    this.preview = Boolean(preview);
    this.previewInterval = Math.max(1500, Number(previewIntervalMs) || WALL_PREVIEW_INTERVAL_MS);
    // 机池预览的全局请求队列：同一时刻最多 4 个 /screen 在途（与服务端截图并发闸门一致），
    // 否则 19 台同时 adb screencap 会把 USB/adb 挤爆，实测全部 8s 超时。
    this.previewQueue = [];
    this.previewInflight = 0;
    this.previewMaxConcurrent = 4;
    this.slots = new Map();
    // 按 pointerId 跟踪每根手指：两台手机可同时操作，互不覆盖
    this.drags = new Map();
    if (this.preview && typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) return;
        for (const slot of this.slots.values()) {
          if (slot.destroyed || !slot.previewStarted) continue;
          if (slot.previewLoading) continue;
          this.loadPreview(slot);
        }
      });
    }
    this.bindEvents();
  }

  visibleDevices() {
    const all = this.state.devices;
    if (!this.deviceIds) return all;
    const raw = typeof this.deviceIds === 'function' ? this.deviceIds() : this.deviceIds;
    if (raw == null) return all;
    const set = raw instanceof Set ? raw : new Set(raw);
    return all.filter((d) => set.has(d.id));
  }

  deviceOf(id) {
    return this.state.devices.find((d) => d.id === id) || null;
  }

  mine(dev) {
    return Boolean(dev.lease && dev.lease.holder === this.state.holder && this.state.leases.get(dev.id));
  }

  matchesFilter(dev) {
    if (this.ignoreFilter) return true;
    const f = this.state.filter || 'all';
    if (f === 'online') return dev.online;
    if (f === 'mine') return this.mine(dev);
    return true;
  }

  pulseLease(id) {
    const slot = this.slots.get(id);
    if (!slot) return;
    const btn = slot.els.leaseBtn;
    btn.classList.remove('pulse-hint');
    void btn.offsetWidth;
    btn.classList.add('pulse-hint');
  }

  bindEvents() {
    const wall = this.wallEl;

    wall.addEventListener('click', (e) => {
      const leaseBtn = e.target.closest('.panel-lease');
      if (leaseBtn) {
        const panel = leaseBtn.closest('.device-panel');
        if (panel) {
          this.actions.onSelect(panel.dataset.id);
          this.actions.onLease(panel.dataset.id);
        }
        return;
      }
      if (e.target.closest('.screen-box')) return; // 画面点击由 pointerup 处理（手势 + 聚焦）
      const panel = e.target.closest('.device-panel');
      if (panel) this.actions.onSelect(panel.dataset.id);
    });

    bindWallGestures(this, wall);
  }

  ripple(box, x, y) {
    const layer = box.querySelector('.ripple-layer');
    if (!layer) return;
    const r = document.createElement('span');
    r.className = 'ripple';
    r.style.left = `${x}px`;
    r.style.top = `${y}px`;
    layer.appendChild(r);
    setTimeout(() => r.remove(), 520);
  }

  // ---------- DOM 同步（diff，不重建已有面板） ----------
  sync() {
    const devices = this.visibleDevices();
    const ids = new Set(devices.map((d) => d.id));
    for (const id of [...this.slots.keys()]) {
      if (!ids.has(id)) this.destroySlot(id);
    }
    let visibleCount = 0;
    for (const dev of devices) {
      let slot = this.slots.get(dev.id);
      if (!slot) slot = this.createSlot(dev);
      const visible = this.matchesFilter(dev);
      slot.panel.hidden = !visible;
      if (visible) visibleCount += 1;
      this.updateSlot(slot, dev);
    }
    if (this.emptyEl) {
      const gatePending = Boolean(this.state.scan && this.state.scan.gate && !this.state.scan.started && !this.state.healthError);
      this.emptyEl.hidden = visibleCount > 0 || gatePending;
      const titleEl = document.getElementById('wall-empty-title');
      const subEl = document.getElementById('wall-empty-sub');
      if (titleEl && subEl) {
        if (devices.length > 0 && visibleCount === 0) {
          titleEl.textContent = '当前筛选条件下暂无设备';
          subEl.textContent = '可切换顶部「全部」查看所有设备';
        } else {
          titleEl.textContent = '暂无在线设备';
          subEl.innerHTML = '用 USB 连接 Android 手机并开启「USB 调试」<br />或使用演示模式（<code>npm run demo</code>）';
        }
      }
    }
  }

  createSlot(dev) {
    const panel = document.createElement('section');
    panel.className = 'device-panel';
    panel.dataset.id = dev.id;
    panel.innerHTML = `
      <header class="panel-head">
        <span class="dot"></span>
        <span class="panel-name"></span>
        <span class="panel-demo" hidden>DEMO</span>
        <span class="panel-spacer"></span>
        <span class="panel-stat panel-fps">-- FPS</span>
        <span class="panel-stat panel-batt"></span>
      </header>
      <div class="phone-frame">
        <div class="phone-island" aria-hidden="true"></div>
        <div class="screen-box">
          <canvas class="stream-canvas" hidden></canvas>
          <img class="stream-img" alt="设备画面" draggable="false" />
          <div class="screen-placeholder">
            <div class="placeholder-icon">▢</div>
            <div class="placeholder-text">等待画面…</div>
          </div>
          <div class="ripple-layer"></div>
          <span class="panel-focus-badge">当前聚焦</span>
        </div>
      </div>
      <footer class="panel-foot">
        <span class="panel-tag tag"></span>
        <span class="panel-mode">--</span>
        <button type="button" class="panel-lease btn btn-primary">申请占用</button>
      </footer>`;
    this.wallEl.appendChild(panel);
    const slot = {
      id: dev.id,
      panel,
      els: {
        dot: panel.querySelector('.dot'),
        name: panel.querySelector('.panel-name'),
        demo: panel.querySelector('.panel-demo'),
        tag: panel.querySelector('.panel-tag'),
        fps: panel.querySelector('.panel-fps'),
        batt: panel.querySelector('.panel-batt'),
        frame: panel.querySelector('.phone-frame'),
        box: panel.querySelector('.screen-box'),
        canvas: panel.querySelector('.stream-canvas'),
        img: panel.querySelector('.stream-img'),
        placeholder: panel.querySelector('.screen-placeholder'),
        placeholderText: panel.querySelector('.placeholder-text'),
        mode: panel.querySelector('.panel-mode'),
        leaseBtn: panel.querySelector('.panel-lease'),
      },
      token: 0,
      timer: null,
      watch: null,
      pollActive: false,
      connecting: false,
      streaming: false,
      failures: 0,
      preferPoll: false,
      preferMjpeg: false,
      // 降级为 MJPEG / 截图轮询不是永久的：冷却到期自动重试 scrcpy 低延迟通道
      mjpegUntil: 0,
      mjpegHits: 0,
      pollRetryAt: 0,
      previewStarted: false,
      previewLoading: false,
      previewQueued: false,
      previewCancel: null,
      previewTimer: null,
      previewToken: 0,
      scrcpyPlayer: null,
      needReconnect: false,
      offlineSince: 0,
      online: null,
      label: dev.id,
      destroyed: false,
    };
    this.slots.set(dev.id, slot);
    return slot;
  }

  updateSlot(slot, dev) {
    const { els } = slot;
    const selected = dev.id === this.state.selectedId;
    const mine = this.mine(dev);
    const ownedByOther = Boolean(dev.lease && !mine);
    slot.label = dev.label;

    slot.panel.classList.toggle('selected', selected);
    slot.panel.classList.toggle('leased-mine', mine);
    slot.panel.classList.toggle('offline', !dev.online);
    els.dot.className = `dot ${dev.online ? 'dot-online' : dev.state === 'unauthorized' ? 'dot-warn' : 'dot-offline'}`;
    els.name.textContent = dev.label;
    els.name.title = `${dev.label} (${dev.serial})`;
    els.demo.hidden = dev.provider !== 'demo';
    els.tag.className = `panel-tag ${mine ? 'tag-mine' : dev.lease ? 'tag-leased' : 'tag-free'}`;
    els.tag.textContent = dev.lease ? (mine ? '我占用' : '占用中') : '空闲';
    const metrics = dev.metrics || {};
    const scrcpyIdle =
      dev.online && metrics.streamActive && metrics.streamChannel === 'scrcpy' && (metrics.streamFps ?? 0) === 0;
    els.fps.textContent = !dev.online ? '0 FPS' : scrcpyIdle ? '静止' : `${metrics.streamFps ?? 0} FPS`;
    els.fps.title = scrcpyIdle
      ? 'scrcpy 仅在画面变化时推送 H.264 帧：静止画面显示「静止」属正常，触摸/滑动/播放动画时会自动升帧'
      : '当前实际推流帧率';
    const p = dev.props || {};
    const b = p.battery && p.battery.level != null ? p.battery : null;
    els.batt.textContent = dev.online && b ? `${b.charging ? '⚡' : ''}${b.level}%` : '';
    if (p.width && p.height) els.frame.style.setProperty('--ar', `${p.width} / ${p.height}`);
    else els.frame.style.removeProperty('--ar');

    els.leaseBtn.disabled = false;
    if (mine) {
      els.leaseBtn.textContent = '释放';
      els.leaseBtn.className = 'panel-lease btn btn-ghost';
    } else if (ownedByOther) {
      els.leaseBtn.textContent = '占用中';
      els.leaseBtn.className = 'panel-lease btn btn-ghost';
      els.leaseBtn.disabled = true;
    } else {
      els.leaseBtn.textContent = '申请占用';
      els.leaseBtn.className = 'panel-lease btn btn-primary';
      els.leaseBtn.disabled = !dev.online;
    }

    const wasOnline = slot.online;
    slot.online = dev.online;
    if (dev.online && wasOnline === false) {
      if (this.preview) {
        slot.offlineSince = 0;
        this.startPreview(slot);
      } else {
        const away = slot.offlineSince ? Date.now() - slot.offlineSince : 0;
        slot.offlineSince = 0;
        if (slot.needReconnect || !slot.streaming || away > OFFLINE_FORCE_RECONNECT_MS) this.forceReconnect(slot);
        // 短时掉线时原实时流连接仍在服务端等待并已自动续流，img 不会再次触发 onload，
        // 这里必须主动撤掉离线遮罩，否则画面已恢复却一直显示「设备离线」黑屏。
        else this.setPlaceholder(slot, null);
      }
    }
    if (!dev.online && wasOnline === true) slot.offlineSince = Date.now();

    if (!dev.online) {
      const text =
        dev.state === 'unauthorized'
          ? '设备未授权：请在手机上确认「允许 USB 调试」'
          : '设备离线 · 等待重新连接…';
      this.setPlaceholder(slot, text);
      els.mode.textContent = dev.state === 'unauthorized' ? '待授权' : '离线';
      slot.streaming = false;
      return;
    }

    if (this.preview) {
      this.updatePreviewSlot(slot, dev);
      return;
    }

    if (!dev.streamSupported && !dev.scrcpySupported) {
      els.mode.textContent = '截图轮询';
      this.startPoll(slot);
      return;
    }
    this.maybeRetryStream(slot, dev);
    if (slot.preferPoll) {
      els.mode.textContent = '截图轮询';
      this.startPoll(slot);
      return;
    }

    const useScrcpy = Boolean(dev.scrcpySupported && isWebCodecsSupported() && !slot.preferMjpeg);
    // 模式标签只表示当前通道（scrcpy WS / 实时 MJPEG / 截图轮询）；实际帧率由旁边的 FPS 指标显示
    const label = useScrcpy ? 'scrcpy WS' : '实时 MJPEG';
    els.mode.textContent = slot.connecting ? '连接中…' : label;
    if (!slot.streaming && !slot.connecting && !slot.timer) this.ensureStream(slot);
  }

  // ---------- 实时流（优先 scrcpy WebCodecs，次选 MJPEG multipart） ----------
  ensureStream(slot) {
    const dev = this.deviceOf(slot.id);
    if (!dev || !dev.online || slot.destroyed) return;
    if (slot.streaming || slot.connecting || slot.timer) return;
    if (slot.preferPoll || (!dev.streamSupported && !dev.scrcpySupported)) {
      this.startPoll(slot);
      return;
    }
    if (dev.scrcpySupported && isWebCodecsSupported() && !slot.preferMjpeg) {
      this.ensureScrcpyStream(slot);
      return;
    }
    if (!dev.streamSupported) {
      this.startPoll(slot);
      return;
    }
    slot.els.canvas.hidden = true;
    slot.els.img.hidden = false;
    clearInterval(slot.watch);
    const token = ++slot.token;
    const img = slot.els.img;
    slot.connecting = true;
    slot.needReconnect = false;
    this.setPlaceholder(slot, '正在连接实时画面…');

    img.onload = () => {
      if (token !== slot.token || slot.destroyed) return;
      slot.connecting = false;
      slot.streaming = true;
      slot.failures = 0;
      slot.needReconnect = false;
      this.setPlaceholder(slot, null);
      clearInterval(slot.watch);
      slot.watch = null;
    };
    img.onerror = () => {
      if (token !== slot.token || slot.destroyed) return;
      slot.connecting = false;
      slot.streaming = false;
      slot.needReconnect = true;
      this.scheduleReconnect(slot);
    };
    img.src = `/api/devices/${encodeURIComponent(slot.id)}/stream?t=${Date.now()}`;

    let ticks = 0;
    slot.watch = setInterval(() => {
      if (token !== slot.token || slot.destroyed) {
        clearInterval(slot.watch);
        slot.watch = null;
        return;
      }
      ticks += 1;
      if (img.naturalWidth > 0) {
        slot.connecting = false;
        slot.streaming = true;
        slot.failures = 0;
        this.setPlaceholder(slot, null);
        clearInterval(slot.watch);
        slot.watch = null;
      } else if (ticks >= 14) {
        clearInterval(slot.watch);
        slot.watch = null;
        if (!slot.streaming) {
          this.setPlaceholder(slot, '等待设备产生画面…请确认手机屏幕已点亮并解锁');
        }
      }
    }, 250);
  }

  // ---------- 机池低频预览（左侧画面墙）：定时拉一帧截图，不建常驻 scrcpy/WS 会话 ----------
  updatePreviewSlot(slot, dev) {
    const { els } = slot;
    const m = dev.metrics || {};
    const live = Boolean(m.streamActive && m.streamChannel === 'scrcpy');
    const tip = `机池低频预览（约每 ${Math.round(this.previewInterval / 1000)} 秒刷新一帧）；申请占用后在右侧「单机控制」实时操作`;
    els.fps.textContent = live ? '控制中' : '预览';
    els.fps.title = live ? '该设备正在右侧以 scrcpy WebSocket 实时传输，机池暂停截图预览以让出设备/USB 资源' : tip;
    els.mode.textContent = live ? '实时控制中' : '低频预览';
    els.mode.title = els.fps.title;
    if (!slot.previewStarted) this.startPreview(slot);
  }

  startPreview(slot) {
    if (slot.destroyed) return;
    if (slot.scrcpyPlayer) {
      slot.scrcpyPlayer.destroy();
      slot.scrcpyPlayer = null;
    }
    slot.previewStarted = true;
    slot.previewToken = (slot.previewToken || 0) + 1;
    if (slot.previewCancel) slot.previewCancel();
    if (slot.previewQueued) {
      slot.previewQueued = false;
      const idx = this.previewQueue.indexOf(slot);
      if (idx >= 0) this.previewQueue.splice(idx, 1);
    }
    slot.previewLoading = false;
    slot.streaming = false;
    slot.connecting = false;
    slot.els.canvas.hidden = true;
    slot.els.img.hidden = false;
    const img = slot.els.img;
    img.onload = null;
    img.onerror = null;
    if (slot.previewTimer) {
      clearTimeout(slot.previewTimer);
      slot.previewTimer = null;
    }
    this.setPlaceholder(slot, '加载预览画面…');
    // 全部设备入队由全局队列按并发上限逐台截图（不再让 19 台在 5s 内同时发起请求）
    this.schedulePreview(slot, 150 + this.jitterFor(slot.id, 450));
  }

  schedulePreview(slot, delay) {
    if (slot.destroyed) return;
    if (slot.previewTimer) clearTimeout(slot.previewTimer);
    slot.previewTimer = setTimeout(() => {
      slot.previewTimer = null;
      this.loadPreview(slot);
    }, Math.max(100, Math.round(delay)));
  }

  loadPreview(slot) {
    if (slot.destroyed || !slot.previewStarted) return;
    if (slot.previewTimer) {
      clearTimeout(slot.previewTimer);
      slot.previewTimer = null;
    }
    if (slot.previewLoading || slot.previewQueued) return;
    const dev = this.deviceOf(slot.id);
    if (!dev || !dev.online) {
      this.schedulePreview(slot, this.previewInterval);
      return;
    }
    const m = dev.metrics || {};
    const live = Boolean(m.streamActive && m.streamChannel === 'scrcpy');
    // 设备正被右侧实时控制：已有预览图就不再 adb 截屏抢资源；没有图时补一张
    if (live && slot.streaming) {
      this.schedulePreview(slot, this.previewInterval);
      return;
    }
    if (document.hidden || slot.panel.hidden) {
      this.schedulePreview(slot, this.previewInterval);
      return;
    }
    slot.previewQueued = true;
    this.previewQueue.push(slot);
    this.pumpPreviewQueue();
  }

  pumpPreviewQueue() {
    while (this.previewInflight < this.previewMaxConcurrent && this.previewQueue.length) {
      const slot = this.previewQueue.shift();
      if (!slot) continue;
      slot.previewQueued = false;
      if (slot.destroyed || !slot.previewStarted) continue;
      const dev = this.deviceOf(slot.id);
      if (!dev || !dev.online) {
        this.schedulePreview(slot, this.previewInterval);
        continue;
      }
      if (document.hidden || slot.panel.hidden) {
        this.schedulePreview(slot, this.previewInterval);
        continue;
      }
      this.previewInflight += 1;
      this.requestPreview(slot);
    }
  }

  requestPreview(slot) {
    slot.previewLoading = true;
    const token = ++slot.previewToken;
    const img = slot.els.img;
    let settled = false;
    let guard = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (guard) clearTimeout(guard);
      guard = null;
      if (slot.previewCancel === cancel) slot.previewCancel = null;
      slot.previewLoading = false;
      this.previewInflight = Math.max(0, this.previewInflight - 1);
      if (slot.destroyed || token !== slot.previewToken) {
        this.pumpPreviewQueue();
        return;
      }
      img.onload = null;
      img.onerror = null;
      if (ok) {
        slot.streaming = true;
        this.setPlaceholder(slot, null);
        this.schedulePreview(slot, this.previewInterval);
      } else {
        if (!slot.streaming) this.setPlaceholder(slot, '预览暂不可用 · 稍后自动重试');
        // 失败后 6~7.5s 重试：既不让单台故障长期显示“暂不可用”，也不在服务异常时高频打满队列
        const retry = Math.min(6000, Math.max(3000, this.previewInterval)) + this.jitterFor(slot.id, 1500);
        this.schedulePreview(slot, retry);
      }
      this.pumpPreviewQueue();
    };
    const cancel = () => {
      if (settled) return;
      img.onload = null;
      img.onerror = null;
      img.removeAttribute('src');
      finish(false);
    };
    slot.previewCancel = cancel;
    img.onload = () => finish(true);
    img.onerror = () => finish(false);
    // 服务端单次截图超时 8s + 可能短暂排队，兜底 14s 防止队列被悬挂请求卡死
    guard = setTimeout(() => {
      if (settled) return;
      cancel();
    }, 14000);
    img.src = `/api/devices/${encodeURIComponent(slot.id)}/screen?t=${Date.now()}&fallback=1&preview=1`;
  }

  // 降级通道（MJPEG / 截图轮询）带冷却时间：到期自动切回 scrcpy 低延迟 WebSocket，
  // 避免服务短暂重启/网络抖动一次就把页面永久锁死在慢速 MJPEG。
  maybeRetryStream(slot, dev) {
    if (!dev.online || !dev.scrcpySupported || !isWebCodecsSupported()) return;
    const now = Date.now();
    // 通讯首选 scrcpy：历史状态若把 scrcpy 设备放进截图轮询，立即解除并重试 scrcpy
    if (slot.preferPoll && dev.scrcpySupported && isWebCodecsSupported()) slot.pollRetryAt = now;
    if (slot.preferMjpeg && slot.mjpegUntil && now >= slot.mjpegUntil) {
      slot.preferMjpeg = false;
      slot.mjpegUntil = 0;
      slot.failures = 0;
      this.setPlaceholder(slot, '正在恢复 scrcpy 低延迟通道…');
      if (slot.streaming || slot.connecting || slot.timer) this.forceReconnect(slot);
      else this.ensureStream(slot);
      return;
    }
    if (slot.preferPoll && slot.pollRetryAt && now >= slot.pollRetryAt) {
      slot.preferPoll = false;
      slot.pollRetryAt = 0;
      slot.failures = 0;
      this.stopPoll(slot);
      this.setPlaceholder(slot, '正在恢复 scrcpy 低延迟通道…');
      this.forceReconnect(slot);
    }
  }

  stopPoll(slot) {
    slot.pollActive = false;
    slot.token += 1;
    slot.timer && clearTimeout(slot.timer);
    slot.timer = null;
  }

  ensureScrcpyStream(slot) {
    const token = ++slot.token;
    slot.connecting = true;
    slot.needReconnect = false;
    slot.els.img.hidden = true;
    slot.els.canvas.hidden = false;
    this.setPlaceholder(slot, '正在建立 scrcpy 低延迟通道…');

    if (slot.scrcpyPlayer) {
      slot.scrcpyPlayer.destroy();
      slot.scrcpyPlayer = null;
    }

    // 优先 worker 离屏渲染：把 19 路解码+drawImage 移出主线程，避免画布绘制占满主线程让控制输入卡顿。
    // transferControlToOffscreen 的 canvas 只能转移一次；重连时换一块新 canvas。
    const useWorker = isWorkerPlayerSupported();
    if (useWorker && slot.els.canvas.dataset.offscreen === '1') {
      const fresh = document.createElement('canvas');
      fresh.className = 'stream-canvas';
      fresh.hidden = false;
      slot.els.canvas.replaceWith(fresh);
      slot.els.canvas = fresh;
    }
    const PlayerCtor = useWorker ? WorkerScrcpyPlayer : ScrcpyPlayer;
    const player = new PlayerCtor({
      deviceId: slot.id,
      canvas: slot.els.canvas,
      onFrame: () => {
        if (token !== slot.token || slot.destroyed) return;
        slot.connecting = false;
        slot.streaming = true;
        slot.failures = 0;
        slot.needReconnect = false;
        slot.preferMjpeg = false;
        slot.mjpegUntil = 0;
        slot.mjpegHits = 0;
        slot.preferPoll = false;
        slot.pollRetryAt = 0;
        slot.els.mode.textContent = 'scrcpy WS';
        this.setPlaceholder(slot, null);
      },
      onStats: ({ fps }) => {
        if (token !== slot.token || slot.destroyed) return;
        if (fps > 0) {
          slot.els.fps.textContent = `${fps} FPS`;
          slot.els.fps.title = '当前实际推流帧率';
        } else {
          slot.els.fps.textContent = '静止';
          slot.els.fps.title = 'scrcpy 仅在画面变化时推送 H.264 帧：静止画面显示「静止」属正常，触摸/滑动/播放动画时会自动升帧';
        }
      },
      onError: () => {
        /* 由 onClose 统一触发重连/降级 */
      },
      onClose: () => {
        if (token !== slot.token || slot.destroyed) return;
        slot.connecting = false;
        slot.streaming = false;
        slot.needReconnect = true;
        if (slot.scrcpyPlayer === player) slot.scrcpyPlayer = null;
        this.scheduleReconnect(slot, true);
      },
    });
    slot.scrcpyPlayer = player;
    player.start();
  }

  sendTouch(id, action, pointerId, x, y) {
    const slot = this.slots.get(id);
    const dev = this.deviceOf(id);
    if (!slot || !dev || !this.mine(dev)) return false;
    if (!slot.scrcpyPlayer || !slot.scrcpyPlayer.connected) return false;
    const leaseId = this.state.leases.get(id);
    if (!leaseId) return false;
    return slot.scrcpyPlayer.sendJson({ type: 'touch', action, pointerId, x, y, leaseId });
  }

  jitterFor(id, span = 8000) {
    let h = 0;
    for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return span ? h % span : 0;
  }

  /** 服务恢复后调用：让降级中的画面立即重试 scrcpy 低延迟通道 */
  expediteRecovery() {
    const now = Date.now();
    let any = false;
    for (const slot of this.slots.values()) {
      if (slot.preferMjpeg) {
        slot.mjpegUntil = now;
        any = true;
      }
      if (slot.preferPoll) {
        slot.pollRetryAt = now;
        any = true;
      }
    }
    if (any) this.sync();
  }

  /** 服务尚未就绪（不可达 / 启动门控待扫描 / adb 身份切换中）：此时连不上不是 scrcpy 故障，不能计入降级失败次数 */
  serviceNotReady() {
    const s = this.state;
    if (s.healthError) return true;
    const scan = s.scan || {};
    if (scan.gate && !scan.started) return true;
    if (s.adb && (s.adb.switching || s.adb.rescanning)) return true;
    return false;
  }

  scheduleReconnect(slot, isScrcpy = false) {
    if (slot.destroyed || slot.timer) return;
    const dev = this.deviceOf(slot.id);
    if (!dev || !dev.online) {
      slot.needReconnect = true;
      return;
    }
    // 服务未就绪（启动门控待扫描、服务重启短暂中断、切换 adb 授权身份）期间：
    // 不计失败次数、不降级，等服务就绪/扫描完成后自动重连 scrcpy。
    if (this.serviceNotReady()) {
      const scan = this.state.scan || {};
      const waitingScan = Boolean(scan.gate && !scan.started);
      this.setPlaceholder(slot, waitingScan ? '等待扫描设备后自动建立 scrcpy 通道…' : '服务连接中断，恢复后自动重连 scrcpy…');
      slot.timer = setTimeout(() => {
        slot.timer = null;
        if (slot.destroyed) return;
        const cur = this.deviceOf(slot.id);
        if (!cur || !cur.online) {
          slot.needReconnect = true;
          return;
        }
        if (this.serviceNotReady()) this.scheduleReconnect(slot, isScrcpy);
        else this.ensureStream(slot);
      }, 800);
      return;
    }
    slot.failures += 1;
    if (isScrcpy && slot.failures >= 3) {
      // 不是永久降级：先切 MJPEG 保证有画面，冷却到期自动重试 scrcpy WebSocket
      // （按设备分散重试时间，避免多台同时重连挤占 USB/adb）
      slot.mjpegHits = (slot.mjpegHits || 0) + 1;
      const cooldown = 15000 + Math.min(2, slot.mjpegHits - 1) * 15000 + this.jitterFor(slot.id, 6000);
      slot.preferMjpeg = true;
      slot.mjpegUntil = Date.now() + cooldown;
      slot.failures = 0;
      this.toast(`${slot.label} scrcpy 通道暂不可用，先切 MJPEG（${Math.round(cooldown / 1000)}s 后自动重试低延迟）`, 'error');
      this.ensureStream(slot);
      return;
    }
    if (!isScrcpy && slot.failures >= 4) {
      const curDev = this.deviceOf(slot.id);
      if (curDev && curDev.scrcpySupported && isWebCodecsSupported()) {
        // scrcpy 设备绝不降级成 /screen 截图轮询（8s 超时 + 极低帧率会让界面像卡死）：
        // 回到 scrcpy 低延迟通道继续退避重试
        slot.failures = 0;
        slot.preferMjpeg = false;
        slot.mjpegUntil = 0;
        slot.preferPoll = false;
        slot.pollRetryAt = 0;
        this.setPlaceholder(slot, '正在重连 scrcpy 低延迟通道…');
        this.scheduleReconnect(slot, true);
        return;
      }
      slot.preferPoll = true;
      slot.pollRetryAt = Date.now() + 20000 + this.jitterFor(slot.id, 6000);
      slot.preferMjpeg = false;
      slot.mjpegUntil = 0;
      slot.failures = 0;
      this.toast(`${slot.label} 实时流不可用，已切换为截图轮询`, 'error');
      this.startPoll(slot);
      return;
    }
    const delay = Math.min(6000, 700 * 2 ** (slot.failures - 1));
    this.setPlaceholder(slot, `实时画面连接中断，${(delay / 1000).toFixed(1)}s 后重连…`);
    slot.els.mode.textContent = `重连(${slot.failures})`;
    slot.timer = setTimeout(() => {
      slot.timer = null;
      const cur = this.deviceOf(slot.id);
      if (cur && cur.online) this.ensureStream(slot);
    }, delay);
  }

  forceReconnect(slot) {
    if (slot.destroyed) return;
    clearTimeout(slot.timer);
    clearInterval(slot.watch);
    slot.timer = null;
    slot.watch = null;
    slot.pollActive = false;
    slot.token += 1;
    slot.connecting = false;
    slot.streaming = false;
    slot.needReconnect = false;
    if (slot.scrcpyPlayer) {
      slot.scrcpyPlayer.destroy();
      slot.scrcpyPlayer = null;
    }
    const img = slot.els.img;
    img.onload = null;
    img.onerror = null;
    img.removeAttribute('src');
    slot.timer = setTimeout(() => {
      slot.timer = null;
      const dev = this.deviceOf(slot.id);
      if (dev && dev.online && !slot.preferPoll && (dev.streamSupported || dev.scrcpySupported)) this.ensureStream(slot);
    }, 150);
  }

  // ---------- 截图轮询（仅不支持实时流/不支持 scrcpy 的设备兜底） ----------
  startPoll(slot) {
    if (slot.destroyed) return;
    const pollDev = this.deviceOf(slot.id);
    if (pollDev && pollDev.scrcpySupported && isWebCodecsSupported()) {
      // 通讯首选 scrcpy：scrcpy 设备不进入截图轮询
      slot.preferPoll = false;
      slot.pollRetryAt = 0;
      slot.preferMjpeg = false;
      slot.mjpegUntil = 0;
      slot.failures = 0;
      this.stopPoll(slot);
      slot.connecting = false;
      slot.streaming = false;
      slot.els.mode.textContent = '连接中…';
      this.ensureScrcpyStream(slot);
      return;
    }
    if (slot.pollActive) return;
    slot.pollActive = true;
    const token = ++slot.token;
    clearTimeout(slot.timer);
    clearInterval(slot.watch);
    slot.timer = null;
    slot.watch = null;
    slot.connecting = false;
    slot.streaming = false;
    slot.els.canvas.hidden = true;
    slot.els.img.hidden = false;
    const img = slot.els.img;
    img.onload = null;
    img.onerror = null;

    const run = async () => {
      while (slot.pollActive && !slot.destroyed && token === slot.token) {
        const dev = this.deviceOf(slot.id);
        if (!dev || !dev.online) {
          this.setPlaceholder(
            slot,
            dev && dev.state === 'unauthorized' ? '设备未授权：请在手机上确认「允许 USB 调试」' : '设备离线 · 等待重新连接…',
          );
          await sleep(800);
          continue;
        }
        try {
          const res = await fetch(`/api/devices/${encodeURIComponent(slot.id)}/screen?t=${Date.now()}&fallback=1`, {
            cache: 'no-store',
          });
          if (token !== slot.token) break;
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            this.setPlaceholder(slot, data.error || '获取画面失败');
            await sleep(700);
            continue;
          }
          const blob = await res.blob();
          if (token !== slot.token) break;
          const url = URL.createObjectURL(blob);
          await new Promise((resolve) => {
            const next = new Image();
            next.onload = () => {
              const prev = img.src;
              img.src = url;
              if (prev.startsWith('blob:')) URL.revokeObjectURL(prev);
              resolve();
            };
            next.onerror = () => {
              URL.revokeObjectURL(url);
              resolve();
            };
            next.src = url;
          });
          if (token !== slot.token) break;
          this.setPlaceholder(slot, null);
          await sleep(180);
        } catch (err) {
          if (token !== slot.token) break;
          this.setPlaceholder(slot, '获取画面失败：' + err.message);
          await sleep(900);
        }
      }
    };
    run();
  }

  setPlaceholder(slot, text) {
    const ph = slot.els.placeholder;
    if (!text) {
      ph.classList.add('hidden');
      return;
    }
    slot.els.placeholderText.textContent = text;
    ph.classList.remove('hidden');
  }

  destroySlot(id) {
    const slot = this.slots.get(id);
    if (!slot) return;
    slot.destroyed = true;
    slot.pollActive = false;
    slot.token += 1;
    slot.previewToken = (slot.previewToken || 0) + 1;
    slot.previewStarted = false;
    slot.previewQueued = false;
    const qidx = this.previewQueue.indexOf(slot);
    if (qidx >= 0) this.previewQueue.splice(qidx, 1);
    if (slot.previewCancel) slot.previewCancel();
    clearTimeout(slot.previewTimer);
    slot.previewTimer = null;
    clearTimeout(slot.timer);
    clearInterval(slot.watch);
    if (slot.scrcpyPlayer) {
      slot.scrcpyPlayer.destroy();
      slot.scrcpyPlayer = null;
    }
    const img = slot.els.img;
    img.onload = null;
    img.onerror = null;
    img.removeAttribute('src');
    slot.panel.remove();
    this.slots.delete(id);
  }
}
