import { renderAll, renderHealth, renderAudit, renderLogs, canControlDevice, fmtTime } from './render.js';
import { renderNetwork, entryToText } from './network.js';
import { createNetClient } from './net-client.js';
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
  certs: [],
  mitm: null,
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

// 手机网络面板逻辑（抓包下拉/轮询/开关/清空/导出）
const netClient = createNetClient({
  state,
  api,
  toast,
  refreshLogs: () => refreshLogs(),
  refreshAudit: () => refreshAudit(),
});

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

/** 复制文本到剪贴板：优先 Clipboard API，非安全上下文退回 execCommand */
async function copyText(text) {
  if (!text) return false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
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
  if (state.net.deviceId !== id) netClient.resetNetForDevice(id);
  renderUi();
  wall.sync();
  netClient.refreshNetwork(true);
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
  netClient.refreshNetwork(true);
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
    if (state.net.deviceId !== state.selectedId) netClient.resetNetForDevice();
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
    if (target === 'network') netClient.refreshNetwork(state.net.deviceId !== state.selectedId);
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
  $('net-toggle').addEventListener('click', netClient.netToggle);
  $('net-clear').addEventListener('click', netClient.netClear);
  $('net-export').addEventListener('click', netClient.netExport);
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
    const copyBtn = e.target.closest('.net-copy');
    if (copyBtn) {
      const item = copyBtn.closest('[data-net-id]');
      const id = Number(item && item.dataset.netId);
      const entry = state.net.entries.find((x) => x.id === id);
      if (!entry) return;
      copyText(entryToText(entry)).then((ok) => {
        toast(ok ? `已复制 ${entry.method || ''} ${entry.host || ''}`.trim() : '复制失败，请手动选择文本', ok ? 'ok' : 'error');
      });
      return;
    }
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
  await netClient.refreshCerts();
  await refreshDevices();
  await refreshAudit();
  await refreshLogs();
  await netClient.refreshNetwork(true);
  setInterval(refreshDevices, 2000);
  setInterval(refreshAudit, 2500);
  setInterval(refreshLogs, 1500);
  setInterval(netClient.refreshNetwork, 1200);
  setInterval(refreshHealth, 5000);
}

init();
