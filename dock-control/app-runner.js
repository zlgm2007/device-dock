'use strict';

// 按 App 专用 CA 抓包：会话编排（启动/定时器/流量入库）与停止清理。
// 由 NetCapture 调用；设备侧操作在 AppCaptureSession（app-capture.js），记录转换在 app-flows.js。

const { AppCaptureSession } = require('./app-capture');
const { flowToEntry } = require('./app-flows');
const { HttpError } = require('./pool');

const MODE_LABEL = '专用 CA 抓包';

async function startAppCapture(net, deviceId, { leaseId, appId = 'xiaohongshu', launch = false } = {}) {
  if (net.config.captureEnabled === false) {
    throw new HttpError(503, '按 App 专用 CA 抓包已关闭（DOCK_CAPTURE=0）');
  }
  const dev = net.pool.requireOnline(deviceId);
  const lease = net.pool.authorize(deviceId, leaseId);
  const provider = net.pool.providerOf(dev);
  if (!net.providerSupports(provider)) throw new HttpError(400, '该设备通道不支持网络抓包');
  if (net.sessions.has(deviceId)) await net.stop(deviceId, { internal: true, reason: 'restart' });

  let appSession;
  try {
    appSession = new AppCaptureSession({
      pool: net.pool,
      certs: net.certs,
      mitm: net.mitm,
      config: net.config,
      logger: net.logger,
      device: dev,
      provider,
      appId,
      devicePort: net.devicePort,
      flowRoot: net.captureDir,
    });
    await appSession.start({ launch });
  } catch (err) {
    net.pool.audit('net.capture.start', {
      deviceId,
      actor: lease.holder,
      ok: false,
      detail: `专用 CA 抓包启动失败：${err.message}`,
    });
    if (err instanceof HttpError) throw err;
    if (err && err.status) throw new HttpError(err.status, err.message);
    throw new HttpError(502, `开启抓包失败：${err.message}`);
  }

  net.storeOf(deviceId);
  const session = {
    deviceId,
    serial: dev.serial,
    provider,
    leaseId: lease.id,
    holder: lease.holder,
    mode: 'app',
    requestedMode: 'app',
    appId,
    appSession,
    bypass: [],
    proxy: null,
    hostPort: appSession.port,
    previousProxy: appSession.previousProxy,
    startedAt: Date.now(),
    foreground: null,
    caPushed: false,
    note: appSession.warnings[0] || null,
    timers: [],
    polling: false,
    flowsPolling: false,
  };
  net.sessions.set(deviceId, session);
  net.lastStates.delete(deviceId);

  await net.pollForeground(session).catch(() => {});
  const appTimer = setInterval(() => net.pollForeground(session).catch(() => {}), net.appPollMs);
  appTimer.unref?.();
  const watchTimer = setInterval(() => net.watchSession(session), 1000);
  watchTimer.unref?.();
  const flowTimer = setInterval(() => pollAppFlows(net, session), net.flowPollMs);
  flowTimer.unref?.();
  session.timers.push(appTimer, watchTimer, flowTimer);
  pollAppFlows(net, session);

  const modeText = appSession.root
    ? `${MODE_LABEL} · root 注入`
    : appSession.simulated
      ? `${MODE_LABEL} · 演示模拟`
      : `${MODE_LABEL} · 未 root 降级`;
  net.pool.audit('net.capture.start', {
    deviceId,
    actor: lease.holder,
    detail: `${appSession.appName} · 端口 ${appSession.port} · ${modeText}`,
  });
  net.logger.log(
    `[net] 开始抓包 ${dev.label}（${dev.serial}）· ${appSession.appName} · mitmproxy 127.0.0.1:${appSession.port} · ${modeText}`,
  );
  return net.state(deviceId);
}

/** 读取 mitmproxy addon 新增流量并写入设备记录仓库 */
function pollAppFlows(net, session) {
  if (session.flowsPolling || !session.appSession) return;
  session.flowsPolling = true;
  try {
    const flows = session.appSession.readFlows();
    if (flows.length) {
      const store = net.storeOf(session.deviceId);
      const app = session.foreground && session.foreground.package
        ? { package: session.foreground.package, at: session.foreground.at }
        : { package: session.appSession.packageName, at: Date.now() };
      for (const flow of flows) {
        store.add(flowToEntry(flow, { app, deviceId: session.deviceId }));
      }
    }
  } catch (err) {
    net.logger.warn(`[net] 读取抓包流量失败：${err.message}`);
  } finally {
    session.flowsPolling = false;
  }
}

module.exports = { startAppCapture, pollAppFlows };
