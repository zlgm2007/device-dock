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
  // 显式指定（DOCK_ADB）时严格使用该路径：指向不存在文件应视为 adb 不可用，不静默回退到 PATH
  if (explicit) {
    try {
      if (fs.existsSync(explicit) && fs.statSync(explicit).isFile()) return explicit;
    } catch {
      /* fall through to null */
    }
    return null;
  }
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

function runText(adb, args, timeout = 10000, env = process.env) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    execFile(adb, args, { timeout, env, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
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

function runBinary(adb, args, timeout = 8000, env = process.env) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(adb, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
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

/** 从 JPEG 缓冲区读取宽高（SOF 段），解析失败返回 0。 */
function jpegSize(buf) {
  if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return { width: 0, height: 0 };
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = buf[i + 1];
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return { width: 0, height: 0 };
}

/** 用 ffmpeg 把 mp4 的第一帧转成小尺寸 JPEG（stdout 返回），避免把几 MB PNG 经低带宽 USB 传输。 */
function decodeFirstFrameJpeg(ffmpeg, mp4Path, targetWidth = 360, timeout = 6000) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      ffmpeg,
      [
        '-y',
        '-loglevel',
        'error',
        '-i',
        mp4Path,
        '-frames:v',
        '1',
        '-vf',
        `scale=${Math.max(120, Math.round(targetWidth))}:-2`,
        '-q:v',
        '6',
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const out = [];
    const errChunks = [];
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(Buffer.concat(out));
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      finish(new Error('预览帧解码超时'));
    }, timeout);
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => errChunks.push(chunk));
    child.on('error', (err) => finish(new Error(`ffmpeg 启动失败：${err.message}`)));
    child.on('close', (code) => {
      if (code !== 0) {
        const text = Buffer.concat(errChunks).toString('utf8').trim();
        return finish(new Error(text || `ffmpeg 退出码 ${code}`));
      }
      finish();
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
  const lines = String(stdout || '').split(/\r?\n/).map((line) => line.trim());
  const kv = {};
  for (const line of lines) {
    const m = line.match(/^([a-z0-9_]+)=(.*)$/i);
    if (m) kv[m[1].toLowerCase()] = m[2].trim();
  }
  // 兼容旧版按行输出（model / brand / androidVersion / sdk 四行）
  const positional = lines.filter((line) => line && !line.includes('=') && !/size:|density|level:|status:/i.test(line));
  const model = kv.model || positional[0] || '';
  const brand = kv.brand || positional[1] || '';
  const androidVersion = kv.release || positional[2] || '';
  const sdk = kv.sdk || positional[3] || '';
  // wm size 同时给出物理屏分辨率与（可能存在的）wm size 覆盖逻辑分辨率：
  // 实际渲染/触控/编码以逻辑分辨率（override）为准，同时保留物理参数供能力评估与异常提示。
  const physMatch = stdout.match(/Physical size:\s*(\d+)\s*x\s*(\d+)/i) || stdout.match(/size:\s*(\d+)\s*x\s*(\d+)/i);
  const overrideMatch = stdout.match(/Override size:\s*(\d+)\s*x\s*(\d+)/i);
  const physicalWidth = physMatch ? Number(physMatch[1]) : 0;
  const physicalHeight = physMatch ? Number(physMatch[2]) : 0;
  const width = overrideMatch ? Number(overrideMatch[1]) : physicalWidth;
  const height = overrideMatch ? Number(overrideMatch[2]) : physicalHeight;
  const levelMatch = stdout.match(/level:\s*(\d+)/);
  const statusMatch = stdout.match(/status:\s*(\d+)/);
  const status = statusMatch ? Number(statusMatch[1]) : 0;
  const memKb = Number(kv.memkb) || 0;
  const cores = Number(kv.cores) || 0;
  const maxFreqKhz = Number(kv.maxfreq) || 0;
  return {
    model: model || 'Android 设备',
    brand,
    manufacturer: kv.manufacturer || '',
    androidVersion,
    sdk,
    width,
    height,
    physicalWidth,
    physicalHeight,
    sizeOverridden: Boolean(
      overrideMatch && physMatch && (Number(overrideMatch[1]) !== physicalWidth || Number(overrideMatch[2]) !== physicalHeight),
    ),
    // 硬件能力画像：用于按设备真实性能调整 scrcpy/预览参数与前端展示
    hardware: {
      soc: kv.platform || '',
      hardware: kv.hw || '',
      cpuCores: cores,
      cpuMaxMhz: maxFreqKhz ? Math.round(maxFreqKhz / 1000) : 0,
      memTotalMb: memKb ? Math.round(memKb / 1024) : 0,
      density: Number(kv.density) || 0,
    },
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
  constructor(adbPath, identity = null) {
    this.name = 'adb';
    this.adb = adbPath || findAdb('');
    this.identity = identity;
    this.version = null;
    this.pendingOps = 0;
    this.idleWaiters = [];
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

  /** 当前 adb 授权身份对应的子进程 env（所有 adb 调用必须带它，防止回退系统默认密钥）。 */
  adbEnv() {
    return this.identity && typeof this.identity.env === 'function' ? this.identity.env() : process.env;
  }

  assertReady() {
    if (this.identity && this.identity.adbLocked) {
      throw new Error('正在切换 adb 授权身份，请稍候');
    }
  }

  track(promise) {
    this.pendingOps += 1;
    const done = () => {
      this.pendingOps = Math.max(0, this.pendingOps - 1);
      if (this.pendingOps === 0) {
        const waiters = this.idleWaiters.splice(0);
        for (const resolve of waiters) resolve(true);
      }
    };
    return promise.then(
      (value) => {
        done();
        return value;
      },
      (err) => {
        done();
        throw err;
      },
    );
  }

  /** 等待所有在途 adb 命令结束（切换身份 kill-server 前调用，避免 USB 传输被截断卡死）。 */
  waitIdle(timeoutMs = 6000) {
    if (this.pendingOps <= 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.idleWaiters.push(() => finish(true));
    });
  }

  text(args, timeout = 10000) {
    this.assertReady();
    return this.track(runText(this.adb, args, timeout, this.adbEnv()));
  }

  binary(args, timeout = 8000) {
    this.assertReady();
    return this.track(runBinary(this.adb, args, timeout, this.adbEnv()));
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
      env: this.adbEnv(),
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
      const { stdout } = await this.text(['version'], 5000);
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
      await this.text(['kill-server'], 5000);
    } catch {
      /* server 未运行时 kill-server 可能非 0 退出，忽略 */
    }
    await this.text(['start-server'], 8000);
    this.lastError = null;
    return true;
  }

  async list() {
    const { stdout } = await this.text(['devices', '-l'], 5000);
    return parseDevices(stdout);
  }

  async props(serial) {
    const script = [
      'echo model=$(getprop ro.product.model)',
      'echo brand=$(getprop ro.product.brand)',
      'echo manufacturer=$(getprop ro.product.manufacturer)',
      'echo release=$(getprop ro.build.version.release)',
      'echo sdk=$(getprop ro.build.version.sdk)',
      'echo platform=$(getprop ro.board.platform)',
      'echo hw=$(getprop ro.hardware)',
      'echo density=$(getprop ro.sf.lcd_density)',
      "echo cores=$(grep -c '^processor' /proc/cpuinfo)",
      'echo maxfreq=$(cat /sys/devices/system/cpu/cpu4/cpufreq/cpuinfo_max_freq 2>/dev/null || cat /sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq 2>/dev/null)',
      "echo memkb=$(grep MemTotal /proc/meminfo | tr -dc '0-9')",
      'wm size',
      'wm density',
      "dumpsys battery | grep -E 'level:|status:'",
    ].join('; ');
    const { stdout } = await this.text(['-s', serial, 'shell', script], 8000);
    return parseProps(stdout);
  }

  async screenshot(serial, options = {}) {
    if (options && options.preview && this.ffmpeg) {
      this.assertReady();
      return this.track(this.previewFrame(serial, options));
    }
    const { buffer, durationMs } = await this.binary(['-s', serial, 'exec-out', 'screencap', '-p'], 8000);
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

  /**
   * 机池预览帧：设备端 screenrecord 拿一小段 H.264（~30KB）再在服务端抽首帧转小尺寸 JPEG。
   * 现场实测 USB 有效吞吐仅 ~125KB/s，screencap -p 的 PNG 动辄 2~4MB（单张 20~60s），
   * 无法用于 19 台机池预览；H.264 片段只有几十 KB，单台约 1~2s 且不会挤爆 USB。
   */
  /**
   * 按设备真实显示尺寸决定预览录制规格：机池缩略图宽度约 360px（约为 1080 宽设备的 1/3），
   * 高度按实际显示比例换算（1080×1920 → 360×640），直接以目标尺寸录制 H.264，
   * 避免先录 480×854 再缩放，同时把码率压到 150~220kbps（Snapdragon 835 硬件编码器轻松胜任）。
   */
  previewDimensions(options = {}) {
    const p = (options && options.props) || {};
    const srcW = Number(p.width) || 1080;
    const srcH = Number(p.height) || 1920;
    // 低分辨率设备不再放大：目标宽取源宽的 1/3，限制在 160~360 且为偶数
    const width = Math.max(160, Math.min(360, Math.round(srcW / 3 / 2) * 2));
    let height = Math.round(((width * srcH) / srcW) / 2) * 2;
    height = Math.max(160, Math.min(960, height));
    const bitrate = width >= 320 ? 220000 : 150000;
    return { width, height, bitrate };
  }

  async previewFrame(serial, options = {}) {
    const started = Date.now();
    const env = this.adbEnv();
    const spec = this.previewDimensions(options);
    const recordSize = `${spec.width}x${spec.height}`;
    const tag = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const base = `/data/local/tmp/.ddprev_${tag}`;
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const remote = `${base}_${attempt}.mp4`;
      const mp4Path = path.join(os.tmpdir(), `.ddprev_${tag}_${attempt}.mp4`);
      try {
        await this.recordPreviewClip(serial, remote, env, recordSize, spec.bitrate);
        const { buffer: mp4 } = await runBinary(this.adb, ['-s', serial, 'exec-out', 'cat', remote], 5000, env);
        if (!mp4 || mp4.length < 512) throw new Error('设备录屏返回空文件');
        await fs.promises.writeFile(mp4Path, mp4);
        const jpg = await decodeFirstFrameJpeg(this.ffmpeg, mp4Path, spec.width);
        if (!jpg || jpg.length < 256) throw new Error('预览帧解码失败');
        const dims = jpegSize(jpg);
        return {
          buffer: jpg,
          mime: 'image/jpeg',
          width: dims.width,
          height: dims.height,
          adbMs: Date.now() - started,
        };
      } catch (err) {
        lastErr = err;
      } finally {
        fs.promises.unlink(mp4Path).catch(() => {});
        runBinary(this.adb, ['-s', serial, 'shell', 'rm', '-f', remote], 2500, env).catch(() => {});
      }
      // 录屏偶发启动失败（多台同时起停时出现），短暂等待后重试一次
      await new Promise((r) => setTimeout(r, 150));
    }
    throw lastErr || new Error('预览帧获取失败');
  }

  recordPreviewClip(serial, remote, env, size = '360x640', bitrate = 220000) {
    return new Promise((resolve, reject) => {
      // --time-limit 2 是兜底：正常约 450ms 后由 pkill -INT 提前收尾（约 0.9s 拿到可解码 mp4）
      const child = spawn(
        this.adb,
        [
          '-s',
          serial,
          'shell',
          'screenrecord',
          '--size',
          size,
          '--bit-rate',
          String(bitrate),
          '--time-limit',
          '2',
          remote,
        ],
        { stdio: ['ignore', 'ignore', 'pipe'], env },
      );
      const errChunks = [];
      child.stderr.on('data', (chunk) => errChunks.push(chunk));
      let done = false;
      const finish = (err) => {
        if (done) return;
        done = true;
        clearTimeout(pokeTimer);
        clearTimeout(killTimer);
        if (err) reject(err);
        else resolve();
      };
      const pokeTimer = setTimeout(() => {
        runText(this.adb, ['-s', serial, 'shell', 'pkill', '-INT', 'screenrecord'], 1500, env).catch(() => {});
      }, 450);
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        finish(new Error('预览录屏超时'));
      }, 6000);
      child.on('error', (err) => finish(new Error(`预览录屏失败：${err.message}`)));
      child.on('close', (code) => {
        if (code === 0) {
          finish();
          return;
        }
        const detail = Buffer.concat(errChunks).toString('utf8').trim();
        finish(new Error(`预览录屏失败（退出码 ${code}${detail ? `：${detail.slice(0, 80)}` : ''}）`));
      });
    });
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

    const shell = (args) => this.text(['-s', serial, 'shell', ...args], 10000);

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
        if (action.mode === 'reboot') return (await this.text(['-s', serial, 'reboot'], 10000)).durationMs;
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
    await this.text(['-s', serial, 'reverse', `tcp:${devicePort}`, `tcp:${hostPort}`], 5000);
  }

  async reverseRemove(serial, devicePort) {
    try {
      await this.text(['-s', serial, 'reverse', '--remove', `tcp:${devicePort}`], 5000);
    } catch {
      /* 规则不存在时忽略 */
    }
  }

  async getGlobalProxy(serial) {
    const { stdout } = await this.text(
      ['-s', serial, 'shell', 'settings', 'get', 'global', 'http_proxy'],
      5000,
    );
    const value = stdout.trim();
    if (!value || value === 'null' || value === ':0') return null;
    return value;
  }

  async setGlobalProxy(serial, value) {
    await this.text(['-s', serial, 'shell', 'settings', 'put', 'global', 'http_proxy', value || ':0'], 5000);
  }

  async push(serial, localPath, remotePath) {
    await this.text(['-s', serial, 'push', localPath, remotePath], 15000);
  }

  async foregroundPackage(serial) {
    try {
      const script = 'dumpsys activity activities | grep -E "topResumedActivity|mResumedActivity|ResumedActivity"';
      const { stdout } = await this.text(['-s', serial, 'shell', script], 6000);
      return parseForegroundPackage(stdout);
    } catch {
      return null;
    }
  }

  async connect(address) {
    const { stdout, stderr } = await this.text(['connect', address], 8000);
    const text = `${stdout} ${stderr}`.trim();
    if (/unable|cannot|failed|refused/i.test(text) && !/connected to/i.test(text)) {
      throw new Error(text || 'adb connect 失败');
    }
    return text;
  }
}

module.exports = { AdbProvider, findAdb, parseDevices, parseProps, parseForegroundPackage };
