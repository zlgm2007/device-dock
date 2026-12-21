'use strict';

// Per-device scrcpy-server session:
// - Pushes scrcpy-server.jar & opens adb forward tunnel
// - Parses H.264 video packets + broadcasts to attached WebSocket viewers
// - Exposes low-latency control socket (touch / key / text) replacing `adb shell input`

const { spawn, execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');

const {
  TOUCH_ACTION,
  KEY_ACTION,
  ScrcpyVideoParser,
  detectScrcpyVersion,
  encodeKeycode,
  encodeText,
  encodeTouch,
  encodeWsMeta,
  encodeWsVideo,
  encodeWsStats,
  encodeResetVideo,
} = require('./scrcpy-protocol');

// 路径保持较短：三星 SM-G9500（Android 9）实测 app_process 命令行总长 ≥ 299 字节时
// stagefright ACodec::setupVideoEncoder 必崩（SIGABRT / stack corruption detected）。
const REMOTE_SERVER_PATH = '/data/local/tmp/s.jar';
const CMDLINE_SAFE_LIMIT = 285;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 实测 Android 9 三星（SM-G9500 / stagefright ACodec::setupVideoEncoder）在 app_process
// 命令行总长 ≥ 299 字节时必 SIGABRT（-fstack-protector, exit 134）；去掉长参数即正常。
// 记录出过编码器异常的设备，后续不再携带 video_codec_options（双保险）。
const codecOptionsUnsupported = new Set();

function runAdb(adb, args, timeout = 10000, env = process.env) {
  return new Promise((resolve, reject) => {
    execFile(adb, args, { timeout, encoding: 'utf8', env }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message || 'adb error').trim()));
      resolve(String(stdout || ''));
    });
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function connectTcp(port, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('TCP connect timeout'));
    }, timeoutMs);
    sock.once('connect', () => {
      clearTimeout(timer);
      sock.setNoDelay?.(true);
      resolve(sock);
    });
    sock.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/**
 * adb forward accepts TCP immediately before scrcpy-server binds localabstract socket,
 * closing the connection with 0 bytes. Retry until the server sends its dummy byte (0x00).
 */
async function connectVideoWithDummy(port, deadline, isStopped) {
  while (!isStopped() && Date.now() < deadline) {
    let sock;
    try {
      sock = await connectTcp(port, 500);
    } catch {
      await sleep(60);
      continue;
    }
    const firstChunk = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        sock.destroy();
        resolve(null);
      }, 800);
      const onData = (chunk) => {
        clearTimeout(timer);
        sock.removeListener('close', onClose);
        sock.removeListener('error', onClose);
        resolve(chunk);
      };
      const onClose = () => {
        clearTimeout(timer);
        sock.removeListener('data', onData);
        sock.destroy();
        resolve(null);
      };
      sock.once('data', onData);
      sock.once('close', onClose);
      sock.once('error', onClose);
    });
    if (firstChunk && firstChunk.length > 0) {
      return { videoSocket: sock, initialChunk: firstChunk };
    }
    await sleep(60);
  }
  return null;
}

class ScrcpyDeviceSession {
  constructor({ deviceId, adb, env, serverPath, version, config, pool, logger = console, device = null, onStopped }) {
    this.deviceId = deviceId;
    this.device = device;
    this.adb = adb;
    this.env = env || process.env;
    this.serverPath = serverPath;
    this.version = version || detectScrcpyVersion(serverPath);
    this.config = config;
    this.pool = pool;
    this.logger = logger;
    this.onStopped = onStopped;

    this.clients = new Set();
    this.stopped = false;
    this.starting = null;
    this.ready = false;
    this.gen = 0;
    this.supportsResetVideo = parseFloat(this.version) >= 2.4;

    this.localPort = 0;
    this.scid = '';
    this.proc = null;
    this.videoSocket = null;
    this.controlSocket = null;
    this.parser = null;

    this.meta = null;
    this.configPacket = null;
    this.keyFramePacket = null;
    this.deltaSinceKeyFrame = 0;
    this.codecOptionsActive = false;
    this.resetPending = false;
    this.lastResetAt = 0;

    this.framesInWindow = 0;
    this.bytesInWindow = 0;
    this.statsTimer = null;
    this.idleTimer = null;
  }

  get controlReady() {
    return Boolean(!this.stopped && this.ready && this.controlSocket && !this.controlSocket.destroyed);
  }

  addClient(ws) {
    if (this.stopped) return;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.clients.add(ws);

    if (this.meta) ws.sendBinary(encodeWsMeta(this.meta));
    if (this.configPacket) ws.sendBinary(encodeWsVideo(this.configPacket));
    // 仅当缓存关键帧之后尚未产生增量帧时才补发；否则若先发旧关键帧再接当前 P 帧会导致参考帧错位花屏
    if (this.keyFramePacket && this.deltaSinceKeyFrame === 0) {
      ws.sendBinary(encodeWsVideo(this.keyFramePacket));
    } else if (this.keyFramePacket && this.ready && !this.resetPending) {
      // 缓存关键帧已过期：请求服务端重置编码器，让新观看端尽快收到新的 config + 关键帧
      this.requestKeyFrame();
    }

    ws.on('close', () => {
      this.clients.delete(ws);
      if (this.clients.size === 0 && !this.stopped) {
        this.idleTimer = setTimeout(() => {
          if (this.clients.size === 0) this.stop('所有观看端已断开');
        }, 5000);
        this.idleTimer.unref?.();
      }
    });

    if (!this.starting && !this.ready) {
      this.start().catch((err) => {
        this.logger.warn(`[scrcpy] ${this.deviceId} 启动失败：${err.message}`);
        this.stop(err.message);
      });
    }
  }

  async start(opts = {}) {
    if (this.starting) return this.starting;
    this.starting = this._startImpl(opts).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  /**
   * 请求服务端重置视频采集/编码器（RESET_VIDEO）。
   * 没有 video_codec_options=i-frame-interval 时，Android 9 等设备默认几乎只出首帧关键帧；
   * 重置后服务端会立即重新发送 session meta → codec config → 关键帧，供加入的观看端快速解码。
   */
  requestKeyFrame() {
    if (this.stopped || !this.controlReady || !this.supportsResetVideo) return false;
    const now = Date.now();
    if (now - this.lastResetAt < 1000) return false;
    this.lastResetAt = now;
    this.resetPending = true;
    return this.sendControl(encodeResetVideo());
  }

  /** 丢弃当前一次启动尝试（进程/端口/套接字/缓存），供参数回退重试使用。 */
  _discardAttempt() {
    this.gen += 1;
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    this.ready = false;
    this.resetPending = false;
    this.codecOptionsActive = false;
    try {
      this.videoSocket?.removeAllListeners();
      this.videoSocket?.destroy();
    } catch {}
    try {
      this.controlSocket?.removeAllListeners();
      this.controlSocket?.destroy();
    } catch {}
    try {
      this.proc?.removeAllListeners();
      this.proc?.kill('SIGKILL');
    } catch {}
    this.videoSocket = null;
    this.controlSocket = null;
    this.proc = null;
    this.parser = null;
    this.meta = null;
    this.configPacket = null;
    this.keyFramePacket = null;
    this.deltaSinceKeyFrame = 0;
    this.framesInWindow = 0;
    this.bytesInWindow = 0;
    if (this.localPort) {
      const port = this.localPort;
      this.localPort = 0;
      runAdb(this.adb, ['-s', this.deviceId, 'forward', '--remove', `tcp:${port}`], 3000, this.env).catch(() => {});
    }
  }

  /** 等上一次启动流程收尾后，以新参数重新启动（版本不匹配 / codec options 不被支持）。 */
  _restart(nextOpts) {
    const prev = this.starting;
    this._discardAttempt();
    const run = () => {
      if (this.stopped) return;
      this.start(nextOpts).catch((err) => this.stop(err.message));
    };
    if (prev) prev.catch(() => {}).finally(run);
    else run();
  }

  /** 按设备真实显示能力计算编码长边上限：不超过配置上限，也不超过源显示长边的一半（低分屏不做无意义放大）。 */
  resolveMaxSize() {
    const limit = this.config.scrcpyMaxSize || 960;
    const p = (this.device && this.device.props) || {};
    const srcLong = Math.max(Number(p.width) || 0, Number(p.height) || 0);
    if (!srcLong) return limit;
    // 1080×1920 → 960（输出 540×960）；720×1280 → 640（输出 360×640）
    const half = Math.max(240, Math.floor(srcLong / 2 / 2) * 2);
    return Math.min(limit, half);
  }

  /** 按硬件能力限制推流帧率：低端机（≤4 核或 ≤2GB 内存）封顶 30fps，其余沿用配置上限。 */
  resolveMaxFps() {
    let fps = this.config.scrcpyMaxFps || 60;
    const hw = ((this.device && this.device.props) || {}).hardware || {};
    if ((hw.cpuCores && hw.cpuCores <= 4) || (hw.memTotalMb && hw.memTotalMb <= 2048)) {
      fps = Math.min(fps, 30);
    }
    return fps;
  }

  async _startImpl({ retriedVersion = false, retriedCodecOptions = false } = {}) {
    if (this.stopped) return;
    const gen = ++this.gen;
    const stale = () => this.stopped || gen !== this.gen;

    const scid = (crypto.randomBytes(4).readUInt32BE(0) & 0x7fffffff).toString(16).padStart(8, '0');
    const port = await getFreePort();
    if (stale()) return;
    this.scid = scid;
    this.localPort = port;

    // 服务端默认会在退出/崩溃时删除推送的 jar；传 cleanup=false 可保留，配合尺寸校验跳过重复推送
    // （734KB×18 台在共享 USB 2.0 上行时重复推送要十几秒）。
    const localSize = fs.statSync(this.serverPath).size;
    let remoteSize = -1;
    try {
      const out = await runAdb(
        this.adb,
        [
          '-s',
          this.deviceId,
          'shell',
          `if [ -s ${REMOTE_SERVER_PATH} ]; then wc -c < ${REMOTE_SERVER_PATH}; else echo 0; fi`,
        ],
        5000,
        this.env,
      );
      remoteSize = parseInt(String(out).trim().split(/\s+/)[0], 10) || 0;
    } catch {
      remoteSize = -1;
    }
    if (stale()) return;
    if (remoteSize !== localSize) {
      await runAdb(this.adb, ['-s', this.deviceId, 'push', this.serverPath, REMOTE_SERVER_PATH], 15000, this.env);
      if (stale()) return;
    }
    await runAdb(
      this.adb,
      ['-s', this.deviceId, 'forward', `tcp:${port}`, `localabstract:scrcpy_${scid}`],
      5000,
      this.env,
    );
    if (stale()) return;

    const maxSize = this.resolveMaxSize();
    const bitrate = this.config.scrcpyBitrate || 4000000;
    const maxFps = this.resolveMaxFps();

    const majorVersion = parseInt(this.version, 10) || 3;
    // 实测 Android 9 三星（SM-G9500 / stagefright ACodec::setupVideoEncoder）在设备侧命令行
    // 超长（≥299 字节）时会直接 SIGABRT，且一旦崩溃就永远出不了画面：
    // 精简命令行（短 jar 路径、省略默认值参数）+ 长度预算；如仍有设备因参数异常退出，
    // 自动去掉 video_codec_options 重试并记住该设备。
    const codecOptions = String(this.config.scrcpyCodecOptions || '').trim();
    const useCodecOptions =
      Boolean(codecOptions) && !retriedCodecOptions && !codecOptionsUnsupported.has(this.deviceId);
    this.codecOptionsActive = useCodecOptions;

    // 设备侧实际命令行（adb shell 之后拼接的字符串）长度受控，避免越过 ~299 字节崩溃阈值
    const deviceCmd = [
      `CLASSPATH=${REMOTE_SERVER_PATH}`,
      'app_process',
      '/',
      'com.genymobile.scrcpy.Server',
      this.version,
      `scid=${scid}`,
      'video=true',
      'audio=false',
      'control=true',
      `max_size=${maxSize}`,
      `video_bit_rate=${bitrate}`,
      `max_fps=${maxFps}`,
      'tunnel_forward=true',
    ];
    const appendIfFits = (group) => {
      if (!group.length) return true;
      if ([...deviceCmd, ...group].join(' ').length > CMDLINE_SAFE_LIMIT) return false;
      deviceCmd.push(...group);
      return true;
    };
    if (useCodecOptions && !appendIfFits([`video_codec_options=${codecOptions}`])) {
      this.codecOptionsActive = false;
      this.logger.warn(`[scrcpy] ${this.deviceId} 命令行长度受限，已忽略 video_codec_options=${codecOptions}`);
    }
    appendIfFits([
      'send_device_meta=true',
      'send_frame_meta=true',
      ...(majorVersion < 5 ? ['send_codec_meta=true'] : []),
      'send_dummy_byte=true',
    ]);
    appendIfFits(['cleanup=false']);
    const serverArgs = ['-s', this.deviceId, 'shell', ...deviceCmd];

    let stderrText = '';
    const proc = spawn(this.adb, serverArgs, { stdio: ['ignore', 'pipe', 'pipe'], env: this.env });
    this.proc = proc;

    proc.stderr.on('data', (chunk) => {
      stderrText += chunk.toString('utf8');
    });
    proc.stdout.on('data', (chunk) => {
      const msg = chunk.toString('utf8').trim();
      if (msg && /ERROR|Exception/i.test(msg)) stderrText += `\n${msg}`;
    });

    const parser = new ScrcpyVideoParser({ expectDummy: true, majorVersion });
    this.parser = parser;

    parser.on('meta', (meta) => {
      if (stale()) return;
      const first = !this.meta;
      this.meta = meta;
      const frame = encodeWsMeta(meta);
      for (const ws of this.clients) ws.sendBinary(frame);
      if (first) this.logger.log(`[scrcpy] ${this.deviceId} 已就绪（${meta.width}×${meta.height} H.264）`);
    });

    parser.on('packet', (pkt) => {
      if (stale()) return;
      if (pkt.isConfig) {
        this.configPacket = pkt;
      } else if (pkt.isKeyFrame) {
        this.keyFramePacket = pkt;
        this.deltaSinceKeyFrame = 0;
        this.resetPending = false;
      } else {
        this.deltaSinceKeyFrame += 1;
      }
      if (!pkt.isConfig) {
        this.framesInWindow += 1;
        this.bytesInWindow += pkt.data.length;
      }
      const frame = encodeWsVideo(pkt);
      for (const ws of this.clients) ws.sendBinary(frame);
    });

    parser.on('error', (err) => {
      if (stale()) return;
      this.logger.warn(`[scrcpy] ${this.deviceId} 视频流解析异常：${err.message}`);
      this.stop(err.message);
    });

    let procDone = false;
    let exitCode = null;
    let finishScheduled = false;
    let finished = false;

    const evaluateEnd = (fallbackReason) => {
      if (stale() || finished) return;
      finished = true;
      // 视频 socket 关闭可能早于 app_process 的 exit 事件，等退出码/ stderr 落定后再判定
      const codecCrash =
        this.codecOptionsActive &&
        !retriedCodecOptions &&
        (exitCode === 134 || /stack corruption|Aborted/i.test(stderrText));
      if (codecCrash) {
        codecOptionsUnsupported.add(this.deviceId);
        this.logger.warn(
          `[scrcpy] ${this.deviceId} 服务端异常退出（退出码 ${exitCode ?? 134}），改为不传 video_codec_options 重试`,
        );
        this._restart({ retriedVersion, retriedCodecOptions: true });
        return;
      }
      const match = stderrText.match(/server version \(([^)]+)\) does not match/i);
      if (match && !retriedVersion) {
        this.version = match[1].trim();
        this.supportsResetVideo = parseFloat(this.version) >= 2.4;
        this.logger.log(`[scrcpy] ${this.deviceId} 自动适配服务端版本 ${this.version}`);
        this._restart({ retriedVersion: true, retriedCodecOptions });
        return;
      }
      if (exitCode === null) {
        this.stop(fallbackReason || '视频通道关闭');
        return;
      }
      this.stop(exitCode === 0 ? '进程退出' : `进程异常退出 (${exitCode})`);
    };

    const onServerEnd = (fallbackReason) => {
      if (stale() || finished || finishScheduled) return;
      finishScheduled = true;
      setTimeout(() => {
        finishScheduled = false;
        evaluateEnd(fallbackReason);
      }, procDone ? 0 : 250);
    };

    proc.on('close', (code) => {
      procDone = true;
      exitCode = code;
      onServerEnd();
    });

    // Connect video socket (wait for dummy byte so adb forward race doesn't close prematurely),
    // then connect control socket.
    const videoConn = await connectVideoWithDummy(port, Date.now() + 5000, stale);
    if (stale()) {
      videoConn?.videoSocket?.destroy();
      return;
    }
    if (!videoConn) {
      throw new Error(stderrText.trim() || '连接 scrcpy 视频通道超时');
    }
    const { videoSocket, initialChunk } = videoConn;
    this.videoSocket = videoSocket;

    let controlSocket = null;
    try {
      controlSocket = await connectTcp(port, 1500);
      if (stale()) {
        controlSocket.destroy();
        return;
      }
      this.controlSocket = controlSocket;
    } catch (err) {
      if (stale()) return;
      this.logger.warn(`[scrcpy] ${this.deviceId} 控制通道连接失败（降级 adb input）：${err.message}`);
    }

    videoSocket.on('data', (chunk) => parser.push(chunk));
    videoSocket.on('close', () => onServerEnd('视频通道关闭'));
    videoSocket.on('error', (err) => onServerEnd(err.message));
    controlSocket?.on('error', () => {});
    parser.push(initialChunk);

    this.ready = true;
    this.pool?.updateStream(this.deviceId, { fps: 0, kb: 0, active: true, channel: 'scrcpy' });
    this.statsTimer = setInterval(() => {
      if (stale()) return;
      const fps = this.framesInWindow;
      const kb = Math.round(this.bytesInWindow / 1024);
      this.framesInWindow = 0;
      this.bytesInWindow = 0;
      this.pool?.updateStream(this.deviceId, { fps, kb, active: true, channel: 'scrcpy' });
      const statsFrame = encodeWsStats({ fps, kb });
      for (const ws of this.clients) ws.sendBinary(statsFrame);
    }, 1000);
    this.statsTimer.unref?.();
  }

  /** Map (x, y) from srcW×srcH (device props) into scrcpy's actual videoSize. */
  mapCoords(x, y, srcW, srcH) {
    const vw = (this.meta && this.meta.width) || srcW || 1080;
    const vh = (this.meta && this.meta.height) || srcH || 2400;
    const sw = srcW || vw;
    const sh = srcH || vh;
    const mx = Math.max(0, Math.min(vw - 1, Math.round((x * vw) / sw)));
    const my = Math.max(0, Math.min(vh - 1, Math.round((y * vh) / sh)));
    return { x: mx, y: my, width: vw, height: vh };
  }

  sendControl(buf) {
    if (!this.controlReady) return false;
    try {
      return this.controlSocket.write(buf);
    } catch {
      return false;
    }
  }

  injectTouch(action, pointerId, x, y, srcW, srcH) {
    const pt = this.mapCoords(x, y, srcW, srcH);
    return this.sendControl(encodeTouch(action, pointerId, pt.x, pt.y, pt.width, pt.height));
  }

  async injectTap(x, y, srcW, srcH) {
    const started = Date.now();
    const pt = this.mapCoords(x, y, srcW, srcH);
    if (!this.sendControl(encodeTouch(TOUCH_ACTION.DOWN, 1n, pt.x, pt.y, pt.width, pt.height))) {
      return null;
    }
    await sleep(18);
    this.sendControl(encodeTouch(TOUCH_ACTION.UP, 1n, pt.x, pt.y, pt.width, pt.height));
    return Date.now() - started;
  }

  async injectSwipe(x1, y1, x2, y2, durationMs, srcW, srcH) {
    const started = Date.now();
    const p1 = this.mapCoords(x1, y1, srcW, srcH);
    const p2 = this.mapCoords(x2, y2, srcW, srcH);
    if (!this.sendControl(encodeTouch(TOUCH_ACTION.DOWN, 1n, p1.x, p1.y, p1.width, p1.height))) {
      return null;
    }
    const steps = Math.max(3, Math.min(30, Math.round((durationMs || 300) / 16)));
    const stepDelay = Math.max(8, Math.round((durationMs || 300) / steps));
    for (let i = 1; i <= steps; i++) {
      await sleep(stepDelay);
      if (!this.controlReady) break;
      const t = i / steps;
      const cx = Math.round(p1.x + (p2.x - p1.x) * t);
      const cy = Math.round(p1.y + (p2.y - p1.y) * t);
      this.sendControl(encodeTouch(TOUCH_ACTION.MOVE, 1n, cx, cy, p1.width, p1.height));
    }
    this.sendControl(encodeTouch(TOUCH_ACTION.UP, 1n, p2.x, p2.y, p1.width, p1.height));
    return Date.now() - started;
  }

  injectKey(keycode) {
    const started = Date.now();
    if (!this.sendControl(encodeKeycode(KEY_ACTION.DOWN, keycode))) return null;
    this.sendControl(encodeKeycode(KEY_ACTION.UP, keycode));
    return Date.now() - started;
  }

  injectText(text) {
    // scrcpy INJECT_TEXT handles ASCII reliably; non-ASCII falls back to adb input
    if (/[^\x20-\x7e]/.test(text)) return null;
    const started = Date.now();
    if (!this.sendControl(encodeText(text))) return null;
    return Date.now() - started;
  }

  cleanupSockets() {
    try {
      this.videoSocket?.destroy();
    } catch {}
    try {
      this.controlSocket?.destroy();
    } catch {}
    try {
      this.proc?.kill('SIGKILL');
    } catch {}
    this.videoSocket = null;
    this.controlSocket = null;
    this.proc = null;
    if (this.localPort) {
      const port = this.localPort;
      this.localPort = 0;
      runAdb(this.adb, ['-s', this.deviceId, 'forward', '--remove', `tcp:${port}`], 3000, this.env).catch(() => {});
    }
  }

  stop(reason = '') {
    if (this.stopped) return;
    this.stopped = true;
    this.ready = false;
    this.resetPending = false;
    this.codecOptionsActive = false;
    if (this.statsTimer) clearInterval(this.statsTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.statsTimer = null;
    this.idleTimer = null;

    this.cleanupSockets();
    for (const ws of this.clients) {
      try {
        ws.close(1000, reason);
      } catch {}
    }
    this.clients.clear();
    this.pool?.updateStream(this.deviceId, { fps: 0, kb: 0, active: false, channel: 'scrcpy' });
    if (reason) this.logger.log(`[scrcpy] ${this.deviceId} 会话结束（${reason}）`);
    this.onStopped?.(this.deviceId);
  }
}

class ScrcpyHub {
  constructor({ pool, config, logger = console }) {
    this.pool = pool;
    this.config = config;
    this.logger = logger;
    this.sessions = new Map();
  }

  getSession(deviceId) {
    const s = this.sessions.get(deviceId);
    return s && !s.stopped ? s : null;
  }

  open({ deviceId, adb, env, serverPath, version, ws, device = null }) {
    let session = this.getSession(deviceId);
    if (!session) {
      session = new ScrcpyDeviceSession({
        deviceId,
        device,
        adb,
        env,
        serverPath,
        version,
        config: this.config,
        pool: this.pool,
        logger: this.logger,
        onStopped: (id) => {
          if (this.sessions.get(id) === session) this.sessions.delete(id);
        },
      });
      this.sessions.set(deviceId, session);
    }
    session.addClient(ws);
    return session;
  }

  stopDevice(deviceId, reason = '设备停止') {
    const s = this.sessions.get(deviceId);
    if (s) s.stop(reason);
  }

  stopAll() {
    for (const s of [...this.sessions.values()]) s.stop('服务退出');
    this.sessions.clear();
  }
}

module.exports = { ScrcpyDeviceSession, ScrcpyHub };
