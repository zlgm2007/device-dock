// DeviceWall: Skydive 风格多设备平铺画面墙。
// 每台设备拥有独立、常驻的 DOM 面板与画面流：切换聚焦或筛选只改样式/显隐，不重建 <img>，
// 在线设备的实时流因此不会被切断重连；多台设备可同屏平铺观看并各自占用/控制。

import { bindWallGestures } from './wall-gesture.js';
import { ScrcpyPlayer, isWebCodecsSupported } from './scrcpy-player.js';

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
    // 按 pointerId 跟踪每根手指：两台手机可同时操作，互不覆盖
    this.drags = new Map();
    this.bindEvents();
  }

  deviceOf(id) {
    return this.state.devices.find((d) => d.id === id) || null;
  }

  mine(dev) {
    return Boolean(dev.lease && dev.lease.holder === this.state.holder && this.state.leases.get(dev.id));
  }

  matchesFilter(dev) {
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
    const devices = this.state.devices;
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
      this.emptyEl.hidden = visibleCount > 0;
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
    els.fps.textContent = `${dev.online ? dev.metrics.streamFps ?? 0 : 0} FPS`;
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
      const away = slot.offlineSince ? Date.now() - slot.offlineSince : 0;
      slot.offlineSince = 0;
      if (slot.needReconnect || !slot.streaming || away > OFFLINE_FORCE_RECONNECT_MS) this.forceReconnect(slot);
      // 短时掉线时原实时流连接仍在服务端等待并已自动续流，img 不会再次触发 onload，
      // 这里必须主动撤掉离线遮罩，否则画面已恢复却一直显示「设备离线」黑屏。
      else this.setPlaceholder(slot, null);
    }
    if (!dev.online && wasOnline === true) slot.offlineSince = Date.now();

    if (!dev.online) {
      const text =
        dev.state === 'unauthorized'
          ? '设备未授权：请在手机上确认「允许 USB 调试」'
          : '设备离线 · 等待重新连接…';
      this.setPlaceholder(slot, text);
      els.mode.textContent = dev.state === 'unauthorized' ? '待授权' : '离线';
      return;
    }

    if (!dev.streamSupported && !dev.scrcpySupported) {
      els.mode.textContent = '截图轮询';
      this.startPoll(slot);
      return;
    }
    if (slot.preferPoll) {
      els.mode.textContent = '截图轮询';
      this.startPoll(slot);
      return;
    }

    const useScrcpy = Boolean(dev.scrcpySupported && isWebCodecsSupported() && !slot.preferMjpeg);
    const fps = useScrcpy
      ? (this.state.health && this.state.health.scrcpy && this.state.health.scrcpy.fps) || 60
      : (this.state.health && this.state.health.stream && this.state.health.stream.fps) || 30;
    const prefix = useScrcpy ? 'scrcpy' : '实时';
    els.mode.textContent = slot.streaming ? `${prefix} ${fps}fps` : slot.connecting ? '连接中…' : `${prefix} ${fps}fps`;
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

    const player = new ScrcpyPlayer({
      deviceId: slot.id,
      canvas: slot.els.canvas,
      onFrame: () => {
        if (token !== slot.token || slot.destroyed) return;
        slot.connecting = false;
        slot.streaming = true;
        slot.failures = 0;
        slot.needReconnect = false;
        this.setPlaceholder(slot, null);
      },
      onStats: ({ fps }) => {
        if (token !== slot.token || slot.destroyed) return;
        slot.els.fps.textContent = `${fps} FPS`;
      },
      onError: () => {
        /* handled by onClose */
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

  scheduleReconnect(slot, isScrcpy = false) {
    if (slot.destroyed || slot.timer) return;
    const dev = this.deviceOf(slot.id);
    if (!dev || !dev.online) {
      slot.needReconnect = true;
      return;
    }
    slot.failures += 1;
    if (isScrcpy && slot.failures >= 3) {
      slot.preferMjpeg = true;
      slot.failures = 0;
      this.toast(`${slot.label} scrcpy 通道不可用，已切换为 MJPEG 实时流`, 'error');
      this.ensureStream(slot);
      return;
    }
    if (slot.failures >= 4) {
      slot.preferPoll = true;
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
