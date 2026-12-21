'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const config = require('./config');
const { AdbProvider, findAdb } = require('./adb-provider');
const { AdbIdentity } = require('./adb-identity');
const { DemoProvider } = require('./demo-provider');
const { DevicePool } = require('./pool');
const { createApi, sendJson } = require('./api');
const { StreamHub } = require('./stream');
const { ScrcpyHub } = require('./scrcpy-session');
const { acceptWebSocket } = require('./ws');
const { validateAction } = require('./actions');
const { startAdbWatchdog } = require('./adb-watchdog');
const { NetCapture } = require('./net-capture');
const { LogBook, createLogger } = require('./logbook');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: '不支持的请求方法' });
    return;
  }
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.join(config.webDir, path.normalize(safePath));
  if (!filePath.startsWith(config.webDir)) {
    sendJson(res, 403, { error: '禁止访问' });
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      sendJson(res, 404, { error: '页面不存在' });
      return;
    }
    const type = MIME[path.extname(filePath)] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'Content-Length': data.length,
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

async function buildContext({ logger = console } = {}) {
  const providers = [];

  const adbPath = findAdb(config.adbPath);
  const identity = new AdbIdentity({ config, logger });
  await identity.init();
  identity.adbPath = adbPath;
  if (adbPath && !config.demo && !config.startupGate) {
    try {
      await identity.ensureServer();
    } catch (err) {
      logger.warn(`[adb-identity] 启动 adb server 失败：${err.message}`);
    }
  }
  const activeProfile = identity.describeActive();
  logger.log(
    `[dock] adb 授权身份: ${activeProfile.label}${activeProfile.keyFingerprint ? ` · 指纹 ${activeProfile.keyFingerprint}` : ''} · ${activeProfile.homeShort || activeProfile.home}`,
  );

  if (adbPath) {
    const adb = new AdbProvider(adbPath, identity);
    const ok = await adb.init();
    if (ok) adb.initStream(config);
    providers.push(adb);
    logger.log(`[dock] adb: ${ok ? `就绪 (${adb.version})` : `初始化失败 (${adb.lastError})`} · ${adbPath}`);
    if (ok) {
      logger.log(
        `[dock] 实时画面: ${
          adb.supportsStream
            ? `screenrecord + ffmpeg → MJPEG · ${config.streamFps}fps · ${config.streamWidth}px 宽`
            : 'ffmpeg 不可用或已禁用，使用截图轮询（较慢）'
        }`,
      );
      logger.log(
        `[dock] scrcpy 低延迟通道: ${
          adb.supportsScrcpy
            ? `就绪 (v${adb.scrcpyVersion}) · ${adb.scrcpyServer}`
            : '未找到 scrcpy-server（可 brew install scrcpy 或设置 DOCK_SCRCPY_SERVER），将使用回退方案'
        }`,
      );
    }
  } else {
    logger.warn('[dock] 未找到 adb：真机通道不可用（可设置 DOCK_ADB 或在 PATH 中提供 adb）');
  }

  if (config.demo) {
    const demo = new DemoProvider();
    await demo.init();
    providers.push(demo);
    logger.log('[dock] 演示设备: 已启用 (DEMO-0001)');
  }

  const pool = new DevicePool({ providers, config, logger });
  return { providers, pool, identity };
}

async function main() {
  const logbook = new LogBook();
  const logger = createLogger({ logbook });
  const { providers, pool, identity } = await buildContext({ logger });
  const capture = new NetCapture({ pool, config, logger });
  await capture.ready();
  if (capture.enabled) {
    logger.log(
      `[dock] 手机网络抓包: ${
        capture.ca.ready
          ? `HTTPS 解密可用（手机代理 127.0.0.1:${config.netDevicePort}）`
          : `仅记录域名（${capture.ca.error || 'CA 未就绪'}）`
      }`,
    );
    if (config.captureEnabled !== false) {
      const apps = capture.certs
        .list()
        .map((c) => (c.error ? `${c.appId}（未就绪：${c.error}）` : c.name))
        .join('、');
      logger.log(
        `[dock] 专用 CA 抓包: ${
          capture.mitm.available
            ? `mitmdump 就绪（${capture.mitm.bin}）· ${apps}`
            : '未找到 mitmdump（brew install mitmproxy 或 ~/.device-dock/mitm/bin/mitmdump），按 App 抓包不可用'
        }`,
      );
    }
  }
  // 设备从离线恢复上线时复查是否残留抓包代理：离线期间停止抓包无法恢复手机代理，
  // 而重新枚举后 adb reverse 已被系统清除，手机 http_proxy 仍指向 127.0.0.1:8790 会打不开网页。
  pool.onDeviceOnline = (dev) => capture.cleanStaleProxyFor(dev);
  const hub = new StreamHub({ pool, config, logger });
  const scrcpyHub = new ScrcpyHub({ pool, config, logger });
  const adbProv = providers.find((p) => p.name === 'adb');
  if (adbProv && adbProv.setScrcpyHub) adbProv.setScrcpyHub(scrcpyHub);

  // 启动门控：先启动服务，等用户在页面选择 adb 授权身份并点击扫描后，再启动 adb server、
  // 发现设备并开始轮询/看门狗/抓包代理恢复。DOCK_STARTUP_GATE=0 时保持启动即自动扫描。
  let scanStarted = !config.startupGate;
  let watchdog = null;
  const watchdogOptions = {
    providers,
    pool,
    config,
    logger,
    onRecover: (runs) => {
      pool.audit('adb.recovered', { detail: `adb 列表为空，自动重启 adb 服务（第 ${runs} 次）` });
    },
  };
  // adb server 若被外部（如系统默认身份）重启，所有设备会停在 unauthorized；
  // 刷新后如发现未授权设备，自动按当前授权身份重启 adb server 再刷新一次。
  async function refreshPoolWithIdentityGuard() {
    await pool.refresh();
    const unauthorized = pool.listDevices().filter((d) => d.state === 'unauthorized' && d.provider === 'adb');
    if (!unauthorized.length || !identity || !adbProv || !adbProv.available || identity.switching) return;
    if (!identity.activeId || identity.activeId === 'system') return;
    const active = identity.describeActive();
    logger.warn(`[adb-identity] 检测到 ${unauthorized.length} 台设备未授权（adb server 非「${active.label}」身份），自动重启 adb server 后重试`);
    try {
      await identity.ensureServer();
      await pool.refresh();
      pool.audit('adb.identity-recovered', { detail: `检测到 ${unauthorized.length} 台未授权设备，已按「${active.label}」重启 adb server` });
    } catch (err) {
      logger.warn(`[adb-identity] 自动重启 adb server 失败：${err.message}`);
    }
  }

  if (scanStarted) {
    await refreshPoolWithIdentityGuard();
    pool.start();
    await capture.recoverStaleProxy();
    watchdog = startAdbWatchdog(watchdogOptions);
  }

  async function startScan({ ensureAdb = true } = {}) {
    if (!scanStarted) {
      if (config.startupGate && ensureAdb && adbProv && adbProv.available && identity) {
        try {
          await identity.ensureServer();
        } catch (err) {
          logger.warn(`[adb-identity] 扫描前启动 adb server 失败：${err.message}`);
        }
      }
      await refreshPoolWithIdentityGuard();
      scanStarted = true;
      pool.start();
      if (!watchdog) watchdog = startAdbWatchdog(watchdogOptions);
      await capture.recoverStaleProxy();
      const devices = pool.listDevices();
      const online = devices.filter((d) => d.online).length;
      logger.log(`[dock] 扫描完成：${online} 台在线 / 共 ${devices.length} 台设备`);
      return { started: true, devices };
    }
    await refreshPoolWithIdentityGuard();
    return { started: true, devices: pool.listDevices() };
  }

  function scanInfo() {
    return {
      started: scanStarted,
      gate: Boolean(config.startupGate),
      scannedAt: pool.lastRefreshAt || null,
    };
  }

  if (!scanStarted) {
    logger.log('[dock] 等待在页面选择 adb 授权身份并扫描设备（DOCK_STARTUP_GATE=0 可跳过）');
  }

  async function switchAdbProfile(ref) {
    if (!adbProv || !adbProv.available) {
      throw Object.assign(new Error('adb 不可用，无法切换授权身份'), { status: 400 });
    }
    identity.adbPath = adbProv.adb;
    return identity.switch(ref, {
      stopSessions: async () => {
        scrcpyHub.stopAll();
        hub.stopAll();
        await Promise.resolve(capture.stopAll()).catch(() => {});
        pool.clearLeases('切换 adb 授权身份');
      },
      pausePool: async () => {
        pool.stop();
        if (pool.refreshing) await pool.refreshing.catch(() => {});
      },
      drainAdb: () => adbProv.waitIdle(6000),
      resumePool: () => {
        if (scanStarted) pool.start();
      },
      refreshPool: () => (scanStarted ? pool.refresh() : Promise.resolve()),
      onAudit: (action, fields) => pool.audit(action, fields),
    });
  }

  const handleApi = createApi({
    pool,
    providers,
    config,
    hub,
    logbook,
    capture,
    identity,
    switchAdbProfile,
    startScan,
    scanInfo,
  });

  const server = http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      sendJson(res, 400, { error: '非法请求地址' });
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      handleApi(req, res, url);
      return;
    }
    serveStatic(req, res, url.pathname);
  });

  server.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      socket.destroy();
      return;
    }
    const m = /^\/api\/devices\/([^/]+)\/ws$/.exec(url.pathname);
    if (!m || identity.switching) {
      socket.write(`HTTP/1.1 ${m ? '409 Conflict' : '404 Not Found'}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    const deviceId = decodeURIComponent(m[1]);
    let dev;
    let provider;
    try {
      dev = pool.requireOnline(deviceId);
      provider = pool.providerOf(dev);
    } catch (err) {
      logger.warn(`[scrcpy] WebSocket 拒绝 ${deviceId}：${err.message}`);
      socket.write(`HTTP/1.1 ${err.status || 409} Conflict\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    if (!provider.supportsScrcpy) {
      logger.warn(`[scrcpy] WebSocket 拒绝 ${deviceId}：scrcpy-server 不可用`);
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const ws = acceptWebSocket(req, socket, head);
    if (!ws) return;
    logger.log(`[scrcpy] ${dev.label}（${deviceId}）WebSocket 观看端接入`);
    const session = scrcpyHub.open({
      deviceId,
      device: dev,
      adb: provider.adb,
      env: provider.adbEnv(),
      serverPath: provider.scrcpyServer,
      version: provider.scrcpyVersion,
      ws,
    });

    ws.on('text', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      try {
        if (msg.type === 'reset-video') {
          // 观看端解码器重建（如硬件解码切软件）时按需请求新的关键帧
          session.requestKeyFrame?.();
          return;
        }
        if (msg.type === 'touch') {
          pool.authorize(deviceId, msg.leaseId);
          const sw = dev.props ? dev.props.width : 0;
          const sh = dev.props ? dev.props.height : 0;
          session.injectTouch(Number(msg.action), BigInt(msg.pointerId ?? 1), Number(msg.x), Number(msg.y), sw, sh);
          return;
        }
        const action = validateAction(msg, dev);
        const result = await pool.action(deviceId, action, msg.leaseId);
        if (msg.reqId !== undefined) ws.sendText(JSON.stringify({ type: 'ack', reqId: msg.reqId, ok: true, result }));
      } catch (err) {
        if (msg.reqId !== undefined) {
          ws.sendText(JSON.stringify({ type: 'ack', reqId: msg.reqId, ok: false, error: err.message }));
        }
      }
    });
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[dock] 启动失败：端口 ${config.port} 已被占用（${config.host}:${config.port}）`);
      console.error('[dock] 处理方式：停掉占用该端口的旧进程，或换端口启动：DOCK_PORT=8788 npm run demo');
      process.exit(1);
    }
    console.error('[dock] 服务异常：', err);
    process.exit(1);
  });

  server.listen(config.port, config.host, () => {
    logger.log(`[dock] DeviceDock MVP v${config.version} 已启动`);
    logger.log(`[dock] 控制台: http://${config.host}:${config.port}`);
    logger.log(`[dock] 数据目录: ${config.dataDir}`);
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.log('[dock] 正在退出…');
    watchdog?.stop();
    scrcpyHub.stopAll();
    hub.stopAll();
    pool.stop();
    Promise.resolve(capture.stopAll())
      .catch(() => {})
      .finally(() => {
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 2000).unref();
      });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[dock] 启动失败：', err);
    process.exit(1);
  });
}

module.exports = { main, serveStatic };
