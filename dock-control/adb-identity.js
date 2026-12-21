'use strict';

// adb 授权身份（Profile）：决定 adb server 启动时读取哪一份 $HOME/.android/adbkey。
//
// 背景：20 口群控 Hub 上的设备 /data/misc/adb/adb_keys 预置了厂家公钥，
// 必须让 adb server 以厂家 HOME 启动才能免“允许 USB 调试”弹窗直接授权；
// 而日常开发又要能用系统默认密钥。adb server 进程在启动时一次性读取
// $HOME/.android/adbkey，客户端单条命令的 env 不影响它，所以切换身份
// 必须串行执行 kill-server → start-server，并在所有 adb 子进程上统一注入 env。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const PROFILE_IDS = ['system', 'vendor', 'custom'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeVendorSlug(value) {
  return String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/^-+|-+$/g, '');
}

function statusError(status, message, extra = {}) {
  const err = new Error(message);
  err.status = status;
  if (Object.keys(extra).length) err.extra = extra;
  return err;
}

function defaultUserHome() {
  try {
    const info = os.userInfo();
    if (info && info.homedir) return info.homedir;
  } catch {
    /* fall through */
  }
  return os.homedir();
}

function expandHome(input, userHome) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  if (raw === '~') return userHome;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(userHome, raw.slice(2));
  return path.resolve(raw);
}

function shortHome(home, userHome) {
  if (!home) return '';
  if (userHome && (home === userHome || home.startsWith(userHome + path.sep))) {
    return `~${home.slice(userHome.length)}`;
  }
  return home;
}

/** 读取指定 HOME 下 .android 目录里的密钥元信息（绝不读取/返回私钥内容）。 */
function readKeyMeta(home) {
  const keyDir = path.join(home, '.android');
  const keyPath = path.join(keyDir, 'adbkey');
  const pubPath = path.join(keyDir, 'adbkey.pub');
  let keyExists = false;
  let insecure = false;
  try {
    const st = fs.statSync(keyPath);
    keyExists = st.isFile();
    if (keyExists && process.platform !== 'win32' && (st.mode & 0o077) !== 0) insecure = true;
  } catch {
    keyExists = false;
  }
  let fingerprint = null;
  let comment = '';
  try {
    const raw = fs.readFileSync(pubPath, 'utf8').trim();
    const match = raw.match(/^(\S+)(?:\s+(.*))?$/);
    if (match) {
      const blob = Buffer.from(match[1], 'base64');
      if (blob.length) fingerprint = crypto.createHash('md5').update(blob).digest('hex').slice(0, 12);
      comment = (match[2] || '').trim();
    }
  } catch {
    /* 公钥缺失不影响 adb 使用，只是没有指纹可展示 */
  }
  return { keyExists, insecure, fingerprint, comment, keyPath, pubPath };
}

function defaultExecAdb(adbPath, args, { timeout = 10000, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      adbPath,
      args,
      { timeout, env, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const message = String(stderr || err.message || 'adb 执行失败').trim();
          return reject(new Error(message));
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      },
    );
  });
}

class AdbIdentity {
  constructor({ config = {}, logger = console, userHome, exec, env } = {}) {
    this.config = config;
    this.logger = logger;
    this.userHome = userHome || defaultUserHome();
    this._exec = exec || defaultExecAdb;
    this._baseEnv = env || process.env;
    this.dataDir = config.dataDir || path.resolve(process.cwd(), 'data');
    this.settingsPath = path.join(this.dataDir, 'settings.json');
    this.vendorHome = expandHome(config.adbKeyHome || '~/.android-bgt', this.userHome);
    const rawVendorsFile = config.adbVendorsFile ? String(config.adbVendorsFile).trim() : '';
    this.vendorsFile = rawVendorsFile
      ? rawVendorsFile.startsWith('~')
        ? expandHome(rawVendorsFile, this.userHome)
        : path.resolve(this.dataDir, rawVendorsFile)
      : path.join(this.dataDir, 'adb-vendors.json');
    this.vendors = this.loadVendors();
    this.managed = config.adbManaged !== false;
    // adb kill-server 前给在途 adb 通道（scrcpy / screenrecord / shell）留出收尾时间：
    // macOS 实测在 USB 传输进行中直接杀 server，部分三星设备会卡在 read failed，
    // 必须重新枚举 USB 才能恢复；等会话关闭并静默片刻后再杀可避免。
    this.settleMs = Number.isFinite(config.adbSwitchSettleMs) ? Math.max(0, config.adbSwitchSettleMs) : 900;
    this.killGraceMs = Number.isFinite(config.adbStartGraceMs) ? Math.max(0, config.adbStartGraceMs) : 250;
    this.adbPath = null;
    this.customHome = null;
    this.settings = {};
    this._active = null;
    this._switching = false;
    this._adbLocked = false;
  }

  /**
   * 厂家公钥清单：内置「包工头」厂家（id=vendor，目录 DOCK_ADB_KEY_HOME，默认 ~/.android-bgt），
   * 其余厂家从 data/adb-vendors.json（或 DOCK_ADB_VENDORS_FILE）读取，profile id 为 vendor:<slug>。
   * 所有厂家公钥互斥：同一时刻只有一个 active profile 生效（同一个 adb server）。
   */
  loadVendors() {
    const list = [
      {
        id: 'vendor',
        vendorId: 'baogongtou',
        label: this.config.adbVendorLabel || '包工头',
        description: this.config.adbVendorDescription || '包工头群控预置的厂家公钥（手机 /data/misc/adb/adb_keys）',
        home: this.vendorHome,
        builtin: true,
      },
    ];
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(this.vendorsFile, 'utf8'));
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        this.logger.warn(`[adb-identity] 读取厂家公钥清单失败（${this.vendorsFile}）：${err.message}`);
      }
      return list;
    }
    const entries = Array.isArray(raw) ? raw : raw && Array.isArray(raw.vendors) ? raw.vendors : [];
    const seen = new Set(list.map((v) => v.id));
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const slug = normalizeVendorSlug(entry.id || entry.vendorId || '');
      const label = String(entry.label || entry.name || '').trim();
      const homeRaw = String(entry.home || entry.keyHome || '').trim();
      if (!slug || !label || !homeRaw) {
        this.logger.warn('[adb-identity] 忽略无效的厂家公钥条目（需要 id / label / home）');
        continue;
      }
      if (slug === 'vendor') {
        this.logger.warn('[adb-identity] 忽略厂家公钥条目：id 不能使用保留字 vendor');
        continue;
      }
      const profileId = `vendor:${slug}`;
      if (seen.has(profileId)) continue;
      seen.add(profileId);
      list.push({
        id: profileId,
        vendorId: slug,
        label,
        description: String(entry.description || `厂家公钥（${label}）`),
        home: expandHome(homeRaw, this.userHome),
        builtin: false,
      });
    }
    return list;
  }

  isKnownProfileId(id) {
    const value = String(id || '').trim();
    if (!value) return false;
    if (value === 'system' || value === 'custom') return true;
    return this.vendors.some((v) => v.id === value);
  }

  readSettings() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  writeSettings(patch) {
    const next = { ...this.settings, ...patch };
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.settingsPath, JSON.stringify(next, null, 2));
      this.settings = next;
    } catch (err) {
      this.logger.warn(`[adb-identity] 保存设置失败：${err.message}`);
    }
  }

  /** 启动时决定当前 profile：DOCK_ADB_PROFILE（环境）> data/settings.json > system。 */
  async init() {
    this.settings = this.readSettings();
    this.customHome = this.settings.adbCustomHome || null;
    const envProfile = this.config.adbProfile || '';
    let ref;
    if (envProfile && this.isKnownProfileId(envProfile)) {
      ref = { id: envProfile, customHome: envProfile === 'custom' ? this.customHome : undefined };
    } else if (envProfile) {
      const choices = ['system', ...this.vendors.map((v) => v.id), 'custom'].join(' / ');
      this.logger.warn(`[adb-identity] 忽略未知 DOCK_ADB_PROFILE=${envProfile}（可选 ${choices}）`);
    }
    if (!ref) {
      const savedId = this.isKnownProfileId(this.settings.adbProfile) ? this.settings.adbProfile : 'system';
      ref = { id: savedId, customHome: savedId === 'custom' ? this.customHome : undefined };
    }
    let profile;
    try {
      profile = this.resolveProfile(ref);
    } catch (err) {
      this.logger.warn(`[adb-identity] ${err.message}，回退系统默认密钥`);
      profile = this.resolveProfile({ id: 'system' });
    }
    if (!profile.available) {
      this.logger.warn(`[adb-identity] ${profile.label} 不可用（${profile.reason}），回退系统默认密钥`);
      profile = this.resolveProfile({ id: 'system' });
    }
    this._active = profile;
    return this.describeActive();
  }

  resolveProfile(ref) {
    const input = typeof ref === 'string' ? { id: ref } : ref || {};
    const id = String(input.id || 'system').trim() || 'system';
    let home;
    let label;
    let description;
    let kind;
    let vendorId = null;
    if (id === 'system') {
      kind = 'system';
      home = this.userHome;
      label = '系统默认';
      description = '本机默认 adb 密钥（~/.android/adbkey）';
    } else if (id === 'custom') {
      kind = 'custom';
      home = expandHome(input.customHome || this.settings.adbCustomHome || this.customHome || '', this.userHome);
      if (!home) throw statusError(400, '自定义公钥需要提供公钥目录（包含 .android/adbkey）');
      label = '自定义公钥';
      description = '自定义 HOME 下的 .android/adbkey';
    } else {
      const vendor = this.vendors.find((v) => v.id === id);
      if (!vendor) {
        const choices = ['system', ...this.vendors.map((v) => v.id), 'custom'].join(' / ');
        throw statusError(400, `未知的 adb 授权身份：${id}（可选 ${choices}）`);
      }
      kind = 'vendor';
      vendorId = vendor.vendorId || null;
      home = vendor.home;
      label = vendor.label;
      description = vendor.description;
    }
    const meta = readKeyMeta(home);
    return {
      id,
      kind,
      vendorId,
      label,
      description,
      home,
      homeShort: shortHome(home, this.userHome),
      customHome: kind === 'custom' ? home : null,
      available: meta.keyExists,
      reason: meta.keyExists ? null : `未找到 ${meta.keyPath}`,
      keyFingerprint: meta.fingerprint,
      keyComment: meta.comment,
      insecure: meta.insecure,
      keyPath: meta.keyPath,
    };
  }

  publicProfile(profile) {
    // 仅返回公开元信息：路径、指纹、公钥注释；绝不返回私钥
    return {
      id: profile.id,
      kind: profile.kind,
      vendorId: profile.vendorId || null,
      label: profile.label,
      description: profile.description,
      home: profile.home,
      homeShort: profile.homeShort,
      customHome: profile.customHome,
      available: profile.available,
      reason: profile.reason,
      keyFingerprint: profile.keyFingerprint,
      keyComment: profile.keyComment,
      insecure: profile.insecure,
    };
  }

  listProfiles() {
    const seen = new Set();
    const list = [];
    const add = (ref) => {
      try {
        const p = this.resolveProfile(ref);
        const key = p.kind === 'custom' ? `custom:${p.home}` : p.id;
        if (seen.has(key)) return;
        seen.add(key);
        list.push(this.publicProfile(p));
      } catch {
        /* 无效的自定义路径不展示 */
      }
    };
    add({ id: 'system' });
    for (const vendor of this.vendors) add({ id: vendor.id });
    const custom = this.settings.adbCustomHome || this.customHome;
    if (custom) add({ id: 'custom', customHome: custom });
    return list;
  }

  get activeId() {
    return this._active ? this._active.id : 'system';
  }

  get switching() {
    return this._switching;
  }

  /** kill-server → start-server 期间锁定所有业务 adb 命令，防止客户端自动拉起旧身份的 server。 */
  get adbLocked() {
    return this._adbLocked;
  }

  describeActive() {
    const profile = this._active || this.resolveProfile({ id: 'system' });
    return { ...this.publicProfile(profile), managed: this.managed };
  }

  /** 构造带授权身份的子进程 env：HOME / USERPROFILE / ANDROID_USER_HOME 指向 profile 的 HOME。 */
  envFor(profile) {
    const home = profile && profile.home ? profile.home : this.userHome;
    return {
      ...this._baseEnv,
      HOME: home,
      USERPROFILE: home,
      ANDROID_USER_HOME: path.join(home, '.android'),
    };
  }

  env() {
    return this.envFor(this._active || { home: this.userHome });
  }

  async execAdb(args, { timeout = 10000, env = this.env() } = {}) {
    if (!this.adbPath) throw new Error('未找到 adb 可执行文件');
    return this._exec(this.adbPath, args, { timeout, env });
  }

  /** 启动时统一 kill → start，保证实际运行的 adb server 与当前选择的身份一致。 */
  async ensureServer() {
    if (!this.managed || !this.adbPath) return false;
    try {
      await this.execAdb(['kill-server'], { timeout: 5000, env: this.env() });
    } catch {
      /* server 未运行时 kill-server 可能失败，继续 start */
    }
    if (this.killGraceMs) await sleep(this.killGraceMs);
    await this.execAdb(['start-server'], { timeout: 15000, env: this.env() });
    return true;
  }

  /**
   * 切换授权身份：串行锁 + 停会话/暂停轮询 → 旧 env kill → 新 env start →
   * 失败回滚旧 env 重启 → 持久化 + 审计 → 刷新设备列表。
   */
  async switch(ref, hooks = {}) {
    if (this._switching) throw statusError(409, '正在切换 adb 授权身份，请稍候再试');
    const target = this.resolveProfile(ref);
    if (!target.available) throw statusError(400, `${target.label} 不可用：${target.reason}`);
    const active = this._active || this.resolveProfile({ id: 'system' });
    const same =
      target.id === active.id && (target.kind !== 'custom' || target.home === active.home);
    if (same) {
      if (typeof hooks.refreshPool === 'function') await hooks.refreshPool();
      return { ok: true, changed: false, active: this.describeActive() };
    }

    this._switching = true;
    const startedAt = Date.now();
    let poolPaused = false;
    try {
      if (typeof hooks.stopSessions === 'function') await hooks.stopSessions();
      if (typeof hooks.pausePool === 'function') {
        await hooks.pausePool();
        poolPaused = true;
      }
      // 先上锁拦截新 adb 命令，再等在途命令（截图/属性/抓包恢复）全部收尾，
      // 否则 kill-server 截断 USB 传输会让部分三星设备 read failed 失联。
      this._adbLocked = true;
      if (typeof hooks.drainAdb === 'function') await hooks.drainAdb();
      if (this.settleMs) await sleep(this.settleMs);
      const oldEnv = this.envFor(active);
      const newEnv = this.envFor(target);
      if (this.managed && this.adbPath) {
        try {
          await this.execAdb(['kill-server'], { timeout: 6000, env: oldEnv });
        } catch (err) {
          this.logger.warn(`[adb-identity] kill-server 返回异常（继续尝试切换）：${err.message}`);
        }
        if (this.killGraceMs) await sleep(this.killGraceMs);
        try {
          await this.execAdb(['start-server'], { timeout: 15000, env: newEnv });
        } catch (err) {
          // 切换失败：用旧身份把 server 拉回来，保持原选择不变
          await this.execAdb(['kill-server'], { timeout: 6000, env: newEnv }).catch(() => {});
          if (this.killGraceMs) await sleep(this.killGraceMs);
          await this.execAdb(['start-server'], { timeout: 15000, env: oldEnv }).catch(() => {});
          const ms = Date.now() - startedAt;
          if (typeof hooks.onAudit === 'function') {
            hooks.onAudit('adb.profile.switch', {
              ok: false,
              detail: `切到 ${target.label} 失败，已回滚 ${active.label}：${err.message}`,
              durationMs: ms,
            });
          }
          throw statusError(502, `切换到「${target.label}」失败：${err.message}`);
        }
      }
      this._active = target;
      this._adbLocked = false;
      if (target.kind === 'custom') this.customHome = target.home;
      this.writeSettings({
        adbProfile: target.id,
        adbCustomHome: target.kind === 'custom' ? target.home : this.settings.adbCustomHome || null,
      });
      const ms = Date.now() - startedAt;
      if (typeof hooks.onAudit === 'function') {
        hooks.onAudit('adb.profile.switch', {
          detail: `切到 ${target.label}${target.keyFingerprint ? ` · 指纹 ${target.keyFingerprint}` : ''}`,
          durationMs: ms,
        });
      }
      if (typeof hooks.refreshPool === 'function') {
        try {
          await hooks.refreshPool();
        } catch (err) {
          this.logger.warn(`[adb-identity] 切换后刷新设备失败：${err.message}`);
        }
      }
      return { ok: true, changed: true, active: this.describeActive() };
    } finally {
      this._adbLocked = false;
      if (poolPaused && typeof hooks.resumePool === 'function') hooks.resumePool();
      this._switching = false;
    }
  }
}

module.exports = {
  AdbIdentity,
  PROFILE_IDS,
  readKeyMeta,
  expandHome,
  shortHome,
  defaultExecAdb,
  statusError,
};
