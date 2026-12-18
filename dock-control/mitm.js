'use strict';

// mitmproxy 进程管理：每个 App 使用独立 confdir（专用 CA）与独立端口。
// 仅监听 127.0.0.1，通过 adb reverse 暴露给设备；addon 按域名白名单记录流量摘要。

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

function isFile(file) {
  try {
    return fs.existsSync(file) && fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** 查找 mitmdump：显式配置 → DOCK_MITMDUMP → 常见安装位置（含独立 venv）→ PATH */
function findMitmdump(explicit) {
  const candidates = [
    explicit,
    process.env.DOCK_MITMDUMP,
    '/opt/homebrew/bin/mitmdump',
    '/usr/local/bin/mitmdump',
    '/opt/miniconda3/bin/mitmdump',
    path.join(os.homedir(), '.device-dock', 'mitm', 'bin', 'mitmdump'),
    path.join(os.homedir(), '.local', 'bin', 'mitmdump'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, 'mitmdump');
    if (isFile(candidate)) return candidate;
  }
  return null;
}

function waitPort(port, child, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    let settled = false;
    let exited = null;
    const onExit = (code, signal) => {
      exited = { code, signal };
    };
    child.once('exit', onExit);
    const fail = (message) => {
      if (settled) return;
      settled = true;
      child.removeListener('exit', onExit);
      reject(new Error(message));
    };
    const attempt = () => {
      if (settled) return;
      if (exited) {
        return fail(`mitmdump 提前退出（code=${exited.code}, signal=${exited.signal}）`);
      }
      const socket = net.connect({ host: '127.0.0.1', port });
      socket.setTimeout(400);
      socket.once('connect', () => {
        socket.destroy();
        if (settled) return;
        settled = true;
        child.removeListener('exit', onExit);
        resolve();
      });
      const retry = () => {
        socket.destroy();
        if (settled) return;
        if (Date.now() >= deadline) return fail(`mitmdump 在 ${timeoutMs}ms 内未监听 127.0.0.1:${port}`);
        setTimeout(attempt, 120);
      };
      socket.once('error', retry);
      socket.once('timeout', retry);
    };
    attempt();
  });
}

class MitmManager {
  constructor({ config, certs, logger = console }) {
    this.config = config;
    this.certs = certs;
    this.logger = logger;
    this.bin = findMitmdump(config.mitmdumpPath);
    this.addon = path.join(__dirname, 'mitm_addon.py');
    this.children = new Map();
  }

  get available() {
    return Boolean(this.bin);
  }

  confdirOf(appId) {
    const dir = path.join(this.certs.dirOf(appId), 'mitm');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** 将专用 CA 写入 mitmproxy confdir（只保留我们的 CA，避免默认 mitmproxy CA 混用） */
  prepareConfdir(appId) {
    const dir = this.confdirOf(appId);
    const caFile = path.join(dir, 'mitmproxy-ca.pem');
    const wanted = this.certs.mitmCaPem(appId);
    let current = '';
    try {
      current = fs.readFileSync(caFile, 'utf8');
    } catch {
      current = '';
    }
    if (current.trim() !== wanted.trim()) {
      for (const name of fs.readdirSync(dir)) {
        if (name.startsWith('mitmproxy-ca') && name !== 'mitmproxy-dhparam.pem') {
          fs.rmSync(path.join(dir, name), { force: true });
        }
      }
      fs.writeFileSync(caFile, wanted, { mode: 0o600 });
    }
    return dir;
  }

  cleanEnv(extra = {}) {
    const env = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (/^(http|https|all)_proxy$/i.test(key)) continue;
      env[key] = value;
    }
    return { ...env, PYTHONUNBUFFERED: '1', ...extra };
  }

  async start({ appId, port, flowFile }) {
    if (!this.bin) throw new Error('未找到 mitmdump，请安装 mitmproxy（brew install mitmproxy 或见 README 的 venv 方式）');
    const confdir = this.prepareConfdir(appId);
    const regex = this.certs.allowHostsRegex(appId);
    const domains = (this.certs.get(appId).meta.domains || []).join(',');
    const args = [
      '-q',
      '--set', `confdir=${confdir}`,
      '--listen-host', '127.0.0.1',
      '--listen-port', String(port),
      '--set', `allow_hosts=${regex}`,
      '-s', this.addon,
    ];
    const child = spawn(this.bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: this.cleanEnv({ DOCK_FLOW_FILE: flowFile, DOCK_ALLOW_DOMAINS: domains }),
    });
    const tail = [];
    const record = (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        const text = line.trim();
        if (!text) continue;
        tail.push(text);
        if (tail.length > 20) tail.shift();
        this.logger.log(`[mitm] ${text}`);
      }
    };
    child.stdout.on('data', record);
    child.stderr.on('data', record);
    try {
      await waitPort(port, child);
    } catch (err) {
      const detail = tail.length ? `：${tail.slice(-3).join(' | ')}` : '';
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      throw new Error(`${err.message}${detail}`);
    }
    this.children.set(port, child);
    child.once('exit', (code, signal) => {
      this.children.delete(port);
      this.logger.log(`[mitm] 端口 ${port} 代理退出（code=${code}, signal=${signal}）`);
    });
    this.logger.log(`[mitm] 已启动 127.0.0.1:${port} · confdir=${confdir} · allow_hosts=${regex}`);
    return child;
  }

  async stop(port) {
    const child = this.children.get(port);
    if (!child) return false;
    this.children.delete(port);
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        resolve();
      }, 2000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
    return true;
  }

  async stopAll() {
    await Promise.all([...this.children.keys()].map((port) => this.stop(port)));
  }
}

module.exports = { MitmManager, findMitmdump };
