'use strict';

const { execFile } = require('node:child_process');

/**
 * adb 自愈看门狗。
 *
 * 在 macOS 上插拔 USB 设备（或扩展坞重置）后，adb server 偶尔会卡在
 * 「系统 USB 树里能看到手机，但 `adb devices` 返回空」的状态，必须
 * `adb kill-server && adb start-server` 才能恢复。
 *
 * 判定逻辑（两种情况）：
 *  1. 已登记过的 adb 设备全部变成 missing 且持续超过 emptyThresholdMs；
 *  2. 服务启动以来从未登记到设备（adb 一开始就卡死）：list 为空且 macOS
 *     系统 USB 树里确实挂着 Android 手机（Vendor ID 匹配）。
 * 触发后前 fastAttempts 次按 fastCooldownMs 退避，之后降到 slowCooldownMs，
 * 避免真的拔掉手机后一直打扰 adb server；设备重新在线即重置计数。
 */

const ANDROID_VENDOR_IDS = [
  '0x18d1', // Google / Pixel / 部分机型 ADB 模式
  '0x2717', // Xiaomi / Redmi
  '0x04e8', // Samsung
  '0x22b8', // Motorola
  '0x12d1', // Huawei
  '0x22d9', // OPPO / OnePlus
  '0x2d95', // vivo
  '0x0bb4', // HTC
  '0x2a70', // OnePlus
];

function usbHasAndroid() {
  if (process.platform !== 'darwin') return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile('ioreg', ['-p', 'IOUSB', '-l', '-w', '0'], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) return resolve(false);
      // ioreg 输出为 "idVendor" = <十进制>（部分系统同时给 "USB Vendor ID" = 0x...），统一转成 0xXXXX 比对
      const vendors = new Set();
      for (const line of stdout.split('\n')) {
        let m = line.match(/"idVendor"\s*=\s*(\d+)/);
        if (m) vendors.add('0x' + parseInt(m[1], 10).toString(16).padStart(4, '0'));
        m = line.match(/"USB Vendor ID"\s*=\s*0x([0-9a-fA-F]+)/);
        if (m) vendors.add('0x' + m[1].toLowerCase());
      }
      resolve(ANDROID_VENDOR_IDS.some((id) => vendors.has(id)));
    });
  });
}

function startAdbWatchdog({ providers, pool, config, logger = console, timing = {}, onRecover = null }) {
  const adb = providers.find((p) => p.name === 'adb');
  if (!adb || config.demo || typeof adb.recover !== 'function') return null;
  if (process.env.DOCK_ADB_WATCHDOG === '0') return null;

  const intervalMs = timing.intervalMs ?? 5000;
  const emptyThresholdMs = timing.emptyThresholdMs ?? 10000;
  const fastAttempts = timing.fastAttempts ?? 3;
  const fastCooldownMs = timing.fastCooldownMs ?? 30000;
  const slowCooldownMs = timing.slowCooldownMs ?? 300000;
  const probeUsb = timing.usbHasAndroid ?? usbHasAndroid;

  const state = { emptySince: 0, attempts: 0, lastRunAt: 0, busy: false, runs: 0 };

  async function isSuspicious() {
    const adbDevs = [...pool.devices.values()].filter((d) => d.provider === 'adb');
    const seenAny = adbDevs.some((d) => d.lastSeenAt > 0);
    if (seenAny) {
      // 曾登记过的设备全部从 adb 列表消失（rawState === missing）
      return adbDevs.every((d) => d.state !== 'online' && d.rawState === 'missing');
    }
    if (adbDevs.length) return false; // 有设备记录（未授权 / offline 等），交给人工或设备端处理
    // 从未登记到设备：只有在系统 USB 树确实有 Android 手机时，才认为是 adb 卡死
    const listIsEmpty = adb.lastListAt ? adb.lastListCount === 0 && Date.now() - adb.lastListAt < 60000 : true;
    if (!listIsEmpty) return false;
    return probeUsb();
  }

  async function tick() {
    if (state.busy) return;
    const now = Date.now();
    const suspicious = await isSuspicious();

    if (!suspicious) {
      // 链路正常或系统 USB 树里也没有手机 → 重置退避
      state.emptySince = 0;
      state.attempts = 0;
      return;
    }

    if (!state.emptySince) {
      state.emptySince = now;
      return;
    }
    if (now - state.emptySince < emptyThresholdMs) return;
    const cooldown = state.attempts < fastAttempts ? fastCooldownMs : slowCooldownMs;
    if (state.lastRunAt && now - state.lastRunAt < cooldown) return;

    state.busy = true;
    state.lastRunAt = now;
    state.attempts += 1;
    state.runs += 1;
    logger.warn(`[dock] 检测到 adb 设备列表异常为空（第 ${state.runs} 次），自动重启 adb 服务尝试恢复…`);
    try {
      await adb.recover();
      if (typeof onRecover === 'function') onRecover(state.runs);
      // 立即刷新一次，不用等下一轮心跳
      if (typeof pool.refresh === 'function') await pool.refresh().catch(() => {});
      logger.log('[dock] adb 服务已重启，等待设备重新枚举');
    } catch (err) {
      logger.warn(`[dock] adb 自动恢复失败：${err.message}`);
    } finally {
      state.busy = false;
    }
  }

  const timer = setInterval(() => {
    tick().catch((err) => logger.warn(`[dock] adb 看门狗异常：${err.message}`));
  }, intervalMs);
  timer.unref?.();

  return {
    stop() {
      clearInterval(timer);
    },
    state,
  };
}

module.exports = { startAdbWatchdog, usbHasAndroid, ANDROID_VENDOR_IDS };
