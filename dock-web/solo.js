// SingleDeviceView: 右侧「单机控制」tab —— 占用（lease）成功后出现的单台设备大画面窗口。
// 复用 DeviceWall（画面流 / scrcpy 共享会话 / 降级重连 / 手势）只渲染当前选中的已占用设备，
// 离开该 tab 时销毁 slot 释放流连接，回到该 tab 再重建。

import { DeviceWall } from './wall.js';
import { fmtTime, stateLabel, canControlDevice, esc } from './render.js';

const $ = (id) => document.getElementById(id);

export class SoloView {
  constructor({ state, toast, onGesture, onLease, onSelect, onAction }) {
    this.state = state;
    this.toast = toast;
    this.onGesture = onGesture;
    this.onLease = onLease;
    this.onSelect = onSelect;
    this.onAction = onAction;
    this.pane = $('solo-pane');
    this.tab = $('solo-tab');
    this.countEl = $('solo-count');
    this.wall = new DeviceWall({
      wallEl: $('solo-wall'),
      emptyEl: null,
      state,
      actions: {
        onSelect: (id) => this.onSelect(id),
        onLease: (id) => this.onLease(id),
        onGesture: (id, gesture) => this.onGesture(id, gesture),
      },
      toast,
      deviceIds: () => this.wantedIds(),
      ignoreFilter: true,
    });
    this.bindEvents();
  }

  mineDevices() {
    return this.state.devices.filter(
      (d) => d.lease && d.lease.holder === this.state.holder && this.state.leases.get(d.id) === d.lease.id,
    );
  }

  expediteRecovery() {
    this.wall.expediteRecovery();
  }

  activeDevice() {
    const mine = this.mineDevices();
    if (!mine.length) return null;
    if (!mine.some((d) => d.id === this.state.soloId)) {
      const prefer = mine.find((d) => d.id === this.state.selectedId) || mine[0];
      this.state.soloId = prefer.id;
    }
    return mine.find((d) => d.id === this.state.soloId) || mine[0];
  }

  wantedIds() {
    if (this.state.uiTab !== 'solo') return [];
    const dev = this.activeDevice();
    return dev ? [dev.id] : [];
  }

  bindEvents() {
    if (!this.pane) return;
    this.pane.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-solo-id]');
      if (chip) {
        const id = chip.dataset.soloId;
        this.state.soloId = id;
        this.onSelect(id);
        this.update();
        return;
      }
      const keyBtn = e.target.closest('[data-solo-key]');
      if (keyBtn) {
        const dev = this.activeDevice();
        if (!dev) return;
        this.onAction(dev.id, { type: 'key', key: keyBtn.dataset.soloKey }, `按键 ${keyBtn.textContent.trim()}`);
      }
    });

    const releaseBtn = $('solo-release-btn');
    if (releaseBtn) {
      releaseBtn.addEventListener('click', () => {
        const dev = this.activeDevice();
        if (dev) this.onLease(dev.id);
      });
    }

    const input = $('solo-text-input');
    const send = () => {
      const dev = this.activeDevice();
      const text = input ? input.value : '';
      if (!dev || !text.trim()) return;
      this.onAction(dev.id, { type: 'text', text }, '已发送文字');
      input.value = '';
    };
    const sendBtn = $('solo-text-send');
    if (sendBtn) sendBtn.addEventListener('click', send);
    if (input) {
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') send();
      });
    }
  }

  update() {
    const mine = this.mineDevices();
    const dev = this.activeDevice();
    if (this.tab) {
      this.tab.hidden = mine.length === 0;
      this.tab.title = mine.length ? `已占用 ${mine.length} 台设备` : '占用设备后显示';
    }
    if (this.countEl) {
      this.countEl.hidden = mine.length <= 1;
      this.countEl.textContent = String(mine.length);
    }

    const dot = $('solo-dot');
    const name = $('solo-name');
    const badge = $('solo-lease-badge');
    const meta = $('solo-meta');
    const releaseBtn = $('solo-release-btn');
    if (dot) {
      dot.className = `dot ${!dev ? 'dot-muted' : dev.online ? 'dot-online' : dev.state === 'unauthorized' ? 'dot-warn' : 'dot-offline'}`;
    }
    if (name) name.textContent = dev ? dev.label : '暂无占用中的设备';
    if (badge) {
      badge.hidden = !dev;
      if (dev) badge.textContent = `我占用 · 至 ${fmtTime(dev.lease && dev.lease.expiresAt)}`;
    }
    if (meta) {
      if (dev) {
        const res = dev.props && dev.props.width ? ` · ${dev.props.width}×${dev.props.height}` : '';
        meta.textContent = `${dev.serial} · ${stateLabel(dev)}${res}`;
      } else {
        meta.textContent = '在「设备控制」中点击「申请占用」后，这里会显示单台设备的实时画面与控制窗口';
      }
    }
    if (releaseBtn) releaseBtn.disabled = !dev;

    const chips = $('solo-chips');
    if (chips) {
      if (mine.length > 1) {
        chips.hidden = false;
        chips.innerHTML = mine
          .map(
            (d) =>
              `<button type="button" class="solo-chip${d.id === (dev && dev.id) ? ' active' : ''}" data-solo-id="${esc(d.id)}" title="${esc(d.serial)}">${esc(d.label)}</button>`,
          )
          .join('');
      } else {
        chips.hidden = true;
        chips.innerHTML = '';
      }
    }

    const ok = Boolean(dev && canControlDevice(this.state, dev));
    const input = $('solo-text-input');
    const sendBtn = $('solo-text-send');
    if (input) input.disabled = !ok;
    if (sendBtn) sendBtn.disabled = !ok;
    document.querySelectorAll('.solo-key').forEach((btn) => {
      btn.disabled = !ok;
    });
    const hint = $('solo-hint');
    if (hint) {
      if (!dev) hint.textContent = '尚未占用设备';
      else if (!dev.online) hint.textContent = dev.state === 'unauthorized' ? '设备未授权：请在手机上允许 USB 调试' : '设备离线，等待重新连接…';
      else if (!ok) hint.textContent = '占用已失效，请重新申请占用';
      else hint.textContent = '已占用 · 点击画面=点击，按住拖动=滑动；快捷按键与文字输入可直接操作';
    }

    const empty = $('solo-empty');
    if (empty) empty.hidden = Boolean(dev);

    this.wall.sync();
  }
}
