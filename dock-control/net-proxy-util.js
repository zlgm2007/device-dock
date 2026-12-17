'use strict';

// 抓包代理公共工具：正文类型判断、Host:Port 解析、预览缓冲、压缩正文解码。

const zlib = require('node:zlib');

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function isTextual(contentType) {
  const ct = String(contentType || '').trim().toLowerCase();
  if (!ct) return false;
  return (
    /^(text\/|application\/(json|xml|javascript|ecmascript|x-www-form-urlencoded|graphql|x-ndjson|problem\+json|ld\+json))/.test(ct) ||
    /\+json\b|\+xml\b/.test(ct)
  );
}

function splitHostPort(raw, defaultPort = 443) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end < 0) return null;
    const host = s.slice(1, end).toLowerCase();
    const rest = s.slice(end + 1);
    const port = rest.startsWith(':') ? Number(rest.slice(1)) : defaultPort;
    return { host, port: Number.isFinite(port) && port > 0 ? port : defaultPort };
  }
  const idx = s.lastIndexOf(':');
  if (idx < 0) return { host: s.toLowerCase(), port: defaultPort };
  const host = s.slice(0, idx).toLowerCase();
  const port = Number(s.slice(idx + 1));
  if (!host) return null;
  return { host, port: Number.isFinite(port) && port > 0 ? port : defaultPort };
}

/** 收集最多 cap 字节的原始数据（用于正文预览；压缩响应会预留更大缓冲再解压） */
function makeCollector(cap) {
  const chunks = [];
  let size = 0;
  return {
    push(chunk) {
      if (size >= cap) return;
      const take = chunk.subarray(0, cap - size);
      chunks.push(Buffer.from(take));
      size += take.length;
    },
    raw() {
      return chunks.length ? Buffer.concat(chunks) : null;
    },
  };
}

function decodePreview(raw, contentEncoding, limit) {
  if (!raw || !raw.length || limit <= 0) return null;
  let buf = raw;
  const enc = String(contentEncoding || '').toLowerCase();
  try {
    if (enc.includes('gzip')) buf = zlib.gunzipSync(raw, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
    else if (enc.includes('deflate')) buf = zlib.inflateSync(raw, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
    else if (enc.includes('br')) buf = zlib.brotliDecompressSync(raw);
  } catch {
    return null; // 压缩内容无法解码时放弃预览，不影响转发
  }
  return buf.subarray(0, limit).toString('utf8');
}

module.exports = { HOP_BY_HOP, isTextual, splitHostPort, makeCollector, decodePreview };
