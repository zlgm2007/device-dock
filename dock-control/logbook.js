'use strict';

/**
 * 内存环形运行日志：控制台（命令行）与页面「运行日志」面板共用同一份输出。
 * 日志带 id（单调递增）与时间戳，前端按增量轮询展示。
 */
class LogBook {
  constructor({ max = 500 } = {}) {
    this.max = max;
    this.nextId = 1;
    this.entries = [];
  }

  add(level, scope, message) {
    const entry = {
      id: this.nextId++,
      ts: Date.now(),
      level,
      scope: scope || 'dock',
      message: String(message ?? ''),
    };
    this.entries.push(entry);
    if (this.entries.length > this.max) this.entries.splice(0, this.entries.length - this.max);
    return entry;
  }

  /** 取最近 limit 条，或 id > afterId 的增量 */
  list({ afterId = null, limit = 200 } = {}) {
    const n = Math.min(this.max, Math.max(1, Number(limit) || 200));
    if (afterId != null && afterId !== '') {
      const id = Number(afterId) || 0;
      return this.entries.filter((e) => e.id > id).slice(-n);
    }
    return this.entries.slice(-n);
  }

  clear() {
    this.entries = [];
  }
}

/** 包装 console：既输出到终端，也写入 LogBook。`[scope] message` 前缀会拆成 scope 字段。 */
function createLogger({ logbook, base = console }) {
  const write = (level, args) => {
    if (!logbook) return;
    const message = args
      .map((a) => {
        if (a instanceof Error) return a.message;
        if (typeof a === 'string') return a;
        try {
          return JSON.stringify(a);
        } catch {
          return String(a);
        }
      })
      .join(' ');
    const m = message.match(/^\[([a-z0-9_-]+)\]\s*([\s\S]*)$/i);
    logbook.add(level, m ? m[1] : 'dock', m ? m[2] : message);
  };
  const safe = (fn) => (...args) => {
    try {
      fn.apply(base, args);
    } catch {
      /* console 被接管/不可用时忽略 */
    }
    write(fn === base.warn ? 'warn' : fn === base.error ? 'error' : 'info', args);
  };
  return {
    log: safe(base.log),
    info: safe(base.log),
    warn: safe(base.warn),
    error: safe(base.error),
  };
}

module.exports = { LogBook, createLogger };
