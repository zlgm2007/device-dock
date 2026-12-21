// 端到端冒烟测试：启动控制面（演示设备），验证 设备发现 → 截屏 → 租约 → 控制 → 重置 → 审计 → 释放。
// 运行：npm test

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18787;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'device-dock-test-'));
const HOLDER = 'smoke-tester';

// 假 adb：只响应 version / devices，确保冒烟测试不扫描、不干扰本机真实手机
const FAKE_ADB = path.join(DATA_DIR, 'fake-adb');
fs.writeFileSync(
  FAKE_ADB,
  `#!/bin/sh
if [ "$1" = "version" ]; then
  echo "Android Debug Bridge version 1.0.41"
  echo "Version 37.0.3-test"
  exit 0
fi
if [ "$1" = "devices" ]; then
  echo "List of devices attached"
  exit 0
fi
exit 0
`,
  { mode: 0o755 },
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
function ok(name) {
  passed += 1;
  console.log(`  ✓ ${name}`);
}

async function api(method, url, body, headers = {}) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const type = res.headers.get('content-type') || '';
  const data = type.includes('application/json') ? await res.json() : await res.text();
  return { status: res.status, data, headers: res.headers };
}

async function waitForServer() {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return;
    } catch {
      /* not ready yet */
    }
    await sleep(120);
  }
  throw new Error('服务未在 20 秒内就绪');
}

const server = spawn(process.execPath, [path.join(ROOT, 'dock-control/server.js')], {
  env: {
    ...process.env,
    DOCK_PORT: String(PORT),
    DOCK_HOST: '127.0.0.1',
    DOCK_DEMO: '1',
    DOCK_STARTUP_GATE: '0',
    DOCK_ADB: FAKE_ADB,
    DOCK_POLL_MS: '300',
    DOCK_DATA_DIR: DATA_DIR,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));

async function run() {
  await waitForServer();
  ok('控制面启动并可访问 /api/health');

  // 1. 健康检查
  const health = await api('GET', '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.ok, true);
  assert.equal(health.data.demo, true);
  assert.ok(health.data.adb.path, '应检测到本机 adb 路径');
  assert.equal(typeof health.data.stream.enabled, 'boolean');
  assert.equal(health.data.stream.fps, 30);
  ok(`健康检查通过（adb=${health.data.adb.version}，实时流=${health.data.stream.enabled ? '启用' : '关闭'}）`);

  // 2. 设备发现与心跳
  const list = await api('GET', '/api/devices');
  assert.equal(list.status, 200);
  const demo = list.data.devices.find((d) => d.id === 'DEMO-0001');
  assert.ok(demo, '应发现演示设备 DEMO-0001');
  assert.equal(demo.online, true);
  assert.equal(demo.provider, 'demo');
  assert.equal(demo.props.width, 1080);
  assert.equal(demo.props.height, 2340);
  assert.ok(demo.lastSeenAt > 0, '心跳时间已更新');
  ok('设备自动注册 + 心跳 + 属性采集（1080×2340 / Android 15）');

  // 3. 未占用时可看屏；演示设备不支持 MJPEG 实时流（走轮询）
  const shot0 = await api('GET', '/api/devices/DEMO-0001/screen');
  assert.equal(shot0.status, 200);
  assert.match(shot0.headers.get('content-type'), /image\/svg\+xml/);
  assert.equal(shot0.headers.get('x-dock-width'), '1080');
  assert.match(shot0.data, /备忘录/);
  assert.match(shot0.data, /计算器/);
  ok(`空闲时可查看实时画面（${shot0.headers.get('x-dock-capture-ms')}ms）`);

  const demoStream = await api('GET', '/api/devices/DEMO-0001/stream');
  assert.equal(demoStream.status, 400);
  assert.match(demoStream.data.error, /不支持实时流/);
  ok('演示设备 /stream 返回 400（前端走 SVG 轮询）');

  // 4. 未占用时禁止控制
  const denied = await api('POST', '/api/devices/DEMO-0001/action', { type: 'tap', x: 135, y: 560, leaseId: 'fake' });
  assert.equal(denied.status, 409);
  assert.match(denied.data.error, /请先申请占用/);
  ok('未占用时控制被拒绝（409）');

  // 5. 租约：独占 + 冲突
  const leaseRes = await api('POST', '/api/devices/DEMO-0001/lease', { holder: HOLDER, ttlSec: 120 });
  assert.equal(leaseRes.status, 200);
  const leaseId = leaseRes.data.lease.id;
  assert.match(leaseId, /^ls_/);
  const conflict = await api('POST', '/api/devices/DEMO-0001/lease', { holder: 'other-holder' });
  assert.equal(conflict.status, 409);
  assert.match(conflict.data.error, /已被 smoke-tester 占用/);
  ok(`独占租约生效（${leaseId}，ttl 120s，他人占用冲突返回 409）`);

  // 6. 点击桌面「备忘录」图标
  const tapNotes = await api('POST', '/api/devices/DEMO-0001/action', { type: 'tap', x: 135, y: 560, leaseId });
  assert.equal(tapNotes.status, 200);
  assert.equal(tapNotes.data.ok, true);
  const shotNotes = await api('GET', '/api/devices/DEMO-0001/screen');
  assert.match(shotNotes.data, /点击这里，然后用输入框/);
  ok(`远程点击打开备忘录（${tapNotes.data.durationMs}ms）`);

  // 7. 输入文字（input text）+ 按键（Enter / Delete）
  const typed = await api('POST', '/api/devices/DEMO-0001/action', { type: 'text', text: 'hello dock', leaseId });
  assert.equal(typed.status, 200);
  const enter = await api('POST', '/api/devices/DEMO-0001/action', { type: 'key', key: 'enter', leaseId });
  assert.equal(enter.status, 200);
  const typed2 = await api('POST', '/api/devices/DEMO-0001/action', { type: 'text', text: 'line2', leaseId });
  assert.equal(typed2.status, 200);
  let shotNotes2 = await api('GET', '/api/devices/DEMO-0001/screen');
  assert.match(shotNotes2.data, /hello dock/);
  assert.match(shotNotes2.data, /line2/);
  const del = await api('POST', '/api/devices/DEMO-0001/action', { type: 'key', key: 'delete', leaseId });
  assert.equal(del.status, 200);
  shotNotes2 = await api('GET', '/api/devices/DEMO-0001/screen');
  assert.match(shotNotes2.data, /line/);
  assert.doesNotMatch(shotNotes2.data, /line2/);
  ok('远程文字输入 + 换行 + 删除生效');

  // 8. 滑动（桌面左滑提示）
  await api('POST', '/api/devices/DEMO-0001/action', { type: 'key', key: 'home', leaseId });
  const swipe = await api('POST', '/api/devices/DEMO-0001/action', {
    type: 'swipe',
    x1: 900,
    y1: 1200,
    x2: 200,
    y2: 1200,
    duration: 200,
    leaseId,
  });
  assert.equal(swipe.status, 200);
  const shotSwipe = await api('GET', '/api/devices/DEMO-0001/screen');
  assert.match(shotSwipe.data, /左滑/);
  ok('远程滑动生效（桌面左滑反馈）');

  // 9. 计算器：7 + 8 = 15（先点图标，再点按键坐标）
  const tapCalc = await api('POST', '/api/devices/DEMO-0001/action', { type: 'tap', x: 405, y: 560, leaseId });
  assert.equal(tapCalc.status, 200);
  const press = (x, y) => api('POST', '/api/devices/DEMO-0001/action', { type: 'tap', x, y, leaseId });
  await press(167, 1078); // 7
  await press(899, 1514); // +
  await press(411, 1078); // 8
  await press(899, 1732); // =
  const shotCalc = await api('GET', '/api/devices/DEMO-0001/screen');
  assert.match(shotCalc.data, />15<\/text>/);
  ok('计算器连续点击 7 + 8 = 15 正确');

  // 10. 重置流水线：清应用数据 / 重启
  const clearPkg = await api('POST', '/api/devices/DEMO-0001/action', {
    type: 'reset',
    mode: 'package',
    package: 'com.devicedock.demo.notes',
    leaseId,
  });
  assert.equal(clearPkg.status, 200);
  const shotAfterClear = await api('GET', '/api/devices/DEMO-0001/screen');
  assert.match(shotAfterClear.data, /DeviceDock 演示设备/);
  ok('重置流水线：清除应用数据并回到桌面');

  // 11. 参数校验
  const badKey = await api('POST', '/api/devices/DEMO-0001/action', { type: 'key', key: 'bogus', leaseId });
  assert.equal(badKey.status, 400);
  const outOfRange = await api('POST', '/api/devices/DEMO-0001/action', { type: 'tap', x: 9999, y: 10, leaseId });
  assert.equal(outOfRange.status, 400);
  const badPkg = await api('POST', '/api/devices/DEMO-0001/action', { type: 'reset', mode: 'package', package: 'bad pkg', leaseId });
  assert.equal(badPkg.status, 400);
  ok('非法参数被拦截（400）');

  // 12. 审计日志
  const audit = await api('GET', '/api/audit?limit=100');
  assert.equal(audit.status, 200);
  const actions = audit.data.entries.map((e) => e.action);
  assert.ok(actions.includes('device.registered'));
  assert.ok(actions.includes('lease.acquired'));
  assert.ok(actions.includes('control.tap'));
  assert.ok(actions.includes('control.text'));
  assert.ok(actions.includes('control.swipe'));
  assert.ok(actions.includes('control.reset'));
  const tapEntries = audit.data.entries.filter((e) => e.action === 'control.tap');
  assert.equal(tapEntries[0].actor, HOLDER);
  assert.ok(tapEntries[0].durationMs > 0);
  assert.ok(fs.existsSync(path.join(DATA_DIR, 'audit.jsonl')), '审计日志应落盘');
  ok(`操作审计完整（共 ${audit.data.entries.length} 条，已落盘 audit.jsonl）`);

  // 13. 释放后恢复独占保护
  const release = await api('POST', '/api/devices/DEMO-0001/release', { leaseId });
  assert.equal(release.status, 200);
  assert.equal(release.data.released, true);
  assert.equal(release.data.device.lease, null);
  const afterRelease = await api('POST', '/api/devices/DEMO-0001/action', { type: 'tap', x: 10, y: 10, leaseId });
  assert.equal(afterRelease.status, 409);
  ok('释放租约后设备回到空闲并拒绝旧凭据');

  // 14. 静态控制台可访问
  const page = await api('GET', '/');
  assert.equal(page.status, 200);
  assert.match(page.data, /DeviceDock/);
  const js = await api('GET', '/app.js');
  assert.equal(js.status, 200);
  const css = await api('GET', '/style.css');
  assert.equal(css.status, 200);
  ok('Web 控制台静态资源可访问（/ /app.js /style.css）');

  // 15. 运行日志接口（页面运行日志面板的数据源）
  const logs = await api('GET', '/api/logs?limit=100');
  assert.equal(logs.status, 200);
  assert.ok(Array.isArray(logs.data.entries) && logs.data.entries.length > 0, '应返回运行日志');
  assert.ok(
    logs.data.entries.every((e) => e.id && e.ts && e.level && e.scope && typeof e.message === 'string'),
    '日志条目字段完整（id/ts/level/scope/message）',
  );
  assert.ok(logs.data.entries.some((e) => e.message.includes('已启动')), '启动日志应写入 LogBook');
  assert.ok(
    logs.data.entries.some((e) => e.scope === 'pool' && e.message.includes('发现设备')),
    '设备注册日志应写入 LogBook',
  );
  const lastId = logs.data.entries[logs.data.entries.length - 1].id;
  const after = await api('GET', `/api/logs?after=${lastId}`);
  assert.equal(after.status, 200);
  assert.equal(after.data.entries.length, 0, 'after 游标应只返回之后的增量');
  ok(`运行日志接口正常（${logs.data.entries.length} 条，支持 after 增量）`);
}

let failed = false;
try {
  await run();
  console.log(`\n全部通过：${passed} 项检查 ✅`);
} catch (err) {
  failed = true;
  console.error('\n测试失败：', err);
  console.error('\n--- 服务日志 ---\n' + serverLog);
  process.exitCode = 1;
} finally {
  server.kill('SIGTERM');
  await sleep(200);
  try {
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
if (failed) process.exit(1);
