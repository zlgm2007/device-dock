// 手机网络面板的客户端逻辑：抓包下拉（按 App 专用 CA）、增量轮询、开始/停止、清空、导出。
// 由 app.js 注入 state / api / toast 等依赖，保持 app.js 精简。

import { renderNetwork } from './network.js';
import { canControlDevice } from './render.js';

const $ = (id) => document.getElementById(id);

export function createNetClient({ state, api, toast, refreshLogs, refreshAudit }) {
  function resetNetForDevice(id = state.selectedId) {
    state.net.deviceId = id;
    state.net.entries = [];
    state.net.cursor = 0;
    state.net.epoch = null;
    state.net.capture = null;
    state.net.expandedId = null;
  }

  /** 抓包下拉：按 App 专用 CA（来自 /api/certs）+ 通用代理模式 */
  async function refreshCerts() {
    try {
      const data = await api('GET', '/api/certs');
      state.certs = data.certs || [];
      state.mitm = data.mitm || null;
      const sel = $('net-mode');
      if (!sel) return;
      const current = sel.value;
      sel.textContent = '';
      for (const cert of state.certs) {
        if (cert.error) continue;
        const opt = document.createElement('option');
        opt.value = `app:${cert.appId}`;
        opt.textContent = cert.name || cert.appId;
        if (state.mitm && !state.mitm.available) opt.title = '未找到 mitmdump，需先安装 mitmproxy';
        sel.appendChild(opt);
      }
      const generic = document.createElement('option');
      generic.value = 'mitm';
      generic.textContent = '通用 CA（HTTPS 解密）';
      sel.appendChild(generic);
      const tunnel = document.createElement('option');
      tunnel.value = 'tunnel';
      tunnel.textContent = '仅记录域名';
      sel.appendChild(tunnel);
      if (current && [...sel.options].some((o) => o.value === current)) sel.value = current;
      else if (state.certs.some((c) => !c.error)) sel.value = `app:${state.certs.find((c) => !c.error).appId}`;
    } catch {
      /* 保持静态默认选项 */
    }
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
    const dev = state.devices.find((d) => d.id === state.selectedId) || null;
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
        const selected = $('net-mode').value || 'mitm';
        const body = selected.startsWith('app:')
          ? { leaseId, appId: selected.slice(4) }
          : { leaseId, mode: selected === 'tunnel' ? 'tunnel' : 'mitm' };
        const res = await api('POST', `/api/devices/${encodeURIComponent(dev.id)}/network/start`, body);
        if (res.mode === 'app') {
          const stateText = res.simulated ? '演示模拟' : res.root ? 'root 注入' : '未 root 降级';
          const warn = res.root === false ? ' · 无法解密 HTTPS，见提示条' : '';
          toast(`已开始抓包 · ${res.appName || '专用 CA'}（${stateText}）${warn}`, res.root === false ? '' : 'ok', 4200);
        } else {
          const modeText = res.mode === 'mitm' ? 'HTTPS 解密' : '仅记录域名';
          toast(`已开始抓包 · ${modeText}${res.note ? ` · ${res.note}` : ''}`, 'ok', 3400);
        }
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
    const dev = state.devices.find((d) => d.id === state.selectedId) || null;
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
    const dev = state.devices.find((d) => d.id === state.selectedId) || null;
    if (!dev) return;
    const a = document.createElement('a');
    a.href = `/api/devices/${encodeURIComponent(dev.id)}/network/export?format=har`;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast('正在导出 HAR 文件…', 'ok', 1800);
  }

  return { resetNetForDevice, refreshCerts, refreshNetwork, netToggle, netClear, netExport };
}
