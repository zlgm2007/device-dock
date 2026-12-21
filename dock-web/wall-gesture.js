// DeviceWall 手势识别：点击 / 滑动 → 换算到设备分辨率坐标。
// 按 pointerId 分别跟踪每根手指：两台手机可同时操作，互不覆盖；
// 同一台设备同时只跟踪一个触点，避免双指误触重复下发。

export function bindWallGestures(wall, wallEl) {
  wallEl.addEventListener('pointerdown', (e) => {
    const box = e.target.closest('.screen-box');
    if (!box) return;
    if (e.button !== undefined && e.button !== 0) return;
    const panel = box.closest('.device-panel');
    if (!panel) return;
    const id = panel.dataset.id;
    for (const active of wall.drags.values()) {
      if (active.id === id) return;
    }
    try {
      box.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    const rect = box.getBoundingClientRect();
    const dev = wall.deviceOf(id);
    const w = (dev && dev.props && dev.props.width) || 1080;
    const h = (dev && dev.props && dev.props.height) || 2340;
    const sx = Math.round(Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)) * w);
    const sy = Math.round(Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)) * h);
    const realtimeTouch = wall.sendTouch ? wall.sendTouch(id, 0, e.pointerId, sx, sy) : false;
    wall.drags.set(e.pointerId, {
      id,
      box,
      rect,
      x: e.clientX,
      y: e.clientY,
      t: performance.now(),
      line: null,
      realtimeTouch,
      lastMoveAt: 0,
    });
    wall.actions.onSelect(id);
  });

  wallEl.addEventListener('pointermove', (e) => {
    const d = wall.drags.get(e.pointerId);
    if (!d) return;
    if (d.realtimeTouch && wall.sendTouch) {
      const now = performance.now();
      if (now - d.lastMoveAt >= 16) {
        d.lastMoveAt = now;
        const dev = wall.deviceOf(d.id);
        const w = (dev && dev.props && dev.props.width) || 1080;
        const h = (dev && dev.props && dev.props.height) || 2340;
        const mx = Math.round(Math.min(1, Math.max(0, (e.clientX - d.rect.left) / d.rect.width)) * w);
        const my = Math.round(Math.min(1, Math.max(0, (e.clientY - d.rect.top) / d.rect.height)) * h);
        wall.sendTouch(d.id, 2, e.pointerId, mx, my);
      }
    }
    const dist = Math.hypot(e.clientX - d.x, e.clientY - d.y);
    if (dist < 10) return;
    const layer = d.box.querySelector('.ripple-layer');
    if (!layer) return;
    if (!d.line) {
      d.line = document.createElement('div');
      d.line.className = 'drag-line';
      layer.appendChild(d.line);
    }
    const x1 = d.x - d.rect.left;
    const y1 = d.y - d.rect.top;
    const x2 = e.clientX - d.rect.left;
    const y2 = e.clientY - d.rect.top;
    const len = Math.hypot(x2 - x1, y2 - y1);
    const deg = (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
    d.line.style.left = `${x1}px`;
    d.line.style.top = `${y1}px`;
    d.line.style.width = `${len}px`;
    d.line.style.transform = `rotate(${deg}deg)`;
  });

  wallEl.addEventListener('pointerup', (e) => {
    const d = wall.drags.get(e.pointerId);
    if (!d) return;
    wall.drags.delete(e.pointerId);
    if (d.line) d.line.remove();
    const box = d.box;
    const rect = box.getBoundingClientRect();
    const dev = wall.deviceOf(d.id);
    if (!dev) return;
    const w = (dev.props && dev.props.width) || 1080;
    const h = (dev.props && dev.props.height) || 2340;
    const toDev = (cx, cy) => ({
      x: Math.round(Math.min(1, Math.max(0, (cx - rect.left) / rect.width)) * w),
      y: Math.round(Math.min(1, Math.max(0, (cy - rect.top) / rect.height)) * h),
    });
    const dist = Math.hypot(e.clientX - d.x, e.clientY - d.y);
    const dt = performance.now() - d.t;
    const p1 = toDev(d.x, d.y);
    const p2 = toDev(e.clientX, e.clientY);
    wall.ripple(box, e.clientX - rect.left, e.clientY - rect.top);
    // 机池为低频预览：点击只聚焦/选中设备，不下发慢速 adb 点击/滑动；实时操作请到右侧「单机控制」
    if (wall.preview) return;
    if (d.realtimeTouch && wall.sendTouch) {
      wall.sendTouch(d.id, 1, e.pointerId, p2.x, p2.y);
      return;
    }
    if (dist < 8 && dt < 700) {
      wall.actions.onGesture(d.id, { type: 'tap', x: p1.x, y: p1.y });
    } else {
      wall.actions.onGesture(d.id, {
        type: 'swipe',
        x1: p1.x,
        y1: p1.y,
        x2: p2.x,
        y2: p2.y,
        duration: Math.round(Math.min(2000, Math.max(100, dt))),
      });
    }
  });

  wallEl.addEventListener('pointercancel', (e) => {
    const d = wall.drags.get(e.pointerId);
    if (!d) return;
    if (d.realtimeTouch && wall.sendTouch) {
      const dev = wall.deviceOf(d.id);
      const w = (dev && dev.props && dev.props.width) || 1080;
      const h = (dev && dev.props && dev.props.height) || 2340;
      const cx = Math.round(Math.min(1, Math.max(0, (e.clientX - d.rect.left) / d.rect.width)) * w);
      const cy = Math.round(Math.min(1, Math.max(0, (e.clientY - d.rect.top) / d.rect.height)) * h);
      wall.sendTouch(d.id, 1, e.pointerId, cx, cy);
    }
    if (d.line) d.line.remove();
    wall.drags.delete(e.pointerId);
  });
}
