'use strict';

// mitmproxy 流量 → DeviceDock 网络记录：解析 addon 写出的 JSONL（增量），并转换为前端列表结构。

const fs = require('node:fs');

const DEMO_FLOWS = [
  { method: 'GET', host: 'edith.xiaohongshu.com', path: '/api/sns/web/v1/homefeed', status: 200, size: 18432, contentType: 'application/json' },
  { method: 'GET', host: 'edith.xiaohongshu.com', path: '/api/sns/web/v1/user/me', status: 200, size: 2048, contentType: 'application/json' },
  { method: 'POST', host: 'edith.xiaohongshu.com', path: '/api/sns/web/v1/feed', status: 200, size: 9216, contentType: 'application/json' },
  { method: 'GET', host: 'sns-img-hw.xhscdn.com', path: '/1040g00831abcde', status: 200, size: 128000, contentType: 'image/webp' },
];

/** 从 offset 读取新增的完整 JSONL 行；返回 { flows, offset }（半行留到下次） */
function readFlowDelta(file, offset) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return { flows: [], offset };
  }
  if (stat.size <= offset) return { flows: [], offset };
  const length = stat.size - offset;
  const buf = Buffer.alloc(length);
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    fs.readSync(fd, buf, 0, length, offset);
  } catch {
    return { flows: [], offset };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
  const text = buf.toString('utf8');
  const lastNl = text.lastIndexOf('\n');
  if (lastNl < 0) return { flows: [], offset };
  const consumed = Buffer.byteLength(text.slice(0, lastNl + 1), 'utf8');
  const flows = [];
  for (const line of text.slice(0, lastNl).split('\n')) {
    if (!line.trim()) continue;
    try {
      flows.push(JSON.parse(line));
    } catch {
      /* 忽略坏行 */
    }
  }
  return { flows, offset: offset + consumed };
}

/** mitmproxy addon 记录 → 前端 NetworkStore 记录结构 */
function flowToEntry(flow, { app, deviceId } = {}) {
  const ts = flow.ts || Date.now();
  if (flow.type === 'error') {
    const host = flow.host || '';
    return {
      ts,
      kind: 'https',
      scheme: 'https',
      method: flow.method || 'CONNECT',
      host,
      port: flow.port || 443,
      path: '',
      url: host ? `https://${host}:${flow.port || 443}/` : '',
      status: null,
      error: flow.message || '抓包错误',
      durationMs: 0,
      reqBytes: 0,
      resBytes: 0,
      reqHeaders: {},
      resHeaders: {},
      app,
      deviceId,
      source: 'mitm',
      note: '来自 mitmproxy（专用 CA）',
    };
  }
  const scheme = flow.scheme || 'https';
  const pathText = flow.path || '/';
  const port = flow.port || (scheme === 'https' ? 443 : 80);
  return {
    ts,
    kind: scheme === 'https' ? 'https' : 'http',
    scheme,
    method: flow.method || 'GET',
    host: flow.host,
    port,
    path: pathText,
    url: flow.url || `${scheme}://${flow.host}${port === 443 || port === 80 ? '' : `:${port}`}${pathText}`,
    httpVersion: flow.httpVersion || 'HTTP/1.1',
    status: flow.status != null ? flow.status : null,
    statusText: '',
    durationMs: flow.durationMs || 0,
    reqBytes: flow.reqBytes || 0,
    resBytes: flow.size || 0,
    contentType: flow.contentType || '',
    reqHeaders: flow.reqHeaders || {},
    resHeaders: flow.resHeaders || {},
    app,
    deviceId,
    source: 'mitm',
    note: '来自 mitmproxy（专用 CA）',
  };
}

module.exports = { DEMO_FLOWS, flowToEntry, readFlowDelta };
