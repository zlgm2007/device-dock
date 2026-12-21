'use strict';

// scrcpy-server discovery, version detection, video stream parser, and control message encoder.
// Supports scrcpy v2.x & v3.x binary protocol with zero external dependencies.

const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRCPY_CONTROL = {
  INJECT_KEYCODE: 0,
  INJECT_TEXT: 1,
  INJECT_TOUCH_EVENT: 2,
  INJECT_SCROLL_EVENT: 3,
  SET_SCREEN_POWER_MODE: 10,
  RESET_VIDEO: 17,
};

const TOUCH_ACTION = {
  DOWN: 0,
  UP: 1,
  MOVE: 2,
};

const KEY_ACTION = {
  DOWN: 0,
  UP: 1,
};

const WS_MSG = {
  META: 0x01,
  VIDEO: 0x02,
  STATS: 0x03,
};

/** Locate scrcpy-server jar: explicit → env → Homebrew / system share → PATH → ~/.device-dock. */
function findScrcpyServer(explicit) {
  const candidates = [
    explicit,
    process.env.DOCK_SCRCPY_SERVER,
    process.env.SCRCPY_SERVER_PATH,
    '/opt/homebrew/share/scrcpy/scrcpy-server',
    '/usr/local/share/scrcpy/scrcpy-server',
    '/usr/share/scrcpy/scrcpy-server',
    path.join(os.homedir(), '.device-dock', 'scrcpy-server'),
  ].filter(Boolean);

  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch {
      /* keep looking */
    }
  }

  // Check relative to `scrcpy` binary in PATH (e.g. <prefix>/bin/scrcpy → <prefix>/share/scrcpy/scrcpy-server)
  const exe = process.platform === 'win32' ? 'scrcpy.exe' : 'scrcpy';
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const bin = path.join(dir, exe);
    try {
      if (fs.existsSync(bin)) {
        const real = fs.realpathSync(bin);
        const share = path.resolve(path.dirname(real), '..', 'share', 'scrcpy', 'scrcpy-server');
        if (fs.existsSync(share) && fs.statSync(share).isFile()) return share;
        const beside = path.join(path.dirname(real), 'scrcpy-server');
        if (fs.existsSync(beside) && fs.statSync(beside).isFile()) return beside;
      }
    } catch {
      /* keep looking */
    }
  }
  return null;
}

/** Detect scrcpy version from sibling/PATH `scrcpy --version`, fallback to '3.1'. */
function detectScrcpyVersion(serverPath) {
  const exe = process.platform === 'win32' ? 'scrcpy.exe' : 'scrcpy';
  const candidates = [];
  if (serverPath) {
    candidates.push(path.resolve(path.dirname(serverPath), '..', '..', 'bin', exe));
    candidates.push(path.join(path.dirname(serverPath), exe));
  }
  candidates.push('/opt/homebrew/bin/scrcpy', '/usr/local/bin/scrcpy', 'scrcpy');

  for (const bin of candidates) {
    try {
      if (bin !== 'scrcpy' && !fs.existsSync(bin)) continue;
      const out = execFileSync(bin, ['--version'], { timeout: 2000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const m = out.match(/scrcpy\s+([0-9]+\.[0-9]+(?:\.[0-9]+)?)/i);
      if (m) return m[1];
    } catch {
      /* try next */
    }
  }
  return '3.1';
}

/**
 * Parses scrcpy video socket stream:
 *   [1B dummy (optional)] + [64B deviceName] + [4B codecId, 4B width, 4B height]
 *   followed by frames: [8B ptsAndFlags, 4B packetSize, <packetSize>B H.264 data].
 */
class ScrcpyVideoParser extends EventEmitter {
  constructor({ expectDummy = true, majorVersion = 3 } = {}) {
    super();
    this.stage = expectDummy ? 'dummy' : 'device_meta';
    this.majorVersion = majorVersion;
    this.buf = Buffer.alloc(0);
    this.deviceName = '';
    this.codecId = 0;
    this.width = 0;
    this.height = 0;
  }

  push(chunk) {
    if (!chunk || !chunk.length) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;

    while (true) {
      if (this.stage === 'dummy') {
        if (this.buf.length < 1) return;
        this.buf = this.buf.subarray(1);
        this.stage = 'device_meta';
      }

      if (this.stage === 'device_meta') {
        if (this.buf.length < 64) return;
        const rawName = this.buf.subarray(0, 64);
        const zero = rawName.indexOf(0);
        this.deviceName = rawName.subarray(0, zero >= 0 ? zero : 64).toString('utf8');
        this.buf = this.buf.subarray(64);
        this.stage = 'codec_meta';
      }

      if (this.stage === 'codec_meta') {
        const metaLen = this.majorVersion >= 5 ? 16 : 12;
        if (this.buf.length < metaLen) return;
        this.codecId = this.buf.readUInt32BE(0);
        if (this.majorVersion >= 5) {
          this.width = this.buf.readUInt32BE(8);
          this.height = this.buf.readUInt32BE(12);
        } else {
          this.width = this.buf.readUInt32BE(4);
          this.height = this.buf.readUInt32BE(8);
        }
        this.buf = this.buf.subarray(metaLen);
        this.stage = 'packet_header';
        this.emit('meta', {
          deviceName: this.deviceName,
          codecId: this.codecId,
          width: this.width,
          height: this.height,
        });
      }

      if (this.stage === 'packet_header') {
        if (this.buf.length < 12) return;
        const ptsAndFlags = this.buf.readBigUInt64BE(0);
        // scrcpy v5+：bit63 为 session meta（编码器重置/尺寸变化时重发），12 字节头部内携带 width/height，
        // 而非普通视频包（普通包 bit63 恒为 0，故不会与 pts/packet size 混淆）。
        if (this.majorVersion >= 5 && (ptsAndFlags & (1n << 63n)) !== 0n) {
          const w = Number(ptsAndFlags & 0xffffffffn);
          const h = this.buf.readUInt32BE(8);
          this.buf = this.buf.subarray(12);
          if (w > 0 && h > 0 && w <= 16384 && h <= 16384) {
            this.width = w;
            this.height = h;
            this.emit('meta', { deviceName: this.deviceName, codecId: this.codecId, width: w, height: h });
          }
          continue;
        }
        const size = this.buf.readUInt32BE(8);
        if (size > 16 * 1024 * 1024) {
          this.emit('error', new Error(`scrcpy packet too large: ${size}`));
          return;
        }
        if (this.buf.length < 12 + size) return;

        const isConfig =
          this.majorVersion >= 5 ? (ptsAndFlags & (1n << 62n)) !== 0n : (ptsAndFlags & (1n << 63n)) !== 0n;
        const isKeyFrame =
          this.majorVersion >= 5 ? (ptsAndFlags & (1n << 61n)) !== 0n : (ptsAndFlags & (1n << 62n)) !== 0n;
        const ptsMask = this.majorVersion >= 5 ? (1n << 61n) - 1n : (1n << 62n) - 1n;
        const ptsUs = ptsAndFlags & ptsMask;
        const data = Buffer.from(this.buf.subarray(12, 12 + size));
        this.buf = this.buf.subarray(12 + size);
        this.emit('packet', { isConfig, isKeyFrame, ptsUs, data });
      }
    }
  }
}

/** Encode scrcpy INJECT_KEYCODE (14 bytes). */
function encodeKeycode(action, keycode, repeat = 0, metastate = 0) {
  const buf = Buffer.allocUnsafe(14);
  buf[0] = SCRCPY_CONTROL.INJECT_KEYCODE;
  buf[1] = action & 0xff;
  buf.writeInt32BE(keycode | 0, 2);
  buf.writeInt32BE(repeat | 0, 6);
  buf.writeInt32BE(metastate | 0, 10);
  return buf;
}

/** Encode scrcpy INJECT_TEXT (5 + utf8Len bytes). */
function encodeText(text) {
  const utf8 = Buffer.from(String(text), 'utf8');
  const buf = Buffer.allocUnsafe(5 + utf8.length);
  buf[0] = SCRCPY_CONTROL.INJECT_TEXT;
  buf.writeUInt32BE(utf8.length, 1);
  utf8.copy(buf, 5);
  return buf;
}

/** Encode scrcpy INJECT_TOUCH_EVENT (32 bytes). */
function encodeTouch(action, pointerId, x, y, width, height, pressure = null) {
  const buf = Buffer.allocUnsafe(32);
  buf[0] = SCRCPY_CONTROL.INJECT_TOUCH_EVENT;
  buf[1] = action & 0xff;
  buf.writeBigInt64BE(BigInt(pointerId), 2);
  buf.writeInt32BE(Math.round(x), 10);
  buf.writeInt32BE(Math.round(y), 14);
  buf.writeUInt16BE(Math.max(1, Math.round(width)) & 0xffff, 18);
  buf.writeUInt16BE(Math.max(1, Math.round(height)) & 0xffff, 20);
  const p = pressure !== null ? pressure : action === TOUCH_ACTION.UP ? 0 : 0xffff;
  buf.writeUInt16BE(p & 0xffff, 22);
  buf.writeInt32BE(action === TOUCH_ACTION.UP ? 0 : 1, 24); // actionButton: AMOTION_EVENT_BUTTON_PRIMARY
  buf.writeInt32BE(action === TOUCH_ACTION.UP ? 0 : 1, 28); // buttons
  return buf;
}

/** Encode scrcpy SET_SCREEN_POWER_MODE (2 bytes). */
function encodeScreenPower(mode) {
  return Buffer.from([SCRCPY_CONTROL.SET_SCREEN_POWER_MODE, mode & 0xff]);
}

/** Encode scrcpy RESET_VIDEO (1 byte): 重启设备端采集/编码器，立即产出新的 config + 关键帧。 */
function encodeResetVideo() {
  return Buffer.from([SCRCPY_CONTROL.RESET_VIDEO]);
}

/** Encode browser WebSocket binary frame for video meta. */
function encodeWsMeta({ width, height, codecId }) {
  const buf = Buffer.allocUnsafe(9);
  buf[0] = WS_MSG.META;
  buf.writeUInt16BE(width & 0xffff, 1);
  buf.writeUInt16BE(height & 0xffff, 3);
  buf.writeUInt32BE(codecId >>> 0, 5);
  return buf;
}

/** Encode browser WebSocket binary frame for an H.264 packet. */
function encodeWsVideo({ isConfig, isKeyFrame, ptsUs, data }) {
  const buf = Buffer.allocUnsafe(6 + data.length);
  buf[0] = WS_MSG.VIDEO;
  buf[1] = (isConfig ? 1 : 0) | (isKeyFrame ? 2 : 0);
  // 32-bit wrapped timestamp in milliseconds for WebCodecs VideoFrame timestamp
  const tsMs = Number((BigInt(ptsUs || 0) / 1000n) & 0xffffffffn);
  buf.writeUInt32BE(tsMs >>> 0, 2);
  data.copy(buf, 6);
  return buf;
}

/** Encode browser WebSocket binary frame for periodic stream stats. */
function encodeWsStats({ fps, kb }) {
  const buf = Buffer.allocUnsafe(5);
  buf[0] = WS_MSG.STATS;
  buf.writeUInt16BE(Math.max(0, Math.round(fps || 0)) & 0xffff, 1);
  buf.writeUInt16BE(Math.max(0, Math.round(kb || 0)) & 0xffff, 3);
  return buf;
}

module.exports = {
  SCRCPY_CONTROL,
  TOUCH_ACTION,
  KEY_ACTION,
  WS_MSG,
  findScrcpyServer,
  detectScrcpyVersion,
  ScrcpyVideoParser,
  encodeKeycode,
  encodeText,
  encodeTouch,
  encodeScreenPower,
  encodeResetVideo,
  encodeWsMeta,
  encodeWsVideo,
  encodeWsStats,
};
