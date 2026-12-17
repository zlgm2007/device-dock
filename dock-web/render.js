// View layer: reads the shared state object and updates the DOM.

const $ = (id) => document.getElementById(id);

export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function fmtTime(ts) {
  if (!ts) return '--';
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function stateLabel(dev) {
  if (dev.state === 'online') return '在线';
  if (dev.state === 'unauthorized') return '未授权 USB 调试';
  return '离线';
}

function currentOf(state) {
  return state.devices.find((d) => d.id === state.selectedId) || null;
}

export function canControlDevice(state, dev) {
  return Boolean(dev && dev.online && dev.lease && dev.lease.holder === state.holder && state.leases.get(dev.id) === dev.lease.id);
}

export function canControl(state) {
  return canControlDevice(state, currentOf(state));
}

export function renderHealth(h) {
  const el = $('adb-status');
  if (!el) return;
  if (h.adb.available) {
    el.innerHTML = `<span class="dot dot-online"></span><span>adb ${esc(h.adb.version || '就绪')}</span>`;
    el.title = h.adb.path || '';
  } else {
    el.innerHTML = `<span class="dot dot-warn"></span><span>adb 未就绪</span>`;
    el.title = h.adb.error || '可设置 DOCK_ADB 指向 adb 可执行文件';
  }
}

export function renderTelemetry(state) {
  const online = state.devices.filter((d) => d.online).length;
  const total = state.devices.length;
  const mine = state.devices.filter((d) => d.lease && d.lease.holder === state.holder && state.leases.get(d.id)).length;

  const onlineCount = $('pool-online-count');
  const mineCount = $('pool-mine-count');
  const onlinePill = $('pool-online-pill');
  if (onlineCount) onlineCount.textContent = `${online}/${total}`;
  if (mineCount) mineCount.textContent = String(mine);
  if (onlinePill) {
    const dot = onlinePill.querySelector('.dot');
    if (dot) dot.className = `dot ${online > 0 ? 'dot-online' : 'dot-muted'}`;
  }
}

export function renderHeader(state) {
  const dev = currentOf(state);
  const title = $('device-title');
  const sub = $('device-subtitle');
  const dot = $('focus-dot');
  const pill = $('lease-pill');
  const btn = $('lease-btn');
  const demoBadge = $('demo-badge');

  if (!dev) {
    if (dot) dot.className = 'dot dot-muted';
    title.textContent = state.devices.length ? '选择一台设备' : '等待设备接入';
    sub.textContent = state.devices.length
      ? '点击左侧平铺手机即可聚焦与远程控制'
      : '用 USB 连接 Android 手机或使用演示模式';
    pill.className = 'pill pill-muted';
    pill.textContent = '未占用';
    btn.textContent = '申请占用';
    btn.disabled = true;
    btn.className = 'btn btn-primary btn-sm';
    demoBadge.hidden = true;
    return;
  }

  if (dot) {
    dot.className = `dot ${dev.online ? 'dot-online' : dev.state === 'unauthorized' ? 'dot-warn' : 'dot-offline'}`;
  }
  title.textContent = dev.label;
  const resText = dev.online && dev.props && dev.props.width ? ` · ${dev.props.width}×${dev.props.height}` : '';
  sub.textContent = `${dev.serial} · ${stateLabel(dev)}${resText}`;
  demoBadge.hidden = dev.provider !== 'demo';

  const leasedByMe = dev.lease && dev.lease.holder === state.holder && state.leases.get(dev.id);
  if (leasedByMe) {
    pill.className = 'pill pill-mine';
    pill.textContent = `我已占用 · 至 ${fmtTime(dev.lease.expiresAt)}`;
    btn.textContent = '释放设备';
    btn.className = 'btn btn-ghost btn-sm';
    btn.disabled = false;
  } else if (dev.lease) {
    pill.className = 'pill pill-leased';
    pill.textContent = `被 ${dev.lease.holder} 占用`;
    btn.textContent = '申请占用';
    btn.className = 'btn btn-primary btn-sm';
    btn.disabled = true;
  } else {
    pill.className = 'pill pill-free';
    pill.textContent = '空闲可占用';
    btn.textContent = '申请占用';
    btn.className = 'btn btn-primary btn-sm';
    btn.disabled = !dev.online;
  }
}

export function renderInfo(state) {
  const grid = $('info-grid');
  const dev = currentOf(state);
  $('info-state').textContent = dev ? stateLabel(dev) : '--';
  if (!dev) {
    grid.innerHTML = '<div class="empty-inline">尚未选择设备</div>';
    return;
  }
  const p = dev.props || {};
  const battery = p.battery && p.battery.level != null ? p.battery : null;
  const rows = [];
  const row = (key, value, mono = false) =>
    rows.push(
      `<div class="info-row"><div class="info-key">${key}</div><div class="info-val ${mono ? 'mono' : ''}">${value}</div></div>`,
    );

  row('设备名称', esc(dev.label));
  row('序列号', esc(dev.serial), true);
  row('接入通道', dev.provider === 'demo' ? '演示模拟' : 'adb / USB');
  if (dev.online && p.model) {
    row('型号', esc(p.model));
    row('系统', `Android ${esc(p.androidVersion)} （SDK ${esc(p.sdk)}）`);
    row('分辨率', `${p.width} × ${p.height}`);
    row(
      '电量',
      battery
        ? `<span class="battery-bar"><span class="battery-fill" style="width:${battery.level}%"></span></span>${battery.level}% ${battery.charging ? '⚡ 充电中' : ''}`
        : '--',
    );
  } else if (dev.state === 'unauthorized') {
    row('提示', '请在手机上点击「允许 USB 调试」');
  } else {
    row('状态', '设备离线，等待重新发现');
  }
  row(
    '画面通道',
    dev.streamSupported
      ? `实时流 MJPEG · ${dev.metrics.streamFps ?? 0} FPS · ${dev.metrics.streamKb || '--'} KB/帧`
      : '截图轮询（screencap PNG）',
  );
  row('最近截屏', `${dev.metrics.screenshotMs ?? '--'} ms · 共 ${dev.metrics.screenshots} 帧`, true);
  row('最近操作', `${dev.metrics.actionMs ?? '--'} ms · 共 ${dev.metrics.actions} 次`, true);
  row('最近心跳', fmtTime(dev.lastSeenAt), true);
  if (dev.lastError) row('最近错误', esc(dev.lastError));
  grid.innerHTML = rows.join('');
}

export function renderAudit(state) {
  const list = $('audit-list');
  const badge = $('audit-badge');
  if (badge) {
    badge.hidden = !state.audit.length;
    badge.textContent = String(state.audit.length > 99 ? '99+' : state.audit.length);
  }
  if (!state.audit.length) {
    list.innerHTML = '<div class="audit-empty">暂无操作记录</div>';
    return;
  }
  list.innerHTML = state.audit
    .slice(0, 40)
    .map((e) => {
      const cls = e.action.startsWith('control') ? 'control' : e.action.startsWith('lease') ? 'lease' : 'device';
      const short = e.action.replace('control.', '').replace('device.', 'dev.').replace('lease.', 'lease.');
      const tail = e.ok ? (e.durationMs != null ? `${e.durationMs}ms` : '') : '✗ 失败';
      return `
        <div class="audit-item ${e.ok ? '' : 'fail'}" title="${esc(e.detail)}">
          <span class="audit-time">${fmtTime(e.ts)}</span>
          <div class="audit-body">
            <div class="audit-action ${cls}">${esc(short)} <span class="audit-actor">${esc(e.actor || '')}</span></div>
            <div class="audit-detail">${esc(e.detail || '--')}</div>
          </div>
          <span class="audit-ms">${esc(tail)}</span>
        </div>`;
    })
    .join('');
}

export function syncControls(state) {
  const dev = currentOf(state);
  const ok = canControl(state);
  document.querySelectorAll('.keybtn').forEach((btn) => {
    btn.disabled = !ok;
  });
  $('text-input').disabled = !ok;
  $('text-send').disabled = !ok;
  $('pkg-input').disabled = !ok;

  let hint = '选择设备后可操作';
  if (dev) {
    if (!dev.online) hint = dev.state === 'unauthorized' ? '请先在手机上授权 USB 调试' : '设备离线，无法操作';
    else if (!dev.lease) hint = '先点击「申请占用」即可操作';
    else if (!ok) hint = `被 ${dev.lease.holder} 占用中`;
    else hint = '已占用 · 直接点击/拖动屏幕操作';
  }
  $('control-hint').textContent = hint;
}

export function renderLogs(state) {
  const list = $('log-list');
  const badge = $('log-badge');
  if (badge) {
    const hasErr = (state.logs || []).some((e) => e.level === 'error');
    badge.hidden = !hasErr;
  }
  if (!list) return;
  if (!state.logs || !state.logs.length) {
    list.innerHTML = '<div class="log-empty">暂无运行日志</div>';
    return;
  }
  const stick = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  const prevTop = list.scrollTop;
  list.innerHTML = state.logs
    .slice(-160)
    .map((e) => {
      const d = new Date(e.ts);
      const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
      const level = e.level === 'error' ? 'error' : e.level === 'warn' ? 'warn' : 'info';
      return `<div class="log-item log-${level}"><span class="log-time">${time}</span><span class="log-scope">${esc(e.scope)}</span><span class="log-msg">${esc(e.message)}</span></div>`;
    })
    .join('');
  // 新日志到达时：在底部则自动跟随最新一条；已往上翻看旧日志则保持原位置，不被拉回顶部。
  if (stick) list.scrollTop = list.scrollHeight;
  else list.scrollTop = prevTop;
}

export function renderAll(state) {
  renderTelemetry(state);
  renderHeader(state);
  renderInfo(state);
  syncControls(state);
}
