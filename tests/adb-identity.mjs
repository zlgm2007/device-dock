import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { AdbIdentity, readKeyMeta, expandHome } = require('../dock-control/adb-identity.js');
const { AdbProvider } = require('../dock-control/adb-provider.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-adb-identity-'));

function makeKey(home, comment, seed) {
  const dir = path.join(home, '.android');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'adbkey'), `PRIVATE-${seed}`, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'adbkey.pub'), `${Buffer.from(`PUB-KEY-${seed}`).toString('base64')} ${comment}\n`);
  return dir;
}

try {
  const systemHome = path.join(tmp, 'system-home');
  const vendorHome = path.join(tmp, 'vendor-bgt');
  const dataDir = path.join(tmp, 'data');
  makeKey(systemHome, 'root@bogon', 'sys');
  makeKey(vendorHome, 'root@XiakeAdbServer', 'vendor');

  // 1) 密钥元信息与路径展开
  assert.equal(expandHome('~/.android-bgt', systemHome), path.join(systemHome, '.android-bgt'));
  const vendorMeta = readKeyMeta(vendorHome);
  assert.equal(vendorMeta.keyExists, true);
  assert.equal(vendorMeta.insecure, false);
  assert.equal(vendorMeta.comment, 'root@XiakeAdbServer');
  assert.match(vendorMeta.fingerprint, /^[0-9a-f]{12}$/);
  assert.notEqual(vendorMeta.fingerprint, readKeyMeta(systemHome).fingerprint);

  // 2) 默认 system + 列表/指纹/备注；env 注入正确
  const baseEnv = { PATH: process.env.PATH || '', DOCK_TEST_BASE: 'keep' };
  const calls = [];
  const events = [];
  let failHome = null;
  const exec = async (adbPath, args, { env } = {}) => {
    calls.push({ adbPath, args: [...args], home: env && env.HOME, androidUserHome: env && env.ANDROID_USER_HOME });
    if (failHome && env && env.HOME === failHome && args[0] === 'start-server') {
      throw new Error('模拟 start-server 失败');
    }
    return { stdout: '', stderr: '' };
  };
  const config = { dataDir, adbKeyHome: vendorHome, adbProfile: '', adbManaged: true, adbSwitchSettleMs: 0, adbStartGraceMs: 0 };
  const identity = new AdbIdentity({ config, userHome: systemHome, exec, env: baseEnv });
  identity.adbPath = '/fake/adb';
  await identity.init();

  assert.equal(identity.activeId, 'system');
  const profiles = identity.listProfiles();
  assert.equal(profiles.length, 2);
  assert.deepEqual(
    profiles.map((p) => p.id),
    ['system', 'vendor'],
  );
  const vendorProfile = profiles.find((p) => p.id === 'vendor');
  assert.equal(vendorProfile.label, '包工头');
  assert.equal(vendorProfile.kind, 'vendor');
  assert.equal(vendorProfile.vendorId, 'baogongtou');
  assert.equal(vendorProfile.available, true);
  assert.equal(vendorProfile.keyComment, 'root@XiakeAdbServer');
  assert.equal(vendorProfile.keyFingerprint, vendorMeta.fingerprint);
  assert.ok(!JSON.stringify(profiles).includes('PRIVATE-'), '接口数据绝不能泄露私钥');

  let env = identity.env();
  assert.equal(env.HOME, systemHome);
  assert.equal(env.USERPROFILE, systemHome);
  assert.equal(env.ANDROID_USER_HOME, path.join(systemHome, '.android'));
  assert.equal(env.DOCK_TEST_BASE, 'keep');

  // 3) 切到厂家公钥：停会话 → 暂停轮询 → 旧 env kill → 新 env start → 持久化 + 审计 → 刷新
  let releaseSwitch = null;
  const hooks = {
    stopSessions: async () => events.push('stopSessions'),
    pausePool: async () => events.push('pausePool'),
    resumePool: () => events.push('resumePool'),
    refreshPool: async () => events.push('refreshPool'),
    onAudit: (action, fields) => events.push(`audit:${action}:${fields.detail}`),
  };
  const switched = await identity.switch({ id: 'vendor' }, hooks);
  assert.equal(switched.ok, true);
  assert.equal(switched.changed, true);
  assert.equal(switched.active.id, 'vendor');
  assert.equal(identity.activeId, 'vendor');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, ['kill-server']);
  assert.equal(calls[0].home, systemHome);
  assert.deepEqual(calls[1].args, ['start-server']);
  assert.equal(calls[1].home, vendorHome);
  assert.equal(calls[1].androidUserHome, path.join(vendorHome, '.android'));
  assert.equal(events[0], 'stopSessions');
  assert.equal(events[1], 'pausePool');
  assert.ok(events.some((e) => e.startsWith('audit:adb.profile.switch')));
  assert.equal(events.at(-2), 'refreshPool');
  assert.equal(events.at(-1), 'resumePool');

  env = identity.env();
  assert.equal(env.HOME, vendorHome);
  assert.equal(env.ANDROID_USER_HOME, path.join(vendorHome, '.android'));

  const settings = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
  assert.equal(settings.adbProfile, 'vendor');

  // 4) 重启后沿用持久化的厂家公钥
  const restarted = new AdbIdentity({ config, userHome: systemHome, exec, env: baseEnv });
  await restarted.init();
  assert.equal(restarted.activeId, 'vendor');
  assert.equal(restarted.env().HOME, vendorHome);

  // 5) 选择当前身份：不重启 adb，仅刷新
  calls.length = 0;
  events.length = 0;
  const same = await identity.switch({ id: 'vendor' }, hooks);
  assert.equal(same.changed, false);
  assert.equal(calls.length, 0);
  assert.ok(events.includes('refreshPool'));

  // 6) 不可用 customHome：400，不触碰 adb server
  await assert.rejects(
    identity.switch({ id: 'custom', customHome: path.join(tmp, 'missing-home') }, hooks),
    (err) => err.status === 400 && /不可用/.test(err.message),
  );
  assert.equal(identity.activeId, 'vendor');

  // 7) start-server 失败自动回滚旧身份
  const brokenHome = path.join(tmp, 'broken-home');
  makeKey(brokenHome, 'root@broken', 'broken');
  failHome = brokenHome;
  calls.length = 0;
  events.length = 0;
  await assert.rejects(
    identity.switch({ id: 'custom', customHome: brokenHome }, hooks),
    (err) => err.status === 502 && /已回滚|失败/.test(err.message),
  );
  assert.equal(identity.activeId, 'vendor');
  assert.equal(identity.env().HOME, vendorHome);
  assert.deepEqual(
    calls.map((c) => c.args[0]),
    ['kill-server', 'start-server', 'kill-server', 'start-server'],
  );
  assert.equal(calls[1].home, brokenHome);
  assert.equal(calls[2].home, brokenHome);
  assert.equal(calls[3].home, vendorHome);
  assert.ok(events.includes('resumePool'));
  const afterRollback = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
  assert.equal(afterRollback.adbProfile, 'vendor');
  failHome = null;

  // 8) 串行锁：切换进行中再切返回 409
  let unblock;
  const gate = new Promise((resolve) => {
    unblock = resolve;
  });
  let lockedExecCalls = 0;
  const lockedExec = async (adbPath, args) => {
    lockedExecCalls += 1;
    if (args[0] === 'kill-server') await gate;
    return { stdout: '', stderr: '' };
  };
  const lockedId = new AdbIdentity({
    config: { dataDir: path.join(tmp, 'data-locked'), adbKeyHome: vendorHome, adbProfile: '', adbManaged: true, adbSwitchSettleMs: 0, adbStartGraceMs: 0 },
    userHome: systemHome,
    exec: lockedExec,
    env: baseEnv,
  });
  lockedId.adbPath = '/fake/adb';
  await lockedId.init();
  const pending = lockedId.switch({ id: 'vendor' }, {});
  await sleep(10);
  assert.equal(lockedId.switching, true);
  await assert.rejects(lockedId.switch({ id: 'system' }), (err) => err.status === 409);
  unblock();
  const done = await pending;
  assert.equal(done.changed, true);
  assert.equal(lockedId.activeId, 'vendor');
  assert.equal(lockedId.switching, false);
  assert.equal(lockedExecCalls, 2);

  // 9) DOCK_ADB_MANAGED=0：只切换注入环境，不托管 adb server
  let unmanagedCalls = 0;
  const unmanaged = new AdbIdentity({
    config: { dataDir: path.join(tmp, 'data-unmanaged'), adbKeyHome: vendorHome, adbProfile: '', adbManaged: false, adbSwitchSettleMs: 0, adbStartGraceMs: 0 },
    userHome: systemHome,
    exec: async () => {
      unmanagedCalls += 1;
      return { stdout: '', stderr: '' };
    },
    env: baseEnv,
  });
  unmanaged.adbPath = '/fake/adb';
  await unmanaged.init();
  const um = await unmanaged.switch({ id: 'vendor' }, {});
  assert.equal(um.changed, true);
  assert.equal(unmanaged.env().HOME, vendorHome);
  assert.equal(unmanagedCalls, 0);

  // 10) 环境变量指定 profile 优先于 settings.json
  const envOverride = new AdbIdentity({
    config: { dataDir, adbKeyHome: vendorHome, adbProfile: 'system', adbManaged: true, adbSwitchSettleMs: 0, adbStartGraceMs: 0 },
    userHome: systemHome,
    exec,
    env: baseEnv,
  });
  await envOverride.init();
  assert.equal(envOverride.activeId, 'system');

  // 11) 看门狗回归：recover() 的 kill-server / start-server 必须沿用当前 profile 的 env
  if (process.platform !== 'win32') {
    const fakeAdb = path.join(tmp, 'fake-adb.sh');
    const logFile = path.join(tmp, 'adb-env.log');
    fs.writeFileSync(
      fakeAdb,
      `#!/bin/sh\nprintf '%s|%s|%s\\n' "$1" "$HOME" "$ANDROID_USER_HOME" >> '${logFile}'\nexit 0\n`,
      { mode: 0o755 },
    );
    const providerIdentity = { env: () => ({ ...process.env, HOME: vendorHome, ANDROID_USER_HOME: path.join(vendorHome, '.android') }) };
    const provider = new AdbProvider(fakeAdb, providerIdentity);
    await provider.recover();
    const logged = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    assert.deepEqual(logged, [
      `kill-server|${vendorHome}|${path.join(vendorHome, '.android')}`,
      `start-server|${vendorHome}|${path.join(vendorHome, '.android')}`,
    ]);

    // 切换窗口内 provider 命令必须被拦截，防止 adb 客户端自动拉起旧身份 server
    const lockedProvider = new AdbProvider(fakeAdb, { ...providerIdentity, adbLocked: true });
    await assert.rejects(lockedProvider.list(), /正在切换 adb 授权身份/);
    assert.equal(fs.readFileSync(logFile, 'utf8').trim().split('\n').length, 2);
  }

  // 12) 多个厂家公钥：内置包工头 + data/adb-vendors.json 追加厂家，只能单选其一生效
  const multiDataDir = path.join(tmp, 'data-multi');
  const otherVendorHome = path.join(tmp, 'vendor-other');
  makeKey(otherVendorHome, 'root@OtherVendor', 'other');
  fs.mkdirSync(multiDataDir, { recursive: true });
  fs.writeFileSync(
    path.join(multiDataDir, 'adb-vendors.json'),
    JSON.stringify({
      vendors: [
        { id: 'other', label: '其他厂家', home: otherVendorHome, description: '另一家群控的厂家公钥' },
        { id: 'missing', label: '缺失厂家', home: path.join(tmp, 'missing-vendor') },
        { id: 'vendor', label: '保留字', home: otherVendorHome },
        { id: '', label: '无效', home: otherVendorHome },
      ],
    }),
  );
  const multiCalls = [];
  const multiEvents = [];
  const multiIdentity = new AdbIdentity({
    config: { dataDir: multiDataDir, adbKeyHome: vendorHome, adbProfile: '', adbManaged: true, adbSwitchSettleMs: 0, adbStartGraceMs: 0 },
    userHome: systemHome,
    exec: async (adbPath, args, { env } = {}) => {
      multiCalls.push({ args: [...args], home: env && env.HOME });
      return { stdout: '', stderr: '' };
    },
    env: baseEnv,
  });
  multiIdentity.adbPath = '/fake/adb';
  await multiIdentity.init();
  const multiProfiles = multiIdentity.listProfiles();
  assert.deepEqual(
    multiProfiles.map((p) => p.id),
    ['system', 'vendor', 'vendor:other', 'vendor:missing'],
  );
  const builtin = multiProfiles.find((p) => p.id === 'vendor');
  assert.equal(builtin.label, '包工头');
  const other = multiProfiles.find((p) => p.id === 'vendor:other');
  assert.equal(other.label, '其他厂家');
  assert.equal(other.kind, 'vendor');
  assert.equal(other.vendorId, 'other');
  assert.equal(other.available, true);
  assert.equal(other.keyComment, 'root@OtherVendor');
  assert.equal(other.description, '另一家群控的厂家公钥');
  const missing = multiProfiles.find((p) => p.id === 'vendor:missing');
  assert.equal(missing.available, false);
  assert.match(missing.reason, /未找到/);

  // 切到另一个厂家：使用其 HOME 重启 adb server，且同一时刻只有该身份生效
  const multiSwitch = await multiIdentity.switch(
    { id: 'vendor:other' },
    { onAudit: (action, fields) => multiEvents.push(`${action}:${fields.detail}`) },
  );
  assert.equal(multiSwitch.changed, true);
  assert.equal(multiSwitch.active.id, 'vendor:other');
  assert.equal(multiIdentity.activeId, 'vendor:other');
  assert.deepEqual(
    multiCalls.map((c) => c.args[0]),
    ['kill-server', 'start-server'],
  );
  assert.equal(multiCalls[0].home, systemHome);
  assert.equal(multiCalls[1].home, otherVendorHome);
  assert.equal(multiIdentity.env().HOME, otherVendorHome);
  assert.ok(multiEvents.some((e) => e.includes('其他厂家')));
  const multiSettings = JSON.parse(fs.readFileSync(path.join(multiDataDir, 'settings.json'), 'utf8'));
  assert.equal(multiSettings.adbProfile, 'vendor:other');

  // 重启后沿用所选的厂家；切回内置包工头后旧厂家不再生效
  const multiRestarted = new AdbIdentity({
    config: { dataDir: multiDataDir, adbKeyHome: vendorHome, adbProfile: '', adbManaged: true, adbSwitchSettleMs: 0, adbStartGraceMs: 0 },
    userHome: systemHome,
    exec: async () => ({ stdout: '', stderr: '' }),
    env: baseEnv,
  });
  await multiRestarted.init();
  assert.equal(multiRestarted.activeId, 'vendor:other');
  assert.equal(multiRestarted.env().HOME, otherVendorHome);

  multiCalls.length = 0;
  const backToBuiltin = await multiIdentity.switch({ id: 'vendor' }, {});
  assert.equal(backToBuiltin.changed, true);
  assert.equal(multiIdentity.activeId, 'vendor');
  assert.equal(multiIdentity.env().HOME, vendorHome);
  assert.equal(multiCalls[1].home, vendorHome);

  // 不可用/未知厂家被拒绝，当前身份不变
  await assert.rejects(multiIdentity.switch({ id: 'vendor:missing' }, {}), (err) => err.status === 400 && /不可用/.test(err.message));
  await assert.rejects(multiIdentity.switch({ id: 'vendor:nope' }, {}), (err) => err.status === 400 && /未知/.test(err.message));
  assert.equal(multiIdentity.activeId, 'vendor');

  // DOCK_ADB_PROFILE 可直接指定 vendor:<slug>
  const envMulti = new AdbIdentity({
    config: { dataDir: multiDataDir, adbKeyHome: vendorHome, adbProfile: 'vendor:other', adbManaged: true, adbSwitchSettleMs: 0, adbStartGraceMs: 0 },
    userHome: systemHome,
    exec: async () => ({ stdout: '', stderr: '' }),
    env: baseEnv,
  });
  await envMulti.init();
  assert.equal(envMulti.activeId, 'vendor:other');

  console.log('adb-identity tests passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
