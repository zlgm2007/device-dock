import { renderAll, renderHealth, renderAudit, renderLogs, canControlDevice, fmtTime } from './render.js';
import { renderNetwork } from './network.js';
import { DeviceWall } from './wall.js';

const $ = (id) => document.getElementById(id);

const state = {
  devices: [],
  selectedId: null,
  filter: 'all',
  density: localStorage.getItem('dock-density') || 'md',
  leases: new Map(), // deviceId -> leaseId：每台设备独立租约，可同时占用多台
  warnedExpired: new Set(),
  health: null,
  audit: [],
  logs: [],
  logCursor: 0,
  // 手机网络请求面板状态（当前聚焦设备的增量列表 + 抓包会话状态）
  net: {
    deviceId: null,
    entries: [],
    cursor: 0,
    epoch: null,
    capture: null,
    expandedId: null,
    filter: '',
    statusFilter: 'all',
    loading: false,
  },
  holder: (() => {
    let h = localStorage.getItem('dock-holder');
    if (!h) {
      h = 'web-' + Math.random().toString(36).slice(2, 7);
      localStorage.setItem('dock-holder', h);
    }
    return h;
  })(),
};

let wall = null;

function deviceOf(id) {
  return state.devices.find((d) => d.id === id) || null;
}

function selectedDev() {
  return deviceOf(state.selectedId);
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function toast(message, kind = '', ms = 2600) {
  const root = $('toast-root');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => el.remove(), ms);
}

function resetNetForDevice(id = state.selectedId) {
  state.net.deviceId = id;
  state.net.entries = [];
  state.net.cursor = 0;
  state.net.epoch = null;
  state.net.capture = null;
  state.net.expandedId = null;
}

function renderUi() {
  renderAll(state);
  renderNetwork(state);
}

// ---------- selection & lease ----------
// 切换聚焦设备只更新高亮与右侧面板，不触碰任何画面流 → 在线设备流保持不断。
function selectDevice(id) {
  if (!id || !deviceOf(id) || state.selectedId === id) return;
  state.selectedId = id;
  if (state.net.deviceId !== id) resetNetForDevice(id);
  renderUi();
  wall.sync();
  refreshNetwork(true);
}

async function toggleLease(id) {
  const dev = deviceOf(id);
  if (!dev) return;
  try {
    if (state.leases.has(id)) {
      await api('POST', `/api/devices/${encodeURIComponent(id)}/release`, { leaseId: state.leases.get(id) });
      state.leases.delete(id);
      toast(`已释放 ${dev.label}`);
    } else {
      const res = await api('POST', `/api/devices/${encodeURIComponent(id)}/lease`, { holder: state.holder });
      state.leases.set(id, res.lease.id);
      state.warnedExpired.delete(id);
      toast(`已占用 ${dev.label} · 租约至 ${fmtTime(res.lease.expiresAt)}`, 'ok');
    }
  } catch (err) {
    toast(err.message, 'error');
  }
  await refreshDevices();
  refreshAudit();
  refreshNetwork(true);
}

async function refreshNetwork(force = false) {
  const id = state.selectedId;
  if (!id) return;
  if (state.net.deviceId !== id) resetNetForDevice(id);
  const net = state.net;
  if (net.loading) return;
  net.loading = true;
  try {
    const useAfter = net.epoch != null && !force;
    const qs = useAfter ? `?after=${encodeURIComponent(net.cursor)}&limit=300` : '?limit=300';
    const data = await api('GET', `/api/devices/${encodeURIComponent(id)}/network${qs}`);
    if (state.selectedId !== id) return;
    const epochChanged = net.epoch !== data.epoch;
    if (!useAfter || epochChanged) {
      net.entries = data.entries || [];
    } else {
      const known = new Set(net.entries.map((e) => e.id));
      const fresh = (data.entries || []).filter((e) => !known.has(e.id));
      net.entries = net.entries.concat(fresh).slice(-300);
    }
    net.cursor = data.cursor;
    net.epoch = data.epoch;
    net.capture = data.capture;
    if (net.expandedId != null && !net.entries.some((e) => e.id === net.expandedId)) net.expandedId = null;
    renderNetwork(state);
  } catch {
    /* 保持上次列表，等待下一轮 */
  } finally {
    net.loading = false;
  }
}

async function netToggle() {
  const dev = selectedDev();
  if (!dev || !state.net.deviceId) return;
  const leaseId = state.leases.get(dev.id);
  if (!leaseId || !canControlDevice(state, dev)) {
    toast('请先占用并保持设备在线，再开启抓包', 'error');
    return;
  }
  const active = Boolean(state.net.capture && state.net.capture.active);
  const btn = $('net-toggle');
  btn.disabled = true;
  try {
    if (active) {
      await api('POST', `/api/devices/${encodeURIComponent(dev.id)}/network/stop`, { leaseId });
      toast(`已停止抓包 · ${dev.label}`);
    } else {
      const mode = $('net-mode').value === 'tunnel' ? 'tunnel' : 'mitm';
      const res = await api('POST', `/api/devices/${encodeURIComponent(dev.id)}/network/start`, { leaseId, mode });
      const modeText = res.mode === 'mitm' ? 'HTTPS 解密' : '仅记录域名';
      toast(`已开始抓包 · ${modeText}${res.note ? ` · ${res.note}` : ''}`, 'ok', 3400);
    }
    await refreshNetwork(true);
    refreshLogs();
    refreshAudit();
  } catch (err) {
    toast(err.message, 'error');
    await refreshNetwork(true);
  }
}

async function netClear() {
  const dev = selectedDev();
  if (!dev) return;
  const leaseId = state.leases.get(dev.id);
  if (!leaseId || !canControlDevice(state, dev)) {
    toast('需占用设备才能清空网络请求记录', 'error');
    return;
  }
  try {
    await api('POST', `/api/devices/${encodeURIComponent(dev.id)}/network/clear`, { leaseId });
    state.net.entries = [];
    state.net.cursor = 0;
    state.net.epoch = null;
    state.net.expandedId = null;
    await refreshNetwork(true);
    toast('已清空网络请求记录');
  } catch (err) {
    toast(err.message, 'error');
  }
}

function netExport() {
  const dev = selectedDev();
  if (!dev) return;
  const a = document.createElement('a');
  a.href = `/api/devices/${encodeURIComponent(dev.id)}/network/export?format=har`;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
  toast('正在导出 HAR 文件…', 'ok', 1800);
}

async function sendAction(deviceId, action, label) {
  const dev = deviceOf(deviceId);
  if (!dev) return;
  if (!canControlDevice(state, dev)) {
    if (!dev.online) {
      toast(dev.state === 'unauthorized' ? '请先在手机上授权 USB 调试' : '设备不在线', 'error');
    } else if (!dev.lease) {
      toast(`请先占用 ${dev.label}（点击设备下方「申请占用」）`, 'error');
      if (wall) wall.pulseLease(deviceId);
    } else {
      toast(`设备已被 ${dev.lease.holder} 占用`, 'error');
    }
    return;
  }
  try {
    const result = await api('POST', `/api/devices/${encodeURIComponent(deviceId)}/action`, {
      ...action,
      leaseId: state.leases.get(deviceId),
    });
    if (label) toast(`${dev.label} · ${label} · ${result.durationMs}ms`, 'ok', 1300);
    refreshAudit();
  } catch (err) {
    toast(err.message, 'error');
    refreshDevices();
    refreshAudit();
  }
}

function handleGesture(id, gesture) {
  sendAction(id, gesture, gesture.type === 'swipe' ? '滑动' : null);
}

// ---------- data polling ----------
async function refreshDevices() {
  try {
    const data = await api('GET', '/api/devices');
    state.devices = data.devices;
    const alive = new Set();
    for (const dev of state.devices) {
      alive.add(dev.id);
      const mine = dev.lease && dev.lease.holder === state.holder;
      if (mine) {
        state.leases.set(dev.id, dev.lease.id);
        state.warnedExpired.delete(dev.id);
      } else {
        if (state.leases.has(dev.id) && !state.warnedExpired.has(dev.id)) {
          state.warnedExpired.add(dev.id);
          toast(`${dev.label} 占用已过期，设备已自动释放`, 'error');
        }
        state.leases.delete(dev.id);
      }
    }
    for (const id of [...state.leases.keys()]) if (!alive.has(id)) state.leases.delete(id);
    if (!state.selectedId || !deviceOf(state.selectedId)) {
      state.selectedId = state.devices.length ? state.devices[0].id : null;
    }
    if (state.net.deviceId !== state.selectedId) resetNetForDevice();
    renderUi();
    wall.sync();
  } catch {
    /* keep last known state */
  }
}

async function refreshAudit() {
  try {
    const data = await api('GET', '/api/audit?limit=50');
    state.audit = data.entries;
    renderAudit(state);
  } catch {
    /* ignore */
  }
}

async function refreshLogs() {
  try {
    const data = await api('GET', '/api/logs?limit=200');
    const entries = data.entries || [];
    if (!entries.length) return;
    const newest = entries[entries.length - 1].id;
    if (state.logCursor && newest < state.logCursor) state.logs = [];
    const fresh = entries.filter((e) => e.id > state.logCursor);
    if (!fresh.length) return;
    state.logs = state.logs.concat(fresh).slice(-250);
    state.logCursor = newest;
    renderLogs(state);
  } catch {
    /* ignore */
  }
}

async function refreshHealth() {
  try {
    const h = await api('GET', '/api/health');
    state.health = h;
    renderHealth(h);
    if (wall) wall.sync();
  } catch {
    $('adb-status').innerHTML = '<span class="dot dot-warn"></span><span>服务连接中断</span>';
  }
}

function applyDensity(density) {
  state.density = ['sm', 'md', 'lg'].includes(density) ? density : 'md';
  localStorage.setItem('dock-density', state.density);
  const stage = document.querySelector('.wall-stage');
  if (stage) stage.dataset.density = state.density;
  document.querySelectorAll('#density-group .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.density === state.density);
  });
}

// ---------- events ----------
function bindEvents() {
  $('lease-btn').addEventListener('click', () => {
    if (state.selectedId) toggleLease(state.selectedId);
  });

  // 顶部筛选 & 画面密度
  $('filter-group').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-filter]');
    if (!btn) return;
    state.filter = btn.dataset.filter;
    document.querySelectorAll('#filter-group .seg-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    if (wall) wall.sync();
  });

  $('density-group').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-density]');
    if (btn) applyDensity(btn.dataset.density);
  });

  // 无线连接弹层
  const popover = $('connect-popover');
  const toggleBtn = $('connect-toggle');
  toggleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    popover.hidden = !popover.hidden;
    if (!popover.hidden) $('connect-input').focus();
  });
  popover.addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', () => {
    if (!popover.hidden) popover.hidden = true;
  });

  // 右侧顶层 tab 切换：设备控制 / 手机网络（抓包面板独立，不影响底部运行日志）
  document.querySelector('.insp-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-insp]');
    if (!btn) return;
    const target = btn.dataset.insp;
    document.querySelectorAll('.insp-tab').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.insp-pane').forEach((p) => p.classList.toggle('active', p.dataset.inspPane === target));
    if (target === 'network') refreshNetwork(state.net.deviceId !== state.selectedId);
  });

  // 右侧底部标签页切换（设备信息 / 操作审计 / 运行日志）
  document.querySelector('.tab-bar').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tab]');
    if (!btn) return;
    const target = btn.dataset.tab;
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab-pane').forEach((p) => p.classList.toggle('active', p.dataset.pane === target));
    // 切到运行日志时定位到最新一条（隐藏期间不产生滚动，这里补一次；之后上翻查看旧日志不受新日志影响）
    if (target === 'logs') {
      const list = $('log-list');
      if (list) list.scrollTop = list.scrollHeight;
    }
  });

  // 手机网络请求面板
  $('net-toggle').addEventListener('click', netToggle);
  $('net-clear').addEventListener('click', netClear);
  $('net-export').addEventListener('click', netExport);
  $('net-mode').addEventListener('change', () => renderNetwork(state));
  $('net-filter').addEventListener('input', (e) => {
    state.net.filter = e.target.value.trim();
    renderNetwork(state);
  });
  $('net-status-filter').addEventListener('change', (e) => {
    state.net.statusFilter = e.target.value;
    renderNetwork(state);
  });
  $('net-list').addEventListener('click', (e) => {
    const item = e.target.closest('[data-net-id]');
    if (!item) return;
    const id = Number(item.dataset.netId);
    state.net.expandedId = state.net.expandedId === id ? null : id;
    renderNetwork(state);
  });

  document.querySelectorAll('.keybtn[data-key]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!state.selectedId) return;
      sendAction(state.selectedId, { type: 'key', key: btn.dataset.key }, `按键 ${btn.textContent.trim()}`);
    });
  });

  const sendText = () => {
    const input = $('text-input');
    const text = input.value;
    if (!text.trim() || !state.selectedId) return;
    sendAction(state.selectedId, { type: 'text', text }, '已发送文字');
    input.value = '';
  };
  $('text-send').addEventListener('click', sendText);
  $('text-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendText();
  });

  $('reset-home').addEventListener('click', () => {
    if (state.selectedId) sendAction(state.selectedId, { type: 'reset', mode: 'home' }, '回到桌面');
  });
  $('reset-reboot').addEventListener('click', () => {
    const dev = selectedDev();
    if (!dev) return;
    const isDemo = dev.provider === 'demo';
    const ok = isDemo || window.confirm(`确认重启设备 ${dev.label}？设备会短暂离线并自动重新上线。`);
    if (ok) sendAction(dev.id, { type: 'reset', mode: 'reboot' }, '重启设备');
  });
  $('reset-pkg').addEventListener('click', () => {
    const dev = selectedDev();
    if (!dev) return;
    const input = $('pkg-input');
    const pkg = input.value.trim();
    if (!pkg) {
      toast('请输入包名，例如 com.example.app', 'error');
      input.focus();
      return;
    }
    if (!/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/.test(pkg)) {
      toast('包名格式不正确', 'error');
      return;
    }
    sendAction(dev.id, { type: 'reset', mode: 'package', package: pkg }, '清除应用数据');
  });

  $('connect-btn').addEventListener('click', async () => {
    const input = $('connect-input');
    const address = input.value.trim();
    if (!address) return;
    const btn = $('connect-btn');
    btn.disabled = true;
    try {
      const res = await api('POST', '/api/devices/connect', { address });
      toast(res.output || '连接指令已发送', 'ok');
      input.value = '';
      popover.hidden = true;
      await refreshDevices();
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

async function init() {
  applyDensity(state.density);
  wall = new DeviceWall({
    wallEl: $('device-wall'),
    emptyEl: $('wall-empty'),
    state,
    actions: { onSelect: selectDevice, onLease: toggleLease, onGesture: handleGesture },
    toast,
  });
  bindEvents();
  renderUi();
  await refreshHealth();
  await refreshDevices();
  await refreshAudit();
  await refreshLogs();
  await refreshNetwork(true);
  setInterval(refreshDevices, 2000);
  setInterval(refreshAudit, 2500);
  setInterval(refreshLogs, 1500);
  setInterval(refreshNetwork, 1200);
  setInterval(refreshHealth, 5000);
}

init();
