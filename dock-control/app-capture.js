'use strict';

// 按 App 专用 CA 抓包会话（单台设备）：
//   root 设备：专用 CA 注入系统信任库（APEX/legacy + tmpfs + zygote 重启）+ 按 uid 阻断 UDP 443（逼 QUIC 回落 TCP）
//   无 root：降级为「仅代理链路」，推送用户证书到 /sdcard/Download 并给出明确告警
//   演示设备：模拟流量，不触碰真实网络
// 手机侧代理固定 127.0.0.1:<devicePort>，adb reverse 反连到本机 mitmdump 实例（每 App 独立端口/confdir/CA）。

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { HttpError } = require('./pool');
const { DEMO_FLOWS, readFlowDelta } = require('./app-flows');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 单引号包裹，供 su -c 使用（脚本内部禁止出现单引号） */
function sq(script) {
  return `'${String(script).replace(/'/g, "'\\''")}'`;
}

class AppCaptureSession {
  constructor({ pool, certs, mitm, config, logger = console, device, provider, appId, devicePort, flowRoot }) {
    this.pool = pool;
    this.certs = certs;
    this.mitm = mitm;
    this.config = config;
    this.logger = logger;
    this.device = device;
    this.provider = provider;
    this.appId = appId;
    this.devicePort = devicePort;
    this.flowRoot = flowRoot;
    this.id = `cap_${crypto.randomBytes(5).toString('hex')}`;
    this.dir = path.join(flowRoot, this.id);
    this.flowFile = path.join(this.dir, 'flows.jsonl');
    this.flowOffset = 0;
    this.port = 0;
    this.root = false;
    this.injected = false;
    this.quicBlocked = false;
    this.quicRule = null;
    this.warnings = [];
    this.info = null;
    this.uid = null;
    this.proxySet = false;
    this.previousProxy = null;
    this.caPushedTo = null;
    this.simulated = false;
    this.demoFlows = [];
    this.demoCursor = 0;
    this.timer = null;
    this.status = 'starting';
    this.startedAt = Date.now();
    this.appName = appId;
    this.packageName = '';
    this.domains = [];
    this.caFingerprint = null;
    this.caPath = null;
    this.meta = {};
  }

  // ---------- adb 基础操作 ----------

  adb(args, timeout = 15000) {
    const exe = this.provider && this.provider.adb;
    if (!exe) return Promise.reject(new Error('adb 不可用'));
    const env = typeof this.provider.adbEnv === 'function' ? this.provider.adbEnv() : process.env;
    return new Promise((resolve, reject) => {
      execFile(
        exe,
        ['-s', this.device.serial, ...args],
        { timeout, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, env },
        (err, stdout, stderr) => {
          if (err) return reject(new Error(String(stderr || err.message || 'adb 执行失败').trim()));
          resolve(String(stdout || ''));
        },
      );
    });
  }

  sh(script, timeout = 15000) {
    return this.adb(['shell', script], timeout);
  }

  shRoot(script, timeout = 20000) {
    return this.sh(`su -c ${sq(script)}`, timeout);
  }

  // ---------- 启动 ----------

  async start({ launch = false } = {}) {
    if (this.config.captureEnabled === false) {
      throw new HttpError(503, '按 App 专用 CA 抓包已关闭（DOCK_CAPTURE=0）');
    }
    const profile = await this.certs.ensure(this.appId);
    const entry = this.certs.get(this.appId);
    this.meta = entry.meta;
    this.appName = profile.name;
    this.packageName = profile.packageName;
    this.domains = profile.domains || [];
    this.caFingerprint = profile.caFingerprint;
    this.caPath = profile.caPath;
    fs.mkdirSync(this.dir, { recursive: true });

    if (this.device.provider === 'demo') {
      this.startDemo();
      this.status = 'running';
      return this;
    }

    try {
      const info = await this.probe();
      this.info = info;
      this.root = info.root;
      this.uid = info.uid;
      if (!info.installed) {
        throw new HttpError(400, `设备未安装 ${this.appName} 对应的应用（${this.packageName}）`);
      }

      // 启动 mitmproxy（独立 confdir + 专用 CA + 域名白名单）
      let port = this.config.captureBasePort || 18080;
      let lastErr = null;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
          await this.mitm.start({ appId: this.appId, port, flowFile: this.flowFile });
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (/提前退出|未监听/.test(err.message)) {
            port += 1;
            continue;
          }
          throw err;
        }
      }
      if (lastErr) throw lastErr;
      this.port = port;

      if (info.root) {
        const inject = await this.injectCa();
        this.injected = inject.injected;
        if (this.uid != null && /^\d+$/.test(String(this.uid))) {
          this.quicRule = await this.applyQuicBlock(this.uid);
          this.quicBlocked = true;
        } else {
          this.warnings.push('未能获取应用 uid，跳过 QUIC 阻断（主 API 可能走 UDP 443 抓不到）');
        }
      } else {
        this.warnings.push('设备未 root：无法写入系统信任库与阻断 QUIC；小红书大概率无法解密 HTTPS（可手动安装用户证书，但多数 App 不信任用户 CA）');
        try {
          const remote = `/sdcard/Download/devicedock-${this.appId}-ca.crt`;
          await this.provider.push(this.device.serial, path.join(entry.dir, 'ca.crt'), remote);
          this.caPushedTo = remote;
        } catch (err) {
          this.logger.warn(`[capture] 推送用户证书失败：${err.message}`);
        }
      }

      await this.setProxy();
      if (launch) {
        try {
          await this.sh(`monkey -p ${this.packageName} -c android.intent.category.LAUNCHER 1`, 8000);
        } catch (err) {
          this.warnings.push(`拉起应用失败：${err.message}`);
        }
      }
      this.status = 'running';
      return this;
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  startDemo() {
    this.simulated = true;
    let i = 0;
    this.timer = setInterval(() => {
      const tpl = DEMO_FLOWS[i % DEMO_FLOWS.length];
      i += 1;
      this.demoFlows.push({ type: 'http', ts: Date.now(), scheme: 'https', port: 443, ...tpl });
      if (this.demoFlows.length > 200) this.demoFlows.shift();
    }, 1500);
    this.timer.unref?.();
  }

  // ---------- 设备探测 ----------

  async probe() {
    const pkg = this.packageName;
    const out = await this.sh(
      [
        'getprop ro.build.version.release',
        'getprop ro.build.version.sdk',
        `cmd package list packages -U ${pkg} 2>/dev/null`,
        `dumpsys package ${pkg} 2>/dev/null | grep -m1 userId=`,
      ].join('; '),
      12000,
    );
    const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const androidVersion = lines[0] || '';
    const sdk = lines[1] || '';
    const pkgLine = lines.find((l) => l.startsWith(`package:${pkg}`)) || '';
    const uidMatch = pkgLine.match(/uid:(\d+)/) || out.match(/userId=(\d+)/);
    const installed = Boolean(pkgLine) || lines.some((l) => l.includes(pkg) && !l.startsWith('userId='));
    const uid = uidMatch ? Number(uidMatch[1]) : null;
    let root = false;
    try {
      const idOut = await this.shRoot('id', 8000);
      root = /uid=0/.test(idOut);
    } catch {
      root = false;
    }
    let cacerts = [];
    try {
      const dirs = await this.sh('ls -d /apex/com.android.conscrypt/cacerts /system/etc/security/cacerts 2>/dev/null', 8000);
      cacerts = dirs.split(/\r?\n/).map((s) => s.trim()).filter((s) => s.startsWith('/'));
    } catch {
      cacerts = [];
    }
    return { androidVersion, sdk, installed, uid, root, cacerts };
  }

  // ---------- 系统 CA 注入（root） ----------

  async injectCa() {
    const cert = await this.certs.androidCert(this.appId);
    const remoteTmp = `/data/local/tmp/${cert.name}`;
    await this.adb(['push', cert.file, remoteTmp], 15000);
    const readyScript = [
      `if [ -f /apex/com.android.conscrypt/cacerts/${cert.name} ] || [ -f /system/etc/security/cacerts/${cert.name} ]; then`,
      `if [ -f /data/local/tmp/.dock_ca_ready_${cert.hash} ] && [ "$(cat /data/local/tmp/.dock_ca_ready_${cert.hash})" = "$(pidof zygote64)" ]; then echo yes; else echo no; fi;`,
      'else echo no; fi',
    ].join(' ');
    const ready = (await this.shRoot(readyScript)).trim();
    if (ready === 'yes') {
      this.logger.log(`[capture] ${this.device.serial} 系统信任库已包含 ${cert.name}，跳过注入`);
      return { injected: true, restarted: false, hash: cert.hash, name: cert.name };
    }

    let prevZygote = '';
    try {
      prevZygote = (await this.shRoot('pidof zygote64', 8000)).trim().split(/\s+/)[0] || '';
    } catch {
      prevZygote = '';
    }

    const mountScript = [
      'for DIR in /apex/com.android.conscrypt/cacerts /system/etc/security/cacerts; do',
      '[ -d "$DIR" ] || continue;',
      'BK=/data/local/tmp/bk$(echo $DIR | tr / _);',
      'mkdir -p $BK;',
      '[ "$(ls $BK | wc -l)" -gt 100 ] || cp $DIR/* $BK/ 2>/dev/null;',
      `cp /data/local/tmp/${cert.name} $BK/;`,
      'mount | grep -q " $DIR " || { mount -t tmpfs tmpfs $DIR && echo mounted $DIR; };',
      'cp $BK/* $DIR/;',
      'chmod 644 $DIR/*;',
      'chcon u:object_r:system_file:s0 $DIR/* 2>/dev/null;',
      'done',
    ].join(' ');
    const mountOut = await this.shRoot(mountScript, 30000);
    const check = (
      await this.shRoot(`ls /apex/com.android.conscrypt/cacerts/${cert.name} /system/etc/security/cacerts/${cert.name} 2>/dev/null | head -1`, 10000)
    ).trim();
    if (!check) throw new Error(`证书写入系统信任库失败：${mountOut.trim().slice(0, 200)}`);

    this.logger.log(`[capture] ${this.device.serial} 已挂载 ${cert.name} 到系统信任库，重启 zygote…`);
    try {
      await this.shRoot('setprop ctl.restart zygote', 10000);
    } catch {
      /* zygote 重启会断开当前 shell，忽略 */
    }
    const zygotePid = await this.waitZygote(prevZygote);
    await this.shRoot(`echo ${zygotePid} > /data/local/tmp/.dock_ca_ready_${cert.hash}`, 10000);
    this.warnings.push('已重启 zygote（约 30~45 秒），期间设备上的 App 会短暂重启');
    return { injected: true, restarted: true, hash: cert.hash, name: cert.name, zygotePid };
  }

  async waitZygote(prevPid) {
    const waitMs = this.config.captureZygoteWaitMs || 90000;
    const deadline = Date.now() + waitMs;
    await sleep(3000);
    let lastErr = null;
    while (Date.now() < deadline) {
      try {
        if (String(this.device.serial).includes(':')) {
          try {
            await this.provider.connect(this.device.serial);
          } catch {
            /* 无线 adb 在 zygote 重启后会断开，重连即可 */
          }
        }
        const out = await this.shRoot('pidof zygote64', 8000);
        const pid = out.trim().split(/\s+/)[0];
        if (/^\d+$/.test(pid) && pid !== prevPid) return pid;
      } catch (err) {
        lastErr = err;
      }
      await sleep(2000);
    }
    throw new Error(`等待 zygote 重启超时（${waitMs}ms）${lastErr ? `：${lastErr.message}` : ''}`);
  }

  // ---------- QUIC 阻断（root） ----------

  async applyQuicBlock(uid) {
    const rule = `OUTPUT -p udp --dport 443 -m owner --uid-owner ${uid} -j REJECT --reject-with icmp-port-unreachable`;
    await this.shRoot(`iptables -C ${rule} 2>/dev/null || iptables -I ${rule}`, 12000);
    return rule;
  }

  async removeQuicBlock(uid) {
    const rule = `OUTPUT -p udp --dport 443 -m owner --uid-owner ${uid} -j REJECT --reject-with icmp-port-unreachable`;
    for (let i = 0; i < 6; i += 1) {
      try {
        await this.shRoot(`iptables -D ${rule}`, 8000);
      } catch {
        break;
      }
    }
  }

  // ---------- 手机代理 ----------

  async setProxy() {
    this.previousProxy = await this.provider.getGlobalProxy(this.device.serial);
    await this.provider.reverseAdd(this.device.serial, this.devicePort, this.port);
    this.proxySet = true;
    await this.provider.setGlobalProxy(this.device.serial, `127.0.0.1:${this.devicePort}`);
  }

  async clearProxy() {
    try {
      await this.provider.setGlobalProxy(this.device.serial, this.previousProxy || ':0');
    } catch (err) {
      this.logger.warn(`[capture] 清除代理失败：${err.message}`);
      return false;
    }
    try {
      await this.provider.reverseRemove(this.device.serial, this.devicePort);
    } catch {
      /* reverse 可能已不存在 */
    }
    this.proxySet = false;
    return true;
  }

  // ---------- 流量读取 ----------

  readFlows() {
    if (this.simulated) {
      const fresh = this.demoFlows.slice(this.demoCursor);
      this.demoCursor = this.demoFlows.length;
      return fresh;
    }
    const delta = readFlowDelta(this.flowFile, this.flowOffset);
    this.flowOffset = delta.offset;
    return delta.flows;
  }

  // ---------- 停止 ----------

  async stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.status = 'stopped';
    if (this.simulated) return { restored: true };
    let restored = true;
    if (this.proxySet) {
      restored = await this.clearProxy();
    }
    if (this.quicBlocked && this.uid != null) {
      try {
        await this.removeQuicBlock(this.uid);
      } catch (err) {
        this.logger.warn(`[capture] 清理 iptables 失败：${err.message}`);
      }
      this.quicBlocked = false;
    }
    if (this.port) {
      try {
        await this.mitm.stop(this.port);
      } catch (err) {
        this.logger.warn(`[capture] 停止 mitmdump 失败：${err.message}`);
      }
      this.port = 0;
    }
    return { restored };
  }

  /** 供 NetCapture.state() 合并到会话状态 */
  publicState() {
    return {
      appId: this.appId,
      appName: this.appName,
      packageName: this.packageName,
      domains: this.domains,
      simulated: this.simulated,
      root: this.root,
      injected: this.injected,
      quicBlocked: this.quicBlocked,
      warnings: [...this.warnings],
      caPushedTo: this.caPushedTo,
      mitmPort: this.port,
      caFingerprint: this.caFingerprint,
      caPath: this.caPath,
    };
  }
}

module.exports = { AppCaptureSession };
