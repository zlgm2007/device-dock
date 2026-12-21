// 按 App 专用 CA 抓包测试（不需要真机）：
//   1) CertStore：按 App 生成/复用独立 CA（data/certs/<appId>/）、Android 证书文件、mitmproxy CA、域名白名单
//   2) app-flows：mitmproxy JSONL 增量读取与记录结构转换
//   3) 假 adb + 真实控制面 + 真实 mitmdump：非 root 降级路径 / root 注入与 QUIC 阻断路径 / 停止清理
//   4) 演示设备：模拟流量路径（无需 mitmdump）

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { CertStore } = require('../dock-control/app-certs.js');
const { flowToEntry, readFlowDelta } = require('../dock-control/app-flows.js');
const { findMitmdump } = require('../dock-control/mitm.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
function ok(name) {
  passed += 1;
  console.log(`  ✓ ${name}`);
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function httpViaProxy(proxyPort, targetUrl) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const req = http.request(
      { host: '127.0.0.1', port: proxyPort, method: 'GET', path: targetUrl, headers: { host: u.host } },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function portClosed(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.setTimeout(500);
    const done = (v) => {
      socket.destroy();
      resolve(v);
    };
    socket.once('connect', () => done(false));
    socket.once('error', () => done(true));
    socket.once('timeout', () => done(true));
  });
}

// ---------- 1. 按 App 证书仓库 ----------

async function testCertStore() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-certs-test-'));
  try {
    const logger = { warn() {}, log() {} };
    const config = { dataDir: tmp, opensslPath: '' };
    const certs = new CertStore({ config, logger });
    await certs.ensureDefaults();
    const list = certs.list();
    const xhs = list.find((c) => c.appId === 'xiaohongshu');
    assert.ok(xhs, '应内置小红书专用 CA');
    assert.equal(xhs.name, '小红书 CA');
    assert.equal(xhs.packageName, 'com.xingin.xhs');
    assert.ok(xhs.domains.includes('xiaohongshu.com'));
    assert.match(xhs.caFingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    assert.ok(fs.existsSync(path.join(tmp, 'certs', 'xiaohongshu', 'ca.crt')), 'CA 证书应落盘到 data/certs/<appId>/');
    assert.ok(fs.existsSync(path.join(tmp, 'certs', 'xiaohongshu', 'ca.key')), 'CA 私钥应落盘到 data/certs/<appId>/');
    assert.ok(fs.existsSync(path.join(tmp, 'certs', 'xiaohongshu', 'meta.json')), 'meta.json 应记录 App 配置');
    ok('按 App 生成独立 CA（data/certs/xiaohongshu/，含证书/私钥/元数据）');

    // 幂等：再次 ensure 不重新生成
    const before = fs.readFileSync(path.join(tmp, 'certs', 'xiaohongshu', 'ca.crt'), 'utf8');
    await certs.ensure('xiaohongshu');
    const after = fs.readFileSync(path.join(tmp, 'certs', 'xiaohongshu', 'ca.crt'), 'utf8');
    assert.equal(after, before, '重复 ensure 应复用已有 CA');
    ok('重复 ensure 幂等复用已有专用 CA');

    const android = await certs.androidCert('xiaohongshu');
    assert.match(android.hash, /^[0-9a-f]{8}$/);
    assert.equal(android.name, `${android.hash}.0`);
    const androidText = fs.readFileSync(android.file, 'utf8');
    assert.match(androidText, /-----BEGIN CERTIFICATE-----/);
    assert.match(androidText, /Certificate:/);
    ok(`生成 Android 系统证书文件 ${android.name}（PEM + 文本）`);

    const pem = certs.mitmCaPem('xiaohongshu');
    assert.match(pem, /-----BEGIN CERTIFICATE-----/);
    assert.match(pem, /-----BEGIN (RSA )?PRIVATE KEY-----/);
    const regex = new RegExp(certs.allowHostsRegex('xiaohongshu'));
    assert.ok(regex.test('www.xiaohongshu.com'));
    assert.ok(regex.test('edith.xiaohongshu.com'));
    assert.ok(regex.test('xiaohongshu.com'));
    // mitmproxy 12 allow_hosts 实际用 host:port 做 re.search，带端口必须能匹配
    assert.ok(regex.test('www.xiaohongshu.com:443'));
    assert.ok(regex.test('edith.xiaohongshu.com:443'));
    assert.ok(regex.test('xiaohongshu.com:443'));
    assert.ok(!regex.test('example.com'));
    assert.ok(!regex.test('evilxiaohongshu.com'));
    assert.ok(!regex.test('www.xiaohongshu.com.evil.com:443'));
    ok('mitmproxy 专用 CA 文件（cert+key）与域名白名单正则正确（含 host:port 匹配）');

    assert.throws(() => certs.get('not-exist'), /未知抓包配置/);
    ok('未知 appId 被拒绝');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------- 2. 流量读取与转换 ----------

function testFlowParsing() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-flows-test-'));
  try {
    const file = path.join(tmp, 'flows.jsonl');
    const line1 = JSON.stringify({
      type: 'http', ts: 1700000000000, method: 'GET', scheme: 'https', host: 'edith.xiaohongshu.com',
      port: 443, path: '/api/sns/web/v1/homefeed?x=1', url: 'https://edith.xiaohongshu.com/api/sns/web/v1/homefeed?x=1',
      status: 200, size: 1234, reqBytes: 56, durationMs: 88, contentType: 'application/json',
      reqHeaders: { 'user-agent': 'xhs' }, resHeaders: { 'content-type': 'application/json' },
    });
    const line2 = JSON.stringify({
      type: 'error', ts: 1700000001000, host: 'edith.xiaohongshu.com', port: 443, method: 'CONNECT',
      message: 'TLS 握手失败（客户端不信任该 CA 或做了证书固定）',
    });
    fs.writeFileSync(file, `${line1}\n${line2}\n{"type":"http","ts":1700000002`);

    const first = readFlowDelta(file, 0);
    assert.equal(first.flows.length, 2, '只应读出完整行（半行留到下次）');
    const entry = flowToEntry(first.flows[0], { app: { package: 'com.xingin.xhs' }, deviceId: 'D-1' });
    assert.equal(entry.kind, 'https');
    assert.equal(entry.method, 'GET');
    assert.equal(entry.host, 'edith.xiaohongshu.com');
    assert.equal(entry.path, '/api/sns/web/v1/homefeed?x=1');
    assert.equal(entry.status, 200);
    assert.equal(entry.resBytes, 1234);
    assert.equal(entry.durationMs, 88);
    assert.equal(entry.app.package, 'com.xingin.xhs');
    assert.equal(entry.source, 'mitm');
    assert.equal(entry.reqHeaders['user-agent'], 'xhs');
    const errEntry = flowToEntry(first.flows[1], {});
    assert.equal(errEntry.kind, 'https');
    assert.equal(errEntry.method, 'CONNECT');
    assert.match(errEntry.error, /TLS 握手失败/);

    // 补全半行后再读：只返回新增记录
    fs.appendFileSync(file, '0000, "host":"edith.xiaohongshu.com", "method":"POST", "scheme":"https", "path":"/api/feed", "status":200, "size":10}\n');
    const second = readFlowDelta(file, first.offset);
    assert.equal(second.flows.length, 1);
    assert.equal(second.flows[0].method, 'POST');
    assert.equal(flowToEntry(second.flows[0], {}).path, '/api/feed');
    assert.equal(readFlowDelta(file, second.offset).flows.length, 0, '无新增时应返回空');
    ok('mitmproxy JSONL 增量解析与记录转换正确（含半行缓冲/错误记录）');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------- 3. 假 adb + 真实控制面 + mitmdump ----------

function makeFakeAdb(tmp, stateDir, adbLog) {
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
  printf 'List of devices attached\\nFAKE-0001\\tdevice model:Fake_Phone\\n'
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
      *"getprop ro.build.version.release"*)
        printf '13\\n33\\npackage:com.xingin.xhs uid:10234\\n'
        exit 0 ;;
      *"su -c 'id'"*)
        if [ -f "$STATE/root" ]; then echo "uid=0(root) gid=0(root)"; exit 0; fi
        exit 1 ;;
      *"su -c"*".dock_ca_ready_"*)
        echo "no"
        exit 0 ;;
      *"su -c"*"pidof zygote64"*)
        if [ -f "$STATE/zygote" ]; then cat "$STATE/zygote"; else echo "1000"; fi
        exit 0 ;;
      *"su -c"*"setprop ctl.restart zygote"*)
        printf '2000' > "$STATE/zygote"
        exit 0 ;;
      *"su -c"*"mount -t tmpfs"*)
        echo "mounted /system/etc/security/cacerts"
        exit 0 ;;
      *"su -c"*"ls /apex/com.android.conscrypt/cacerts"*)
        h=$(ls "$STATE" | grep '\\.0$' | head -1)
        if [ -n "$h" ]; then echo "/system/etc/security/cacerts/$h"; else echo "/system/etc/security/cacerts/placeholder.0"; fi
        exit 0 ;;
      *"su -c"*"iptables"*)
        exit 0 ;;
      *"su -c"*)
        exit 0 ;;
      *"ls -d /apex/com.android.conscrypt/cacerts"*)
        echo "/system/etc/security/cacerts"
        exit 0 ;;
      *ResumedActivity*)
        echo "  topResumedActivity=ActivityRecord{abc123 u0 com.xingin.xhs/com.xingin.xhs.MainActivity} t12}"
        exit 0 ;;
      *"monkey -p"*)
        exit 0 ;;
      *"wm size"*)
        printf 'Fake Phone\\nFakeBrand\\n13\\n33\\nPhysical size: 1080x2400\\nlevel: 80\\nstatus: 2\\n'
        exit 0 ;;
      *) exit 0 ;;
    esac
  fi
  if [ "$sub" = "reverse" ]; then exit 0; fi
  if [ "$sub" = "push" ]; then
    for a in "$@"; do case "$a" in *.0) cp "$a" "$STATE/" 2>/dev/null || true ;; esac; done
    exit 0
  fi
fi
exit 0
`,
  );
  fs.chmodSync(fakeAdb, 0o755);
  return fakeAdb;
}

async function testApiFlow() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-capture-api-'));
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const adbLog = path.join(tmp, 'adb.log');
  const fakeAdb = makeFakeAdb(tmp, stateDir, adbLog);
  const hasMitm = Boolean(findMitmdump(''));

  const PORT = 18837;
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
      DOCK_CAPTURE_PORT: '18880',
      DOCK_CAPTURE_ZYGOTE_WAIT_MS: '15000',
      DOCK_NET_APP_POLL_MS: '600',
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
  const logText = () => (fs.existsSync(adbLog) ? fs.readFileSync(adbLog, 'utf8') : '');
  const proxyState = () => (fs.existsSync(path.join(stateDir, 'proxy')) ? fs.readFileSync(path.join(stateDir, 'proxy'), 'utf8') : '');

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
    assert.equal(health.data.net.mitmAvailable, hasMitm);
    assert.ok(fs.existsSync(path.join(tmp, 'data', 'certs', 'xiaohongshu', 'ca.crt')), '服务启动时应生成小红书专用 CA');
    ok('启动时自动生成按 App 专用 CA（data/certs/xiaohongshu/）');

    const certsRes = await api('GET', '/api/certs');
    assert.equal(certsRes.status, 200);
    const xhs = certsRes.data.certs.find((c) => c.appId === 'xiaohongshu');
    assert.ok(xhs && xhs.name === '小红书 CA');
    assert.equal(certsRes.data.mitm.available, hasMitm);
    const caRes = await api('GET', '/api/certs/xiaohongshu/ca.crt');
    assert.equal(caRes.status, 200);
    assert.match(caRes.headers.get('content-disposition'), /DeviceDock-xiaohongshu-CA\.crt/);
    assert.match(caRes.data, /-----BEGIN CERTIFICATE-----/);
    const badCa = await api('GET', '/api/certs/nope/ca.crt');
    assert.equal(badCa.status, 404);
    ok('GET /api/certs 列出「小红书 CA」，可下载专用 CA 证书');

    let dev = null;
    for (let i = 0; i < 30; i += 1) {
      const list = await api('GET', '/api/devices');
      dev = list.data.devices.find((d) => d.id === 'FAKE-0001');
      if (dev && dev.online) break;
      await sleep(150);
    }
    assert.ok(dev && dev.online, '假 adb 设备应上线');
    const leaseRes = await api('POST', '/api/devices/FAKE-0001/lease', { holder: 'capture-tester', ttlSec: 180 });
    const leaseId = leaseRes.data.lease.id;

    const unknown = await api('POST', '/api/devices/FAKE-0001/network/start', { leaseId, appId: 'nope' });
    assert.equal(unknown.status, 404, JSON.stringify(unknown.data));
    ok('未知 App 配置返回 404');

    const started = await api('POST', '/api/devices/FAKE-0001/network/start', { leaseId, appId: 'xiaohongshu' });
    if (!hasMitm) {
      assert.equal(started.status, 502, JSON.stringify(started.data));
      assert.match(started.data.error, /mitmdump/);
      ok('未安装 mitmdump 时明确报错（跳过 mitmproxy 链路检查）');
      await api('POST', '/api/devices/FAKE-0001/release', { leaseId });
      return;
    }
    assert.equal(started.status, 200, `${JSON.stringify(started.data)}\n${serverLog}`);
    assert.equal(started.data.active, true);
    assert.equal(started.data.mode, 'app');
    assert.equal(started.data.appId, 'xiaohongshu');
    assert.equal(started.data.appName, '小红书 CA');
    assert.equal(started.data.proxy, '127.0.0.1:8790');
    assert.equal(started.data.root, false, '假 adb 无 su → 应走未 root 降级');
    assert.equal(started.data.caPushedTo, '/sdcard/Download/devicedock-xiaohongshu-ca.crt');
    assert.ok(started.data.warnings.some((w) => /未 root/.test(w)), '应给出未 root 降级告警');
    assert.ok(started.data.hostPort >= 18880, 'mitmdump 应监听本机端口');
    assert.equal(started.data.ca.ready, true);
    assert.ok(started.data.ca.fingerprint, '应返回专用 CA 指纹');
    const mitmPort = started.data.hostPort;

    assert.match(logText(), new RegExp(`-s FAKE-0001 reverse tcp:8790 tcp:${mitmPort}`));
    assert.match(logText(), /-s FAKE-0001 shell settings put global http_proxy 127\.0\.0\.1:8790/);
    assert.match(logText(), /-s FAKE-0001 push .*devicedock-xiaohongshu-ca\.crt/);
    assert.equal(proxyState(), '127.0.0.1:8790');
    ok(`开启「小红书 CA」抓包（未 root 降级）：mitmdump:${mitmPort} + reverse + 手机代理 + 推送用户证书`);

    // 经 mitmproxy 转发真实请求（127.0.0.1 不在小红书白名单，不记录但应正常转发）
    const proxied = await httpViaProxy(mitmPort, `http://127.0.0.1:${targetPort}/ping?via=mitm`);
    assert.equal(proxied.status, 200);
    assert.match(proxied.body, /"ok":true/);
    ok('mitmproxy 实例实际转发请求成功（代理链路可用）');

    const stopped = await api('POST', '/api/devices/FAKE-0001/network/stop', { leaseId });
    assert.equal(stopped.status, 200);
    assert.equal(stopped.data.active, false);
    assert.equal(stopped.data.lastReason, 'manual');
    assert.equal(proxyState(), ':0');
    assert.match(logText(), /-s FAKE-0001 shell settings put global http_proxy :0/);
    assert.match(logText(), /-s FAKE-0001 reverse --remove tcp:8790/);
    let closed = false;
    for (let i = 0; i < 20; i += 1) {
      if (await portClosed(mitmPort)) {
        closed = true;
        break;
      }
      await sleep(150);
    }
    assert.ok(closed, `停止抓包后 mitmdump 应退出（端口 ${mitmPort} 仍可连接）`);
    ok('停止抓包：恢复手机代理 + 移除 reverse + 关闭 mitmdump 进程');

    // ---------- root 路径：系统 CA 注入 + zygote 重启 + QUIC 阻断 ----------
    fs.writeFileSync(path.join(stateDir, 'root'), '1');
    fs.writeFileSync(path.join(stateDir, 'zygote'), '1000');
    const startedRoot = await api('POST', '/api/devices/FAKE-0001/network/start', { leaseId, appId: 'xiaohongshu' });
    assert.equal(startedRoot.status, 200, `${JSON.stringify(startedRoot.data)}\n${serverLog}`);
    assert.equal(startedRoot.data.root, true);
    assert.equal(startedRoot.data.injected, true, '应写入系统信任库');
    assert.equal(startedRoot.data.quicBlocked, true, '应阻断该 App 的 UDP 443');
    const rootPort = startedRoot.data.hostPort;
    const androidName = fs.readdirSync(stateDir).find((n) => /^[0-9a-f]{8}\.0$/.test(n));
    assert.ok(androidName, '应生成并推送 <hash>.0 系统证书文件');
    assert.match(logText(), new RegExp(`-s FAKE-0001 push .*${androidName.replace('.', '\\.')} /data/local/tmp/${androidName.replace('.', '\\.')}`));
    assert.match(logText(), /su -c '.*mount -t tmpfs.*'/);
    assert.match(logText(), /setprop ctl\.restart zygote/);
    assert.match(logText(), /iptables -C OUTPUT -p udp --dport 443 -m owner --uid-owner 10234 -j REJECT --reject-with icmp-port-unreachable/);
    assert.ok(startedRoot.data.warnings.some((w) => /zygote/.test(w)), '应提示 zygote 重启影响');
    ok('root 设备：注入专用 CA 到系统信任库 + 重启 zygote + 按 uid 阻断 QUIC');

    const stoppedRoot = await api('POST', '/api/devices/FAKE-0001/network/stop', { leaseId });
    assert.equal(stoppedRoot.status, 200);
    assert.match(logText(), /iptables -D OUTPUT -p udp --dport 443 -m owner --uid-owner 10234 -j REJECT --reject-with icmp-port-unreachable/);
    assert.equal(proxyState(), ':0');
    let rootClosed = false;
    for (let i = 0; i < 20; i += 1) {
      if (await portClosed(rootPort)) {
        rootClosed = true;
        break;
      }
      await sleep(150);
    }
    assert.ok(rootClosed, '停止后应关闭 root 会话的 mitmdump');
    ok('停止 root 抓包：删除 iptables 规则 + 恢复代理 + 关闭 mitmdump');

    await api('POST', '/api/devices/FAKE-0001/release', { leaseId });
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

// ---------- 4. 演示设备模拟流量 ----------

async function testDemoFlow() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-capture-demo-'));
  const PORT = 18838;
  const BASE = `http://127.0.0.1:${PORT}`;
  const server = spawn(process.execPath, [path.join(ROOT, 'dock-control/server.js')], {
    env: {
      ...process.env,
      DOCK_PORT: String(PORT),
      DOCK_HOST: '127.0.0.1',
      DOCK_DEMO: '1',
      DOCK_ADB: '/nonexistent-adb',
      DOCK_STARTUP_GATE: '0',
      DOCK_POLL_MS: '300',
      DOCK_DATA_DIR: path.join(tmp, 'data'),
      DOCK_CAPTURE_PORT: '18900',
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
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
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
    assert.ok(ready, `演示服务未就绪：\n${serverLog}`);
    const lease = await api('POST', '/api/devices/DEMO-0001/lease', { holder: 'demo-tester', ttlSec: 120 });
    assert.equal(lease.status, 200, JSON.stringify(lease.data));
    const started = await api('POST', '/api/devices/DEMO-0001/network/start', { leaseId: lease.data.lease.id, appId: 'xiaohongshu' });
    assert.equal(started.status, 200, JSON.stringify(started.data));
    assert.equal(started.data.mode, 'app');
    assert.equal(started.data.simulated, true);
    assert.equal(started.data.appName, '小红书 CA');
    let entries = [];
    for (let i = 0; i < 25; i += 1) {
      const netRes = await api('GET', '/api/devices/DEMO-0001/network');
      entries = netRes.data.entries || [];
      if (entries.length >= 1) break;
      await sleep(200);
    }
    assert.ok(entries.length >= 1, '演示抓包应产生模拟流量记录');
    assert.equal(entries[0].source, 'mitm');
    assert.match(entries[0].host, /xiaohongshu\.com$|xhscdn\.com$/);
    const harRes = await fetch(`${BASE}/api/devices/DEMO-0001/network/export?format=har`);
    const har = await harRes.json();
    assert.ok(har.log.entries.length >= 1, '演示流量应可导出 HAR');
    await api('POST', '/api/devices/DEMO-0001/network/stop', { leaseId: lease.data.lease.id });
    ok('演示设备：选择「小红书 CA」开始抓包 → 产生模拟流量 → 可导出 HAR');
  } finally {
    server.kill('SIGTERM');
    await sleep(300);
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

let failed = false;
try {
  await testCertStore();
  testFlowParsing();
  await testApiFlow();
  await testDemoFlow();
  console.log(`\n专用 CA 抓包测试全部通过：${passed} 项检查 ✅`);
} catch (err) {
  failed = true;
  console.error('\n专用 CA 抓包测试失败：', err);
  process.exitCode = 1;
}
if (failed) process.exit(1);
