// DeviceWall: 多设备画面墙。
// 每台设备拥有独立、常驻的 DOM 面板与画面流：切换选中只改样式，不重建 <img>，
// 在线设备的实时流因此不会被切断重连；多台设备可同屏观看并各自占用/控制。

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const OFFLINE_FORCE_RECONNECT_MS = 30000; // 离线超过 30s（服务端会话可能已超时关闭）恢复时强制重连

export class DeviceWall {
  constructor({ wallEl, emptyEl, state, actions, toast }) {
    this.wallEl = wallEl;
    this.emptyEl = emptyEl;
    this.state = state;
    this.actions = actions;
    this.toast = toast;
    this.slots = new Map();
    this.drag = null;
    this.bindEvents();
  }

  deviceOf(id) {
    return this.state.devices.find((d) => d.id === id) || null;
  }

  mine(dev) {
    return Boolean(dev.lease && dev.lease.holder === this.state.holder && this.state.leases.get(dev.id));
  }

  bindEvents() {
    const wall = this.wallEl;

    wall.addEventListener('click', (e) => {
      const leaseBtn = e.target.closest('.panel-lease');
      if (leaseBtn) {
        const panel = leaseBtn.closest('.device-panel');
        if (panel) this.actions.onLease(panel.dataset.id);
        return;
      }
      if (e.target.closest('.screen-box')) return; // 画面点击由 pointerup 处理（手势 + 聚焦）
      const panel = e.target.closest('.device-panel');
      if (panel) this.actions.onSelect(panel.dataset.id);
    });

    wall.addEventListener('pointerdown', (e) => {
      const box = e.target.closest('.screen-box');
      if (!box) return;
      if (e.button !== undefined && e.button !== 0) return;
      const panel = box.closest('.device-panel');
      if (!panel) return;
      const id = panel.dataset.id;
      try {
        box.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      this.drag = { id, box, x: e.clientX, y: e.clientY, t: performance.now() };
      this.actions.onSelect(id);
    });

    wall.addEventListener('pointerup', (e) => {
      if (!this.drag) return;
      const d = this.drag;
      this.drag = null;
      const box = d.box;
      const rect = box.getBoundingClientRect();
      const dev = this.deviceOf(d.id);
      if (!dev) return;
      const w = (dev.props && dev.props.width) || 1080;
      const h = (dev.props && dev.props.height) || 2340;
      const toDev = (cx, cy) => ({
        x: Math.round(Math.min(1, Math.max(0, (cx - rect.left) / rect.width)) * w),
        y: Math.round(Math.min(1, Math.max(0, (cy - rect.top) / rect.height)) * h),
      });
      const dist = Math.hypot(e.clientX - d.x, e.clientY - d.y);
      const dt = performance.now() - d.t;
      const p1 = toDev(d.x, d.y);
      const p2 = toDev(e.clientX, e.clientY);
      this.ripple(box, e.clientX - rect.left, e.clientY - rect.top);
      if (dist < 8 && dt < 700) {
        this.actions.onGesture(d.id, { type: 'tap', x: p1.x, y: p1.y });
      } else {
        this.actions.onGesture(d.id, {
          type: 'swipe',
          x1: p1.x,
          y1: p1.y,
          x2: p2.x,
          y2: p2.y,
          duration: Math.round(Math.min(2000, Math.max(100, dt))),
        });
      }
    });

    wall.addEventListener('pointercancel', () => {
      this.drag = null;
    });
  }

  ripple(box, x, y) {
    const layer = box.querySelector('.ripple-layer');
    if (!layer) return;
    const r = document.createElement('span');
    r.className = 'ripple';
    r.style.left = `${x}px`;
    r.style.top = `${y}px`;
    layer.appendChild(r);
    setTimeout(() => r.remove(), 600);
  }

  // ---------- DOM 同步（diff，不重建已有面板） ----------
  sync() {
    const devices = this.state.devices;
    const ids = new Set(devices.map((d) => d.id));
    for (const id of [...this.slots.keys()]) {
      if (!ids.has(id)) this.destroySlot(id);
    }
    for (const dev of devices) {
      let slot = this.slots.get(dev.id);
      if (!slot) slot = this.createSlot(dev);
      this.updateSlot(slot, dev);
    }
    if (this.emptyEl) this.emptyEl.hidden = devices.length > 0;
  }

  createSlot(dev) {
    const panel = document.createElement('section');
    panel.className = 'device-panel';
    panel.dataset.id = dev.id;
    panel.innerHTML = `
      <header class="panel-head">
        <span class="dot"></span>
        <span class="panel-name"></span>
        <span class="panel-tag tag"></span>
        <span class="panel-spacer"></span>
        <span class="panel-stat panel-fps">-- FPS</span>
        <span class="panel-stat panel-batt"></span>
      </header>
      <div class="phone-frame">
        <div class="screen-box">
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
        <span class="panel-mode">--</span>
        <span class="panel-state"></span>
        <button type="button" class="panel-lease btn btn-primary">申请占用</button>
      </footer>`;
    this.wallEl.appendChild(panel);
    const slot = {
      id: dev.id,
      panel,
      els: {
        dot: panel.querySelector('.dot'),
        name: panel.querySelector('.panel-name'),
        tag: panel.querySelector('.panel-tag'),
        fps: panel.querySelector('.panel-fps'),
        batt: panel.querySelector('.panel-batt'),
        frame: panel.querySelector('.phone-frame'),
        box: panel.querySelector('.screen-box'),
        img: panel.querySelector('.stream-img'),
        placeholder: panel.querySelector('.screen-placeholder'),
        placeholderText: panel.querySelector('.placeholder-text'),
        mode: panel.querySelector('.panel-mode'),
        state: panel.querySelector('.panel-state'),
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
    slot.panel.classList.toggle('offline', !dev.online);
    els.dot.className = `dot ${dev.online ? 'dot-online' : dev.state === 'unauthorized' ? 'dot-warn' : 'dot-offline'}`;
    els.name.textContent = dev.label;
    els.tag.className = `panel-tag tag ${dev.lease ? 'tag-leased' : 'tag-free'}`;
    els.tag.textContent = dev.lease ? (mine ? '我占用' : '占用中') : '空闲';
    els.fps.textContent = `${dev.online ? dev.metrics.streamFps ?? 0 : 0} FPS`;
    const p = dev.props || {};
    const b = p.battery && p.battery.level != null ? p.battery : null;
    els.batt.textContent = dev.online && b ? `${b.charging ? '⚡' : ''}${b.level}%` : '';
    if (p.width && p.height) els.frame.style.setProperty('--ar', `${p.width} / ${p.height}`);
    else els.frame.style.removeProperty('--ar');

    els.leaseBtn.disabled = false;
    if (mine) {
      els.leaseBtn.textContent = '释放占用';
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

    // 在线 ↔ 离线：服务端离线期间会保留流会话等待设备恢复（最长 5 分钟），
    // 所以短暂/中期离线恢复后前端无需重连；只有流已断开（曾经 error / 尚未连上）
    // 或离线太久（会话可能已超时关闭）时才重建连接。
    const wasOnline = slot.online;
    slot.online = dev.online;
    if (dev.online && wasOnline === false) {
      const away = slot.offlineSince ? Date.now() - slot.offlineSince : 0;
      slot.offlineSince = 0;
      if (slot.needReconnect || !slot.streaming || away > OFFLINE_FORCE_RECONNECT_MS) this.forceReconnect(slot);
    }
    if (!dev.online && wasOnline === true) slot.offlineSince = Date.now();

    if (!dev.online) {
      const text =
        dev.state === 'unauthorized'
          ? '设备未授权：请在手机上确认「允许 USB 调试」'
          : '设备离线 · 等待重新连接…';
      this.setPlaceholder(slot, text);
      els.mode.textContent = dev.state === 'unauthorized' ? '待授权' : '离线';
      els.state.textContent = dev.state === 'unauthorized' ? '请授权 USB 调试' : '等待设备重新上线';
      return;
    }

    if (!dev.streamSupported || slot.preferPoll) {
      els.mode.textContent = '截图轮询';
      els.state.textContent = selected ? '当前聚焦 · 点击画面操作' : '';
      this.startPoll(slot);
      return;
    }

    const fps = (this.state.health && this.state.health.stream && this.state.health.stream.fps) || 30;
    els.mode.textContent = `实时流 ${fps}fps`;
    els.state.textContent = slot.streaming ? (selected ? '当前聚焦 · 点击画面操作' : '') : slot.connecting ? '正在连接画面…' : '';
    if (!slot.streaming && !slot.connecting && !slot.timer) this.ensureStream(slot);
  }

  // ---------- 实时流（MJPEG multipart，img 直显） ----------
  ensureStream(slot) {
    const dev = this.deviceOf(slot.id);
    if (!dev || !dev.online || slot.destroyed) return;
    if (slot.streaming || slot.connecting || slot.timer) return;
    if (!dev.streamSupported || slot.preferPoll) {
      this.startPoll(slot);
      return;
    }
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

    // 连接后 3.5s 仍无帧（naturalWidth=0）→ 提示亮屏解锁；连接保留等待出帧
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
          slot.els.state.textContent = '等待设备出帧（请亮屏解锁）';
        }
      }
    }, 250);
  }

  scheduleReconnect(slot) {
    if (slot.destroyed || slot.timer) return;
    const dev = this.deviceOf(slot.id);
    if (!dev || !dev.online) {
      slot.needReconnect = true;
      return; // 离线期间不重连，等设备恢复在线后由 forceReconnect/ensureStream 处理
    }
    slot.failures += 1;
    if (slot.failures >= 4) {
      slot.preferPoll = true;
      this.toast(`${slot.label} 实时流不可用，已切换为截图轮询`, 'error');
      this.startPoll(slot);
      return;
    }
    const delay = Math.min(6000, 700 * 2 ** (slot.failures - 1));
    this.setPlaceholder(slot, `实时画面连接中断，${(delay / 1000).toFixed(1)}s 后重连…`);
    slot.els.state.textContent = `重连中（第 ${slot.failures} 次）`;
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
    slot.token += 1;
    slot.connecting = false;
    slot.streaming = false;
    slot.needReconnect = false;
    const img = slot.els.img;
    img.onload = null;
    img.onerror = null;
    img.removeAttribute('src'); // 断开旧 HTTP 流
    slot.timer = setTimeout(() => {
      slot.timer = null;
      const dev = this.deviceOf(slot.id);
      if (dev && dev.online && !slot.preferPoll && dev.streamSupported) this.ensureStream(slot);
    }, 150);
  }

  // ---------- 截图轮询（不支持实时流 / 流连续失败后的降级通道） ----------
  startPoll(slot) {
    if (slot.pollActive || slot.destroyed) return;
    slot.pollActive = true;
    const token = ++slot.token;
    clearTimeout(slot.timer);
    clearInterval(slot.watch);
    slot.timer = null;
    slot.watch = null;
    slot.connecting = false;
    slot.streaming = false;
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
          const res = await fetch(`/api/devices/${encodeURIComponent(slot.id)}/screen?t=${Date.now()}`, {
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
    clearTimeout(slot.timer);
    clearInterval(slot.watch);
    const img = slot.els.img;
    img.onload = null;
    img.onerror = null;
    img.removeAttribute('src');
    slot.panel.remove();
    this.slots.delete(id);
  }
}
