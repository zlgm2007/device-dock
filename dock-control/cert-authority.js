'use strict';

// 本机 CA + 按域名动态签发叶子证书（HTTPS MITM 用）。
// 仅依赖系统自带的 openssl（macOS/Linux 通常都有），证书落盘到 data/certs，
// 手机只需安装一次 CA 证书即可解密信任用户证书的 App。

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');

const HOST_RE = /^[a-z0-9]([a-z0-9.\-]*[a-z0-9])?$/i;
const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/;
const LEAF_DAYS = 825;
const MAX_CACHE = 300;

function findOpenssl(explicit) {
  const candidates = [
    explicit,
    process.env.DOCK_OPENSSL,
    '/usr/bin/openssl',
    '/opt/homebrew/bin/openssl',
    '/usr/local/bin/openssl',
    '/opt/miniconda3/bin/openssl',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* keep looking */
    }
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, 'openssl');
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

function run(exe, args, timeout = 15000) {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { timeout, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || stdout || err.message || '').trim().split(/\r?\n/).slice(-3).join(' ');
        reject(new Error(detail || 'openssl 执行失败'));
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function normalizeHost(host) {
  let h = String(host || '').trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  return h;
}

function isValidHost(host) {
  if (!host || host.length > 253) return false;
  if (IPV4_RE.test(host)) return true;
  if (host.includes(':')) return /^[0-9a-f:]+$/.test(host); // IPv6
  return HOST_RE.test(host);
}

class CertAuthority {
  constructor({ dir, openssl, logger = console } = {}) {
    this.dir = dir;
    this.logger = logger;
    this.openssl = findOpenssl(openssl);
    this.ready = false;
    this.error = null;
    this.fingerprint = null;
    this.subject = null;
    this.caCertPath = dir ? path.join(dir, 'ca.crt') : null;
    this.caKeyPath = dir ? path.join(dir, 'ca.key') : null;
    this.leafKeyPath = dir ? path.join(dir, 'leaf.key') : null;
    this.caCertPem = '';
    this.leafKeyPem = '';
    this.cache = new Map();
    this.inflight = new Map();
  }

  async init() {
    if (!this.dir) {
      this.error = '未配置证书目录';
      return false;
    }
    if (!this.openssl) {
      this.error = '未找到 openssl，可设置 DOCK_OPENSSL 指向可执行文件';
      return false;
    }
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const needCa = !fs.existsSync(this.caCertPath) || !fs.existsSync(this.caKeyPath);
      if (needCa) await this.generateCa();
      if (!fs.existsSync(this.leafKeyPath)) {
        await run(this.openssl, ['genrsa', '-out', this.leafKeyPath, '2048']);
        try {
          fs.chmodSync(this.leafKeyPath, 0o600);
        } catch {
          /* ignore */
        }
      }
      this.caCertPem = fs.readFileSync(this.caCertPath, 'utf8');
      this.leafKeyPem = fs.readFileSync(this.leafKeyPath, 'utf8');
      const cert = new crypto.X509Certificate(this.caCertPem);
      this.fingerprint = cert.fingerprint256;
      this.subject = cert.subject.replace(/\n/g, ', ');
      this.ready = true;
      this.error = null;
      return true;
    } catch (err) {
      this.ready = false;
      this.error = err.message;
      this.logger.warn(`[net] CA 证书初始化失败：${err.message}（HTTPS 解密不可用，将仅记录域名）`);
      return false;
    }
  }

  async generateCa() {
    const cnf = path.join(this.dir, 'ca.cnf');
    fs.writeFileSync(
      cnf,
      [
        '[req]',
        'distinguished_name = dn',
        'x509_extensions = v3_ca',
        'prompt = no',
        '[dn]',
        'CN = DeviceDock Capture CA',
        'O = DeviceDock',
        '[v3_ca]',
        'basicConstraints = critical,CA:TRUE',
        'keyUsage = critical,keyCertSign,cRLSign',
        'subjectKeyIdentifier = hash',
        '',
      ].join('\n'),
    );
    await run(this.openssl, ['genrsa', '-out', this.caKeyPath, '2048']);
    try {
      fs.chmodSync(this.caKeyPath, 0o600);
    } catch {
      /* ignore */
    }
    await run(this.openssl, [
      'req',
      '-x509',
      '-new',
      '-key',
      this.caKeyPath,
      '-out',
      this.caCertPath,
      '-days',
      '3650',
      '-sha256',
      '-config',
      cnf,
      '-extensions',
      'v3_ca',
    ]);
  }

  /**
   * 取某域名的 TLS SecureContext（叶子证书由本机 CA 签发，内存缓存）。
   * 失败返回 null，调用方降级为透明隧道。
   */
  async getContext(rawHost) {
    const host = normalizeHost(rawHost);
    if (!this.ready || !isValidHost(host)) return null;
    const cached = this.cache.get(host);
    if (cached) {
      // 简单 LRU：命中后移到队尾
      this.cache.delete(host);
      this.cache.set(host, cached);
      return cached;
    }
    if (this.inflight.has(host)) return this.inflight.get(host);
    const job = this.issue(host)
      .then((ctx) => {
        if (ctx) {
          this.cache.set(host, ctx);
          while (this.cache.size > MAX_CACHE) this.cache.delete(this.cache.keys().next().value);
        }
        return ctx;
      })
      .catch((err) => {
        this.logger.warn(`[net] 签发 ${host} 证书失败：${err.message}`);
        return null;
      })
      .finally(() => this.inflight.delete(host));
    this.inflight.set(host, job);
    return job;
  }

  async issue(host) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-cert-'));
    try {
      const csr = path.join(tmp, 'leaf.csr');
      const crt = path.join(tmp, 'leaf.crt');
      const ext = path.join(tmp, 'leaf.ext');
      const isIp = IPV4_RE.test(host) || host.includes(':');
      fs.writeFileSync(
        ext,
        [
          'basicConstraints = CA:FALSE',
          'keyUsage = digitalSignature, keyEncipherment',
          'extendedKeyUsage = serverAuth',
          `subjectAltName = ${isIp ? 'IP' : 'DNS'}:${host}`,
          '',
        ].join('\n'),
      );
      const serial = `0x01${crypto.randomBytes(15).toString('hex')}`;
      await run(this.openssl, ['req', '-new', '-key', this.leafKeyPath, '-out', csr, '-subj', `/CN=${host}`]);
      await run(this.openssl, [
        'x509',
        '-req',
        '-in',
        csr,
        '-CA',
        this.caCertPath,
        '-CAkey',
        this.caKeyPath,
        '-set_serial',
        serial,
        '-days',
        String(LEAF_DAYS),
        '-sha256',
        '-extfile',
        ext,
        '-out',
        crt,
      ]);
      const leafPem = fs.readFileSync(crt, 'utf8');
      return tls.createSecureContext({ key: this.leafKeyPem, cert: leafPem });
    } finally {
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

module.exports = { CertAuthority, findOpenssl, normalizeHost, isValidHost };
