'use strict';

// 本机 HTTP/HTTPS 抓包代理（每台设备抓包会话一个实例，监听 127.0.0.1 随机端口）。
// 手机通过 adb reverse 把 127.0.0.1:<devicePort> 反连到本代理：
//   - 明文 HTTP：完整记录方法 / URL / 状态 / 头 / 正文预览
//   - HTTPS CONNECT：MITM 模式用本机 CA 签发叶子证书解密（信任用户 CA 的 App 可看到内容）；
//     App 拒绝证书时自动降级为透明隧道并记住该域名，后续只记录域名与流量，不阻断 App 网络
//   - mode=tunnel 或域名在直通列表：直接透传，仅记录 CONNECT 域名、流量与耗时

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { performance } = require('node:perf_hooks');

const { HOP_BY_HOP, isTextual, splitHostPort, makeCollector, decodePreview } = require('./net-proxy-util');
const { tunnelConnect, proxyUpgrade, innerUpgrade } = require('./net-proxy-tunnel');

class NetProxy {
  constructor({ store, deviceId, mode = 'mitm', bypass = [], getApp = null, ca = null, logger = console, previewBytes = 4096 }) {
    this.store = store;
    this.deviceId = deviceId;
    this.mode = mode === 'tunnel' ? 'tunnel' : 'mitm';
    this.ca = ca;
    this.getApp = getApp;
    this.logger = logger;
    this.previewBytes = Math.max(0, Math.min(65536, Number(previewBytes) || 4096));
    this.bypass = new Set();
    for (const item of bypass || []) this.addBypass(item);
    this.port = 0;
    this.server = null;
    this.innerServer = null;
    this.sockets = new Set();
    this.stopped = false;
    this.stats = { http: 0, https: 0, tunnel: 0, tlsFailed: 0 };
  }

  addBypass(raw) {
    let s = String(raw || '').trim().toLowerCase();
    if (s.startsWith('*.')) s = s.slice(2);
    if (s.startsWith('.')) s = s.slice(1);
    if (s && /^[a-z0-9.\-:]+$/.test(s)) this.bypass.add(s);
  }

  shouldBypass(host) {
    const h = String(host || '').toLowerCase();
    for (const s of this.bypass) {
      if (h === s || h.endsWith(`.${s}`)) return true;
    }
    return false;
  }

  track(socket) {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
  }

  appSnapshot() {
    const app = this.getApp ? this.getApp() : null;
    return app && app.package ? { package: app.package, at: app.at || Date.now() } : null;
  }

  record(entry) {
    if (this.stopped) return null;
    return this.store.add({ deviceId: this.deviceId, ...entry });
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this.handleHttp(req, res, null));
      this.server.on('connection', (socket) => this.track(socket));
      this.server.on('connect', (req, socket, head) => {
        socket.on('error', () => {});
        this.handleConnect(req, socket, head).catch((err) => {
          this.logger.warn(`[net] CONNECT 处理失败：${err.message}`);
          try {
            socket.destroy();
          } catch {
            /* ignore */
          }
        });
      });
      this.server.on('upgrade', (req, socket, head) => proxyUpgrade(this, req, socket, head));
      this.server.on('clientError', (_err, socket) => {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      });
      this.innerServer = http.createServer((req, res) => {
        const meta = req.socket && req.socket.__mitm;
        if (!meta) {
          res.writeHead(502);
          res.end('missing mitm context');
          return;
        }
        this.handleHttp(req, res, meta);
      });
      this.innerServer.on('upgrade', (req, socket, head) => innerUpgrade(this, req, socket, head));
      this.innerServer.on('clientError', (_err, socket) => {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      });
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.removeListener('error', reject);
        this.port = this.server.address().port;
        resolve(this.port);
      });
    });
  }

  async stop() {
    this.stopped = true;
    for (const socket of [...this.sockets]) {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    }
    this.sockets.clear();
    const close = (srv) =>
      new Promise((resolve) => {
        if (!srv) return resolve();
        try {
          srv.close(() => resolve());
        } catch {
          resolve();
        }
      });
    await Promise.all([close(this.server), close(this.innerServer)]);
    this.server = null;
    this.innerServer = null;
  }

  // ---------- 明文 HTTP / MITM 内层 HTTP ----------

  handleHttp(req, res, meta) {
    let scheme = 'http';
    let host = '';
    let port = 80;
    let targetPath = req.url || '/';
    if (meta) {
      scheme = 'https';
      host = meta.host;
      port = meta.port || 443;
    } else {
      let parsed = null;
      try {
        parsed = new URL(req.url);
      } catch {
        /* 非绝对 URL：退回 Host 头 */
      }
      if (parsed && /^https?:$/.test(parsed.protocol)) {
        scheme = parsed.protocol.slice(0, -1);
        host = parsed.hostname.toLowerCase();
        port = Number(parsed.port) || (scheme === 'https' ? 443 : 80);
        targetPath = `${parsed.pathname}${parsed.search}`;
      } else {
        const hp = splitHostPort(String(req.headers.host || ''), 80);
        if (!hp) {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('DeviceDock 代理：缺少目标主机');
          return;
        }
        host = hp.host;
        port = hp.port || 80;
        scheme = port === 443 ? 'https' : 'http';
        targetPath = req.url || '/';
      }
    }

    const started = performance.now();
    const ts = Date.now();
    const app = this.appSnapshot();
    const rawLimit = Math.max(this.previewBytes * 8, 65536);
    const reqPrev = makeCollector(this.previewBytes);
    const resRaw = makeCollector(rawLimit);
    const captureReqBody = this.previewBytes > 0 && isTextual(req.headers['content-type']);
    let reqBytes = 0;
    let resBytes = 0;
    let status = null;
    let resHeaders = {};
    let contentType = '';
    let finished = false;

    const finalize = (error) => {
      if (finished) return;
      finished = true;
      const resPreview =
        error && !resBytes ? null : decodePreview(resRaw.raw(), resHeaders['content-encoding'], this.previewBytes);
      const reqPreview = captureReqBody
        ? decodePreview(reqPrev.raw(), req.headers['content-encoding'], this.previewBytes)
        : null;
      if (scheme === 'https') this.stats.https += 1;
      else this.stats.http += 1;
      this.record({
        ts,
        app,
        kind: scheme === 'https' ? 'https' : 'http',
        method: req.method,
        scheme,
        host,
        port,
        path: targetPath,
        url: `${scheme}://${host}${
          (scheme === 'http' && port === 80) || (scheme === 'https' && port === 443) ? '' : `:${port}`
        }${targetPath}`,
        status,
        statusText: status ? http.STATUS_CODES[status] || '' : '',
        durationMs: Math.max(0, Math.round(performance.now() - started)),
        reqBytes,
        resBytes,
        contentType,
        reqContentType: String(req.headers['content-type'] || ''),
        reqHeaders: { ...req.headers },
        resHeaders: { ...resHeaders },
        reqPreview: reqPreview || null,
        resPreview: resPreview || null,
        error: error || null,
      });
    };

    const upHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (HOP_BY_HOP.has(k)) continue;
      upHeaders[k] = v;
    }
    if (!upHeaders.host) upHeaders.host = port === 80 || port === 443 ? host : `${host}:${port}`;

    const mod = scheme === 'https' ? https : http;
    const options = {
      host,
      port,
      method: req.method,
      path: targetPath,
      headers: upHeaders,
      rejectUnauthorized: false,
      timeout: 30000,
    };
    if (scheme === 'https' && !net.isIP(host)) options.servername = host;

    const upstream = mod.request(options, (ures) => {
      status = ures.statusCode;
      resHeaders = ures.headers;
      contentType = String(ures.headers['content-type'] || '');
      const captureBody = this.previewBytes > 0 && isTextual(contentType);
      const outHeaders = {};
      for (const [k, v] of Object.entries(ures.headers)) {
        if (HOP_BY_HOP.has(k)) continue;
        outHeaders[k] = v;
      }
      try {
        res.writeHead(status, outHeaders);
      } catch {
        /* 客户端已断开 */
      }
      ures.on('data', (chunk) => {
        resBytes += chunk.length;
        if (captureBody) resRaw.push(chunk);
      });
      ures.on('end', () => finalize(null));
      ures.on('error', (err) => {
        try {
          res.destroy();
        } catch {
          /* ignore */
        }
        finalize(err.message);
      });
      ures.pipe(res);
    });

    upstream.on('timeout', () => upstream.destroy(new Error('上游响应超时（30s）')));
    upstream.on('error', (err) => {
      if (!res.headersSent) {
        try {
          res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(`DeviceDock 代理转发失败：${err.message}`);
        } catch {
          /* ignore */
        }
      } else {
        try {
          res.destroy();
        } catch {
          /* ignore */
        }
      }
      finalize(err.message);
    });
    res.on('close', () => {
      if (!finished) finalize(null);
    });
    req.on('data', (chunk) => {
      reqBytes += chunk.length;
      if (captureReqBody) reqPrev.push(chunk);
    });
    req.on('error', () => {});
    req.pipe(upstream);
  }

  // ---------- HTTPS CONNECT ----------

  async handleConnect(req, clientSocket, head) {
    const target = splitHostPort(req.url, 443);
    if (!target) {
      clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    const { host, port } = target;
    const started = performance.now();
    const ts = Date.now();
    let ctx = null;
    if (this.mode === 'mitm' && this.ca && this.ca.ready && !this.shouldBypass(host)) {
      try {
        ctx = await this.ca.getContext(host);
      } catch {
        ctx = null;
      }
    }
    if (clientSocket.destroyed) return;
    if (!ctx) {
      tunnelConnect(this, host, port, clientSocket, head, started, ts);
      return;
    }
    this.mitm(host, port, ctx, clientSocket, head, started, ts);
  }

  mitm(host, port, ctx, clientSocket, head, started, ts) {
    try {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) clientSocket.unshift(head);
    } catch {
      try {
        clientSocket.destroy();
      } catch {
        /* ignore */
      }
      return;
    }
    let handshook = false;
    let failedHandshake = false;
    let tlsSocket;
    try {
      tlsSocket = new tls.TLSSocket(clientSocket, {
        isServer: true,
        secureContext: ctx,
        ALPNProtocols: ['http/1.1'],
        requestCert: false,
      });
    } catch {
      try {
        clientSocket.destroy();
      } catch {
        /* ignore */
      }
      return;
    }
    this.track(tlsSocket);
    const failHandshake = (code) => {
      if (handshook || failedHandshake) return;
      failedHandshake = true;
      // 客户端拒绝我们的证书（未装 CA / 证书固定）或未完成握手即断开：记录失败并自动直通该域名
      this.stats.tlsFailed += 1;
      this.addBypass(host);
      this.record({
        ts,
        app: this.appSnapshot(),
        kind: 'https',
        method: 'CONNECT',
        scheme: 'https',
        host,
        port,
        path: '',
        url: `https://${host}${port === 443 ? '' : `:${port}`}/`,
        status: null,
        statusText: '',
        durationMs: Math.max(0, Math.round(performance.now() - started)),
        reqBytes: 0,
        resBytes: 0,
        contentType: '',
        reqContentType: '',
        reqHeaders: {},
        resHeaders: {},
        reqPreview: null,
        resPreview: null,
        error: `TLS 握手失败：${code}`,
        note: 'App 可能不信任用户 CA 证书；后续该域名自动直通（仅记录域名与流量）',
      });
      this.logger.warn(`[net] ${host} HTTPS 解密失败（${code}），已自动加入直通列表`);
      try {
        tlsSocket.destroy();
      } catch {
        /* ignore */
      }
      try {
        clientSocket.destroy();
      } catch {
        /* ignore */
      }
    };
    tlsSocket.on('error', (err) => {
      if (handshook) {
        try {
          tlsSocket.destroy();
        } catch {
          /* ignore */
        }
        return;
      }
      failHandshake((err && (err.code || err.message)) || 'TLS_ERROR');
    });
    tlsSocket.on('secure', () => {
      handshook = true;
    });
    tlsSocket.on('close', () => {
      if (!handshook) failHandshake('CLIENT_CLOSED_BEFORE_HANDSHAKE');
    });
    tlsSocket.__mitm = { host, port };
    this.innerServer.emit('connection', tlsSocket);
  }
}

module.exports = { NetProxy, splitHostPort, isTextual };
