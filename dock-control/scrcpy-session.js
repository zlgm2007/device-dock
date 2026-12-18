'use strict';

// Per-device scrcpy-server session:
// - Pushes scrcpy-server.jar & opens adb forward tunnel
// - Parses H.264 video packets + broadcasts to attached WebSocket viewers
// - Exposes low-latency control socket (touch / key / text) replacing `adb shell input`

const { spawn, execFile } = require('node:child_process');
const crypto = require('node:crypto');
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
} = require('./scrcpy-protocol');

const REMOTE_SERVER_PATH = '/data/local/tmp/scrcpy-server.jar';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runAdb(adb, args, timeout = 10000) {
  return new Promise((resolve, reject) => {
    execFile(adb, args, { timeout, encoding: 'utf8' }, (err, stdout, stderr) => {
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
  constructor({ deviceId, adb, serverPath, version, config, pool, logger = console, onStopped }) {
    this.deviceId = deviceId;
    this.adb = adb;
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

  async start(retriedVersion = false) {
    if (this.starting) return this.starting;
    this.starting = this._startImpl(retriedVersion).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async _startImpl(retriedVersion) {
    if (this.stopped) return;
    const scid = (crypto.randomBytes(4).readUInt32BE(0) & 0x7fffffff).toString(16).padStart(8, '0');
    const port = await getFreePort();
    this.scid = scid;
    this.localPort = port;

    await runAdb(this.adb, ['-s', this.deviceId, 'push', this.serverPath, REMOTE_SERVER_PATH], 15000);
    await runAdb(this.adb, ['-s', this.deviceId, 'forward', `tcp:${port}`, `localabstract:scrcpy_${scid}`], 5000);

    const maxSize = this.config.scrcpyMaxSize || 960;
    const bitrate = this.config.scrcpyBitrate || 4000000;
    const maxFps = this.config.scrcpyMaxFps || 60;

    const majorVersion = parseInt(this.version, 10) || 3;
    const serverArgs = [
      '-s',
      this.deviceId,
      'shell',
      `CLASSPATH=${REMOTE_SERVER_PATH}`,
      'app_process',
      '/',
      'com.genymobile.scrcpy.Server',
      this.version,
      `scid=${scid}`,
      'log_level=info',
      'video=true',
      'audio=false',
      'control=true',
      `max_size=${maxSize}`,
      `video_bit_rate=${bitrate}`,
      `max_fps=${maxFps}`,
      'video_codec_options=i-frame-interval=1',
      'tunnel_forward=true',
      'send_device_meta=true',
      'send_frame_meta=true',
      ...(majorVersion < 5 ? ['send_codec_meta=true'] : []),
      'send_dummy_byte=true',
    ];

    let stderrText = '';
    const proc = spawn(this.adb, serverArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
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
      this.meta = meta;
      const frame = encodeWsMeta(meta);
      for (const ws of this.clients) ws.sendBinary(frame);
      this.logger.log(`[scrcpy] ${this.deviceId} 已就绪（${meta.width}×${meta.height} H.264）`);
    });

    parser.on('packet', (pkt) => {
      if (pkt.isConfig) {
        this.configPacket = pkt;
      } else if (pkt.isKeyFrame) {
        this.keyFramePacket = pkt;
        this.deltaSinceKeyFrame = 0;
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
      this.logger.warn(`[scrcpy] ${this.deviceId} 视频流解析异常：${err.message}`);
      this.stop(err.message);
    });

    proc.on('close', (code) => {
      if (this.stopped) return;
      const match = stderrText.match(/server version \(([^)]+)\) does not match/i);
      if (match && !retriedVersion) {
        this.version = match[1].trim();
        this.logger.log(`[scrcpy] ${this.deviceId} 自动适配服务端版本 ${this.version}`);
        this.cleanupSockets();
        this._startImpl(true).catch((err) => this.stop(err.message));
        return;
      }
      this.stop(code === 0 ? '进程退出' : `进程异常退出 (${code})`);
    });

    // Connect video socket (wait for dummy byte so adb forward race doesn't close prematurely),
    // then connect control socket.
    const videoConn = await connectVideoWithDummy(port, Date.now() + 5000, () => this.stopped);
    if (!videoConn || this.stopped) {
      throw new Error(stderrText.trim() || '连接 scrcpy 视频通道超时');
    }
    const { videoSocket, initialChunk } = videoConn;
    this.videoSocket = videoSocket;

    let controlSocket = null;
    try {
      controlSocket = await connectTcp(port, 1500);
      this.controlSocket = controlSocket;
    } catch (err) {
      this.logger.warn(`[scrcpy] ${this.deviceId} 控制通道连接失败（降级 adb input）：${err.message}`);
    }

    videoSocket.on('data', (chunk) => parser.push(chunk));
    videoSocket.on('close', () => {
      if (!this.stopped) this.stop('视频通道关闭');
    });
    videoSocket.on('error', (err) => {
      if (!this.stopped) this.stop(err.message);
    });
    controlSocket?.on('error', () => {});
    parser.push(initialChunk);

    this.ready = true;
    this.pool?.updateStream(this.deviceId, { fps: 0, kb: 0, active: true });
    this.statsTimer = setInterval(() => {
      if (this.stopped) return;
      const fps = this.framesInWindow;
      const kb = Math.round(this.bytesInWindow / 1024);
      this.framesInWindow = 0;
      this.bytesInWindow = 0;
      this.pool?.updateStream(this.deviceId, { fps, kb, active: true });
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
      runAdb(this.adb, ['-s', this.deviceId, 'forward', '--remove', `tcp:${port}`], 3000).catch(() => {});
    }
  }

  stop(reason = '') {
    if (this.stopped) return;
    this.stopped = true;
    this.ready = false;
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
    this.pool?.updateStream(this.deviceId, { fps: 0, kb: 0, active: false });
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

  open({ deviceId, adb, serverPath, version, ws }) {
    let session = this.getSession(deviceId);
    if (!session) {
      session = new ScrcpyDeviceSession({
        deviceId,
        adb,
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
