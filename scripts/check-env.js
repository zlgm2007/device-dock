#!/usr/bin/env node
'use strict';

// 本机环境自检：node / adb / 已连接设备。不启动服务、不修改任何文件。

const { execFileSync } = require('node:child_process');

const config = require('../dock-control/config');
const { AdbProvider, findAdb } = require('../dock-control/adb-provider');
const { findFfmpeg } = require('../dock-control/stream');
const { findScrcpyServer, detectScrcpyVersion } = require('../dock-control/scrcpy-protocol');
const { findOpenssl } = require('../dock-control/cert-authority');
const { findMitmdump } = require('../dock-control/mitm');

function adbShell(adbPath, serial, script) {
  try {
    const out = execFileSync(adbPath, ['-s', serial, 'shell', script], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 8000,
    });
    return String(out);
  } catch (err) {
    return `${String(err.stdout || '')}${String(err.stderr || '')}`;
  }
}

async function main() {
  console.log('DeviceDock 环境自检');
  console.log('──────────────────────────────');
  console.log(`Node.js    : ${process.version}`);
  console.log(`项目目录   : ${config.root}`);
  console.log(`演示模式   : ${config.demo ? '开启 (DOCK_DEMO=1)' : '关闭'}`);

  const adbPath = findAdb(config.adbPath);
  if (!adbPath) {
    console.log('adb        : 未找到');
    console.log('');
    console.log('处理方式：');
    console.log('  1) 安装 Android SDK Platform-Tools，并把 adb 加入 PATH');
    console.log('  2) 或在 .env 中设置 DOCK_ADB=/path/to/adb');
    console.log('  3) 或先用演示设备：npm run demo');
    process.exitCode = 2;
    return;
  }

  const adb = new AdbProvider(adbPath);
  const ok = await adb.init();
  console.log(`adb        : ${adbPath}`);
  console.log(`adb 版本   : ${ok ? adb.version : `初始化失败 (${adb.lastError})`}`);
  if (!ok) {
    process.exitCode = 1;
    return;
  }

  const ffmpeg = findFfmpeg(config.ffmpegPath);
  console.log(`ffmpeg     : ${ffmpeg || '未找到（实时画面将退回截图轮询，较慢）'}`);
  console.log(`实时画面   : ${config.streamEnabled && ffmpeg ? `可用（MJPEG ${config.streamFps}fps · ${config.streamWidth}px 宽）` : '不可用'}`);
  const scrcpyServer = config.scrcpyEnabled !== false ? findScrcpyServer(config.scrcpyServerPath) : null;
  const scrcpyVer = scrcpyServer ? detectScrcpyVersion(scrcpyServer) : null;
  console.log(
    `scrcpy     : ${
      config.scrcpyEnabled === false
        ? '已关闭 (DOCK_SCRCPY=0)'
        : scrcpyServer
          ? `就绪 (v${scrcpyVer}) · ${scrcpyServer}`
          : '未找到 scrcpy-server（可 brew install scrcpy 或设置 DOCK_SCRCPY_SERVER）'
    }`,
  );
  const openssl = findOpenssl(config.opensslPath);
  console.log(`openssl    : ${openssl || '未找到（手机网络抓包仅能记录域名，HTTPS 解密不可用）'}`);
  console.log(`网络抓包   : ${config.netEnabled ? (openssl ? `可用（手机代理 127.0.0.1:${config.netDevicePort}）` : '仅记录域名') : '已关闭 (DOCK_NET=0)'}`);
  const mitm = findMitmdump(config.mitmdumpPath);
  const captureState =
    config.captureEnabled === false
      ? '已关闭 (DOCK_CAPTURE=0)'
      : mitm
        ? `可用（mitmdump: ${mitm} · 专用 CA 按 App 管理 data/certs/<appId>/）`
        : '未找到 mitmdump（brew install mitmproxy 或 python3 -m venv ~/.device-dock/mitm && ~/.device-dock/mitm/bin/pip install mitmproxy）';
  console.log(`专用 CA抓包: ${captureState}`);

  console.log('──────────────────────────────');
  let list = [];
  try {
    list = await adb.list();
  } catch (err) {
    console.log(`设备列表   : 获取失败 (${err.message})`);
    process.exitCode = 1;
    return;
  }

  if (!list.length) {
    console.log('设备列表   : 无');
    console.log('');
    console.log('真机接入步骤：');
    console.log('  1. 用数据线连接手机，开启「开发者选项 → USB 调试」');
    console.log('  2. 手机上弹出「允许 USB 调试吗？」时点允许（勾选始终允许）');
    console.log('  3. 重新运行 npm run check 或刷新控制台页面');
    console.log('  4. 无线调试：手机与电脑同一局域网，adb pair IP:端口 后 adb connect IP:端口');
    console.log('     （控制台左侧「无线连接」输入框可直接发起 adb connect）');
    return;
  }

  console.log(`设备列表   : 发现 ${list.length} 台`);
  for (const d of list) {
    const label = d.state === 'device' ? '在线' : d.state === 'unauthorized' ? '未授权（请在手机上允许 USB 调试）' : d.state;
    console.log(`  - ${d.serial}  ${label}${d.model ? `  ${d.model}` : ''}`);
    if (d.state !== 'device') continue;

    // 输入注入权限探测（小米/Redmi 需开启「USB调试（安全设置）」）
    const probe = adbShell(adbPath, d.serial, 'input keyevent 0');
    if (/INJECT_EVENTS|SecurityException/i.test(probe)) {
      console.log('    输入注入 : ✗ 被系统拒绝 —— 请在手机「开发者选项」开启「USB调试（安全设置）」（小米/Redmi 需登录小米账号）');
    } else {
      console.log('    输入注入 : ✓ 正常（input tap/swipe/keyevent 可用）');
    }

    const power = adbShell(adbPath, d.serial, "dumpsys power | grep -E 'mWakefulness=' | head -1");
    const awake = /Awake/.test(power);
    console.log(`    屏幕状态 : ${awake ? '已点亮' : '未点亮/休眠（实时画面需要屏幕点亮并解锁后再测）'}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
