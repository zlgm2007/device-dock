// 手机网络抓包测试（不需要真机）：
//   1) CA 证书生成 + HTTP / HTTPS MITM / 隧道 / 证书拒绝自动直通 代理行为
//   2) 记录仓库 HAR 1.2 导出
//   3) 假 adb + 真实控制面：租约 → 开启抓包 → 代理流量 → 列表/增量/导出/清空 → 释放自动恢复

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 测试环境可能注入 NODE_TLS_REJECT_UNAUTHORIZED=0，会掩盖证书校验行为，这里移除保证测试真实。
delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
const { NetworkStore } = require('../dock-control/net-store.js');
const { NetProxy, splitHostPort } = require('../dock-control/net-proxy.js');
const { CertAuthority, findOpenssl } = require('../dock-control/cert-authority.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
function ok(name) {
  passed += 1;
  console.log(`  ✓ ${name}`);
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// ---------- HTTP / HTTPS 测试工具 ----------

function httpViaProxy(proxyPort, targetUrl, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const req = http.request(
      { host: '127.0.0.1', port: proxyPort, method, path: targetUrl, headers: { host: u.host, ...headers } },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/** 经 CONNECT + TLS 访问目标（模拟手机 App 的 HTTPS 请求） */
async function httpsViaProxy(proxyPort, host, port, reqPath, { caPem, rejectUnauthorized = true, servername } = {}) {
  const socket = net.connect(proxyPort, '127.0.0.1');
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
  let buf = Buffer.alloc(0);
  let leftover = Buffer.alloc(0);
  await new Promise((resolve, reject) => {
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx >= 0) {
        leftover = buf.subarray(idx + 4);
        socket.removeListener('data', onData);
        resolve();
      }
    };
    socket.on('data', onData);
    socket.once('error', reject);
  });
  if (leftover.length) socket.unshift(leftover);
  if (!/^HTTP\/1\.1 200/.test(buf.toString('utf8'))) throw new Error(`CONNECT 失败：${buf.toString('utf8').split('\r\n')[0]}`);
  const tlsSocket = tls.connect({
    socket,
    servername: servername || host,
    rejectUnauthorized,
    ...(caPem ? { ca: caPem } : {}),
  });
  await new Promise((resolve, reject) => {
    tlsSocket.once('secureConnect', resolve);
    tlsSocket.once('error', reject);
  });
  tlsSocket.write(`${reqPath.startsWith('GET') ? reqPath : `GET ${reqPath} HTTP/1.1`}\r\nHost: ${host}:${port}\r\nConnection: close\r\n\r\n`);
  const chunks = [];
  await new Promise((resolve) => {
    tlsSocket.on('data', (c) => chunks.push(c));
    tlsSocket.on('end', resolve);
    tlsSocket.on('close', resolve);
  });
  const text = Buffer.concat(chunks).toString('utf8');
  const [head, ...rest] = text.split('\r\n\r\n');
  const status = Number((head.match(/^HTTP\/1\.1 (\d+)/) || [])[1] || 0);
  return { status, head, body: rest.join('\r\n\r\n') };
}

function makeSelfSigned(openssl, dir, host) {
  const cnf = path.join(dir, 'self.cnf');
  fs.writeFileSync(
    cnf,
    `[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=${host}\n[v3]\nsubjectAltName=DNS:${host}\nbasicConstraints=CA:FALSE\n`,
  );
  const keyPath = path.join(dir, 'self.key');
  const certPath = path.join(dir, 'self.crt');
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '2', '-config', cnf], {
    stdio: 'ignore',
  });
  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
}

// ---------- 1. 代理与证书 ----------

async function testProxyAndCert() {
  const openssl = findOpenssl('');
  assert.ok(openssl, '本机应能找到 openssl（用于 HTTPS 解密证书）');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-net-test-'));
  const ca = new CertAuthority({ dir: path.join(tmp, 'ca'), openssl, logger: { warn() {}, log() {} } });
  assert.equal(await ca.init(), true, 'CA 初始化应成功');
  assert.ok(ca.fingerprint && ca.caCertPath, '应生成 CA 指纹与证书文件');
  assert.equal(await ca.getContext('bad host/../x'), null, '非法域名应拒绝签发');
  const caPem = fs.readFileSync(ca.caCertPath, 'utf8');
  ok(`CA 证书生成成功（${ca.subject}）`);

  const httpTarget = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'x-target': 'http' });
      res.end(JSON.stringify({ ok: true, method: req.method, url: req.url, body }));
    });
  });
  const httpPort = await listen(httpTarget);

  const self = makeSelfSigned(openssl, tmp, 'localhost');
  const httpsTarget = https.createServer({ key: self.key, cert: self.cert }, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, secure: true, url: req.url }));
  });
  const httpsPort = await listen(httpsTarget);
  httpsTarget.on('tlsClientError', () => {});

  const logger = { warn() {}, log() {} };
  const store = new NetworkStore({ max: 50 });
  const app = { package: 'com.test.app', at: Date.now() };
  const proxy = new NetProxy({ store, deviceId: 'T-1', mode: 'mitm', getApp: () => app, ca, logger, previewBytes: 2048 });
  const proxyPort = await proxy.start();
  assert.ok(proxyPort > 0);

  // 1.1 明文 HTTP POST
  const postBody = JSON.stringify({ user: 'dock', n: 7 });
  const httpRes = await httpViaProxy(proxyPort, `http://127.0.0.1:${httpPort}/api/login?x=1`, {
    method: 'POST',
    body: postBody,
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(httpRes.status, 200);
  assert.equal(JSON.parse(httpRes.body).body, postBody);
  await sleep(60);
  let last = store.entries[store.entries.length - 1];
  assert.equal(last.kind, 'http');
  assert.equal(last.method, 'POST');
  assert.equal(last.path, '/api/login?x=1');
  assert.equal(last.status, 200);
  assert.equal(last.app.package, 'com.test.app');
  assert.equal(last.reqPreview, postBody);
  assert.match(last.resPreview, /"ok":true/);
  assert.ok(last.resBytes > 0 && last.durationMs >= 0);
  ok('明文 HTTP 经代理转发并记录方法/URL/状态/正文/App');

  // 1.2 HTTPS MITM（客户端信任本机 CA）
  const mitmRes = await httpsViaProxy(proxyPort, 'localhost', httpsPort, '/secure?q=1', { caPem });
  assert.equal(mitmRes.status, 200);
  assert.match(mitmRes.body, /"secure":true/);
  await sleep(100);
  last = store.entries[store.entries.length - 1];
  assert.equal(last.kind, 'https');
  assert.equal(last.method, 'GET');
  assert.equal(last.host, 'localhost');
  assert.equal(last.path, '/secure?q=1');
  assert.equal(last.status, 200);
  assert.match(last.resPreview, /"secure":true/);
  assert.equal(last.app.package, 'com.test.app');
  ok('HTTPS 解密成功（本机 CA 签发叶子证书，记录 URL/状态/正文）');

  // 1.3 客户端不信任 CA → 自动直通，后续同域名走隧道且不再解密
  await assert.rejects(
    () => httpsViaProxy(proxyPort, 'localhost', httpsPort, '/secure?q=2', { rejectUnauthorized: true }),
    /self.signed|unable to verify|unable to get local issuer|SELF_SIGNED/i,
  );
  await sleep(150);
  const failed = store.entries[store.entries.length - 1];
  assert.match(failed.error || '', /TLS 握手失败/);
  assert.match(failed.note || '', /自动直通/);
  assert.ok(proxy.shouldBypass('localhost'), '握手失败域名应自动加入直通列表');
  const tunnelRes = await httpsViaProxy(proxyPort, 'localhost', httpsPort, '/secure?q=3', { rejectUnauthorized: false });
  assert.equal(tunnelRes.status, 200);
  await sleep(100);
  const tunnelEntry = store.entries[store.entries.length - 1];
  assert.equal(tunnelEntry.kind, 'tunnel');
  assert.equal(tunnelEntry.method, 'CONNECT');
  assert.ok(tunnelEntry.reqBytes > 0 && tunnelEntry.resBytes > 0, '隧道应记录上下行流量');
  ok('App 拒绝证书时记录失败并自动直通，后续仅记录域名与流量');

  // 1.4 对 HTTP 目标的隧道模式
  const store2 = new NetworkStore({ max: 50 });
  const proxy2 = new NetProxy({ store: store2, deviceId: 'T-2', mode: 'tunnel', ca, logger });
  const proxyPort2 = await proxy2.start();
  const tunnelOnly = await httpsViaProxy(proxyPort2, 'localhost', httpsPort, '/secure?q=4', { rejectUnauthorized: false });
  assert.equal(tunnelOnly.status, 200);
  await sleep(100);
  const e2 = store2.entries[store2.entries.length - 1];
  assert.equal(e2.kind, 'tunnel');
  assert.equal(e2.host, 'localhost');
  assert.equal(e2.port, httpsPort);
  ok('tunnel 模式不安装证书也仅记录域名/端口/流量');

  // 1.5 HAR / JSON 导出
  const har = store.exportHar({ deviceId: 'T-1', deviceLabel: 'Test Phone', version: '0.1.0' });
  assert.equal(har.log.version, '1.2');
  assert.equal(har.log.entries.length, store.entries.length);
  const postEntry = har.log.entries.find((e) => e.request.method === 'POST');
  assert.ok(postEntry, 'HAR 应包含 POST 请求');
  assert.match(postEntry.request.url, /\/api\/login\?x=1$/);
  assert.equal(postEntry.request.postData.text, postBody);
  assert.equal(postEntry.response.status, 200);
  assert.equal(postEntry._app, 'com.test.app');
  assert.ok(Array.isArray(postEntry.request.headers) && postEntry.request.headers.length > 0);
  const json = store.exportJson();
  assert.equal(json.entries.length, store.entries.length);
  ok('HAR 1.2 / JSON 导出结构完整');

  // 1.6 环形缓冲裁剪与增量游标
  const small = new NetworkStore({ max: 10 });
  for (let i = 0; i < 25; i += 1) small.add({ kind: 'http', method: 'GET', host: 'h', path: `/${i}` });
  assert.equal(small.entries.length, 10, '超出上限应裁剪');
  const all = small.list({ limit: 50 });
  assert.equal(all.entries.length, 10);
  const after = small.list({ afterId: all.cursor - 2 });
  assert.equal(after.entries.length, 2, 'after 游标只返回增量');
  const epoch0 = small.epoch;
  small.clear();
  assert.equal(small.list().entries.length, 0);
  assert.ok(small.epoch > epoch0, '清空后 epoch 应递增');
  ok('环形缓冲裁剪、增量游标与清空重置正常');

  // 1.7 端口解析
  assert.deepEqual(splitHostPort('example.com:8443'), { host: 'example.com', port: 8443 });
  assert.deepEqual(splitHostPort('[::1]:443'), { host: '::1', port: 443 });

  await proxy.stop();
  await proxy2.stop();
  await new Promise((r) => httpTarget.close(r));
  await new Promise((r) => httpsTarget.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---------- 2. 假 adb 端到端 ----------

async function testApiFlow() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-net-api-'));
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(stateDir);
  const adbLog = path.join(tmp, 'adb.log');
  const fakeAdb = path.join(tmp, 'fake-adb.sh');
  fs.writeFileSync(
    fakeAdb,
    `#!/bin/sh
LOG="${adbLog}"
STATE="${stateDir}"
echo "$@" >> "$LOG"
cmd="$1"; shift
if [ "$cmd" = "version" ]; then
  echo "Android Debug Bridge version 1.0.41"
  echo "Version 37.0.3-fake"
  exit 0
fi
if [ "$cmd" = "devices" ]; then
  printf 'List of devices attached\\n'
  if [ ! -f "$STATE/hidden" ]; then printf 'FAKE-0001\\tdevice model:Fake_Phone\\n'; fi
  exit 0
fi
if [ "$cmd" = "-s" ]; then
  serial="$1"; shift
  sub="$1"; shift
  if [ "$sub" = "shell" ]; then
    case "$*" in
      *"settings get global http_proxy"*)
        v=$(cat "$STATE/proxy" 2>/dev/null || true)
        if [ -z "$v" ]; then echo "null"; else echo "$v"; fi
        exit 0 ;;
      *"settings put global http_proxy"*)
        val=$(printf '%s' "$*" | sed 's/.*http_proxy //')
        printf '%s' "$val" > "$STATE/proxy"
        exit 0 ;;
      *ResumedActivity*)
        echo "  topResumedActivity=ActivityRecord{abc123 u0 com.fake.app/com.fake.app.MainActivity} t12}"
        exit 0 ;;
      *"wm size"*)
        printf 'Fake Phone\\nFakeBrand\\n13\\n33\\nPhysical size: 1080x2400\\nlevel: 80\\nstatus: 2\\n'
        exit 0 ;;
      *) exit 0 ;;
    esac
  fi
  if [ "$sub" = "reverse" ]; then exit 0; fi
  if [ "$sub" = "push" ]; then exit 0; fi
fi
exit 0
`,
  );
  fs.chmodSync(fakeAdb, 0o755);

  const PORT = 18797;
  const BASE = `http://127.0.0.1:${PORT}`;
  const server = spawn(process.execPath, [path.join(ROOT, 'dock-control/server.js')], {
    env: {
      ...process.env,
      DOCK_PORT: String(PORT),
      DOCK_HOST: '127.0.0.1',
      DOCK_DEMO: '0',
      DOCK_ADB: fakeAdb,
      DOCK_STARTUP_GATE: '0',
      DOCK_POLL_MS: '300',
      DOCK_DATA_DIR: path.join(tmp, 'data'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (d) => (serverLog += d));
  server.stderr.on('data', (d) => (serverLog += d));

  const api = async (method, url, body) => {
    const res = await fetch(`${BASE}${url}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const type = res.headers.get('content-type') || '';
    const data = type.includes('application/json') ? await res.json() : await res.text();
    return { status: res.status, data, headers: res.headers };
  };

  const target = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  const targetPort = await listen(target);

  try {
    const deadline = Date.now() + 20000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`${BASE}/api/health`);
        if (r.ok) {
          ready = true;
          break;
        }
      } catch {
        /* retry */
      }
      await sleep(120);
    }
    assert.ok(ready, `服务未就绪：\n${serverLog}`);

    const health = await api('GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.net.enabled, true);
    assert.equal(health.data.net.caReady, true);
    assert.equal(health.data.net.devicePort, 8790);
    ok('健康检查包含抓包能力（CA 就绪，手机代理端口 8790）');

    // 等设备上线
    let dev = null;
    for (let i = 0; i < 30; i += 1) {
      const list = await api('GET', '/api/devices');
      dev = list.data.devices.find((d) => d.id === 'FAKE-0001');
      if (dev && dev.online) break;
      await sleep(150);
    }
    assert.ok(dev && dev.online, '假 adb 设备应上线');

    const leaseRes = await api('POST', '/api/devices/FAKE-0001/lease', { holder: 'net-tester', ttlSec: 120 });
    assert.equal(leaseRes.status, 200);
    const leaseId = leaseRes.data.lease.id;

    // 无租约不能开抓包
    const denied = await api('POST', '/api/devices/FAKE-0001/network/start', { leaseId: 'wrong', mode: 'tunnel' });
    assert.equal(denied.status, 409);

    const started = await api('POST', '/api/devices/FAKE-0001/network/start', { leaseId, mode: 'mitm' });
    assert.equal(started.status, 200, JSON.stringify(started.data));
    assert.equal(started.data.active, true);
    assert.equal(started.data.mode, 'mitm');
    assert.ok(started.data.hostPort > 0, '应返回本机代理端口');
    assert.equal(started.data.proxy, '127.0.0.1:8790');
    assert.equal(started.data.ca.pushed, true);
    const proxyHostPort = started.data.hostPort;

    const logText = () => (fs.existsSync(adbLog) ? fs.readFileSync(adbLog, 'utf8') : '');
    const proxyState = () => (fs.existsSync(path.join(stateDir, 'proxy')) ? fs.readFileSync(path.join(stateDir, 'proxy'), 'utf8') : '');
    assert.match(logText(), new RegExp(`-s FAKE-0001 reverse tcp:8790 tcp:${proxyHostPort}`));
    assert.equal(proxyState(), '127.0.0.1:8790');
    ok('开启抓包：下发 adb reverse + 手机全局代理，并推送 CA 证书');

    // 经代理发请求，确认归到设备且带前台 App
    const res = await httpViaProxy(proxyHostPort, `http://127.0.0.1:${targetPort}/hello?from=proxy`);
    assert.equal(res.status, 200);
    let entries = [];
    for (let i = 0; i < 20; i += 1) {
      const net = await api('GET', '/api/devices/FAKE-0001/network');
      entries = net.data.entries;
      if (entries.length) break;
      await sleep(120);
    }
    assert.equal(entries.length, 1, `应记录 1 条请求，实际 ${entries.length}：${serverLog}`);
    const entry = entries[0];
    assert.equal(entry.host, '127.0.0.1');
    assert.equal(entry.path, '/hello?from=proxy');
    assert.equal(entry.status, 200);
    assert.equal(entry.app.package, 'com.fake.app', '应归到前台 App（来自 dumpsys）');
    let cursor = (await api('GET', '/api/devices/FAKE-0001/network')).data.cursor;

    // 增量拉取
    const emptyInc = await api('GET', `/api/devices/FAKE-0001/network?after=${cursor}`);
    assert.equal(emptyInc.data.entries.length, 0);
    await httpViaProxy(proxyHostPort, `http://127.0.0.1:${targetPort}/second`);
    const inc = await api('GET', `/api/devices/FAKE-0001/network?after=${cursor}`);
    assert.equal(inc.data.entries.length, 1);
    assert.equal(inc.data.entries[0].path, '/second');
    cursor = inc.data.cursor;
    ok('网络请求经设备代理记录并按 after 游标增量返回');

    // 导出 HAR / JSON
    const harRes = await api('GET', '/api/devices/FAKE-0001/network/export?format=har');
    assert.equal(harRes.status, 200);
    assert.match(harRes.headers.get('content-disposition'), /attachment; filename="device-dock-network-FAKE-0001\.har"/);
    assert.equal(harRes.headers.get('x-dock-export-count'), '2');
    assert.equal(harRes.data.log.version, '1.2');
    assert.equal(harRes.data.log.entries.length, 2);
    assert.match(harRes.data.log.entries[0].request.url, /\/hello\?from=proxy$/);
    const jsonRes = await api('GET', '/api/devices/FAKE-0001/network/export?format=json');
    assert.equal(jsonRes.data.entries.length, 2);
    const caRes = await api('GET', '/api/network/ca.crt');
    assert.equal(caRes.status, 200);
    assert.match(caRes.data, /-----BEGIN CERTIFICATE-----/);
    ok('导出 HAR / JSON 与 CA 证书下载正常');

    // 清空
    const cleared = await api('POST', '/api/devices/FAKE-0001/network/clear', { leaseId });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.ok, true);
    const afterClear = await api('GET', '/api/devices/FAKE-0001/network');
    assert.equal(afterClear.data.entries.length, 0);
    assert.ok(afterClear.data.epoch > 1);
    ok('清空记录后 epoch 递增、列表为空');

    // 释放设备 → 自动停止抓包并恢复手机代理
    const release = await api('POST', '/api/devices/FAKE-0001/release', { leaseId });
    assert.equal(release.status, 200);
    assert.equal(release.data.released, true);
    const afterRelease = await api('GET', '/api/devices/FAKE-0001/network');
    assert.equal(afterRelease.data.capture.active, false);
    assert.equal(afterRelease.data.capture.lastReason, 'lease-expired');
    assert.match(logText(), /-s FAKE-0001 shell settings put global http_proxy :0/);
    assert.match(logText(), /-s FAKE-0001 reverse --remove tcp:8790/);
    assert.equal(proxyState(), ':0');
    ok('释放设备自动停止抓包并恢复手机代理（http_proxy :0 + 移除 reverse）');

    // 服务退出时清理（重新占用并开启，再停服务）
    const lease2 = await api('POST', '/api/devices/FAKE-0001/lease', { holder: 'net-tester', ttlSec: 120 });
    const lease2Id = lease2.data.lease.id;
    const started2 = await api('POST', '/api/devices/FAKE-0001/network/start', { leaseId: lease2Id, mode: 'tunnel' });
    assert.equal(started2.status, 200);
    const wrongStop = await api('POST', '/api/devices/FAKE-0001/network/stop', { leaseId: 'wrong' });
    assert.equal(wrongStop.status, 409);
    const stopped = await api('POST', '/api/devices/FAKE-0001/network/stop', { leaseId: lease2Id });
    assert.equal(stopped.status, 200);
    assert.equal(stopped.data.active, false);
    assert.equal(stopped.data.lastReason, 'manual');
    assert.equal(proxyState(), ':0');
    ok('手动停止需校验租约凭据并恢复代理');

    // 设备离线期间残留抓包代理（停止时设备不在线无法恢复）：重新上线后应自动清理
    fs.writeFileSync(path.join(stateDir, 'proxy'), '127.0.0.1:8790');
    fs.writeFileSync(path.join(stateDir, 'hidden'), '1');
    let offline = false;
    for (let i = 0; i < 30; i += 1) {
      const list = await api('GET', '/api/devices');
      const d = list.data.devices.find((x) => x.id === 'FAKE-0001');
      if (d && !d.online) {
        offline = true;
        break;
      }
      await sleep(150);
    }
    assert.ok(offline, '隐藏设备后应判定离线');
    fs.unlinkSync(path.join(stateDir, 'hidden'));
    let cleaned = false;
    for (let i = 0; i < 30; i += 1) {
      const list = await api('GET', '/api/devices');
      const d = list.data.devices.find((x) => x.id === 'FAKE-0001');
      if (d && d.online && proxyState() === ':0') {
        cleaned = true;
        break;
      }
      await sleep(150);
    }
    assert.ok(cleaned, `设备恢复上线后应自动清理残留抓包代理，实际代理=${proxyState()}`);
    assert.match(serverLog, /残留抓包代理/);
    ok('设备离线遗留抓包代理，重新上线后自动清理（恢复手机上网）');
  } finally {
    server.kill('SIGTERM');
    await sleep(300);
    await new Promise((r) => target.close(r));
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

let failed = false;
try {
  await testProxyAndCert();
  await testApiFlow();
  console.log(`\n网络抓包测试全部通过：${passed} 项检查 ✅`);
} catch (err) {
  failed = true;
  console.error('\n网络抓包测试失败：', err);
  process.exitCode = 1;
}
if (failed) process.exit(1);
