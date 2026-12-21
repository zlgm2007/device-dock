import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { OPCODE, encodeWsFrame, WsFrameParser, acceptWebSocket } = require('../dock-control/ws');
const {
  SCRCPY_CONTROL,
  TOUCH_ACTION,
  KEY_ACTION,
  WS_MSG,
  ScrcpyVideoParser,
  encodeKeycode,
  encodeText,
  encodeTouch,
  encodeResetVideo,
  encodeWsMeta,
  encodeWsVideo,
} = require('../dock-control/scrcpy-protocol');
const { ScrcpyDeviceSession, ScrcpyHub } = require('../dock-control/scrcpy-session');
const { AdbProvider } = require('../dock-control/adb-provider');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function testWsFrameRoundtrip() {
  const parser = new WsFrameParser();
  const texts = [];
  const bins = [];
  parser.on('text', (s) => texts.push(s));
  parser.on('binary', (b) => bins.push(b));

  const big = Buffer.alloc(70000, 0xab);
  const f1 = encodeWsFrame(OPCODE.TEXT, Buffer.from('hello scrcpy'), { mask: true });
  const f2 = encodeWsFrame(OPCODE.BINARY, big, { mask: true });

  // Feed in odd byte chunks to verify fragmentation handling
  const combined = Buffer.concat([f1, f2]);
  parser.push(combined.subarray(0, 5));
  parser.push(combined.subarray(5, 300));
  parser.push(combined.subarray(300));

  assert.deepEqual(texts, ['hello scrcpy']);
  assert.equal(bins.length, 1);
  assert.equal(bins[0].length, 70000);
  assert.equal(bins[0][0], 0xab);
  console.log('  ✓ WebSocket RFC 6455 帧编解码与分片重组正确');
}

function testScrcpyProtocolParserAndControl() {
  const parser = new ScrcpyVideoParser({ expectDummy: true });
  const metas = [];
  const packets = [];
  parser.on('meta', (m) => metas.push(m));
  parser.on('packet', (p) => packets.push(p));

  const dummy = Buffer.from([0x00]);
  const devName = Buffer.alloc(64, 0);
  Buffer.from('Pixel_8_Pro').copy(devName);
  const codecMeta = Buffer.alloc(12);
  codecMeta.writeUInt32BE(0x68323634, 0); // 'h264'
  codecMeta.writeUInt32BE(720, 4);
  codecMeta.writeUInt32BE(1600, 8);

  const cfgData = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1e]);
  const cfgHdr = Buffer.alloc(12);
  cfgHdr.writeBigUInt64BE(1n << 63n, 0); // config flag
  cfgHdr.writeUInt32BE(cfgData.length, 8);

  const keyData = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84]);
  const keyHdr = Buffer.alloc(12);
  keyHdr.writeBigUInt64BE((1n << 62n) | 123456n, 0); // keyframe + pts
  keyHdr.writeUInt32BE(keyData.length, 8);

  const stream = Buffer.concat([dummy, devName, codecMeta, cfgHdr, cfgData, keyHdr, keyData]);
  parser.push(stream.subarray(0, 20));
  parser.push(stream.subarray(20, 90));
  parser.push(stream.subarray(90));

  assert.equal(metas.length, 1);
  assert.equal(metas[0].deviceName, 'Pixel_8_Pro');
  assert.equal(metas[0].width, 720);
  assert.equal(metas[0].height, 1600);

  assert.equal(packets.length, 2);
  assert.equal(packets[0].isConfig, true);
  assert.equal(packets[0].isKeyFrame, false);
  assert.deepEqual(packets[0].data, cfgData);
  assert.equal(packets[1].isConfig, false);
  assert.equal(packets[1].isKeyFrame, true);
  assert.equal(packets[1].ptsUs, 123456n);

  const touch = encodeTouch(TOUCH_ACTION.DOWN, 1n, 360, 800, 720, 1600);
  assert.equal(touch.length, 32);
  assert.equal(touch[0], SCRCPY_CONTROL.INJECT_TOUCH_EVENT);
  assert.equal(touch[1], TOUCH_ACTION.DOWN);
  assert.equal(touch.readInt32BE(10), 360);
  assert.equal(touch.readInt32BE(14), 800);
  assert.equal(touch.readUInt16BE(18), 720);
  assert.equal(touch.readUInt16BE(20), 1600);

  const key = encodeKeycode(KEY_ACTION.DOWN, 4);
  assert.equal(key.length, 14);
  assert.equal(key[0], SCRCPY_CONTROL.INJECT_KEYCODE);
  assert.equal(key.readInt32BE(2), 4);

  const txt = encodeText('hello');
  assert.equal(txt[0], SCRCPY_CONTROL.INJECT_TEXT);
  assert.equal(txt.readUInt32BE(1), 5);
  assert.equal(txt.subarray(5).toString('utf8'), 'hello');

  const wsMeta = encodeWsMeta({ width: 720, height: 1600, codecId: 0x68323634 });
  assert.equal(wsMeta[0], WS_MSG.META);
  assert.equal(wsMeta.readUInt16BE(1), 720);
  assert.equal(wsMeta.readUInt16BE(3), 1600);

  const wsVid = encodeWsVideo(packets[1]);
  assert.equal(wsVid[0], WS_MSG.VIDEO);
  assert.equal(wsVid[1], 2); // keyframe bit
  assert.equal(wsVid.readUInt32BE(2), 123); // 123456us -> 123ms

  // Also verify scrcpy v5.x (16B codec meta, bit 62=config, bit 61=keyframe)
  const p5 = new ScrcpyVideoParser({ expectDummy: true, majorVersion: 5 });
  const m5 = [];
  const pk5 = [];
  p5.on('meta', (m) => m5.push(m));
  p5.on('packet', (p) => pk5.push(p));
  const cm5 = Buffer.alloc(16);
  cm5.writeUInt32BE(0x68323634, 0);
  cm5.writeUInt32BE(0x80000000, 4);
  cm5.writeUInt32BE(432, 8);
  cm5.writeUInt32BE(960, 12);
  const cfg5 = Buffer.alloc(12);
  cfg5.writeBigUInt64BE(1n << 62n, 0);
  cfg5.writeUInt32BE(cfgData.length, 8);
  const key5 = Buffer.alloc(12);
  key5.writeBigUInt64BE((1n << 61n) | 5000n, 0);
  key5.writeUInt32BE(keyData.length, 8);
  p5.push(Buffer.concat([dummy, devName, cm5, cfg5, cfgData, key5, keyData]));
  assert.equal(m5[0].width, 432);
  assert.equal(m5[0].height, 960);
  assert.equal(pk5[0].isConfig, true);
  assert.equal(pk5[1].isKeyFrame, true);
  assert.equal(pk5[1].ptsUs, 5000n);

  // v5 编码器重置后重发 session meta（bit63 + width/height），随后是新的 config/keyframe/delta；
  // 解析器必须正确跳过 12 字节 session 头，不能把它当成普通视频包导致后续字节失步。
  const sessHdr = Buffer.alloc(12);
  sessHdr.writeBigUInt64BE((1n << 63n) | 432n, 0);
  sessHdr.writeUInt32BE(960, 8);
  const cfg5b = Buffer.alloc(12);
  cfg5b.writeBigUInt64BE(1n << 62n, 0);
  cfg5b.writeUInt32BE(cfgData.length, 8);
  const key5b = Buffer.alloc(12);
  key5b.writeBigUInt64BE((1n << 61n) | 9000n, 0);
  key5b.writeUInt32BE(keyData.length, 8);
  const delta5b = Buffer.alloc(12);
  delta5b.writeBigUInt64BE(9100n, 0);
  delta5b.writeUInt32BE(keyData.length, 8);
  const afterReset = Buffer.concat([sessHdr, cfg5b, cfgData, key5b, keyData, delta5b, keyData]);
  p5.push(afterReset.subarray(0, 7));
  p5.push(afterReset.subarray(7));
  assert.equal(m5.length, 2);
  assert.equal(m5[1].width, 432);
  assert.equal(m5[1].height, 960);
  assert.equal(pk5.length, 5);
  assert.equal(pk5[2].isConfig, true);
  assert.equal(pk5[3].isKeyFrame, true);
  assert.equal(pk5[3].ptsUs, 9000n);
  assert.equal(pk5[4].isKeyFrame, false);
  assert.equal(pk5[4].ptsUs, 9100n);

  const rst = encodeResetVideo();
  assert.equal(SCRCPY_CONTROL.RESET_VIDEO, 17);
  assert.deepEqual([...rst], [17]);
  console.log('  ✓ scrcpy 视频流解析与触控/按键/文本控制协议编码正确');
}

function testKeyFrameResetOnStaleJoin() {
  const sentCtrl = [];
  const session = new ScrcpyDeviceSession({
    deviceId: 'MOCK-KF',
    adb: 'adb',
    serverPath: 'scrcpy-server',
    version: '5.1',
    config: {},
    pool: { updateStream: () => {} },
    logger: { log: () => {}, warn: () => {} },
  });
  session.ready = true;
  session.meta = { width: 540, height: 960, codecId: 0x68323634 };
  session.keyFramePacket = { isConfig: false, isKeyFrame: true, ptsUs: 1000n, data: Buffer.from([0x65, 1, 2]) };
  session.controlSocket = {
    destroyed: false,
    write(buf) {
      sentCtrl.push(buf);
      return true;
    },
  };

  // 缓存关键帧后面已有增量帧：新观看端加入需请求服务端重置编码器拿新关键帧
  session.deltaSinceKeyFrame = 5;
  const ws1 = { sent: [], sendBinary(b) { this.sent.push(b); }, on() {}, close() {} };
  session.addClient(ws1);
  assert.equal(sentCtrl.length, 1);
  assert.deepEqual([...sentCtrl[0]], [17]);
  assert.equal(session.clients.size, 1);

  // 关键帧仍然新鲜（尚无增量帧）：直接补发缓存，不应再次重置
  session.deltaSinceKeyFrame = 0;
  const ws2 = { sent: [], sendBinary(b) { this.sent.push(b); }, on() {}, close() {} };
  session.addClient(ws2);
  assert.equal(sentCtrl.length, 1);
  assert.equal(ws2.sent[0][0], WS_MSG.META);
  assert.equal(ws2.sent[1][0], WS_MSG.VIDEO);
  assert.equal(ws2.sent[1][1], 2); // keyframe bit

  session.stop('test done');
  assert.equal(session.clients.size, 0);
  console.log('  ✓ 新观看端加入时按需 RESET_VIDEO 请求关键帧 / 缓存新鲜时直接补发');
}

async function testWsUpgradeAndControlRouting() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-scrcpy-test-'));
  const fakeAdb = path.join(tmp, 'adb');
  const fakeServer = path.join(tmp, 'scrcpy-server');
  fs.writeFileSync(fakeServer, 'fake-jar');

  // Create a mock TCP server acting as scrcpy-server (video + control sockets)
  let controlReceived = [];
  let connIdx = 0;
  let videoSockRef = null;
  const mockScrcpyTcp = net.createServer((sock) => {
    const idx = ++connIdx;
    if (idx === 1) {
      videoSockRef = sock;
      const dummy = Buffer.from([0x00]);
      const devName = Buffer.alloc(64, 0);
      Buffer.from('MockPhone').copy(devName);
      const codecMeta = Buffer.alloc(12);
      codecMeta.writeUInt32BE(0x68323634, 0);
      codecMeta.writeUInt32BE(540, 4);
      codecMeta.writeUInt32BE(1200, 8);
      const nal = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1e]);
      const hdr = Buffer.alloc(12);
      hdr.writeBigUInt64BE(1n << 63n, 0);
      hdr.writeUInt32BE(nal.length, 8);
      sock.write(Buffer.concat([dummy, devName, codecMeta, hdr, nal]));
    } else {
      sock.on('data', (chunk) => controlReceived.push(chunk));
    }
  });
  await new Promise((r) => mockScrcpyTcp.listen(0, '127.0.0.1', r));
  const mockPort = mockScrcpyTcp.address().port;

  // Fake adb that ignores push/forward and connects/holds shell open
  fs.writeFileSync(
    fakeAdb,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('version')) { console.log('Android Debug Bridge version 1.0.41\\nVersion 37.0.3'); process.exit(0); }
if (args.includes('push') || args.includes('forward')) { process.exit(0); }
if (args.includes('app_process')) { setInterval(() => {}, 1000); }
`,
    { mode: 0o755 },
  );

  // Subclass ScrcpyDeviceSession to connect to mockPort instead of adb forward random port
  const poolStub = { updateStream: () => {} };
  const session = new ScrcpyDeviceSession({
    deviceId: 'MOCK-001',
    adb: fakeAdb,
    serverPath: fakeServer,
    version: '3.1',
    config: { scrcpyMaxSize: 960, scrcpyBitrate: 4000000, scrcpyMaxFps: 60 },
    pool: poolStub,
    logger: { log: () => {}, warn: () => {} },
  });

  // Start HTTP + WebSocket server
  const server = http.createServer();
  const wsFrames = [];
  server.on('upgrade', (req, socket, head) => {
    const ws = acceptWebSocket(req, socket, head);
    session.addClient(ws);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const httpPort = server.address().port;

  // Override _startImpl port allocation to use mockPort
  session.localPort = mockPort;
  const clientSock = net.createConnection({ host: '127.0.0.1', port: httpPort });
  const key = crypto.randomBytes(16).toString('base64');
  clientSock.write(
    `GET /api/devices/MOCK-001/ws HTTP/1.1\r\nHost: 127.0.0.1:${httpPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  );

  // 先等 WS 握手完成并加入会话，再让 mock 编码器发流：否则机器繁忙时握手晚于首批视频包，
  // 帧会在客户端加入前被广播丢弃，测试偶发收不到 VIDEO 帧。
  for (let i = 0; i < 150 && session.clients.size === 0; i += 1) await sleep(10);

  // Directly attach video & control sockets to session to test WS broadcast + AdbProvider routing
  const vSock = net.createConnection({ host: '127.0.0.1', port: mockPort });
  await new Promise((r) => vSock.once('connect', r));
  const cSock = net.createConnection({ host: '127.0.0.1', port: mockPort });
  await new Promise((r) => cSock.once('connect', r));

  session.videoSocket = vSock;
  session.controlSocket = cSock;
  session.ready = true;
  const parser = new ScrcpyVideoParser({ expectDummy: true });
  parser.on('meta', (meta) => {
    session.meta = meta;
    const f = encodeWsMeta(meta);
    for (const ws of session.clients) ws.sendBinary(f);
  });
  parser.on('packet', (pkt) => {
    const f = encodeWsVideo(pkt);
    for (const ws of session.clients) ws.sendBinary(f);
  });
  vSock.on('data', (d) => parser.push(d));

  const wsParser = new WsFrameParser();
  wsParser.on('binary', (buf) => wsFrames.push(buf));
  let handshakeDone = false;
  let leftover = Buffer.alloc(0);
  clientSock.on('data', (chunk) => {
    if (!handshakeDone) {
      leftover = Buffer.concat([leftover, chunk]);
      const idx = leftover.indexOf('\r\n\r\n');
      if (idx >= 0) {
        handshakeDone = true;
        wsParser.push(leftover.subarray(idx + 4));
      }
    } else {
      wsParser.push(chunk);
    }
  });

  for (let i = 0; i < 150; i += 1) {
    if (handshakeDone && wsFrames.some((f) => f[0] === WS_MSG.META) && wsFrames.some((f) => f[0] === WS_MSG.VIDEO)) break;
    await sleep(10);
  }
  assert.ok(handshakeDone, 'WebSocket 握手应成功');
  assert.ok(wsFrames.some((f) => f[0] === WS_MSG.META), '客户端应收到 WS META 帧');
  assert.ok(wsFrames.some((f) => f[0] === WS_MSG.VIDEO), '客户端应收到 WS H.264 视频帧');

  // Test AdbProvider routing through ScrcpyHub
  const adb = new AdbProvider(fakeAdb);
  const hub = new ScrcpyHub({ pool: poolStub, config: {} });
  hub.sessions.set('MOCK-001', session);
  adb.setScrcpyHub(hub);

  const tapMs = await adb.action('MOCK-001', { type: 'tap', x: 540, y: 1200 }, { props: { width: 1080, height: 2400 } });
  assert.ok(tapMs < 100, `scrcpy tap 应低延迟完成（实际 ${tapMs}ms）`);
  await adb.action('MOCK-001', { type: 'key', code: 4 }, { props: { width: 1080, height: 2400 } });
  await adb.action('MOCK-001', { type: 'text', text: 'abc' }, { props: { width: 1080, height: 2400 } });

  await sleep(50);
  const allCtrl = Buffer.concat(controlReceived);
  assert.ok(allCtrl.length >= 32 * 2 + 14 * 2 + 8, 'scrcpy 控制通道应收到触控/按键/文本二进制指令');
  // Verify coordinate scaling: 540/1080 * 540 = 270, 1200/2400 * 1200 = 600
  assert.equal(allCtrl.readInt32BE(10), 270);
  assert.equal(allCtrl.readInt32BE(14), 600);

  clientSock.destroy();
  videoSockRef?.destroy();
  session.stop('test done');
  mockScrcpyTcp.close();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('  ✓ WebSocket 推送 H.264 与 scrcpy 控制通道低延迟路由（含坐标缩放）正确');
}

async function main() {
  console.log('scrcpy & WebSocket 低延迟通道测试');
  testWsFrameRoundtrip();
  testScrcpyProtocolParserAndControl();
  testKeyFrameResetOnStaleJoin();
  await testWsUpgradeAndControlRouting();
  console.log('\n全部通过：4 项检查 ✅');
}

main().catch((err) => {
  console.error('\n测试失败：', err);
  process.exit(1);
});
