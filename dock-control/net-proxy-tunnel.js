'use strict';

// 抓包代理的透明转发部分：HTTPS CONNECT 隧道、代理 Upgrade(ws://)、MITM 内层 Upgrade(wss://)。
// 只做字节转发与流量统计，不解析内容；WebSocket 帧不解析，仅记录连接基本信息。

const net = require('node:net');
const tls = require('node:tls');
const { performance } = require('node:perf_hooks');

const { splitHostPort } = require('./net-proxy-util');

function tunnelConnect(proxy, host, port, clientSocket, head, started, ts) {
  const app = proxy.appSnapshot();
  let upBytes = 0;
  let downBytes = 0;
  let finished = false;
  let connected = false;

  const finalize = (error) => {
    if (finished) return;
    finished = true;
    proxy.stats.tunnel += 1;
    proxy.record({
      ts,
      app,
      kind: 'tunnel',
      method: 'CONNECT',
      scheme: 'https',
      host,
      port,
      path: '',
      url: `https://${host}${port === 443 ? '' : `:${port}`}/`,
      status: null,
      statusText: '',
      durationMs: Math.max(0, Math.round(performance.now() - started)),
      reqBytes: upBytes,
      resBytes: downBytes,
      contentType: '',
      reqContentType: '',
      reqHeaders: {},
      resHeaders: {},
      reqPreview: null,
      resPreview: null,
      error: error || null,
      note: '未解密（仅记录域名与流量）',
    });
  };

  const upstream = net.connect({ host, port });
  upstream.setTimeout(15000, () => upstream.destroy(new Error('连接目标超时（15s）')));
  upstream.on('connect', () => {
    connected = true;
    upstream.setTimeout(0);
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) {
      upBytes += head.length;
      upstream.write(head);
    }
    clientSocket.on('data', (chunk) => (upBytes += chunk.length));
    upstream.on('data', (chunk) => (downBytes += chunk.length));
    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
  });
  upstream.on('error', (err) => {
    if (!connected) {
      try {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      } catch {
        /* ignore */
      }
    }
    try {
      clientSocket.destroy();
    } catch {
      /* ignore */
    }
    finalize(err.message);
  });
  const closeBoth = () => {
    try {
      upstream.destroy();
    } catch {
      /* ignore */
    }
    try {
      clientSocket.destroy();
    } catch {
      /* ignore */
    }
    finalize(null);
  };
  upstream.on('close', closeBoth);
  clientSocket.on('close', closeBoth);
  clientSocket.on('error', () => {});
}

/** 明文 WebSocket：HTTP 代理的 Upgrade 请求（req.url 为绝对地址），原样转发到目标 */
function proxyUpgrade(proxy, req, socket, head) {
  let host = '';
  let port = 80;
  let targetPath = req.url || '/';
  try {
    const u = new URL(req.url);
    host = u.hostname.toLowerCase();
    port = Number(u.port) || 80;
    targetPath = `${u.pathname}${u.search}`;
  } catch {
    const hp = splitHostPort(req.headers.host, 80);
    if (hp) {
      host = hp.host;
      port = hp.port || 80;
    }
  }
  if (!host) {
    socket.destroy();
    return;
  }
  const started = performance.now();
  const ts = Date.now();
  const app = proxy.appSnapshot();
  let upBytes = 0;
  let downBytes = 0;
  let finished = false;
  const finalize = (error) => {
    if (finished) return;
    finished = true;
    proxy.record({
      ts,
      app,
      kind: 'ws',
      method: req.method,
      scheme: 'ws',
      host,
      port,
      path: targetPath,
      url: `ws://${host}${port === 80 ? '' : `:${port}`}${targetPath}`,
      status: 101,
      statusText: 'Switching Protocols',
      durationMs: Math.max(0, Math.round(performance.now() - started)),
      reqBytes: upBytes,
      resBytes: downBytes,
      contentType: '',
      reqContentType: '',
      reqHeaders: { ...req.headers },
      resHeaders: {},
      reqPreview: null,
      resPreview: null,
      error: error || null,
      note: 'WebSocket 透传（未解析帧）',
    });
  };
  const upstream = net.connect({ host, port }, () => {
    const lines = [`${req.method} ${targetPath} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head && head.length) upstream.write(head);
    socket.on('data', (c) => (upBytes += c.length));
    upstream.on('data', (c) => (downBytes += c.length));
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  upstream.on('error', (err) => {
    try {
      socket.destroy();
    } catch {
      /* ignore */
    }
    finalize(err.message);
  });
  upstream.on('close', () => finalize(null));
  socket.on('close', () => {
    try {
      upstream.destroy();
    } catch {
      /* ignore */
    }
    finalize(null);
  });
  socket.on('error', () => {});
}

/** MITM 内层 WebSocket（wss://）：在已解密的 TLS 连接上把 Upgrade 请求透传到目标 */
function innerUpgrade(proxy, req, socket, head) {
  const meta = socket.__mitm || (req.socket && req.socket.__mitm);
  if (!meta) {
    socket.destroy();
    return;
  }
  const { host, port } = meta;
  const started = performance.now();
  const ts = Date.now();
  const app = proxy.appSnapshot();
  let upBytes = 0;
  let downBytes = 0;
  let finished = false;
  const finalize = (error) => {
    if (finished) return;
    finished = true;
    proxy.record({
      ts,
      app,
      kind: 'ws',
      method: req.method,
      scheme: 'wss',
      host,
      port,
      path: req.url || '/',
      url: `wss://${host}${port === 443 ? '' : `:${port}`}${req.url || '/'}`,
      status: 101,
      statusText: 'Switching Protocols',
      durationMs: Math.max(0, Math.round(performance.now() - started)),
      reqBytes: upBytes,
      resBytes: downBytes,
      contentType: '',
      reqContentType: '',
      reqHeaders: { ...req.headers },
      resHeaders: {},
      reqPreview: null,
      resPreview: null,
      error: error || null,
      note: 'WebSocket 透传（未解析帧）',
    });
  };
  const upstream = tls.connect(
    { host, port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: false },
    () => {
      const lines = [`${req.method} ${req.url || '/'} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) upstream.write(head);
      socket.on('data', (c) => (upBytes += c.length));
      upstream.on('data', (c) => (downBytes += c.length));
      socket.pipe(upstream);
      upstream.pipe(socket);
    },
  );
  upstream.on('error', (err) => {
    try {
      socket.destroy();
    } catch {
      /* ignore */
    }
    finalize(err.message);
  });
  upstream.on('close', () => finalize(null));
  socket.on('close', () => {
    try {
      upstream.destroy();
    } catch {
      /* ignore */
    }
    finalize(null);
  });
  socket.on('error', () => {});
}

module.exports = { tunnelConnect, proxyUpgrade, innerUpgrade };
