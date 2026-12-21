'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');

const { describeAction } = require('./actions');

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function shortId(prefix) {
  return `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
}

/**
 * Control plane: device registry + heartbeat polling + exclusive leases + audit.
 * Providers ("adb", "demo") expose list/props/screenshot/action; the pool never
 * talks to devices directly.
 */
class DevicePool {
  constructor({ providers, config, logger = console }) {
    this.providers = providers;
    this.config = config;
    this.logger = logger;
    this.devices = new Map();
    this.providerBySerial = new Map();
    this.leases = new Map();
    this.auditEntries = [];
    this.lastRefreshAt = 0;
    this.timer = null;
    this.refreshing = null;
    // 设备从离线恢复上线时的回调（如：清理手机侧残留抓包代理）
    this.onDeviceOnline = null;
    // 截图调度：多台 adb screencap 并发会互相饿死（USB/adb 传输被挤占，实测 3~4 台并发即超时），
    // 用全局并发闸门 + 单设备在途合并 + 最近成功帧缓存/失败回退旧帧，保证机池预览不被拖垮。
    this.shotMaxConcurrent = Math.max(1, Number(config.screenshotConcurrency) || 3);
    this.shotCacheTtlMs = Math.max(500, Number(config.screenshotCacheMs) || 5000);
    this.shotActive = 0;
    this.shotWaiters = [];
    this.shotInflight = new Map();
    this.shotCache = new Map();
    this.shotGen = new Map();

    fs.mkdirSync(config.dataDir, { recursive: true });
    this.stateFile = path.join(config.dataDir, 'state.json');
    this.auditFile = path.join(config.dataDir, 'audit.jsonl');
    this.persisted = this.loadState();
    this.loadAudit();
  }

  loadState() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      return { aliases: raw.aliases || {}, leases: raw.leases || {} };
    } catch {
      return { aliases: {}, leases: {} };
    }
  }

  saveState() {
    try {
      const leases = {};
      for (const [deviceId, lease] of this.leases) leases[deviceId] = lease;
      const payload = JSON.stringify({ aliases: this.persisted.aliases, leases }, null, 2);
      fs.writeFileSync(this.stateFile, payload);
    } catch (err) {
      this.logger.warn(`[pool] 保存状态失败：${err.message}`);
    }
  }

  loadAudit() {
    try {
      const lines = fs.readFileSync(this.auditFile, 'utf8').split('\n').filter(Boolean).slice(-400);
      this.auditEntries = lines.map((line) => JSON.parse(line));
    } catch {
      this.auditEntries = [];
    }
  }

  audit(action, fields = {}) {
    const entry = {
      id: shortId('ev'),
      ts: Date.now(),
      action,
      deviceId: fields.deviceId || null,
      actor: fields.actor || 'system',
      ok: fields.ok !== false,
      detail: fields.detail || '',
      durationMs: fields.durationMs ?? null,
    };
    this.auditEntries.push(entry);
    if (this.auditEntries.length > 400) this.auditEntries.splice(0, this.auditEntries.length - 400);
    fs.appendFile(this.auditFile, `${JSON.stringify(entry)}\n`, () => {});
    return entry;
  }

  recentAudit(limit = 50) {
    const n = Math.min(200, Math.max(1, Number(limit) || 50));
    return this.auditEntries.slice(-n).reverse();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.refresh().catch((err) => this.logger.warn(`[pool] 刷新失败：${err.message}`));
    }, this.config.pollMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  refresh() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.doRefresh().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  async doRefresh() {
    const now = Date.now();
    // 按 provider 记录本轮成功 list 到的设备；list 失败的 provider 不参与「缺失」判定，
    // 避免 adb 偶发超时把整批设备误标 offline 引发断流风暴。
    const seenByProvider = new Map();
    for (const provider of this.providers) {
      let list;
      try {
        list = await provider.list();
        provider.lastError = null;
        provider.lastListCount = list.length;
        provider.lastListAt = Date.now();
      } catch (err) {
        provider.lastError = err.message;
        continue;
      }
      const seen = new Set();
      seenByProvider.set(provider.name, seen);
      for (const item of list) {
        seen.add(item.serial);
        this.providerBySerial.set(item.serial, provider);
        let dev = this.devices.get(item.serial);
        const isNew = !dev;
        if (isNew) {
          dev = {
            id: item.serial,
            serial: item.serial,
            provider: provider.name,
            label: this.persisted.aliases[item.serial] || item.model || item.serial,
            state: 'offline',
            rawState: item.state,
            props: null,
            propsAt: 0,
            firstSeenAt: now,
            lastSeenAt: 0,
            lastError: null,
            missCount: 0,
            metrics: {
              screenshotMs: null,
              actionMs: null,
              screenshots: 0,
              actions: 0,
              streamFps: 0,
              streamKb: 0,
              streamActive: false,
              streamChannel: null,
            },
          };
          this.devices.set(item.serial, dev);
          this.audit('device.registered', {
            deviceId: item.serial,
            detail: `通道 ${provider.name}${item.model ? ` · ${item.model}` : ''}`,
          });
          this.logger.log(`[pool] 发现设备 ${dev.label}（${item.serial}）`);
        }
        dev.missCount = 0;
        dev.provider = provider.name;
        dev.rawState = item.state;
        const prevState = dev.state;
        dev.state = item.state === 'device' ? 'online' : item.state === 'unauthorized' ? 'unauthorized' : 'offline';
        if (dev.state !== 'online' && prevState === 'online') this.invalidateShot(item.serial);

        if (dev.state === 'online') {
          dev.lastSeenAt = now;
          if (!dev.props || now - dev.propsAt > 30000) {
            try {
              dev.props = await provider.props(item.serial);
              dev.propsAt = Date.now();
              dev.lastError = null;
              if (provider.name === 'adb' && this.persisted.aliases[item.serial] === undefined) {
                // keep model from props as display label
                if (dev.label === item.serial) dev.label = dev.props.model || item.serial;
              }
            } catch (err) {
              dev.lastError = err.message;
            }
          }
        }
        if (prevState !== dev.state && !isNew) {
          this.audit('device.state', {
            deviceId: item.serial,
            detail: `${prevState} → ${dev.state}`,
            ok: dev.state === 'online',
          });
          if (dev.state === 'online') {
            this.logger.log(`[pool] 设备上线 ${dev.label}（${item.serial}）`);
            if (typeof this.onDeviceOnline === 'function') {
              Promise.resolve()
                .then(() => this.onDeviceOnline(dev))
                .catch((err) => this.logger.warn(`[pool] 设备上线回调失败：${err.message}`));
            }
          } else {
            this.logger.warn(
              `[pool] 设备${dev.state === 'unauthorized' ? '未授权 USB 调试' : '离线'} ${dev.label}（${item.serial}）`,
            );
          }
        }
        if (isNew && item.model) dev.label = this.persisted.aliases[item.serial] || item.model;
      }
    }

    if (!seenByProvider.size) {
      // 所有 provider 的 list 都失败（adb server 卡死等）：保持上次状态，等下一轮或看门狗恢复
      this.lastRefreshAt = Date.now();
      return;
    }

    for (const [serial, dev] of this.devices) {
      const seen = seenByProvider.get(dev.provider);
      if (!seen || seen.has(serial)) continue;
      // 抗抖动：连续 2 轮（约 2×pollMs）都缺失才判定离线，过滤 USB 重枚举的瞬时闪断
      dev.missCount = (dev.missCount || 0) + 1;
      if (dev.missCount < 2) continue;
      const wasOnline = dev.state !== 'offline';
      dev.state = 'offline';
      dev.rawState = 'missing';
      if (wasOnline) {
        this.invalidateShot(serial);
        this.audit('device.state', { deviceId: serial, detail: 'online → offline', ok: false });
        this.logger.warn(`[pool] 设备掉线 ${dev.label}（${serial}）：adb 列表中连续缺失`);
      }
    }

    for (const [deviceId, lease] of this.leases) {
      if (lease.expiresAt <= now) {
        this.leases.delete(deviceId);
        this.audit('lease.expired', { deviceId, actor: lease.holder, detail: '租约到期自动回收' });
        this.saveState();
      }
    }
    this.lastRefreshAt = Date.now();
  }

  requireDevice(deviceId) {
    const dev = this.devices.get(deviceId);
    if (!dev) throw new HttpError(404, `设备不存在：${deviceId}`);
    return dev;
  }

  requireOnline(deviceId) {
    const dev = this.requireDevice(deviceId);
    if (dev.state === 'unauthorized') {
      throw new HttpError(409, '设备未授权：请在手机上确认「允许 USB 调试」');
    }
    if (dev.state !== 'online') throw new HttpError(409, '设备不在线');
    return dev;
  }

  providerOf(dev) {
    const provider = this.providers.find((p) => p.name === dev.provider);
    if (!provider) throw new HttpError(500, `设备通道不可用：${dev.provider}`);
    return provider;
  }

  activeLease(deviceId) {
    const lease = this.leases.get(deviceId);
    if (!lease) return null;
    if (lease.expiresAt <= Date.now()) {
      this.leases.delete(deviceId);
      return null;
    }
    return lease;
  }

  isOnline(deviceId) {
    const dev = this.devices.get(deviceId);
    return Boolean(dev && dev.state === 'online');
  }

  updateStream(deviceId, { fps = 0, kb = 0, active = false, channel = null } = {}) {
    const dev = this.devices.get(deviceId);
    if (!dev) return;
    dev.metrics.streamFps = fps;
    dev.metrics.streamKb = kb;
    dev.metrics.streamActive = Boolean(active);
    // 画面通道：'scrcpy'（WebSocket + WebCodecs）或 'mjpeg'（兜底实时流）；
    // 停止时仅当关闭的会话正是当前通道才清空，避免降级切换时误清另一条通道。
    if (active) {
      if (channel) dev.metrics.streamChannel = channel;
    } else if (!channel || dev.metrics.streamChannel === channel) {
      dev.metrics.streamChannel = null;
    }
  }

  serialize(dev) {
    const lease = this.activeLease(dev.id);
    const provider = this.providers.find((p) => p.name === dev.provider);
    return {
      id: dev.id,
      serial: dev.serial,
      provider: dev.provider,
      label: dev.label,
      state: dev.state,
      rawState: dev.rawState,
      online: dev.state === 'online',
      streamSupported: Boolean(provider && provider.supportsStream),
      scrcpySupported: Boolean(provider && provider.supportsScrcpy),
      props: dev.props,
      lastError: dev.lastError,
      firstSeenAt: dev.firstSeenAt,
      lastSeenAt: dev.lastSeenAt,
      metrics: dev.metrics,
      lease: lease ? { id: lease.id, holder: lease.holder, createdAt: lease.createdAt, expiresAt: lease.expiresAt } : null,
    };
  }

  listDevices() {
    return [...this.devices.values()].map((dev) => this.serialize(dev));
  }

  getDevice(deviceId) {
    const dev = this.requireDevice(deviceId);
    return this.serialize(dev);
  }

  lease(deviceId, { holder = 'anonymous', ttlSec } = {}) {
    const dev = this.requireOnline(deviceId);
    const actor = String(holder || 'anonymous').slice(0, 40);
    const ttl = Math.min(7200, Math.max(30, Number(ttlSec) || this.config.leaseTtlSec));
    const existing = this.activeLease(deviceId);
    const now = Date.now();
    if (existing) {
      if (existing.holder !== actor) {
        throw new HttpError(409, `设备已被 ${existing.holder} 占用`, { lease: existing });
      }
      existing.expiresAt = now + ttl * 1000;
      this.saveState();
      return existing;
    }
    const lease = {
      id: shortId('ls'),
      deviceId,
      holder: actor,
      createdAt: now,
      expiresAt: now + ttl * 1000,
    };
    this.leases.set(deviceId, lease);
    this.saveState();
    this.audit('lease.acquired', { deviceId: dev.id, actor, detail: `租期 ${ttl}s` });
    return lease;
  }

  release(deviceId, { leaseId, holder } = {}) {
    const dev = this.requireDevice(deviceId);
    const existing = this.activeLease(deviceId);
    if (!existing) return { released: false };
    if (leaseId && existing.id !== leaseId) throw new HttpError(409, '占用凭据不匹配');
    if (!leaseId && holder && existing.holder !== holder) {
      throw new HttpError(409, `设备由 ${existing.holder} 占用，无法释放`);
    }
    this.leases.delete(deviceId);
    this.saveState();
    this.audit('lease.released', { deviceId: dev.id, actor: existing.holder, detail: leaseId ? '主动释放' : '按持有者释放' });
    return { released: true };
  }

  /** 释放全部设备租约（切换 adb 授权身份 / 服务停止时使用）。 */
  clearLeases(reason = '批量释放') {
    let count = 0;
    for (const [deviceId, lease] of [...this.leases.entries()]) {
      this.leases.delete(deviceId);
      this.audit('lease.released', { deviceId, actor: lease.holder, detail: reason });
      count += 1;
    }
    if (count) this.saveState();
    return count;
  }

  authorize(deviceId, leaseId) {
    const existing = this.activeLease(deviceId);
    if (!existing) throw new HttpError(409, '设备空闲，请先申请占用');
    if (!leaseId || existing.id !== leaseId) throw new HttpError(409, '占用凭据无效或已过期，请重新申请占用');
    return existing;
  }

  acquireShotSlot() {
    if (this.shotActive < this.shotMaxConcurrent) {
      this.shotActive += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.shotWaiters.push(resolve));
  }

  releaseShotSlot() {
    const next = this.shotWaiters.shift();
    if (next) {
      // 队列中的等待者直接继承名额，shotActive 不变
      next();
      return;
    }
    this.shotActive = Math.max(0, this.shotActive - 1);
  }

  /** 设备画面可能已变化（控制动作/重置）或设备下线时，丢弃缓存的截图。 */
  invalidateShot(deviceId) {
    this.shotCache.delete(deviceId);
    this.shotGen.set(deviceId, (this.shotGen.get(deviceId) || 0) + 1);
  }

  async screenshot(deviceId, options = {}) {
    const dev = this.requireOnline(deviceId);
    const preview = Boolean(options.preview);
    const now = Date.now();
    const cached = this.shotCache.get(deviceId);
    if (cached && cached.preview === preview && now - cached.at <= this.shotCacheTtlMs) {
      return { ...cached.shot, cached: true, stale: false, ageMs: now - cached.at };
    }
    const pending = this.shotInflight.get(deviceId);
    if (pending && pending.preview === preview) return pending.promise;
    const promise = this.captureScreenshot(deviceId, dev, preview).finally(() => {
      if (this.shotInflight.get(deviceId) === entry) this.shotInflight.delete(deviceId);
    });
    const entry = { preview, promise };
    this.shotInflight.set(deviceId, entry);
    return promise;
  }

  async captureScreenshot(deviceId, dev, preview = false) {
    const gen = this.shotGen.get(deviceId) || 0;
    await this.acquireShotSlot();
    const started = performance.now();
    try {
      // 排队期间设备可能已离线/切换 provider，取最新状态再截
      const curDev = this.requireOnline(deviceId);
      const curProvider = this.providerOf(curDev);
      const shot = await curProvider.screenshot(deviceId, { preview, props: curDev.props });
      const ms = Math.max(1, Math.round(performance.now() - started));
      curDev.metrics.screenshotMs = ms;
      curDev.metrics.screenshots += 1;
      curDev.lastError = null;
      const result = { ...shot, captureMs: ms };
      if ((this.shotGen.get(deviceId) || 0) === gen) {
        this.shotCache.set(deviceId, { shot: result, at: Date.now(), preview });
      }
      return result;
    } catch (err) {
      dev.lastError = err.message;
      // 已有成功帧时优先回退旧帧（预览不中断），仅首次就失败才向调用方报错
      const stale = this.shotCache.get(deviceId);
      if (stale && stale.preview === preview) {
        return {
          ...stale.shot,
          captureMs: stale.shot.captureMs,
          cached: true,
          stale: true,
          ageMs: Date.now() - stale.at,
          error: err.message,
        };
      }
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, `截屏失败：${err.message}`);
    } finally {
      this.releaseShotSlot();
    }
  }

  async action(deviceId, action, leaseId) {
    const dev = this.requireOnline(deviceId);
    const lease = this.authorize(deviceId, leaseId);
    const provider = this.providerOf(dev);
    const started = performance.now();
    const detail = describeAction(action);
    this.invalidateShot(deviceId);
    try {
      const result = await provider.action(deviceId, action, dev);
      this.invalidateShot(deviceId);
      const ms = Math.max(1, Math.round(performance.now() - started));
      dev.metrics.actionMs = ms;
      dev.metrics.actions += 1;
      dev.lastError = null;
      this.audit(`control.${action.type}`, {
        deviceId,
        actor: lease.holder,
        detail: result.detail || detail,
        durationMs: ms,
      });
      return { ok: true, detail: result.detail || detail, durationMs: ms, action };
    } catch (err) {
      this.invalidateShot(deviceId);
      const ms = Math.max(1, Math.round(performance.now() - started));
      this.audit(`control.${action.type}`, {
        deviceId,
        actor: lease.holder,
        ok: false,
        detail: `${detail} 失败：${err.message}`,
        durationMs: ms,
      });
      if (err.status) throw err;
      throw new HttpError(502, `执行失败：${err.message}`);
    }
  }
}

module.exports = { DevicePool, HttpError };
