'use strict';

// 按 App 管理抓包 CA：data/certs/<appId>/{ca.crt, ca.key, meta.json, <hash>.0}
// - 每个 App 一把独立 CA（独立私钥，仅留在控制面，不推送到设备）
// - meta.json 记录展示名、包名、域名白名单、端口与指纹
// - 与旧版通用 CA（data/certs/ca.crt）并存，互不影响

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { findOpenssl } = require('./cert-authority');

const DEFAULT_APPS = [
  {
    appId: 'xiaohongshu',
    name: '小红书 CA',
    packageName: 'com.xingin.xhs',
    caCn: 'DeviceDock-XHS-CA',
    domains: ['xiaohongshu.com', 'xhscdn.com', 'xingin.com', 'xhslink.com'],
    pinning: 'auto',
  },
];

function run(file, args, timeout = 15000) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || stdout || err.message || 'openssl 执行失败').trim().split(/\r?\n/).slice(-3).join(' ');
        reject(new Error(detail || 'openssl 执行失败'));
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

class CertStore {
  constructor({ config, logger = console }) {
    this.config = config;
    this.logger = logger;
    this.root = path.join(config.dataDir, 'certs');
    this.openssl = findOpenssl(config.opensslPath || '');
    this.cache = new Map();
    fs.mkdirSync(this.root, { recursive: true });
  }

  dirOf(appId) {
    if (!/^[a-z0-9_-]+$/i.test(String(appId || ''))) throw new Error(`非法 appId：${appId}`);
    return path.join(this.root, appId);
  }

  appOf(appId) {
    const app = DEFAULT_APPS.find((a) => a.appId === appId);
    if (!app) {
      const err = new Error(`未知抓包配置：${appId}`);
      err.status = 404;
      throw err;
    }
    return app;
  }

  /** 启动时确保内置 App 的 CA 就绪（幂等） */
  async ensureDefaults() {
    for (const app of DEFAULT_APPS) {
      try {
        await this.ensure(app.appId);
      } catch (err) {
        this.logger.warn(`[certs] 初始化 ${app.appId} CA 失败：${err.message}`);
      }
    }
  }

  async ensure(appId) {
    const app = this.appOf(appId);
    const dir = this.dirOf(appId);
    fs.mkdirSync(dir, { recursive: true });
    const metaFile = path.join(dir, 'meta.json');
    const crt = path.join(dir, 'ca.crt');
    const key = path.join(dir, 'ca.key');
    let meta = null;
    try {
      meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    } catch {
      meta = null;
    }
    if (!meta || !fs.existsSync(crt) || !fs.existsSync(key)) {
      if (!this.openssl) throw new Error('未找到 openssl，无法生成 CA 证书');
      await this.generate(app, dir);
      meta = this.readMeta(appId);
    }
    this.cache.set(appId, { app, meta, dir });
    return this.describe(appId);
  }

  async generate(app, dir) {
    const crt = path.join(dir, 'ca.crt');
    const key = path.join(dir, 'ca.key');
    const cnf = path.join(dir, 'ca.cnf');
    fs.writeFileSync(
      cnf,
      [
        '[req]',
        'distinguished_name = dn',
        'x509_extensions = v3_ca',
        'prompt = no',
        '[dn]',
        `CN = ${app.caCn}`,
        'O = DeviceDock',
        '[v3_ca]',
        'basicConstraints = critical,CA:TRUE,pathlen:0',
        'keyUsage = critical,keyCertSign,cRLSign',
        'subjectKeyIdentifier = hash',
        '',
      ].join('\n'),
    );
    await run(this.openssl, ['genrsa', '-out', key, '2048']);
    try {
      fs.chmodSync(key, 0o600);
    } catch {
      /* ignore */
    }
    await run(this.openssl, [
      'req', '-x509', '-new', '-key', key, '-out', crt,
      '-days', '825', '-sha256', '-config', cnf, '-extensions', 'v3_ca',
    ]);
    const cert = new crypto.X509Certificate(fs.readFileSync(crt));
    const meta = {
      ...app,
      createdAt: Date.now(),
      caFingerprint: cert.fingerprint256,
      caSubject: cert.subject.replace(/\n/g, ', '),
      caNotAfter: cert.validTo,
    };
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
    this.logger.log(`[certs] 已生成 ${app.name}（${app.caCn}，SHA-256 ${meta.caFingerprint.slice(0, 23)}…）`);
    return meta;
  }

  readMeta(appId) {
    const dir = this.dirOf(appId);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    return { ...meta, dir };
  }

  get(appId) {
    const hit = this.cache.get(appId);
    if (hit) return hit;
    const app = this.appOf(appId);
    const dir = this.dirOf(appId);
    const meta = this.readMeta(appId);
    const value = { app, meta, dir };
    this.cache.set(appId, value);
    return value;
  }

  describe(appId) {
    const { meta, dir } = this.get(appId);
    return {
      appId: meta.appId,
      name: meta.name,
      packageName: meta.packageName,
      domains: meta.domains,
      pinning: meta.pinning,
      caCn: meta.caCn,
      caFingerprint: meta.caFingerprint,
      caSubject: meta.caSubject,
      caNotAfter: meta.caNotAfter,
      createdAt: meta.createdAt,
      caPath: path.join(dir, 'ca.crt'),
    };
  }

  list() {
    return DEFAULT_APPS.map((app) => {
      try {
        return this.describe(app.appId);
      } catch (err) {
        return { appId: app.appId, name: app.name, error: err.message };
      }
    });
  }

  caCertPath(appId) {
    const { dir } = this.get(appId);
    const file = path.join(dir, 'ca.crt');
    if (!fs.existsSync(file)) {
      const err = new Error(`CA 证书未就绪：${appId}`);
      err.status = 404;
      throw err;
    }
    return file;
  }

  /** 生成 Android 系统证书文件内容（<subject_hash_old>.0） */
  async androidCert(appId) {
    const { dir } = this.get(appId);
    const crt = path.join(dir, 'ca.crt');
    const { stdout: hashOut } = await run(this.openssl, ['x509', '-subject_hash_old', '-noout', '-in', crt]);
    const hash = hashOut.trim().split(/\s+/)[0];
    if (!/^[0-9a-f]{8}$/i.test(hash)) throw new Error(`无法计算证书 hash：${hashOut.trim()}`);
    const pem = fs.readFileSync(crt, 'utf8').trim();
    const { stdout: text } = await run(this.openssl, ['x509', '-in', crt, '-text', '-noout']);
    const file = path.join(dir, `${hash}.0`);
    fs.writeFileSync(file, `${pem}\n${text}`);
    return { hash, name: `${hash}.0`, file };
  }

  /** 生成 mitmproxy 使用的 CA 文件（cert + key 合并），供独立 confdir 使用 */
  mitmCaPem(appId) {
    const { dir } = this.get(appId);
    const crt = fs.readFileSync(path.join(dir, 'ca.crt'), 'utf8').trim();
    const key = fs.readFileSync(path.join(dir, 'ca.key'), 'utf8').trim();
    return `${crt}\n${key}\n`;
  }

  /**
   * 域名白名单 → mitmproxy allow_hosts 正则（仅匹配这些域名才做 TLS 解密）。
   * 注意：mitmproxy 12 的 allow_hosts 是对 `host:port`（如 www.xiaohongshu.com:443）
   * 做 re.search；正则末尾必须允许可选的 `:port`，否则带端口的 hostname 匹配不上，
   * 所有 CONNECT 都会被拒（501），addon 收不到任何流量。
   */
  allowHostsRegex(appId) {
    const { meta } = this.get(appId);
    const domains = (meta.domains || []).map((d) => String(d).replace(/^\*\./, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (!domains.length) return '(?!)';
    return `(^|\\.)(${domains.join('|')})(:\\d+)?$`;
  }
}

module.exports = { CertStore, DEFAULT_APPS };
