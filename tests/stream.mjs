// 实时流管道测试（不需要真机）：假 adb 输出 H.264 测试图 → ffmpeg → MJPEG multipart。
// 验证 StreamHub / StreamSession / JpegFramer 能端到端产出可解码的 JPEG 帧。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import streamMod from '../dock-control/stream.js';

const require = createRequire(import.meta.url);
const { StreamHub, JpegFramer, findFfmpeg } = streamMod;
const config = require('../dock-control/config.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function testFramer() {
  const f1 = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from('first-frame'), Buffer.from([0xff, 0xd9])]);
  const f2 = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from('second-frame-longer'), Buffer.from([0xff, 0xd9])]);
  const all = Buffer.concat([Buffer.from('garbage'), f1, Buffer.from('xx'), f2, Buffer.from([0xff, 0xd8, 0x01])]);
  const framer = new JpegFramer();
  const out = [];
  // feed in awkward chunk sizes to exercise buffering across chunks
  for (let i = 0; i < all.length; i += 5) out.push(...framer.push(all.subarray(i, i + 5)));
  assert.equal(out.length, 2, '应拆出 2 个完整 JPEG 帧');
  assert.deepEqual(Buffer.from(out[0]), f1);
  assert.deepEqual(Buffer.from(out[1]), f2);
  console.log('  ✓ JpegFramer 跨分片解析 JPEG 帧正确');
}

async function testStreamPipeline() {
  const ffmpeg = findFfmpeg(config.ffmpegPath);
  if (!ffmpeg) {
    console.log('  - 跳过实时流管道测试（本机无 ffmpeg）');
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-stream-test-'));
  const fakeAdb = path.join(tmp, 'fake-adb.sh');
  fs.writeFileSync(
    fakeAdb,
    `#!/bin/sh
case " $* " in
  *" screencap "*)
    exec "${ffmpeg}" -hide_banner -loglevel error -f lavfi -i color=c=blue:s=540x1200 -frames:v 1 -c:v png -f image2pipe pipe:1 ;;
  *)
    exec "${ffmpeg}" -hide_banner -loglevel error -re -f lavfi -i testsrc2=size=540x1200:rate=25 -t 20 -c:v libx264 -preset ultrafast -tune zerolatency -g 25 -f h264 - ;;
esac
`,
  );
  fs.chmodSync(fakeAdb, 0o755);

  const stats = [];
  const fakePool = {
    isOnline: () => true,
    updateStream: (_id, s) => stats.push(s),
  };
  const hub = new StreamHub({ pool: fakePool, config: { ...config, streamEnabled: true, streamFps: 20, streamQuality: 5 } });

  const server = http.createServer((req, res) => {
    const spec = { adb: fakeAdb, ffmpeg, serial: 'FAKE-0001', width: 540, height: 1200, bitrate: 2000000, quality: 5 };
    hub.open({ deviceId: 'FAKE-0001', spec, res, req });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const controller = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/stream`, { signal: controller.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /multipart\/x-mixed-replace; boundary=dockframe/);
  assert.equal(res.headers.get('x-dock-stream'), 'mjpeg');

  const reader = res.body.getReader();
  const started = Date.now();
  let buf = Buffer.alloc(0);
  let frames = 0;
  let bytes = 0;
  const parts = [];
  while (Date.now() - started < 2600) {
    const { value, done } = await reader.read();
    if (done) break;
    buf = Buffer.concat([buf, Buffer.from(value)]);
    for (;;) {
      const b = buf.indexOf('--dockframe\r\n');
      if (b < 0) break;
      const headerEnd = buf.indexOf('\r\n\r\n', b);
      if (headerEnd < 0) break;
      const header = buf.subarray(b, headerEnd).toString('utf8');
      const m = header.match(/Content-Length: (\d+)/);
      if (!m) break;
      const len = Number(m[1]);
      const start = headerEnd + 4;
      if (buf.length < start + len + 2) break;
      const jpeg = buf.subarray(start, start + len);
      parts.push(jpeg);
      frames += 1;
      bytes += len;
      buf = buf.subarray(start + len + 2);
    }
  }
  controller.abort();
  await sleep(150);
  hub.stopAll();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });

  assert.ok(frames >= 12, `2.6 秒内应收到多帧（含首帧截图），实际 ${frames}`);
  assert.ok(frames <= 62, `帧率应被节流在约 20fps，实际 ${frames} 帧`);
  assert.equal(parts[0][0], 0xff);
  assert.equal(parts[0][1], 0xd8);
  assert.equal(parts[0][parts[0].length - 2], 0xff);
  assert.equal(parts[0][parts[0].length - 1], 0xd9);
  const maxFps = Math.max(...stats.filter((s) => s.active).map((s) => s.fps));
  assert.ok(maxFps >= 4, `服务端统计 fps 应 > 0，实际 ${maxFps}`);
  assert.equal(stats[stats.length - 1].active, false, '停止后应上报 streamActive=false');
  console.log(`  ✓ 实时流管道端到端：${frames} 帧 / 2.6s，平均 ${Math.round(bytes / frames / 1024)}KB/帧，服务端统计 ${maxFps}fps`);
}

// 设备短暂离线时流会话应「暂停等待」而不是终止：保留 HTTP 连接，设备恢复后自动续接。
async function testStreamResilience() {
  const ffmpeg = findFfmpeg(config.ffmpegPath);
  if (!ffmpeg) {
    console.log('  - 跳过流暂停/恢复测试（本机无 ffmpeg）');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-stream-test-'));
  const fakeAdb = path.join(tmp, 'fake-adb.sh');
  fs.writeFileSync(
    fakeAdb,
    `#!/bin/sh
case " $* " in
  *" screencap "*)
    exec "${ffmpeg}" -hide_banner -loglevel error -f lavfi -i color=c=blue:s=540x1200 -frames:v 1 -c:v png -f image2pipe pipe:1 ;;
  *)
    exec "${ffmpeg}" -hide_banner -loglevel error -re -f lavfi -i testsrc2=size=540x1200:rate=25 -t 30 -c:v libx264 -preset ultrafast -tune zerolatency -g 25 -f h264 - ;;
esac
`,
  );
  fs.chmodSync(fakeAdb, 0o755);

  let online = true;
  const logs = [];
  const push = (level) => (...args) => logs.push({ level, text: args.join(' ') });
  const fakePool = {
    isOnline: () => online,
    updateStream: () => {},
  };
  const hub = new StreamHub({
    pool: fakePool,
    config: { ...config, streamEnabled: true, streamFps: 20, streamQuality: 5, streamOfflineGraceMs: 300, streamMaxWaitMs: 8000 },
    logger: { log: push('log'), warn: push('warn'), error: push('error'), info: push('log') },
  });

  const server = http.createServer((req, res) => {
    const spec = { adb: fakeAdb, ffmpeg, serial: 'FAKE-0002', width: 540, height: 1200, bitrate: 2000000, quality: 5 };
    hub.open({ deviceId: 'FAKE-0002', spec, res, req });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const controller = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/stream`, { signal: controller.signal });
  let frames = 0;
  const pump = (async () => {
    let carry = '';
    const reader = res.body.getReader();
    const dec = new TextDecoder('latin1');
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const s = carry + dec.decode(value, { stream: true });
        const matches = s.match(/--dockframe\r\n/g);
        if (matches) frames += matches.length;
        carry = s.slice(-16);
      }
    } catch {
      /* aborted */
    }
  })();

  await sleep(1800);
  assert.ok(frames >= 3, `连接初期应持续出帧，实际 ${frames}`);

  // 设备离线：流会话应暂停等待而非终止（管道被关闭后不再出帧，但 HTTP 流保持打开）
  online = false;
  await sleep(3500);
  const framesAtPause = frames;
  const pauseLog = logs.find((l) => l.text.includes('实时流暂停，等待设备恢复'));
  assert.ok(pauseLog, `设备离线应记录暂停等待日志，实际日志：${logs.map((l) => l.text).join(' | ')}`);
  assert.ok(!logs.some((l) => l.text.includes('实时流终止')), '设备离线不应把会话判死（实时流终止）');
  await sleep(600);
  assert.ok(frames - framesAtPause <= 2, `暂停期间不应继续出帧，实际新增 ${frames - framesAtPause}`);

  // 设备恢复：同一 HTTP 连接上应自动续接出帧，不需要前端重连
  online = true;
  await sleep(2800);
  assert.ok(
    logs.some((l) => l.text.includes('设备已恢复在线，实时流自动续接')),
    '设备恢复后应记录自动续接日志',
  );
  assert.ok(frames > framesAtPause + 3, `恢复后同一连接应继续收到帧，实际新增 ${frames - framesAtPause}`);

  controller.abort();
  await pump;
  await sleep(150);
  hub.stopAll();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`  ✓ 设备离线流暂停等待 + 恢复自动续接（同一连接累计 ${frames} 帧，无「实时流终止」刷屏）`);
}

// 成簇到达的帧（如 K40 通过 USB 全速链路时每 ~100ms 一批 2~3 帧）应按节拍均匀输出，
// 不能一簇只放一帧（会被削到 ~10fps），也不能簇内连发（浏览器来不及逐帧绘制）。
async function testStreamBurstPacing() {
  const { StreamSession } = streamMod;
  const frameAt = [];
  const res = {
    writableEnded: false,
    writableLength: 0,
    write(chunk) {
      if (typeof chunk === 'string' && chunk.startsWith('--dockframe')) frameAt.push(performance.now());
      return true;
    },
    end() {},
    on() {},
  };
  const session = new StreamSession({
    deviceId: 'BURST-0001',
    spec: {},
    res,
    config: { ...config, streamFps: 30 },
    pool: { isOnline: () => true, updateStream: () => {} },
  });
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(2048), Buffer.from([0xff, 0xd9])]);
  // 模拟 10 批 × 3 帧，每 ~100ms 一批、簇内间隔 2ms（源约 20fps）
  for (let batch = 0; batch < 10; batch += 1) {
    for (let i = 0; i < 3; i += 1) {
      session.handleFrame(jpeg, true);
      await sleep(2);
    }
    await sleep(94);
  }
  // 等节拍器把批次剩余帧发完（高负载主机上定时器可能延迟，最多等 2.5s）
  const drainDeadline = Date.now() + 2500;
  while (frameAt.length < 30 && Date.now() < drainDeadline) await sleep(25);
  if (frameAt.length < 30) await sleep(120);
  session.stop();

  const gaps = frameAt.slice(1).map((t, i) => t - frameAt[i]);
  const maxGap = Math.max(...gaps);
  const minGap = Math.min(...gaps);
  const avgGap = gaps.reduce((a, b) => a + b, 0) / gaps.length;
  assert.ok(frameAt.length >= 28, `30 帧成簇输入应全部按节拍发出（不丢帧），实际 ${frameAt.length}`);
  assert.ok(minGap >= 8, `相邻输出帧应保持节拍间隔（不连发塞给浏览器），实际最小间隔 ${minGap.toFixed(1)}ms`);
  assert.ok(maxGap <= 100, `成簇间隙应被平滑（不应出现 ~100ms 停帧），实际最大间隔 ${maxGap.toFixed(1)}ms`);
  assert.ok(avgGap >= 25 && avgGap <= 45, `平均帧间隔应接近 33ms（30fps），实际 ${avgGap.toFixed(1)}ms`);
  console.log(`  ✓ 成簇帧节拍平滑：${frameAt.length} 帧，间隔 ${minGap.toFixed(0)}~${maxGap.toFixed(0)}ms（平均 ${avgGap.toFixed(0)}ms，源 ~100ms 一批）`);
}

testFramer();
await testStreamBurstPacing();
await testStreamPipeline();
await testStreamResilience();
console.log('\n实时流测试全部通过 ✅');
