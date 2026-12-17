'use strict';

// 手机网络抓包会话管理：
//   开启 = 启动本机抓包代理 + adb reverse 反连 + 写入手机全局 http_proxy（需持有设备租约）
//   停止 = 关闭代理 + 恢复手机原代理设置 + 移除 reverse（手动/释放/租约到期/设备离线/服务退出均会触发）
// 抓包期间周期采集手机前台 App 包名，归到请求记录上，便于按 App 排查。

const path = require('node:path');

const { NetworkStore } = require('./net-store');
const { NetProxy } = require('./net-proxy');
const { CertAuthority } = require('./cert-authority');
const { HttpError } = require('./pool');

const MODE_LABEL = { mitm: 'HTTPS 解密', tunnel: '仅记录域名' };
const REASON_LABEL = {
  manual: '手动停止',
  restart: '重新开始',
  'lease-expired': '租约释放/到期',
  'device-offline': '设备离线',
  shutdown: '服务退出',
};

function normalizeBypass(input) {
  const raw = Array.isArray(input) ? input : String(input || '').split(/[\s,;，]+/);
  const out = [];
  for (const item of raw) {
    let s = String(item || '').trim().toLowerCase();
    if (s.startsWith('*.')) s = s.slice(2);
    if (s.startsWith('.')) s = s.slice(1);
    if (!s || !/^[a-z0-9.\-:]+$/.test(s)) continue;
    if (!out.includes(s)) out.push(s);
    if (out.length >= 100) break;
  }
  return out;
}

class NetCapture {
  constructor({ pool, config, logger = console }) {
    this.pool = pool;
    this.config = config;
    this.logger = logger;
    this.enabled = config.netEnabled !== false;
    this.devicePort = config.netDevicePort || 8790;
    this.maxEntries = config.netMaxEntries || 500;
    this.previewBytes = config.netPreviewBytes == null ? 4096 : config.netPreviewBytes;
    this.appPollMs = config.netAppPollMs || 1500;
    this.stores = new Map();
    this.sessions = new Map();
    this.lastStates = new Map();
    this.ca = new CertAuthority({
      dir: path.join(config.dataDir, 'certs'),
      openssl: config.opensslPath || '',
      logger,
    });
    this.caReadyPromise = this.enabled ? this.ca.init() : Promise.resolve(false);
  }

  async ready() {
    await this.caReadyPromise;
    return this;
  }

  storeOf(deviceId, create = true) {
    let store = this.stores.get(deviceId);
    if (!store && create) {
      store = new NetworkStore({ max: this.maxEntries });
      this.stores.set(deviceId, store);
    }
    return store;
  }

  ensureEnabled() {
    if (!this.enabled) throw new HttpError(503, '网络抓包功能已关闭（DOCK_NET=0）');
  }

  providerSupports(provider) {
    return Boolean(
      provider &&
        typeof provider.setGlobalProxy === 'function' &&
        typeof provider.reverseAdd === 'function',
    );
  }

  state(deviceId) {
    const session = this.sessions.get(deviceId);
    const store = this.storeOf(deviceId, false);
    const last = this.lastStates.get(deviceId) || null;
    const ca = this.ca;
    return {
      active: Boolean(session),
      mode: session ? session.mode : null,
      requestedMode: session ? session.requestedMode : null,
      devicePort: this.devicePort,
      hostPort: session ? session.hostPort : null,
      proxy: `127.0.0.1:${this.devicePort}`,
      startedAt: session ? session.startedAt : null,
      foreground: session && session.foreground && session.foreground.package ? session.foreground.package : null,
      bypass: session ? [...session.proxy.bypass] : [],
      ca: {
        ready: ca.ready,
        fingerprint: ca.fingerprint,
        path: ca.caCertPath || null,
        pushed: session ? Boolean(session.caPushed) : false,
        error: ca.error,
      },
      note: session ? session.note || null : last && last.reason ? `上次停止原因：${REASON_LABEL[last.reason] || last.reason}` : null,
      lastReason: last ? last.reason : null,
      lastRestored: last ? Boolean(last.restored) : null,
      entryCount: store ? store.entries.length : 0,
      stats: session ? { ...session.proxy.stats } : null,
    };
  }

  async start(deviceId, { leaseId, mode = 'mitm', bypass } = {}) {
    this.ensureEnabled();
    const dev = this.pool.requireOnline(deviceId);
    const lease = this.pool.authorize(deviceId, leaseId);
    const provider = this.pool.providerOf(dev);
    if (!this.providerSupports(provider)) throw new HttpError(400, '该设备通道不支持网络抓包');
    if (this.sessions.has(deviceId)) await this.stop(deviceId, { internal: true, reason: 'restart' });

    const store = this.storeOf(deviceId);
    const requestedMode = mode === 'tunnel' ? 'tunnel' : 'mitm';
    let effectiveMode = requestedMode;
    let note = null;
    await this.caReadyPromise;
    if (requestedMode === 'mitm' && !this.ca.ready) {
      effectiveMode = 'tunnel';
      note = `HTTPS 证书工具不可用（${this.ca.error || 'openssl 未就绪'}），已降级为仅记录域名`;
      this.logger.warn(`[net] ${note}`);
    }
    const bypassList = normalizeBypass(bypass);

    let proxy = null;
    let hostPort = 0;
    let previousProxy = null;
    let applied = false;
    try {
      proxy = new NetProxy({
        store,
        deviceId,
        mode: effectiveMode,
        bypass: bypassList,
        getApp: () => {
          const s = this.sessions.get(deviceId);
          return s && s.foreground ? s.foreground : null;
        },
        ca: this.ca,
        logger: this.logger,
        previewBytes: this.previewBytes,
      });
      hostPort = await proxy.start();
      previousProxy = await provider.getGlobalProxy(dev.serial);
      await provider.reverseAdd(dev.serial, this.devicePort, hostPort);
      applied = true;
      await provider.setGlobalProxy(dev.serial, `127.0.0.1:${this.devicePort}`);
    } catch (err) {
      if (proxy) {
        try {
          await proxy.stop();
        } catch {
          /* ignore */
        }
      }
      if (applied) {
        try {
          await provider.reverseRemove(dev.serial, this.devicePort);
        } catch {
          /* ignore */
        }
        try {
          await provider.setGlobalProxy(dev.serial, previousProxy || ':0');
        } catch {
          /* ignore */
        }
      }
      throw new HttpError(502, `开启抓包失败：${err.message}`);
    }

    const session = {
      deviceId,
      serial: dev.serial,
      provider,
      leaseId: lease.id,
      holder: lease.holder,
      mode: effectiveMode,
      requestedMode,
      bypass: bypassList,
      proxy,
      hostPort,
      previousProxy,
      startedAt: Date.now(),
      foreground: null,
      caPushed: false,
      note,
      timers: [],
      polling: false,
    };
    this.sessions.set(deviceId, session);
    this.lastStates.delete(deviceId);

    if (effectiveMode === 'mitm' && this.ca.ready && this.ca.caCertPath && typeof provider.push === 'function') {
      try {
        await provider.push(dev.serial, this.ca.caCertPath, '/sdcard/Download/DeviceDock-CA.crt');
        session.caPushed = true;
      } catch (err) {
        this.logger.warn(`[net] 推送 CA 证书到手机失败：${err.message}`);
      }
    }
    await this.pollForeground(session).catch(() => {});
    const appTimer = setInterval(() => this.pollForeground(session).catch(() => {}), this.appPollMs);
    appTimer.unref?.();
    const watchTimer = setInterval(() => this.watchSession(session), 1000);
    watchTimer.unref?.();
    session.timers.push(appTimer, watchTimer);

    this.pool.audit('net.capture.start', {
      deviceId,
      actor: lease.holder,
      detail: `${MODE_LABEL[effectiveMode]} · 手机代理 127.0.0.1:${this.devicePort}${note ? ` · ${note}` : ''}`,
    });
    this.logger.log(
      `[net] 开始抓包 ${dev.label}（${dev.serial}）· ${MODE_LABEL[effectiveMode]} · 手机代理 127.0.0.1:${this.devicePort}`,
    );
    return this.state(deviceId);
  }

  async pollForeground(session) {
    if (session.polling || typeof session.provider.foregroundPackage !== 'function') return;
    session.polling = true;
    try {
      const pkg = await session.provider.foregroundPackage(session.serial);
      if (pkg) session.foreground = { package: pkg, at: Date.now() };
    } catch {
      /* 忽略前台应用采集失败 */
    } finally {
      session.polling = false;
    }
  }

  watchSession(session) {
    if (this.sessions.get(session.deviceId) !== session) return;
    const dev = this.pool.devices.get(session.deviceId);
    if (!dev || dev.state !== 'online') {
      this.stop(session.deviceId, { internal: true, reason: 'device-offline' }).catch(() => {});
      return;
    }
    const lease = this.pool.activeLease(session.deviceId);
    if (!lease || lease.id !== session.leaseId) {
      this.stop(session.deviceId, { internal: true, reason: 'lease-expired' }).catch(() => {});
    }
  }

  async stop(deviceId, { leaseId, reason = 'manual', internal = false } = {}) {
    const session = this.sessions.get(deviceId);
    if (!session) return this.state(deviceId);
    if (!internal && (!leaseId || leaseId !== session.leaseId)) {
      throw new HttpError(409, '占用凭据无效或已过期，无法停止抓包');
    }
    this.sessions.delete(deviceId);
    for (const t of session.timers) clearInterval(t);
    try {
      await session.proxy.stop();
    } catch (err) {
      this.logger.warn(`[net] 停止抓包代理出错：${err.message}`);
    }
    let restored = false;
    try {
      await session.provider.setGlobalProxy(session.serial, session.previousProxy || ':0');
      if (typeof session.provider.reverseRemove === 'function') {
        await session.provider.reverseRemove(session.serial, this.devicePort);
      }
      restored = true;
    } catch (err) {
      this.logger.warn(`[net] 恢复手机代理失败（设备可能已离线）：${err.message}`);
    }
    this.lastStates.set(deviceId, { reason, stoppedAt: Date.now(), restored });
    const dev = this.pool.devices.get(deviceId);
    const label = REASON_LABEL[reason] || reason;
    this.pool.audit('net.capture.stop', {
      deviceId,
      actor: session.holder,
      ok: restored,
      detail: `${label} · ${restored ? '已恢复手机代理' : '恢复手机代理失败'}`,
    });
    this.logger.log(
      `[net] 停止抓包 ${dev ? dev.label : deviceId} · ${label}${restored ? ' · 已恢复手机代理' : ' · 恢复手机代理失败'}`,
    );
    return this.state(deviceId);
  }

  async stopForRelease(deviceId) {
    if (!this.sessions.has(deviceId)) return;
    await this.stop(deviceId, { internal: true, reason: 'lease-expired' }).catch((err) => {
      this.logger.warn(`[net] 释放设备时停止抓包失败：${err.message}`);
    });
  }

  async stopAll() {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.stop(id, { internal: true, reason: 'shutdown' }).catch(() => {})));
  }

  /** 启动时清理上次异常退出残留的抓包代理（仅清理指向本服务代理地址的设置） */
  async recoverStaleProxy() {
    if (!this.enabled) return;
    await this.caReadyPromise;
    const expected = `127.0.0.1:${this.devicePort}`;
    for (const dev of this.pool.devices.values()) {
      if (dev.provider !== 'adb' || dev.state !== 'online') continue;
      try {
        const provider = this.pool.providerOf(dev);
        if (typeof provider.getGlobalProxy !== 'function') continue;
        const current = await provider.getGlobalProxy(dev.serial);
        if (current !== expected) continue;
        await provider.setGlobalProxy(dev.serial, ':0');
        if (typeof provider.reverseRemove === 'function') await provider.reverseRemove(dev.serial, this.devicePort);
        this.logger.warn(`[net] 检测到 ${dev.label} 残留抓包代理（${current}），已自动清理`);
      } catch {
        /* 忽略单设备清理失败 */
      }
    }
  }

  requireLease(deviceId, leaseId) {
    const lease = this.pool.activeLease(deviceId);
    if (!lease || !leaseId || lease.id !== leaseId) {
      throw new HttpError(409, '占用凭据无效或已过期，请重新占用设备');
    }
    return lease;
  }

  list(deviceId, { afterId = null, limit = 200 } = {}) {
    this.pool.requireDevice(deviceId);
    const store = this.storeOf(deviceId);
    const result = store.list({ afterId, limit });
    return { ...result, capture: this.state(deviceId), serverTime: Date.now() };
  }

  clear(deviceId, { leaseId } = {}) {
    this.ensureEnabled();
    this.pool.requireDevice(deviceId);
    const lease = this.requireLease(deviceId, leaseId);
    const store = this.storeOf(deviceId);
    const epoch = store.clear();
    this.pool.audit('net.capture.clear', { deviceId, actor: lease.holder, detail: '清空网络请求记录' });
    return { ok: true, epoch, capture: this.state(deviceId) };
  }

  exportData(deviceId, format = 'har') {
    const dev = this.pool.requireDevice(deviceId);
    const store = this.storeOf(deviceId, false);
    const entries = store ? store.entries.length : 0;
    const safeId = String(deviceId).replace(/[^a-zA-Z0-9_.-]/g, '_');
    if (format === 'json') {
      const payload = store ? store.exportJson() : { exportedAt: new Date().toISOString(), epoch: 1, total: 0, entries: [] };
      return {
        contentType: 'application/json; charset=utf-8',
        filename: `device-dock-network-${safeId}.json`,
        body: JSON.stringify(payload, null, 2),
        count: entries,
      };
    }
    const har = store
      ? store.exportHar({ deviceId, deviceLabel: dev.label, version: this.config.version })
      : { log: { version: '1.2', creator: { name: 'DeviceDock', version: this.config.version }, pages: [], entries: [] } };
    return {
      contentType: 'application/json; charset=utf-8',
      filename: `device-dock-network-${safeId}.har`,
      body: JSON.stringify(har, null, 2),
      count: entries,
    };
  }
}

module.exports = { NetCapture, normalizeBypass, MODE_LABEL, REASON_LABEL };
