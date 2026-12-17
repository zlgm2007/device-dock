import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { startAdbWatchdog } = require('../dock-control/adb-watchdog.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let recoverCalls = 0;
const provider = {
  name: 'adb',
  recover: async () => {
    recoverCalls += 1;
  },
};
const dev = { provider: 'adb', state: 'offline', rawState: 'missing', lastSeenAt: 1000 };
const pool = { devices: new Map([['s1', dev]]) };
const logger = { warn() {}, log() {} };
const timing = {
  intervalMs: 20,
  emptyThresholdMs: 40,
  fastCooldownMs: 60,
  slowCooldownMs: 1000,
  fastAttempts: 2,
  usbHasAndroid: async () => false,
};

// demo 模式不启动
assert.equal(startAdbWatchdog({ providers: [provider], pool, config: { demo: true } }), null);

const wd = startAdbWatchdog({
  providers: [provider],
  pool,
  config: { demo: false },
  logger,
  timing: { ...timing, usbHasAndroid: async () => true },
});

// 设备 missing 持续超过阈值 → 触发 recover，且受 cooldown 限制
await sleep(120);
assert.ok(recoverCalls >= 1, 'missing 设备应触发 recover');
assert.ok(recoverCalls <= 3, `recover 调用次数应受 cooldown 限制，实际 ${recoverCalls}`);

// 设备回到 online → 不再触发，并重置计数
const beforeOnline = recoverCalls;
dev.state = 'online';
dev.rawState = 'device';
await sleep(80);
assert.equal(recoverCalls, beforeOnline, '设备在线后不应再触发 recover');

// 设备再次消失 → 重新开始计数并触发
dev.state = 'offline';
dev.rawState = 'missing';
await sleep(140);
assert.ok(recoverCalls > beforeOnline, '再次消失应重新触发 recover');
wd.stop();

// 场景 2：服务启动时 adb 卡死（没有任何设备记录）
//   USB 树里没有 Android → 不触发；USB 树里有 Android → 触发 recover
let usbDetected = false;
let secondCalls = 0;
const emptyPool = {
  devices: new Map(),
  refresh: async () => {},
};
const wd2 = startAdbWatchdog({
  providers: [
    {
      name: 'adb',
      lastListCount: 0,
      lastListAt: Date.now(),
      recover: async () => {
        secondCalls += 1;
      },
    },
  ],
  pool: emptyPool,
  config: { demo: false },
  logger,
  timing: { ...timing, usbHasAndroid: async () => usbDetected },
});
await sleep(120);
assert.equal(secondCalls, 0, 'USB 树里没有手机时不应触发 recover');
usbDetected = true;
await sleep(140);
assert.ok(secondCalls >= 1, '启动即卡死且 USB 树里有手机时应触发 recover');
wd2.stop();

console.log('watchdog tests passed');
