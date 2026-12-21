'use strict';

const { validateAction } = require('./actions');
const { HttpError } = require('./pool');

const MAX_BODY = 256 * 1024;

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new HttpError(400, '请求体必须是 JSON 对象'));
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, '请求体不是合法 JSON'));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function createApi({ pool, providers, config, hub, logbook, capture, identity, switchAdbProfile, startScan, scanInfo }) {
  const startedAt = Date.now();

  function requireCapture() {
    if (!capture || !capture.enabled) throw new HttpError(503, '网络抓包功能已关闭（DOCK_NET=0）');
    return capture;
  }

  async function health() {
    const adb = providers.find((p) => p.name === 'adb');
    return {
      ok: true,
      name: 'DeviceDock',
      version: config.version,
      demo: config.demo,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      adb: {
        available: Boolean(adb && adb.available),
        path: adb ? adb.adb : null,
        version: adb ? adb.version : null,
        error: adb ? adb.lastError : '未启用 adb 通道',
        profile: identity ? identity.describeActive() : null,
        switching: identity ? identity.switching : false,
        managed: identity ? identity.managed : false,
      },
      scan: typeof scanInfo === 'function' ? scanInfo() : { started: true, gate: false, scannedAt: pool.lastRefreshAt || null },
      stream: {
        enabled: Boolean(adb && adb.supportsStream),
        ffmpeg: adb ? adb.ffmpeg : null,
        fps: config.streamFps,
        maxSessions: config.streamMaxSessions,
      },
      scrcpy: {
        enabled: Boolean(adb && adb.supportsScrcpy),
        server: adb ? adb.scrcpyServer : null,
        version: adb ? adb.scrcpyVersion : null,
        maxSize: config.scrcpyMaxSize,
        fps: config.scrcpyMaxFps,
      },
      net: capture
        ? {
            enabled: capture.enabled,
            devicePort: capture.devicePort,
            caReady: Boolean(capture.ca.ready),
            openssl: capture.ca.openssl || null,
            error: capture.ca.error || null,
            captureEnabled: config.captureEnabled !== false,
            mitmAvailable: Boolean(capture.mitm && capture.mitm.available),
            mitmBin: (capture.mitm && capture.mitm.bin) || null,
          }
        : { enabled: false, devicePort: null, caReady: false, openssl: null, error: '未初始化' },
      providers: providers.map((p) => ({ name: p.name, available: p.name !== 'adb' || Boolean(p.available), lastError: p.lastError || null })),
      lastRefreshAt: pool.lastRefreshAt,
    };
  }

  async function connect(body) {
    const address = String(body.address || '').trim();
    if (!/^[a-zA-Z0-9.\-:\[\]]+$/.test(address) || !address.includes(':')) {
      throw new HttpError(400, '地址格式应为 IP:端口，例如 192.168.1.20:5555');
    }
    const adb = providers.find((p) => p.name === 'adb');
    if (!adb || !adb.available) throw new HttpError(400, 'adb 不可用，无法发起无线连接');
    try {
      const output = await adb.connect(address);
      let devices;
      if (typeof startScan === 'function') devices = (await startScan({ ensureAdb: false })).devices;
      else {
        await pool.refresh();
        devices = pool.listDevices();
      }
      return { ok: true, output, scan: typeof scanInfo === 'function' ? scanInfo() : undefined, devices };
    } catch (err) {
      throw new HttpError(502, `连接失败：${err.message}`);
    }
  }

  const routes = [
    {
      method: 'GET',
      pattern: /^\/api\/adb\/profiles$/,
      handle: async () => {
        if (!identity) throw new HttpError(503, 'adb 授权身份模块不可用');
        return {
          status: 200,
          body: {
            activeId: identity.activeId,
            active: identity.describeActive(),
            switching: identity.switching,
            managed: identity.managed,
            profiles: identity.listProfiles(),
          },
        };
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/adb\/profiles\/select$/,
      handle: async ({ req }) => {
        if (!identity || typeof switchAdbProfile !== 'function') {
          throw new HttpError(503, 'adb 授权身份模块不可用');
        }
        const body = await readJson(req);
        const result = await switchAdbProfile({
          id: String(body.id || 'system'),
          customHome: body.customHome ? String(body.customHome) : undefined,
        });
        // 首次选择身份后立即进入扫描流程（启动门控）；已扫描时 startScan 只做一次刷新
        if (typeof startScan === 'function') {
          await startScan({ ensureAdb: result.changed === false });
        }
        return {
          status: 200,
          body: {
            ...result,
            activeId: identity.activeId,
            scan: typeof scanInfo === 'function' ? scanInfo() : undefined,
            devices: pool.listDevices(),
          },
        };
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/adb\/refresh$/,
      handle: async () => {
        if (typeof startScan === 'function') await startScan();
        else await pool.refresh();
        return {
          status: 200,
          body: {
            ok: true,
            active: identity ? identity.describeActive() : null,
            scan: typeof scanInfo === 'function' ? scanInfo() : undefined,
            devices: pool.listDevices(),
          },
        };
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/health$/,
      handle: async () => ({ status: 200, body: await health() }),
    },
    {
      method: 'GET',
      pattern: /^\/api\/devices$/,
      handle: async () => ({ status: 200, body: { devices: pool.listDevices(), serverTime: Date.now() } }),
    },
    {
      method: 'POST',
      pattern: /^\/api\/devices\/connect$/,
      handle: async ({ req }) => ({ status: 200, body: await connect(await readJson(req)) }),
    },
    {
      method: 'GET',
      pattern: /^\/api\/devices\/([^/]+)\/screen$/,
      handle: async ({ res, params, url }) => {
        const dev = pool.requireOnline(params[0]);
        const provider = pool.providerOf(dev);
        // 支持 scrcpy 的真机禁止被旧版页面用截图轮询（每次 8s 超时会拖死界面）：
        // 新版前端若确需兜底截图会显式带 fallback=1；旧页面不带则快速返回提示，让其刷新。
        if (provider && provider.supportsScrcpy && url.searchParams.get('fallback') !== '1') {
          throw new HttpError(
            409,
            '该设备已启用 scrcpy WebSocket 低延迟通道，截图轮询已停用；请强制刷新页面（Cmd+Shift+R）加载新版前端',
          );
        }
        const shot = await pool.screenshot(params[0], { preview: url.searchParams.get('preview') !== '0' });
        res.writeHead(200, {
          'Content-Type': shot.mime,
          'Cache-Control': 'no-store',
          'X-Dock-Width': String(shot.width),
          'X-Dock-Height': String(shot.height),
          'X-Dock-Capture-Ms': String(shot.captureMs),
          'X-Dock-Shot': shot.stale ? 'stale' : shot.cached ? 'cached' : 'fresh',
          'X-Dock-Shot-Age-Ms': String(shot.ageMs || 0),
        });
        res.end(shot.buffer);
        return null;
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/devices\/([^/]+)\/stream$/,
      handle: async ({ req, res, params }) => {
        const deviceId = params[0];
        const dev = pool.requireOnline(deviceId);
        const provider = pool.providerOf(dev);
        const spec = provider.createStreamSpec ? provider.createStreamSpec(dev) : null;
        if (!spec) throw new HttpError(400, '该设备不支持实时流，请使用截图轮询');
        if (hub.activeCount(deviceId) >= config.streamMaxSessions) {
          throw new HttpError(429, '观看实时流的会话过多，请稍后重试');
        }
        hub.open({ deviceId, spec, res, req });
        return null;
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/devices\/([^/]+)\/lease$/,
      handle: async ({ req, params }) => {
        const body = await readJson(req);
        const lease = pool.lease(params[0], { holder: body.holder, ttlSec: body.ttlSec });
        return { status: 200, body: { lease, device: pool.getDevice(params[0]) } };
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/devices\/([^/]+)\/release$/,
      handle: async ({ req, params }) => {
        const body = await readJson(req);
        const result = pool.release(params[0], { leaseId: body.leaseId, holder: body.holder });
        if (result.released && capture) await capture.stopForRelease(params[0]);
        return { status: 200, body: { ...result, device: pool.getDevice(params[0]) } };
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/devices\/([^/]+)\/action$/,
      handle: async ({ req, params }) => {
        const deviceId = params[0];
        const body = await readJson(req);
        const leaseId = body.leaseId || req.headers['x-dock-lease'];
        const device = pool.requireDevice(deviceId);
        const action = validateAction(body, device);
        const result = await pool.action(deviceId, action, leaseId);
        return { status: 200, body: result };
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/audit$/,
      handle: async ({ url }) => {
        const limit = url.searchParams.get('limit');
        return { status: 200, body: { entries: pool.recentAudit(limit) } };
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/logs$/,
      handle: async ({ url }) => {
        const after = url.searchParams.get('after');
        const limit = url.searchParams.get('limit');
        const entries = logbook ? logbook.list({ afterId: after, limit: limit || 200 }) : [];
        return { status: 200, body: { entries, now: Date.now() } };
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/certs$/,
      handle: async () => {
        const net = requireCapture();
        return {
          status: 200,
          body: {
            certs: net.certs.list(),
            captureEnabled: config.captureEnabled !== false,
            mitm: { available: net.mitm.available, bin: net.mitm.bin || null },
          },
        };
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/certs\/([^/]+)\/ca\.crt$/,
      handle: async ({ res, params }) => {
        const net = requireCapture();
        const appId = params[0];
        let file;
        try {
          file = net.certs.caCertPath(appId);
        } catch (err) {
          throw new HttpError(err.status || 404, err.message);
        }
        const pem = require('node:fs').readFileSync(file);
        const safe = String(appId).replace(/[^a-zA-Z0-9_-]/g, '_');
        res.writeHead(200, {
          'Content-Type': 'application/x-x509-ca-cert',
          'Content-Disposition': `attachment; filename="DeviceDock-${safe}-CA.crt"`,
          'Cache-Control': 'no-store',
          'Content-Length': pem.length,
        });
        res.end(pem);
        return null;
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/network\/ca\.crt$/,
      handle: async ({ res }) => {
        const net = requireCapture();
        if (!net.ca.ready || !net.ca.caCertPath) {
          throw new HttpError(503, `CA 证书未就绪：${net.ca.error || '本机缺少 openssl'}`);
        }
        const pem = require('node:fs').readFileSync(net.ca.caCertPath);
        res.writeHead(200, {
          'Content-Type': 'application/x-x509-ca-cert',
          'Content-Disposition': 'attachment; filename="DeviceDock-CA.crt"',
          'Cache-Control': 'no-store',
          'Content-Length': pem.length,
        });
        res.end(pem);
        return null;
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/devices\/([^/]+)\/network$/,
      handle: async ({ url, params }) => {
        const net = requireCapture();
        const after = url.searchParams.get('after');
        const limit = url.searchParams.get('limit');
        return { status: 200, body: net.list(params[0], { afterId: after, limit: limit || 200 }) };
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/devices\/([^/]+)\/network\/start$/,
      handle: async ({ req, params }) => {
        const net = requireCapture();
        const body = await readJson(req);
        const leaseId = body.leaseId || req.headers['x-dock-lease'];
        return {
          status: 200,
          body: await net.start(params[0], {
            leaseId,
            mode: body.mode,
            bypass: body.bypass,
            appId: body.appId,
            launch: body.launch,
          }),
        };
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/devices\/([^/]+)\/network\/stop$/,
      handle: async ({ req, params }) => {
        const net = requireCapture();
        const body = await readJson(req);
        const leaseId = body.leaseId || req.headers['x-dock-lease'];
        return { status: 200, body: await net.stop(params[0], { leaseId, reason: 'manual' }) };
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/devices\/([^/]+)\/network\/clear$/,
      handle: async ({ req, params }) => {
        const net = requireCapture();
        const body = await readJson(req);
        const leaseId = body.leaseId || req.headers['x-dock-lease'];
        return { status: 200, body: net.clear(params[0], { leaseId }) };
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/devices\/([^/]+)\/network\/export$/,
      handle: async ({ res, url, params }) => {
        const net = requireCapture();
        const format = url.searchParams.get('format') === 'json' ? 'json' : 'har';
        const data = net.exportData(params[0], format);
        const body = Buffer.from(data.body, 'utf8');
        res.writeHead(200, {
          'Content-Type': data.contentType,
          'Content-Disposition': `attachment; filename="${data.filename}"`,
          'Cache-Control': 'no-store',
          'Content-Length': body.length,
          'X-Dock-Export-Count': String(data.count),
        });
        res.end(body);
        return null;
      },
    },
  ];

  // 切换 adb 授权身份期间拒绝会触发 adb 调用的接口，避免 adb 客户端在 server 切换窗口内
  // 自动拉起旧身份 server（多 server 抢 USB 设备会导致部分设备 read failed 失联）。
  const ADB_BUSY_PATHS = [
    /^\/api\/devices\/connect$/,
    /^\/api\/devices\/[^/]+\/(screen|stream|action|lease|release|network\/(start|stop|clear))$/,
    /^\/api\/adb\/refresh$/,
  ];

  return async function handleApi(req, res, url) {
    const pathname = url.pathname;
    if (identity && identity.switching && ADB_BUSY_PATHS.some((re) => re.test(pathname))) {
      sendJson(res, 409, { error: '正在切换 adb 授权身份，请稍候再试' });
      return;
    }
    for (const route of routes) {
      if (route.method !== req.method) continue;
      const match = route.pattern.exec(pathname);
      if (!match) continue;
      try {
        const params = match.slice(1).map((part) => decodeURIComponent(part));
        const result = await route.handle({ req, res, url, params });
        if (result) sendJson(res, result.status, result.body);
      } catch (err) {
        const status = err.status || 500;
        if (status >= 500) console.error(`[api] ${req.method} ${pathname} →`, err);
        if (res.headersSent) {
          res.end();
          return;
        }
        sendJson(res, status, { error: err.message || '服务器内部错误', ...(err.extra || {}) });
      }
      return;
    }
    sendJson(res, 404, { error: `接口不存在：${req.method} ${pathname}` });
  };
}

module.exports = { createApi, sendJson, readJson };
