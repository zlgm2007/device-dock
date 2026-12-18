'use strict';

const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { escapeInputText } = require('./actions');
const { findFfmpeg } = require('./stream');
const { findScrcpyServer, detectScrcpyVersion } = require('./scrcpy-protocol');

/** Locate an adb binary: explicit config → env → common SDK locations → PATH. */
function findAdb(explicit) {
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const candidates = [
    explicit,
    process.env.ANDROID_HOME && path.join(process.env.ANDROID_HOME, 'platform-tools', exe),
    process.env.ANDROID_SDK_ROOT && path.join(process.env.ANDROID_SDK_ROOT, 'platform-tools', exe),
    path.join(os.homedir(), 'Library', 'Android', 'sdk', 'platform-tools', exe),
    path.join(os.homedir(), 'Android', 'Sdk', 'platform-tools', exe),
    '/opt/homebrew/bin/adb',
    '/usr/local/bin/adb',
    '/usr/bin/adb',
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* keep looking */
    }
  }

  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exe);
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

function runText(adb, args, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    execFile(adb, args, { timeout, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      const durationMs = Date.now() - started;
      if (err) {
        const message = String(stderr || err.message || 'adb 执行失败').trim();
        const wrapped = new Error(message);
        wrapped.durationMs = durationMs;
        return reject(wrapped);
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || ''), durationMs });
    });
  });
}

function runBinary(adb, args, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(adb, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const errChunks = [];
    let size = 0;
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(reject, new Error('截屏超时（8s）'));
    }, timeout);
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > 40 * 1024 * 1024) {
        child.kill('SIGKILL');
        finish(reject, new Error('截屏数据过大'));
        return;
      }
      out.push(chunk);
    });
    child.stderr.on('data', (chunk) => errChunks.push(chunk));
    child.on('error', (err) => finish(reject, new Error(`adb 启动失败：${err.message}`)));
    child.on('close', (code) => {
      if (code !== 0) {
        const text = Buffer.concat(errChunks).toString('utf8').trim();
        return finish(reject, new Error(text || `adb exited ${code}`));
      }
      finish(resolve, { buffer: Buffer.concat(out), durationMs: Date.now() - started });
    });
  });
}

function parseDevices(stdout) {
  const devices = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('List of devices') || trimmed.startsWith('*')) continue;
    const match = trimmed.match(/^(\S+)\s+(\S+)(.*)$/);
    if (!match) continue;
    const [, serial, state, rest] = match;
    const modelMatch = rest.match(/model:(\S+)/);
    devices.push({
      serial,
      state,
      model: modelMatch ? modelMatch[1].replace(/_/g, ' ') : undefined,
    });
  }
  return devices;
}

function parseProps(stdout) {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim());
  const [model, brand, androidVersion, sdk] = lines;
  let width = 0;
  let height = 0;
  const sizeLines = lines.filter((line) => /size:/i.test(line));
  const override = sizeLines.find((line) => /override/i.test(line));
  const physical = sizeLines.find((line) => /physical/i.test(line));
  const chosen = override || physical || sizeLines[0];
  if (chosen) {
    const m = chosen.match(/(\d+)\s*x\s*(\d+)/);
    if (m) {
      width = Number(m[1]);
      height = Number(m[2]);
    }
  }
  const levelMatch = stdout.match(/level:\s*(\d+)/);
  const statusMatch = stdout.match(/status:\s*(\d+)/);
  const status = statusMatch ? Number(statusMatch[1]) : 0;
  return {
    model: model || 'Android 设备',
    brand: brand || '',
    androidVersion: androidVersion || '',
    sdk: sdk || '',
    width,
    height,
    battery: {
      level: levelMatch ? Number(levelMatch[1]) : null,
      charging: status === 2 || status === 5,
    },
  };
}

/** 从 dumpsys activity activities 输出解析前台包名（兼容原生 / MIUI / HyperOS 字段） */
function parseForegroundPackage(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  const focused = lines.filter((line) => /(topResumedActivity|mResumedActivity|ResumedActivity)/.test(line));
  const re = /ActivityRecord\{[^}]*?\s([a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+)+)\/[^\s}]+/;
  for (const line of focused) {
    const m = line.match(re);
    if (m) return m[1];
  }
  const fallback = String(stdout || '').match(/\s([a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+)+)\/[a-zA-Z0-9_.$]+/);
  return fallback ? fallback[1] : null;
}

class AdbProvider {
  constructor(adbPath) {
    this.name = 'adb';
    this.adb = adbPath || findAdb('');
    this.version = null;
    this.lastError = null;
    this.ffmpeg = null;
    this.streamConfig = null;
    this.streamReady = false;
    this.scrcpyServer = null;
    this.scrcpyVersion = null;
    this.scrcpyHub = null;
  }

  get available() {
    return Boolean(this.adb);
  }

  get supportsStream() {
    return Boolean(this.streamReady && this.adb && this.ffmpeg);
  }

  get supportsScrcpy() {
    return Boolean(this.scrcpyServer && this.adb);
  }

  setScrcpyHub(hub) {
    this.scrcpyHub = hub;
  }

  /** Enable screenrecord → ffmpeg live streaming and scrcpy-server when available. */
  initStream(config) {
    this.streamConfig = config;
    this.ffmpeg = config && config.streamEnabled ? findFfmpeg(config.ffmpegPath) : null;
    this.streamReady = Boolean(this.ffmpeg);
    if (config && config.scrcpyEnabled !== false) {
      this.scrcpyServer = findScrcpyServer(config.scrcpyServerPath);
      this.scrcpyVersion = this.scrcpyServer ? detectScrcpyVersion(this.scrcpyServer) : null;
    } else {
      this.scrcpyServer = null;
      this.scrcpyVersion = null;
    }
    return this.supportsStream || this.supportsScrcpy;
  }

  createStreamSpec(device) {
    if (!this.supportsStream) return null;
    const cfg = this.streamConfig;
    const dw = (device.props && device.props.width) || 1080;
    const dh = (device.props && device.props.height) || 2400;
    const width = Math.max(160, Math.round(Math.min(dw, cfg.streamWidth) / 2) * 2);
    const height = Math.max(160, Math.round(((width * dh) / dw) / 2) * 2);
    return {
      adb: this.adb,
      ffmpeg: this.ffmpeg,
      serial: device.id,
      width,
      height,
      bitrate: cfg.streamBitrate,
      quality: cfg.streamQuality,
    };
  }

  async init() {
    if (!this.adb) {
      this.lastError = '未找到 adb 可执行文件';
      return false;
    }
    try {
      const { stdout } = await runText(this.adb, ['version'], 5000);
      const m = stdout.match(/Version\s+([^\r\n]+)/);
      this.version = m ? m[1].trim() : stdout.split(/\r?\n/)[0];
      this.lastError = null;
      return true;
    } catch (err) {
      this.lastError = err.message;
      return false;
    }
  }

  /** 重启 adb server，用于从「系统已枚举设备但 adb 列表为空」的卡死状态恢复 */
  async recover() {
    if (!this.adb) throw new Error('未找到 adb 可执行文件');
    try {
      await runText(this.adb, ['kill-server'], 5000);
    } catch {
      /* server 未运行时 kill-server 可能非 0 退出，忽略 */
    }
    await runText(this.adb, ['start-server'], 8000);
    this.lastError = null;
    return true;
  }

  async list() {
    const { stdout } = await runText(this.adb, ['devices', '-l'], 5000);
    return parseDevices(stdout);
  }

  async props(serial) {
    const script = [
      'getprop ro.product.model',
      'getprop ro.product.brand',
      'getprop ro.build.version.release',
      'getprop ro.build.version.sdk',
      'wm size',
      "dumpsys battery | grep -E 'level:|status:'",
    ].join('; ');
    const { stdout } = await runText(this.adb, ['-s', serial, 'shell', script], 8000);
    return parseProps(stdout);
  }

  async screenshot(serial) {
    const { buffer, durationMs } = await runBinary(this.adb, ['-s', serial, 'exec-out', 'screencap', '-p'], 8000);
    if (!buffer || buffer.length < 64) throw new Error('设备返回了空画面');
    const isPng = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
    if (!isPng) throw new Error('截屏失败：设备未返回 PNG（请检查屏幕是否锁定/黑屏）');
    return {
      buffer,
      mime: 'image/png',
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
      adbMs: durationMs,
    };
  }

  async action(serial, action, device = null) {
    try {
      return await this.runAction(serial, action, device);
    } catch (err) {
      if (action.type !== 'reset' && /INJECT_EVENTS|SecurityException/i.test(err.message || '')) {
        const wrapped = new Error(
          '设备拒绝注入输入：请在手机「开发者选项」中开启「USB调试（安全设置）」（小米/Redmi 需登录小米账号）后重试',
        );
        wrapped.status = 409;
        wrapped.cause = err;
        throw wrapped;
      }
      throw err;
    }
  }

  async runAction(serial, action, device = null) {
    const session = this.scrcpyHub ? this.scrcpyHub.getSession(serial) : null;
    if (session && session.controlReady) {
      const sw = device && device.props ? device.props.width : 0;
      const sh = device && device.props ? device.props.height : 0;
      if (action.type === 'tap') {
        const ms = await session.injectTap(action.x, action.y, sw, sh);
        if (ms !== null) return ms;
      } else if (action.type === 'swipe') {
        const ms = await session.injectSwipe(action.x1, action.y1, action.x2, action.y2, action.duration, sw, sh);
        if (ms !== null) return ms;
      } else if (action.type === 'key') {
        const ms = session.injectKey(action.code);
        if (ms !== null) return ms;
      } else if (action.type === 'text') {
        const ms = session.injectText(action.text);
        if (ms !== null) return ms;
      } else if (action.type === 'reset' && action.mode === 'home') {
        const ms = session.injectKey(3);
        if (ms !== null) return ms;
      }
    }

    const shell = (args) => runText(this.adb, ['-s', serial, 'shell', ...args], 10000);

    switch (action.type) {
      case 'tap':
        return (await shell(['input', 'tap', String(action.x), String(action.y)])).durationMs;
      case 'swipe':
        return (
          await shell([
            'input',
            'swipe',
            String(action.x1),
            String(action.y1),
            String(action.x2),
            String(action.y2),
            String(action.duration),
          ])
        ).durationMs;
      case 'key':
        return (await shell(['input', 'keyevent', String(action.code)])).durationMs;
      case 'text':
        return (await shell(['input', 'text', escapeInputText(action.text)])).durationMs;
      case 'launch':
        return (
          await shell(['monkey', '-p', action.package, '-c', 'android.intent.category.LAUNCHER', '1'])
        ).durationMs;
      case 'reset': {
        if (action.mode === 'home') return (await shell(['input', 'keyevent', '3'])).durationMs;
        if (action.mode === 'reboot') return (await runText(this.adb, ['-s', serial, 'reboot'], 10000)).durationMs;
        const { stdout } = await shell(['pm', 'clear', action.package]);
        if (!/Success/i.test(stdout)) throw new Error(stdout.trim() || '清理应用数据失败');
        return 0;
      }
      default:
        throw Object.assign(new Error(`不支持的操作：${action.type}`), { status: 400 });
    }
  }

  // ---------- 网络抓包辅助（系统代理 / 端口反连 / 前台 App） ----------

  async reverseAdd(serial, devicePort, hostPort) {
    await runText(this.adb, ['-s', serial, 'reverse', `tcp:${devicePort}`, `tcp:${hostPort}`], 5000);
  }

  async reverseRemove(serial, devicePort) {
    try {
      await runText(this.adb, ['-s', serial, 'reverse', '--remove', `tcp:${devicePort}`], 5000);
    } catch {
      /* 规则不存在时忽略 */
    }
  }

  async getGlobalProxy(serial) {
    const { stdout } = await runText(
      this.adb,
      ['-s', serial, 'shell', 'settings', 'get', 'global', 'http_proxy'],
      5000,
    );
    const value = stdout.trim();
    if (!value || value === 'null' || value === ':0') return null;
    return value;
  }

  async setGlobalProxy(serial, value) {
    await runText(this.adb, ['-s', serial, 'shell', 'settings', 'put', 'global', 'http_proxy', value || ':0'], 5000);
  }

  async push(serial, localPath, remotePath) {
    await runText(this.adb, ['-s', serial, 'push', localPath, remotePath], 15000);
  }

  async foregroundPackage(serial) {
    try {
      const script = 'dumpsys activity activities | grep -E "topResumedActivity|mResumedActivity|ResumedActivity"';
      const { stdout } = await runText(this.adb, ['-s', serial, 'shell', script], 6000);
      return parseForegroundPackage(stdout);
    } catch {
      return null;
    }
  }

  async connect(address) {
    const { stdout, stderr } = await runText(this.adb, ['connect', address], 8000);
    const text = `${stdout} ${stderr}`.trim();
    if (/unable|cannot|failed|refused/i.test(text) && !/connected to/i.test(text)) {
      throw new Error(text || 'adb connect 失败');
    }
    return text;
  }
}

module.exports = { AdbProvider, findAdb, parseDevices, parseProps, parseForegroundPackage };
