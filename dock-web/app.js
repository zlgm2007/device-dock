import { renderAll, renderAdbIdentity, renderAudit, renderLogs, canControlDevice, fmtTime, esc } from './render.js';
import { renderNetwork, entryToText } from './network.js';
import { createNetClient } from './net-client.js';
import { DeviceWall } from './wall.js';
import { SoloView } from './solo.js';
import { isWebCodecsSupported } from './scrcpy-player.js';

const $ = (id) => document.getElementById(id);

const state = {
  devices: [],
  selectedId: null,
  soloId: null,
  uiTab: 'control',
  filter: 'all',
  density: localStorage.getItem('dock-density') || 'md',
  leases: new Map(), // deviceId -> leaseId：每台设备独立租约，可同时占用多台
  warnedExpired: new Set(),
  health: null,
  healthError: false,
  // 启动门控：服务启动后先选 adb 授权身份，再扫描发现设备
  scan: { started: true, gate: false, scannedAt: null },
  // 顶栏 adb 授权身份选择器
  adb: {
    profiles: [],
    activeId: null,
    selected: null,
    switching: false,
    rescanning: false,
  },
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
let solo = null;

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

function isMineDev(dev) {
  return Boolean(dev && dev.lease && dev.lease.holder === state.holder && state.leases.get(dev.id) === dev.lease.id);
}

/** 切换右侧顶层 tab：设备控制 / 单机控制 / 手机网络 */
function setInspTab(tab) {
  if (!['control', 'solo', 'network'].includes(tab)) tab = 'control';
  if (tab === 'solo' && solo && solo.mineDevices().length === 0) tab = 'control';
  state.uiTab = tab;
  document.querySelectorAll('.insp-tab').forEach((b) => b.classList.toggle('active', b.dataset.insp === tab));
  document.querySelectorAll('.insp-pane').forEach((p) => p.classList.toggle('active', p.dataset.inspPane === tab));
  if (tab === 'network') netClient.refreshNetwork(state.net.deviceId !== state.selectedId);
  if (solo) solo.update();
}

/** 同步「单机控制」tab：仅当本浏览器占用着至少一台设备时显示；切走时 solo 流自动销毁释放 */
function syncSolo() {
  if (!solo) return;
  const mine = solo.mineDevices();
  const has = mine.length > 0;
  const tabs = document.querySelector('.insp-tabs');
  if (tabs) tabs.classList.toggle('has-solo', has);
  if (!has && state.uiTab === 'solo') {
    setInspTab('control');
    return;
  }
  if (has && !mine.some((d) => d.id === state.soloId)) {
    const prefer = mine.find((d) => d.id === state.selectedId) || mine[0];
    state.soloId = prefer.id;
  }
  solo.update();
}

function renderUi() {
  renderAll(state);
  renderNetwork(state);
  syncSolo();
  renderStartupGate();
}

function scanPending() {
  const s = state.scan || {};
  return Boolean(s.gate && !s.started && !state.healthError);
}

let gateSig = '';
/** 渲染启动门控：选择 adb 授权身份 → 扫描系统设备。仅在状态变化时重建 DOM，避免打断用户选择。 */
function renderStartupGate() {
  const gate = $('startup-gate');
  if (!gate) return;
  const show = scanPending();
  gate.hidden = !show;
  if (!show) {
    gateSig = '';
    return;
  }
  const a = state.adb || {};
  const hAdb = state.health && state.health.adb;
  const profiles = a.profiles && a.profiles.length ? a.profiles : hAdb && hAdb.profile ? [hAdb.profile] : [];
  const activeId = a.activeId || (hAdb && hAdb.profile && hAdb.profile.id) || 'system';
  const selected = a.selected || activeId;
  const busy = Boolean(a.switching || a.rescanning);
  const adbAvail = Boolean(hAdb && hAdb.available);
  const demo = Boolean(state.health && state.health.demo);
  const sig = JSON.stringify([
    show,
    busy,
    selected,
    activeId,
    adbAvail,
    demo,
    profiles.map((p) => [p.id, p.kind, p.label, p.available, p.homeShort, p.keyFingerprint]),
  ]);
  if (sig === gateSig) return;
  gateSig = sig;
  const kindLabels = { system: '系统', vendor: '厂家公钥', custom: '自定义' };

  const list = $('gate-profiles');
  if (list) {
    if (!profiles.length) {
      list.innerHTML = '<div class="hint">正在读取 adb 授权身份…</div>';
    } else {
      list.innerHTML = profiles
        .map((p) => {
          const meta = [];
          if (p.homeShort || p.home) meta.push(p.homeShort || p.home);
          if (p.keyFingerprint) meta.push(`指纹 ${p.keyFingerprint}`);
          if (p.keyComment) meta.push(p.keyComment);
          if (!p.available && p.reason) meta.push(p.reason);
          const disabled = !p.available || busy;
          const isSel = selected === p.id;
          return `<label class="gate-profile${isSel ? ' selected' : ''}${disabled ? ' disabled' : ''}">
            <input type="radio" name="gate-profile" value="${esc(p.id)}" ${isSel ? 'checked' : ''} ${disabled ? 'disabled' : ''} />
            <span class="gate-profile-main">
              <span class="gate-profile-name">${esc(p.label)}${kindLabels[p.kind] ? `<span class="gate-profile-kind">${esc(kindLabels[p.kind])}</span>` : ''}${p.id === activeId ? '<span class="gate-profile-tag">当前</span>' : ''}</span>
              <span class="gate-profile-desc">${esc(p.description || '')}</span>
              <span class="gate-profile-meta">${esc(meta.join(' · '))}</span>
            </span>
          </label>`;
        })
        .join('');
    }
  }

  const willSwitch = selected !== activeId;
  const scanBtn = $('gate-scan-btn');
  if (scanBtn) {
    scanBtn.disabled = busy || (!adbAvail && !demo && !willSwitch);
    scanBtn.textContent = a.switching
      ? '切换身份中…'
      : a.rescanning
        ? '正在扫描…'
        : willSwitch
          ? '应用身份并扫描设备'
          : '扫描系统设备';
  }
  const refreshBtn = $('gate-refresh-btn');
  if (refreshBtn) refreshBtn.disabled = busy;

  const status = $('gate-status');
  if (status) {
    status.className = 'gate-status';
    if (a.switching) {
      status.classList.add('warn');
      status.textContent = '正在切换 adb 授权身份并重启 adb server，请稍候…';
    } else if (a.rescanning) {
      status.classList.add('warn');
      status.textContent = '正在扫描 USB / 无线设备，发现后会自动建立 scrcpy 画面通道…';
    } else if (!adbAvail && !demo) {
      status.classList.add('warn');
      status.textContent = (hAdb && hAdb.error) || 'adb 不可用，可设置 DOCK_ADB 后点击刷新重试。';
    } else if (willSwitch) {
      status.textContent = '将切换到所选身份，重启 adb server 后自动扫描设备。';
    } else {
      status.textContent = '将使用当前身份启动 adb server 并扫描设备；通信首选 scrcpy 低延迟通道。';
    }
  }
}

async function scanFromGate() {
  if (state.adb.switching || state.adb.rescanning) return;
  const selected = state.adb.selected || state.adb.activeId || 'system';
  if (selected !== state.adb.activeId) return applyAdbProfile();
  return rescanAdbDevices();
}

async function refreshGateInfo() {
  if (state.adb.switching || state.adb.rescanning) return;
  await Promise.all([refreshHealth(), refreshAdbProfiles()]);
  if (scanPending()) toast('已刷新 adb 授权信息', 'ok', 1500);
}

// ---------- selection & lease ----------
// 切换聚焦设备只更新高亮与右侧面板，不触碰任何画面流 → 在线设备流保持不断。
function selectDevice(id) {
  if (!id || !deviceOf(id) || state.selectedId === id) return;
  state.selectedId = id;
  // 单机控制 tab 打开时，点击平铺墙上的另一台已占用设备 → 单机窗口跟随切换
  if (state.uiTab === 'solo' && isMineDev(deviceOf(id))) state.soloId = id;
  if (state.net.deviceId !== id) netClient.resetNetForDevice(id);
  renderUi();
  wall.sync();
  netClient.refreshNetwork(true);
}

async function toggleLease(id) {
  const dev = deviceOf(id);
  if (!dev) return;
  let acquired = false;
  try {
    if (state.leases.has(id)) {
      await api('POST', `/api/devices/${encodeURIComponent(id)}/release`, { leaseId: state.leases.get(id) });
      state.leases.delete(id);
      toast(`已释放 ${dev.label}`);
    } else {
      const res = await api('POST', `/api/devices/${encodeURIComponent(id)}/lease`, { holder: state.holder });
      state.leases.set(id, res.lease.id);
      state.warnedExpired.delete(id);
      acquired = true;
      toast(`已占用 ${dev.label} · 租约至 ${fmtTime(res.lease.expiresAt)}`, 'ok');
    }
  } catch (err) {
    toast(err.message, 'error');
  }
  await refreshDevices();
  if (acquired) {
    // 申请占用成功：自动打开「单机控制」tab 并展示该设备的单台大画面窗口
    state.soloId = id;
    setInspTab('solo');
  } else {
    syncSolo();
  }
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
    if (!state.warnedNoWebCodecs && state.devices.some((d) => d.online && d.scrcpySupported) && !isWebCodecsSupported()) {
      state.warnedNoWebCodecs = true;
      toast('当前浏览器不支持 WebCodecs（VideoDecoder），无法启用 scrcpy WebSocket 通道，已回退 MJPEG；请使用新版 Chrome / Edge', 'error', 7000);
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
  const wasUnhealthy = state.healthError;
  const wasBusy = Boolean(state.adb.switching || state.adb.rescanning);
  const wasScanPending = Boolean(state.scan && state.scan.gate && !state.scan.started);
  try {
    const h = await api('GET', '/api/health');
    state.health = h;
    state.healthError = false;
    if (h.adb && h.adb.profile) {
      if (!state.adb.activeId) state.adb.activeId = h.adb.profile.id;
      if (!state.adb.selected) state.adb.selected = h.adb.profile.id;
      if (!state.adb.profiles.length) state.adb.profiles = [h.adb.profile];
    }
    if (h.scan) {
      state.scan = {
        started: Boolean(h.scan.started),
        gate: Boolean(h.scan.gate),
        scannedAt: h.scan.scannedAt || null,
      };
    }
    if (h.adb && h.adb.switching) state.adb.switching = true;
    else if (h.adb && !h.adb.switching) state.adb.switching = false;
    renderAdbIdentity(state);
    renderStartupGate();
    if (wall) wall.sync();
    // 服务从异常恢复、扫描完成、或 adb 身份切换结束后，立即把降级中的 MJPEG/截图轮询切回 scrcpy 低延迟通道
    const scanReady = wasScanPending && state.scan && state.scan.started;
    if (wasUnhealthy || (wasBusy && !state.adb.switching) || scanReady) {
      wall?.expediteRecovery();
      solo?.expediteRecovery();
    }
  } catch {
    state.healthError = true;
    renderAdbIdentity(state);
  }
}

async function refreshAdbProfiles() {
  try {
    const data = await api('GET', '/api/adb/profiles');
    state.adb.profiles = data.profiles || [];
    state.adb.activeId = data.activeId || state.adb.activeId;
    if (data.switching) state.adb.switching = true;
    if (!state.adb.selected || !state.adb.profiles.some((p) => p.id === state.adb.selected)) {
      state.adb.selected = state.adb.activeId;
    }
    gateSig = '';
    renderAdbIdentity(state);
    renderStartupGate();
  } catch {
    /* 保持已有列表，等待下次刷新 */
  }
}

async function rescanAdbDevices() {
  if (state.adb.switching || state.adb.rescanning) return;
  state.adb.rescanning = true;
  renderAdbIdentity(state);
  try {
    const res = await api('POST', '/api/adb/refresh');
    const devices = res.devices || [];
    const online = devices.filter((d) => d.online).length;
    const unauth = devices.filter((d) => d.state === 'unauthorized').length;
    toast(`已重新扫描 · ${online} 台在线${unauth ? ` · ${unauth} 台待授权` : ''}`, 'ok');
    await Promise.all([refreshDevices(), refreshHealth()]);
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    state.adb.rescanning = false;
    renderAdbIdentity(state);
  }
}

async function applyAdbProfile() {
  if (state.adb.switching || state.adb.rescanning) return;
  const selected = state.adb.selected || state.adb.activeId || 'system';
  if (selected === state.adb.activeId) {
    return rescanAdbDevices();
  }
  const profile = state.adb.profiles.find((p) => p.id === selected) || null;
  state.adb.switching = true;
  renderAdbIdentity(state);
  try {
    const res = await api('POST', '/api/adb/profiles/select', {
      id: selected,
      ...(profile && profile.customHome ? { customHome: profile.customHome } : {}),
    });
    const active = res.active || {};
    const devices = res.devices || [];
    const online = devices.filter((d) => d.online).length;
    const unauth = devices.filter((d) => d.state === 'unauthorized').length;
    state.adb.activeId = active.id || selected;
    state.adb.selected = state.adb.activeId;
    state.devices = devices;
    toast(
      `已切换到 ${active.label || selected} · ${online} 台在线${unauth ? ` · ${unauth} 台待授权` : ''}`,
      'ok',
    );
    $('adb-popover').hidden = true;
    await Promise.all([refreshHealth(), refreshAdbProfiles(), refreshDevices(), refreshAudit(), refreshLogs()]);
  } catch (err) {
    toast(err.message, 'error');
    await Promise.all([refreshHealth(), refreshAdbProfiles(), refreshDevices()]);
  } finally {
    state.adb.switching = false;
    renderAdbIdentity(state);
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
  const adbPopover = $('adb-popover');
  toggleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    adbPopover.hidden = true;
    popover.hidden = !popover.hidden;
    if (!popover.hidden) $('connect-input').focus();
  });
  popover.addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', () => {
    if (!popover.hidden) popover.hidden = true;
  });

  // 顶栏 adb 授权身份选择器
  $('adb-status').addEventListener('click', (e) => {
    e.stopPropagation();
    popover.hidden = true;
    const willOpen = adbPopover.hidden;
    adbPopover.hidden = !willOpen;
    if (willOpen) {
      state.adb.selected = state.adb.activeId;
      renderAdbIdentity(state);
      refreshAdbProfiles();
    }
  });
  adbPopover.addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', () => {
    if (!adbPopover.hidden) adbPopover.hidden = true;
  });
  $('adb-options').addEventListener('change', (e) => {
    if (e.target && e.target.name === 'adb-profile') {
      state.adb.selected = e.target.value;
      renderAdbIdentity(state);
    }
  });
  $('adb-apply-btn').addEventListener('click', () => applyAdbProfile());
  $('adb-rescan-btn').addEventListener('click', () => rescanAdbDevices());

  // 启动门控：选择 adb 身份 → 扫描系统设备
  const gateProfiles = $('gate-profiles');
  if (gateProfiles) {
    gateProfiles.addEventListener('change', (e) => {
      if (e.target && e.target.name === 'gate-profile') {
        state.adb.selected = e.target.value;
        gateSig = '';
        renderAdbIdentity(state);
        renderStartupGate();
      }
    });
  }
  const gateScanBtn = $('gate-scan-btn');
  if (gateScanBtn) gateScanBtn.addEventListener('click', () => scanFromGate());
  const gateRefreshBtn = $('gate-refresh-btn');
  if (gateRefreshBtn) gateRefreshBtn.addEventListener('click', () => refreshGateInfo());

  // 右侧顶层 tab 切换：设备控制 / 单机控制 / 手机网络
  document.querySelector('.insp-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-insp]');
    if (!btn || btn.hidden) return;
    setInspTab(btn.dataset.insp);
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
    // 左侧机池统一低频截图预览：不为每台设备常驻 scrcpy/WebSocket，只把实时通道留给右侧被占用的单机
    preview: true,
  });
  solo = new SoloView({
    state,
    toast,
    onGesture: handleGesture,
    onLease: toggleLease,
    onSelect: selectDevice,
    onAction: sendAction,
  });
  bindEvents();
  renderUi();
  await refreshHealth();
  await refreshAdbProfiles();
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
