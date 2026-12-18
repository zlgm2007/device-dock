// 「手机网络请求」面板渲染：工具栏状态、CA 提示、请求列表与展开详情。
// 数据来自 app.js 的 state.net（服务端 /api/devices/:id/network 增量轮询）。

import { esc, fmtTime, canControl } from './render.js';

const $ = (id) => document.getElementById(id);

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v}B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)}KB`;
  return `${(v / 1024 / 1024).toFixed(2)}MB`;
}

function shortApp(pkg) {
  if (!pkg) return '';
  const parts = String(pkg).split('.');
  return parts.length > 1 ? parts.slice(-2).join('.') : pkg;
}

function methodClass(method) {
  const m = String(method || '').toUpperCase();
  if (m === 'GET') return 'get';
  if (m === 'POST') return 'post';
  if (m === 'PUT' || m === 'PATCH') return 'put';
  if (m === 'DELETE') return 'del';
  if (m === 'CONNECT') return 'conn';
  return 'other';
}

function statusClass(e) {
  if (e.error) return 'err';
  if (e.status == null) return 'tunnel';
  if (e.status >= 500) return 's5';
  if (e.status >= 400) return 's4';
  if (e.status >= 300) return 's3';
  if (e.status >= 200) return 's2';
  return 'tunnel';
}

function kindLabel(e) {
  if (e.kind === 'https') return e.method === 'CONNECT' ? 'HTTPS·握手失败' : 'HTTPS·解密';
  if (e.kind === 'ws') return 'WebSocket';
  if (e.kind === 'tunnel') return 'HTTPS·隧道';
  return 'HTTP';
}

function sourceKey(e) {
  return `${e.host || ''} ${e.path || ''} ${e.method || ''} ${e.url || ''} ${(e.app && e.app.package) || ''}`.toLowerCase();
}

function matchesFilter(e, filter, statusFilter) {
  if (statusFilter !== 'all') {
    const cls = statusClass(e);
    if (statusFilter === '2xx' && cls !== 's2') return false;
    if (statusFilter === '3xx' && cls !== 's3') return false;
    if (statusFilter === '4xx' && cls !== 's4') return false;
    if (statusFilter === '5xx' && cls !== 's5') return false;
    if (statusFilter === 'err' && cls !== 'err' && cls !== 'tunnel') return false;
  }
  if (!filter) return true;
  return sourceKey(e).includes(filter.toLowerCase());
}

function headersBlock(title, headers) {
  const entries = Object.entries(headers || {});
  if (!entries.length) return '';
  const text = entries
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
    .join('\n');
  return `<div class="net-d-title">${title}</div><pre class="net-pre">${esc(text)}</pre>`;
}

function bodyBlock(title, text) {
  if (!text) return '';
  return `<div class="net-d-title">${title}</div><pre class="net-pre">${esc(text)}</pre>`;
}

function detailHtml(e) {
  const rows = [];
  const row = (k, v) => {
    if (!v) return;
    rows.push(`<div class="net-d-row"><span>${esc(k)}</span><code>${esc(v)}</code></div>`);
  };
  row('URL', e.url);
  if (e.app && e.app.package) row('前台 App', e.app.package);
  row('状态', e.status != null ? `${e.status} ${e.statusText || ''}`.trim() : e.error ? `失败：${e.error}` : '未解密（隧道）');
  row('耗时/流量', `${e.durationMs}ms · 上行 ${fmtBytes(e.reqBytes)} / 下行 ${fmtBytes(e.resBytes)}`);
  if (e.contentType) row('Content-Type', e.contentType);
  if (e.note) row('说明', e.note);
  return `<div class="net-detail">
    <div class="net-detail-head">
      <span class="net-d-heading">详情</span>
      <button type="button" class="net-copy" title="复制该条请求的完整信息">复制信息</button>
    </div>
    ${rows.join('')}
    ${headersBlock('请求头', e.reqHeaders)}
    ${bodyBlock('请求正文（预览）', e.reqPreview)}
    ${headersBlock('响应头', e.resHeaders)}
    ${bodyBlock('响应正文（预览）', e.resPreview)}
  </div>`;
}

/** 将一条网络记录格式化为可粘贴的纯文本（供「复制信息」使用） */
export function entryToText(e) {
  if (!e) return '';
  const lines = [];
  const add = (k, v) => {
    if (v !== undefined && v !== null && v !== '') lines.push(`${k}: ${v}`);
  };
  const addHeaders = (title, headers) => {
    const entries = Object.entries(headers || {});
    if (!entries.length) return;
    lines.push('', `${title}:`);
    for (const [k, v] of entries) lines.push(`  ${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
  };
  const addBody = (title, text) => {
    if (!text) return;
    lines.push('', `${title}:`, String(text));
  };

  add('时间', e.ts ? new Date(e.ts).toLocaleString('zh-CN', { hour12: false }) : '');
  add('方法', e.method);
  add('URL', e.url || (e.host ? `${e.scheme || 'https'}://${e.host}${e.path || '/'}` : ''));
  add('主机', e.host);
  add('端口', e.port);
  if (e.path) add('路径', e.path);
  add(
    '状态',
    e.status != null ? `${e.status} ${e.statusText || ''}`.trim() : e.error ? `失败：${e.error}` : '未解密（隧道）',
  );
  add('类型', kindLabel(e));
  if (e.app && e.app.package) add('前台 App', e.app.package);
  add('耗时', `${e.durationMs ?? 0}ms`);
  add('流量', `上行 ${fmtBytes(e.reqBytes)} / 下行 ${fmtBytes(e.resBytes)}`);
  if (e.contentType) add('Content-Type', e.contentType);
  if (e.error) add('错误', e.error);
  if (e.note) add('说明', e.note);
  addHeaders('请求头', e.reqHeaders);
  addBody('请求正文（预览）', e.reqPreview);
  addHeaders('响应头', e.resHeaders);
  addBody('响应正文（预览）', e.resPreview);
  return lines.join('\n');
}

function itemHtml(e, expanded) {
  const sc = statusClass(e);
  const statusText = e.status != null ? String(e.status) : e.error ? 'ERR' : '隧道';
  const isTunnel = e.kind === 'tunnel' || (e.kind === 'https' && e.method === 'CONNECT');
  const pathText = isTunnel ? '' : e.path || '/';
  const app = e.app && e.app.package ? shortApp(e.app.package) : '';
  const nonDefaultPort = e.port && !((e.scheme === 'http' && e.port === 80) || (e.scheme === 'https' && e.port === 443));
  return `
    <div class="net-item st-${sc}${expanded ? ' open' : ''}" data-net-id="${e.id}">
      <div class="net-row">
        <span class="net-time">${fmtTime(e.ts)}</span>
        <span class="net-method m-${methodClass(e.method)}">${esc(e.method || '---')}</span>
        <span class="net-status st-${sc}">${esc(statusText)}</span>
        <span class="net-host" title="${esc(e.url || e.host)}"><b>${esc(e.host)}</b>${
          nonDefaultPort ? `<span class="net-port">:${esc(e.port)}</span>` : ''
        }<span class="net-path">${esc(pathText)}</span></span>
      </div>
      <div class="net-sub">
        ${app ? `<span class="net-app" title="${esc(e.app.package)}">${esc(app)}</span>` : ''}
        <span class="net-kind">${kindLabel(e)}</span>
        <span class="net-dur">${e.durationMs ?? 0}ms</span>
        <span class="net-size">${fmtBytes(e.resBytes)}</span>
        ${e.error ? `<span class="net-err" title="${esc(e.error)}">${esc(e.error)}</span>` : ''}
      </div>
      ${expanded ? detailHtml(e) : ''}
    </div>`;
}

function renderCaBar(net, capture) {
  const bar = $('net-ca-bar');
  if (!bar) return;
  const ca = (capture && capture.ca) || {};
  if (!capture || !capture.active) {
    if (capture && capture.note) {
      bar.hidden = false;
      bar.className = 'net-ca-bar warn';
      bar.textContent = capture.note;
      return;
    }
    bar.hidden = true;
    return;
  }
  if (capture.mode === 'app') {
    const lines = [];
    const ca = (capture.ca && capture.ca) || {};
    lines.push(
      `<b>${esc(capture.appName || '专用 CA')}</b> · 域名白名单：${esc((capture.domains || []).join(', ') || '—')}${
        ca.fingerprint ? ` · 指纹 ${esc(String(ca.fingerprint).slice(0, 23))}…` : ''
      }`,
    );
    if (capture.simulated) {
      lines.push('演示设备：模拟流量（不触碰真实网络）');
    } else if (capture.root) {
      lines.push(
        capture.injected
          ? '系统信任库：已注入专用 CA（已重启 zygote 时 App 会短暂重启）'
          : '系统信任库：未注入',
      );
      lines.push(capture.quicBlocked ? 'QUIC 阻断：已拒绝该 App 的 UDP 443（逼回落 TCP）' : 'QUIC 阻断：未生效（UDP 443 可能抓不到）');
    } else {
      lines.push(
        '<span class="net-ca-warn">设备未 root：无法写入系统信任库与阻断 QUIC，小红书大概率无法解密 HTTPS（仅代理链路生效）</span>',
      );
    }
    for (const w of capture.warnings || []) {
      if (capture.root && /未 root/.test(w)) continue;
      if (capture.root === false && /未 root/.test(w)) continue;
      lines.push(esc(w));
    }
    const links = [`<a href="/api/certs/${encodeURIComponent(capture.appId || '')}/ca.crt" download>下载 ${esc(capture.appName || '专用 CA')} 证书</a>`];
    if (capture.caPushedTo) links.push(`已推送用户证书到 <code>${esc(capture.caPushedTo)}</code>`);
    lines.push(links.join(' · '));
    bar.className = `net-ca-bar${capture.root === false ? ' warn' : ''}`;
    bar.innerHTML = lines.join('<br />');
    bar.hidden = false;
    return;
  }
  if (capture.mode !== 'mitm') {
    bar.hidden = true;
    return;
  }
  const lines = [];
  if (!ca.ready) {
    bar.className = 'net-ca-bar warn';
    bar.textContent = `HTTPS 解密不可用：${ca.error || 'CA 证书未就绪'}`;
    bar.hidden = false;
    return;
  }
  lines.push(
    `<b>HTTPS 解密</b>：手机安装 CA 证书后生效${
      ca.pushed ? '（已推送 <code>/sdcard/Download/DeviceDock-CA.crt</code>）' : ''
    }：设置 → 安全/加密与凭据 → 安装证书 → CA 证书；不信任该证书的 App 自动直通，仅显示域名与流量。`,
  );
  lines.push(
    `<a href="/api/network/ca.crt" download>下载 CA 证书</a>${
      net.capture && net.capture.bypass && net.capture.bypass.length
        ? ` · 已直通：${esc(net.capture.bypass.join(', '))}`
        : ''
    }`,
  );
  bar.className = 'net-ca-bar';
  bar.innerHTML = lines.join('<br />');
  bar.hidden = false;
}

export function renderNetwork(state) {
  const net = state.net;
  const dev = state.devices.find((d) => d.id === state.selectedId) || null;
  const capture = net.capture || { active: false, ca: {} };
  const can = Boolean(dev && dev.online && canControl(state));

  const hint = $('net-status-hint');
  if (hint) {
    if (!dev) hint.textContent = '选择设备后可查看';
    else if (capture.active) {
      if (capture.mode === 'app') {
        const stateText = capture.simulated ? '演示模拟' : capture.root ? 'root 注入' : '未 root 降级';
        const fg = capture.foreground ? ` · 前台 ${shortApp(capture.foreground)}` : '';
        hint.textContent = `抓包中 · ${capture.appName || '专用 CA'}（${stateText}）· 代理 ${capture.proxy}${fg}`;
      } else {
        const modeText = capture.mode === 'mitm' ? 'HTTPS 解密' : '仅记录域名';
        const fg = capture.foreground ? ` · 前台 ${shortApp(capture.foreground)}` : '';
        hint.textContent = `抓包中 · ${modeText} · 代理 ${capture.proxy}${fg}`;
      }
    } else if (!can) hint.textContent = '未抓包 · 占用设备后可开启';
    else hint.textContent = capture.note || '未抓包 · 点击「开始抓包」';
  }

  const toggle = $('net-toggle');
  if (toggle) {
    toggle.disabled = !can;
    if (capture.active) {
      toggle.textContent = '停止抓包';
      toggle.className = 'btn btn-ghost btn-sm';
    } else {
      toggle.textContent = '开始抓包';
      toggle.className = 'btn btn-primary btn-sm';
    }
  }
  const modeSel = $('net-mode');
  if (modeSel) {
    modeSel.disabled = !can || Boolean(capture.active);
    if (capture.active && capture.mode === 'app' && capture.appId) {
      const val = `app:${capture.appId}`;
      if ([...modeSel.options].some((o) => o.value === val)) modeSel.value = val;
    } else if (capture.active && capture.mode) {
      modeSel.value = capture.mode;
    }
  }
  const clearBtn = $('net-clear');
  if (clearBtn) clearBtn.disabled = !can || !net.entries.length;
  const exportBtn = $('net-export');
  if (exportBtn) exportBtn.disabled = !net.entries.length;

  const badge = $('net-badge');
  if (badge) {
    badge.hidden = !net.entries.length;
    badge.textContent = String(net.entries.length > 99 ? '99+' : net.entries.length);
  }

  renderCaBar(net, capture);

  const list = $('net-list');
  if (!list) return;
  const filterKey = `${net.filter || ''}|${net.statusFilter || 'all'}`;
  const visible = net.entries
    .filter((e) => matchesFilter(e, net.filter || '', net.statusFilter || 'all'))
    .slice()
    .reverse();
  const shown = visible.slice(0, 200);
  const sig = `${filterKey}|${net.expandedId ?? ''}|${capture.active ? 1 : 0}|${shown.map((e) => e.id).join(',')}`;
  if (list.dataset.sig === sig) return;
  const prevKey = list.dataset.filterKey || '';
  const prevTop = list.scrollTop;
  const prevHeight = list.scrollHeight;
  const prevCount = Number(list.dataset.count || 0);
  let html;
  if (!net.entries.length) {
    html = `<div class="log-empty">${capture.active ? '抓包中，等待手机产生网络请求…' : '暂无网络请求'}</div>`;
  } else if (!shown.length) {
    html = '<div class="log-empty">没有匹配筛选条件的请求</div>';
  } else {
    html = shown.map((e) => itemHtml(e, net.expandedId === e.id)).join('');
  }
  list.innerHTML = html;
  list.dataset.sig = sig;
  list.dataset.count = String(shown.length);
  list.dataset.filterKey = filterKey;
  // 最新在上：新请求插入顶部会把旧行往下推。已往下翻看旧记录时按新增高度补偿 scrollTop，
  // 保持眼前内容不被顶走；停留在顶部时继续显示最新请求。
  if (prevKey === filterKey && prevTop > 4 && shown.length > prevCount) {
    list.scrollTop = prevTop + (list.scrollHeight - prevHeight);
  } else if (prevTop > 4) {
    list.scrollTop = Math.min(prevTop, Math.max(0, list.scrollHeight - list.clientHeight));
  } else {
    list.scrollTop = 0;
  }
}
