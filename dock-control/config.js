'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  const raw = fs.readFileSync(file, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv(path.join(ROOT, '.env'));

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const config = {
  root: ROOT,
  version: pkg.version,
  host: process.env.DOCK_HOST || '127.0.0.1',
  port: num(process.env.DOCK_PORT, 8787),
  adbPath: process.env.DOCK_ADB || '',
  demo: process.env.DOCK_DEMO === '1',
  dataDir: process.env.DOCK_DATA_DIR ? path.resolve(ROOT, process.env.DOCK_DATA_DIR) : path.join(ROOT, 'data'),
  pollMs: Math.max(500, num(process.env.DOCK_POLL_MS, 2000)),
  leaseTtlSec: Math.max(30, num(process.env.DOCK_LEASE_TTL_SEC, 600)),
  webDir: path.join(ROOT, 'dock-web'),

  // 实时画面：优先 scrcpy-server (H.264 → WebSocket → WebCodecs)，次选 screenrecord → ffmpeg → MJPEG，兜底截图轮询
  scrcpyEnabled: process.env.DOCK_SCRCPY !== '0',
  scrcpyServerPath: process.env.DOCK_SCRCPY_SERVER || '',
  scrcpyMaxSize: Math.min(1920, Math.max(360, num(process.env.DOCK_SCRCPY_MAX_SIZE, 960))),
  scrcpyBitrate: Math.max(500000, num(process.env.DOCK_SCRCPY_BITRATE, 4000000)),
  scrcpyMaxFps: Math.min(120, Math.max(10, num(process.env.DOCK_SCRCPY_FPS, 60))),

  ffmpegPath: process.env.DOCK_FFMPEG || '',
  streamEnabled: process.env.DOCK_STREAM !== '0',
  streamFps: Math.min(60, Math.max(5, num(process.env.DOCK_STREAM_FPS, 30))),
  streamWidth: Math.min(1080, Math.max(240, num(process.env.DOCK_STREAM_WIDTH, 540))),
  streamBitrate: Math.max(500000, num(process.env.DOCK_STREAM_BITRATE, 3000000)),
  streamQuality: Math.min(31, Math.max(2, num(process.env.DOCK_STREAM_Q, 5))),
  streamMaxSessions: Math.max(1, num(process.env.DOCK_STREAM_MAX_SESSIONS, 3)),
  streamOfflineGraceMs: Math.max(0, num(process.env.DOCK_STREAM_GRACE_MS, 4000)),
  streamMaxWaitMs: Math.max(10000, num(process.env.DOCK_STREAM_MAX_WAIT_MS, 300000)),

  // 手机网络抓包：系统全局代理 + 本机 HTTP/HTTPS 代理（adb reverse 反连，不依赖同一 Wi-Fi）
  netEnabled: process.env.DOCK_NET !== '0',
  netDevicePort: Math.min(65535, Math.max(1024, num(process.env.DOCK_NET_DEVICE_PORT, 8790))),
  netMaxEntries: Math.max(50, Math.min(2000, num(process.env.DOCK_NET_MAX_ENTRIES, 500))),
  netPreviewBytes: Math.max(0, Math.min(65536, num(process.env.DOCK_NET_PREVIEW_BYTES, 4096))),
  netAppPollMs: Math.max(500, num(process.env.DOCK_NET_APP_POLL_MS, 1500)),
  opensslPath: process.env.DOCK_OPENSSL || '',

  // 按 App 专用 CA 抓包（mitmproxy）：每个 App 独立 CA（data/certs/<appId>/）+ 独立 mitmdump 实例 + 域名白名单
  captureEnabled: process.env.DOCK_CAPTURE !== '0',
  mitmdumpPath: process.env.DOCK_MITMDUMP || '',
  captureBasePort: Math.min(65535, Math.max(1024, num(process.env.DOCK_CAPTURE_PORT, 18080))),
  captureZygoteWaitMs: Math.max(5000, num(process.env.DOCK_CAPTURE_ZYGOTE_WAIT_MS, 90000)),
  capturePollMs: Math.max(200, num(process.env.DOCK_CAPTURE_POLL_MS, 500)),
};

module.exports = config;
