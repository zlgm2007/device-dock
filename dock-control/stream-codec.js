'use strict';

// 实时流的编解码辅助：ffmpeg 定位、JPEG 帧拆分（JpegFramer）、一次性子进程执行、PNG→JPEG 种子帧转换。

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);
const MAX_FRAME_BYTES = 3 * 1024 * 1024;

/** Locate ffmpeg: explicit config → env → common paths → PATH. */
function findFfmpeg(explicit) {
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [
    explicit,
    process.env.DOCK_FFMPEG,
    '/opt/homebrew/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    '/usr/bin/ffmpeg',
    path.join(os.homedir(), 'bin', exe),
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

/** Splits a concatenated JPEG byte stream into complete frames. */
class JpegFramer {
  constructor() {
    this.buf = Buffer.alloc(0);
  }

  push(chunk) {
    if (!chunk || !chunk.length) return [];
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const frames = [];
    for (;;) {
      const soi = this.buf.indexOf(SOI);
      if (soi < 0) {
        // Keep the last byte: it may be 0xFF, the first half of a marker split across chunks.
        this.buf = this.buf.length > 1 ? this.buf.subarray(this.buf.length - 1) : this.buf;
        break;
      }
      if (soi > 0) this.buf = this.buf.subarray(soi);
      const eoi = this.buf.indexOf(EOI, 2);
      if (eoi < 0) {
        if (this.buf.length > MAX_FRAME_BYTES) this.buf = Buffer.alloc(0);
        break;
      }
      const frame = Buffer.from(this.buf.subarray(0, eoi + 2));
      this.buf = this.buf.subarray(eoi + 2);
      frames.push(frame);
    }
    return frames;
  }
}

function runBinary(file, args, timeout = 6000, input = null, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'], env });
    const out = [];
    const err = [];
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(reject, new Error('timeout'));
    }, timeout);
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', (e) => finish(reject, e));
    child.on('close', (code) => {
      if (code === 0) finish(resolve, Buffer.concat(out));
      else finish(reject, new Error(Buffer.concat(err).toString().trim() || `exit ${code}`));
    });
    if (input) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

/** Convert a PNG screenshot into a JPEG frame matching the stream size. */
async function pngToJpeg(ffmpeg, png, spec) {
  const jpeg = await runBinary(
    ffmpeg,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'image2pipe',
      '-c:v',
      'png',
      '-i',
      'pipe:0',
      '-frames:v',
      '1',
      '-an',
      '-vf',
      `scale=${spec.width}:${spec.height}`,
      '-c:v',
      'mjpeg',
      '-q:v',
      String(spec.quality ?? 5),
      '-pix_fmt',
      'yuvj420p',
      '-f',
      'image2pipe',
      'pipe:1',
    ],
    6000,
    png,
  );
  return jpeg && jpeg.length > 100 ? jpeg : null;
}

module.exports = { findFfmpeg, JpegFramer, runBinary, pngToJpeg };
