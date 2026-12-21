'use strict';

// Low-latency live view: adb screenrecord(H.264) → ffmpeg → JPEG frames →
// multipart/x-mixed-replace (MJPEG) consumed natively by <img>.
// The device encodes H.264 in hardware, so capture is no longer limited by the
// ~400-500ms `screencap -p` PNG round-trip.

const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const { findFfmpeg, JpegFramer, runBinary, pngToJpeg } = require('./stream-codec');

const BOUNDARY = 'dockframe';
const SCREENRECORD_LIMIT_SEC = 170;
// adb 报设备不可用（掉线/重枚举/未授权）的错误特征：此时暂停管道等待设备恢复，
// 不把会话判死、不让浏览器反复重连。
const DEVICE_GONE_RE =
  /device\s+['"]?[^'"]+['"]?\s+not found|device offline|no devices\/emulators found|device unauthorized|error: closed|device still connecting/i;

class StreamSession {
  constructor({ deviceId, spec, res, config, pool, logger = console, onClosed }) {
    this.deviceId = deviceId;
    this.spec = spec;
    this.res = res;
    this.config = config;
    this.pool = pool;
    this.logger = logger;
    this.onClosed = onClosed;

    this.stopped = false;
    this.gen = 0;
    this.failures = 0;
    this.pipelineHasFrames = false;
    this.framer = new JpegFramer();
    this.addbProc = null;
    this.ffProc = null;
    this.restartTimer = null;
    this.lastAdbErr = '';
    this.lastFfmpegErr = '';
    this.waiting = false;
    this.waitStartedAt = 0;
    this.waitLogAt = 0;

    this.framesInWindow = 0;
    this.totalFrames = 0;
    this.framesSinceSpawn = 0;
    this.lastFrameKb = 0;
    // screenrecord 按屏幕刷新率出帧（60/120Hz），这里按目标帧率抽帧。
    // nextDueAt 采用绝对时间表（每次 += minInterval）而不是「距上一帧」判断：
    // 25fps 源抽到 20fps 不会因 40ms < 50ms 被砍半成 12.5fps。
    this.minInterval = 1000 / (config.streamFps || 30);
    this.nextDueAt = 0;
    this.lastFrameAt = 0;
    // 成簇到达的帧（部分机型 USB 全速链路/编码器一批吐出多帧）不能一簇只放一帧、
    // 也不能连发塞给浏览器：最多暂存 2 帧，到节拍再发，输出节奏均匀且不丢帧。
    this.queue = [];
    this.maxQueue = 2;
    this.paceTimer = null;
  }

  start() {
    const res = this.res;
    res.writeHead(200, {
      'Content-Type': `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Pragma: 'no-cache',
      Connection: 'close',
      'X-Dock-Stream': 'mjpeg',
    });
    res.flushHeaders?.();

    this.statsTimer = setInterval(() => this.publishStats(), 1000);
    this.statsTimer.unref?.();
    // 设备短暂闪断（USB 重枚举、池刷新抖动）不立刻断流：宽限期内恢复则流不断；
    // 超过宽限期进入等待态（保留浏览器连接），设备恢复后自动续接。
    const graceMs = this.config.streamOfflineGraceMs ?? 4000;
    this.offlineSince = 0;
    this.healthTimer = setInterval(() => {
      if (this.stopped) return;
      if (this.waiting) {
        this.checkWaiting();
        return;
      }
      if (this.pool.isOnline(this.deviceId)) {
        this.offlineSince = 0;
        return;
      }
      if (!this.offlineSince) this.offlineSince = Date.now();
      if (Date.now() - this.offlineSince >= graceMs) this.enterWaiting('设备离线');
    }, 1000);
    this.healthTimer.unref?.();

    res.on('close', () => this.stop());
    res.on('error', () => this.stop());
    this.pool.updateStream(this.deviceId, { fps: 0, kb: 0, active: true, channel: 'mjpeg' });
    this.logger.log(`[stream] ${this.deviceId} 实时流会话开始（${this.spec.width}×${this.spec.height}）`);
    this.spawnPipeline();
  }

  spawnPipeline() {
    if (this.stopped) return;
    this.waiting = false;
    const gen = ++this.gen;
    this.pipelineHasFrames = false;
    this.framesSinceSpawn = 0;
    this.clearQueue();
    this.lastAdbErr = '';
    this.lastFfmpegErr = '';
    this.framer = new JpegFramer();

    const { spec } = this;
    let adb;
    let ff;
    try {
      adb = spawn(
        spec.adb,
        [
          '-s',
          spec.serial,
          'exec-out',
          'screenrecord',
          '--output-format=h264',
          '--size',
          `${spec.width}x${spec.height}`,
          '--bit-rate',
          String(spec.bitrate),
          '--time-limit',
          String(SCREENRECORD_LIMIT_SEC),
          '-',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], env: spec.env || process.env },
      );
      ff = spawn(
        spec.ffmpeg,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-probesize',
          '32768',
          '-analyzeduration',
          '0',
          '-framerate',
          '25',
          '-f',
          'h264',
          '-i',
          'pipe:0',
          '-an',
          '-c:v',
          'mjpeg',
          '-q:v',
          String(spec.quality ?? 5),
          '-pix_fmt',
          'yuvj420p',
          '-threads',
          '1',
          '-f',
          'image2pipe',
          'pipe:1',
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
    } catch (err) {
      this.logger.warn(`[stream] ${this.deviceId} 启动画面流失败：${err.message}`);
      this.stop();
      return;
    }

    this.adbProc = adb;
    this.ffProc = ff;
    adb.stdout.pipe(ff.stdin);
    ff.stdin.on('error', () => {});
    adb.stderr.on('data', (chunk) => {
      this.lastAdbErr = String(chunk).trim().slice(0, 300);
    });
    ff.stderr.on('data', (chunk) => {
      this.lastFfmpegErr = String(chunk).trim().slice(-300);
    });
    ff.stdout.on('data', (chunk) => {
      if (gen !== this.gen) return;
      const frames = this.framer.push(chunk);
      for (const frame of frames) {
        this.framesSinceSpawn += 1;
        this.handleFrame(frame, true);
      }
    });

    const finish = (reason) => {
      if (gen !== this.gen) return;
      this.gen += 1;
      try {
        adb.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      try {
        ff.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      if (this.stopped || this.waiting) return;
      const detail = this.lastAdbErr || reason || this.lastFfmpegErr || '未知原因';
      // 设备不可用（adb 报 not found/offline/unauthorized 或池子已判离线）：进入等待态，
      // 保留 HTTP 流连接，设备恢复后自动续接，不再终止会话引发重连风暴。
      if (!this.pool.isOnline(this.deviceId) || DEVICE_GONE_RE.test(detail)) {
        this.enterWaiting(detail);
        return;
      }
      const hadFrames = this.pipelineHasFrames;
      if (hadFrames) {
        this.failures = 0;
      } else {
        this.failures += 1;
        if (this.failures >= 3) {
          this.logger.error(`[stream] ${this.deviceId} 实时流终止：连续 ${this.failures} 次启动失败（${detail}）`);
          this.stop();
          return;
        }
      }
      // 错开多台设备的重启时间，避免两路 screenrecord/ffmpeg 同时重启抢占 USB 与 CPU
      this.restartTimer = setTimeout(() => this.spawnPipeline(), 350 + Math.floor(Math.random() * 450));
      this.restartTimer.unref?.();
    };

    adb.on('error', (err) => {
      this.lastAdbErr = err.message;
      finish(`adb 启动失败：${err.message}`);
    });
    ff.on('error', (err) => {
      this.lastFfmpegErr = err.message;
      finish(`ffmpeg 启动失败：${err.message}`);
    });
    adb.on('close', () => finish(this.lastAdbErr || 'screenrecord 退出'));
    ff.on('close', () => finish(this.lastFfmpegErr || 'ffmpeg 退出'));

    // screenrecord is damage-driven: a static screen produces no frames at
    // all. Seed the viewer with a single screenshot so something is shown
    // immediately; live frames take over as soon as the screen changes.
    this.captureSeed(gen);
  }

  killPipeline() {
    try {
      this.adbProc?.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    try {
      this.ffProc?.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    this.adbProc = null;
    this.ffProc = null;
  }

  // 设备暂时不可用：保留与浏览器的流连接，停掉管道，每秒探测设备是否恢复；
  // 恢复后自动重新 spawn（带种子帧），前端 img 无需重连。
  enterWaiting(reason) {
    if (this.stopped || this.waiting) return;
    this.waiting = true;
    this.waitStartedAt = Date.now();
    this.offlineSince = 0;
    this.failures = 0;
    this.gen += 1;
    this.clearQueue();
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.killPipeline();
    this.pool.updateStream(this.deviceId, { fps: 0, kb: this.lastFrameKb, active: true, channel: 'mjpeg' });
    const now = Date.now();
    if (!this.waitLogAt || now - this.waitLogAt > 15000) {
      this.waitLogAt = now;
      this.logger.warn(
        `[stream] ${this.deviceId} 实时流暂停，等待设备恢复（${String(reason || '设备不可用').slice(0, 160)}）`,
      );
    }
  }

  checkWaiting() {
    if (this.stopped || !this.waiting) return;
    if (this.pool.isOnline(this.deviceId)) {
      this.waiting = false;
      this.failures = 0;
      this.offlineSince = 0;
      this.waitLogAt = 0;
      this.logger.log(`[stream] ${this.deviceId} 设备已恢复在线，实时流自动续接`);
      this.spawnPipeline();
      return;
    }
    const maxWait = this.config.streamMaxWaitMs ?? 300000;
    if (Date.now() - this.waitStartedAt >= maxWait) {
      this.logger.warn(`[stream] ${this.deviceId} 等待设备恢复超时（${Math.round(maxWait / 1000)}s），关闭实时流会话`);
      this.stop();
    }
  }

  async captureSeed(gen) {
    if (gen !== this.gen || this.stopped || this.waiting) return;
    try {
      const png = await runBinary(
        this.spec.adb,
        ['-s', this.spec.serial, 'exec-out', 'screencap', '-p'],
        6000,
        null,
        this.spec.env || process.env,
      );
      if (this.stopped || gen !== this.gen || this.framesSinceSpawn > 0) return;
      const jpeg = await pngToJpeg(this.spec.ffmpeg, png, this.spec);
      if (!jpeg || this.stopped || gen !== this.gen || this.framesSinceSpawn > 0) return;
      this.handleFrame(jpeg, false);
    } catch {
      /* seed is best-effort; live frames still work on the next screen change */
    }
  }

  handleFrame(frame, fromPipeline = true) {
    if (this.stopped || this.res.writableEnded) return;
    if (fromPipeline) this.pipelineHasFrames = true;
    // Backpressure: if the browser is slow, keep only the freshest frames.
    if (this.res.writableLength > 1.5 * 1024 * 1024) {
      this.queue.length = 0;
      return;
    }
    // 超出缓冲上限丢弃最旧帧，保证低延迟；队列排空后按节拍发下一帧。
    if (this.queue.length >= this.maxQueue) this.queue.shift();
    this.queue.push(frame);
    this.drainQueue();
  }

  drainQueue() {
    if (this.stopped || this.res.writableEnded || !this.queue.length) return;
    const now = performance.now();
    // 给 2ms 抖动容差，否则 60Hz 源取 30fps 会隔帧丢失。
    if (this.nextDueAt && now + 2 < this.nextDueAt) {
      this.scheduleDrain(this.nextDueAt - now);
      return;
    }
    const frame = this.queue.shift();
    // 节拍推进：只有「按原定节拍提前 ≤2ms」才保留节拍表（now < nextDueAt）；
    // 一旦已到点或迟到（now >= nextDueAt），就以当前发出时刻重新起算下一拍，
    // 避免上一帧迟到 20 多毫秒、下一帧却只隔几毫秒连发塞给浏览器。
    if (this.nextDueAt && now < this.nextDueAt) this.nextDueAt += this.minInterval;
    else this.nextDueAt = now + this.minInterval;
    this.lastFrameAt = now;
    this.emitFrame(frame);
    if (this.queue.length) this.scheduleDrain(this.nextDueAt - now);
  }

  scheduleDrain(delay) {
    if (this.paceTimer || this.stopped || !this.queue.length) return;
    this.paceTimer = setTimeout(() => {
      this.paceTimer = null;
      this.drainQueue();
    }, Math.max(1, Math.ceil(delay)));
    this.paceTimer.unref?.();
  }

  clearQueue() {
    this.queue.length = 0;
    clearTimeout(this.paceTimer);
    this.paceTimer = null;
    this.nextDueAt = 0;
  }

  emitFrame(frame) {
    this.framesInWindow += 1;
    this.totalFrames += 1;
    this.lastFrameKb = Math.round(frame.length / 1024);
    try {
      this.res.write(`--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`);
      this.res.write(frame);
      this.res.write('\r\n');
    } catch {
      this.stop();
    }
  }

  publishStats() {
    if (this.stopped) return;
    const fps = this.framesInWindow;
    this.framesInWindow = 0;
    this.pool.updateStream(this.deviceId, { fps, kb: this.lastFrameKb, active: true, channel: 'mjpeg' });
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.waiting = false;
    this.gen += 1;
    this.clearQueue();
    clearInterval(this.statsTimer);
    clearInterval(this.healthTimer);
    clearTimeout(this.restartTimer);
    this.killPipeline();
    this.pool.updateStream(this.deviceId, { fps: 0, kb: this.lastFrameKb, active: false, channel: 'mjpeg' });
    try {
      if (!this.res.writableEnded) this.res.end();
    } catch {
      /* ignore */
    }
    this.onClosed?.(this);
  }
}

/** Tracks live stream sessions per device and enforces a concurrency cap. */
class StreamHub {
  constructor({ pool, config, logger = console }) {
    this.pool = pool;
    this.config = config;
    this.logger = logger;
    this.sessions = new Map();
  }

  activeCount(deviceId) {
    return (this.sessions.get(deviceId) || new Set()).size;
  }

  open({ deviceId, spec, res, req }) {
    const session = new StreamSession({
      deviceId,
      spec,
      res,
      config: this.config,
      pool: this.pool,
      logger: this.logger,
      onClosed: (s) => {
        const set = this.sessions.get(deviceId);
        if (!set) return;
        set.delete(s);
        if (!set.size) this.sessions.delete(deviceId);
      },
    });
    let set = this.sessions.get(deviceId);
    if (!set) {
      set = new Set();
      this.sessions.set(deviceId, set);
    }
    set.add(session);
    session.start();
    req.on('close', () => session.stop());
    return session;
  }

  stopAll() {
    for (const set of this.sessions.values()) {
      for (const session of [...set]) session.stop();
    }
  }
}

module.exports = { BOUNDARY, JpegFramer, StreamSession, StreamHub, findFfmpeg };
