'use strict';

// 手机网络请求的记录仓库：每台设备一份内存环形缓冲（最新 N 条），支持增量游标、
// 清空（epoch 递增让前端感知重置）与导出 HAR 1.2 / 原始 JSON。

const DEFAULT_MAX = 500;

function headersToHar(headers) {
  if (!headers) return [];
  const out = [];
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    out.push({ name, value: Array.isArray(value) ? value.join(', ') : String(value) });
  }
  return out;
}

function queryStringOf(url) {
  try {
    const u = new URL(url);
    const out = [];
    for (const [name, value] of u.searchParams.entries()) out.push({ name, value });
    return out;
  } catch {
    return [];
  }
}

/** 单条记录 → HAR 1.2 entry（隧道/失败记录用自定义 _ 字段补充说明） */
function entryToHar(e) {
  const url =
    e.url ||
    (e.kind === 'tunnel'
      ? `https://${e.host}:${e.port || 443}/`
      : `http://${e.host}${e.path || '/'}`);
  const duration = Math.max(0, Math.round(e.durationMs || 0));
  const hasBody = Boolean(e.resPreview) && !e.error;
  const status = e.status != null ? e.status : 0;
  const content = {
    size: e.resBytes || 0,
    mimeType: e.contentType || 'x-unknown',
  };
  if (hasBody) content.text = e.resPreview;
  const request = {
    method: e.method || 'CONNECT',
    url,
    httpVersion: e.httpVersion || 'HTTP/1.1',
    cookies: [],
    headers: headersToHar(e.reqHeaders),
    queryString: queryStringOf(url),
    headersSize: -1,
    bodySize: e.reqBytes || 0,
  };
  if (e.reqPreview) {
    request.postData = {
      mimeType: e.reqContentType || 'application/octet-stream',
      text: e.reqPreview,
    };
  }
  const entry = {
    startedDateTime: new Date(e.ts || Date.now()).toISOString(),
    time: duration,
    request,
    response: {
      status,
      statusText: e.statusText || (e.status == null ? (e.error ? 'ERROR' : 'TUNNEL') : ''),
      httpVersion: e.httpVersion || 'HTTP/1.1',
      cookies: [],
      headers: headersToHar(e.resHeaders),
      content,
      redirectURL: (e.resHeaders && e.resHeaders.location) || '',
      headersSize: -1,
      bodySize: e.resBytes || 0,
    },
    cache: {},
    timings: {
      blocked: 0,
      dns: -1,
      connect: -1,
      send: 0,
      wait: duration,
      receive: 0,
      ssl: -1,
    },
    _kind: e.kind || 'http',
    _app: e.app && e.app.package ? e.app.package : null,
    _deviceId: e.deviceId || null,
  };
  if (e.error) entry._error = e.error;
  if (e.note) entry._note = e.note;
  if (e.contentType) entry._contentType = e.contentType;
  return entry;
}

class NetworkStore {
  constructor({ max = DEFAULT_MAX } = {}) {
    this.max = Math.max(10, Number(max) || DEFAULT_MAX);
    this.epoch = 1;
    this.nextId = 1;
    this.entries = [];
  }

  add(partial) {
    const entry = {
      id: this.nextId++,
      ts: partial.ts || Date.now(),
      ...partial,
    };
    this.entries.push(entry);
    if (this.entries.length > this.max) this.entries.splice(0, this.entries.length - this.max);
    return entry;
  }

  /** 无 afterId 取最近 limit 条；有 afterId 取 id > afterId 的增量。 */
  list({ afterId = null, limit = 200 } = {}) {
    const n = Math.min(this.max, Math.max(1, Number(limit) || 200));
    const hasAfter = afterId != null && afterId !== '';
    const lastId = this.entries.length ? this.entries[this.entries.length - 1].id : 0;
    let entries;
    if (hasAfter) {
      const after = Number(afterId) || 0;
      entries = this.entries.filter((e) => e.id > after).slice(-n);
    } else {
      entries = this.entries.slice(-n);
    }
    return { entries, cursor: lastId, epoch: this.epoch, total: this.entries.length };
  }

  clear() {
    this.entries = [];
    this.epoch += 1;
    return this.epoch;
  }

  exportJson() {
    return {
      exportedAt: new Date().toISOString(),
      epoch: this.epoch,
      total: this.entries.length,
      entries: this.entries,
    };
  }

  exportHar({ deviceLabel, deviceId, version = '0.1.0' } = {}) {
    return {
      log: {
        version: '1.2',
        creator: { name: 'DeviceDock', version },
        browser: { name: 'DeviceDock NetCapture', version },
        pages: [],
        entries: this.entries.map((e) => entryToHar({ ...e, deviceId: e.deviceId || deviceId })),
        _device: { id: deviceId || null, label: deviceLabel || null },
        _exportedAt: new Date().toISOString(),
      },
    };
  }
}

module.exports = { NetworkStore, entryToHar, headersToHar };
