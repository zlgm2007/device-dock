// Worker-backed scrcpy player: WebSocket + VideoDecoder + OffscreenCanvas all run in a dedicated worker.
// Main thread only forwards control JSON and receives lightweight lifecycle/stats events.
// Falls back to the original main-thread ScrcpyPlayer in wall.js when unsupported.

const FIRST_FRAME_TIMEOUT_MS = 15000;

export function isWorkerPlayerSupported() {
  if (typeof Worker !== 'function') return false;
  if (typeof OffscreenCanvas !== 'function') return false;
  if (typeof HTMLCanvasElement === 'undefined') return false;
  if (typeof HTMLCanvasElement.prototype.transferControlToOffscreen !== 'function') return false;
  return true;
}

export class WorkerScrcpyPlayer {
  constructor({ deviceId, canvas, onOpen, onFrame, onStats, onError, onClose }) {
    this.deviceId = deviceId;
    this.canvas = canvas;
    this.onOpen = onOpen;
    this.onFrame = onFrame;
    this.onStats = onStats;
    this.onError = onError;
    this.onClose = onClose;

    this.worker = null;
    this.connectedFlag = false;
    this.destroyed = false;
    this.closeNotified = false;
    this.failed = false;
    this.firstFrameEmitted = false;
    this.watchdog = null;
  }

  get connected() {
    return Boolean(!this.destroyed && this.connectedFlag);
  }

  start() {
    if (this.destroyed) return;
    let worker;
    let offscreen;
    try {
      worker = new Worker(new URL('./scrcpy-worker.js', import.meta.url), { type: 'module' });
      offscreen = this.canvas.transferControlToOffscreen();
    } catch (err) {
      try {
        worker?.terminate();
      } catch {
        /* ignore */
      }
      this.fail(err);
      return;
    }
    this.worker = worker;
    this.canvas.dataset.offscreen = '1';

    worker.onmessage = (ev) => this.handleMessage(ev.data);
    worker.onerror = (ev) => {
      if (this.destroyed) return;
      const message = ev.message || 'scrcpy worker 异常';
      this.onError?.(new Error(message));
      this.notifyClose({ code: 1006, reason: message });
    };

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${location.host}/api/devices/${encodeURIComponent(this.deviceId)}/ws`;

    // 主线程侧兜底超时：worker 未启动/无响应时不至于永远停在「连接中」
    this.watchdog = setTimeout(() => {
      this.watchdog = null;
      if (!this.destroyed && !this.firstFrameEmitted) this.fail(new Error('等待 scrcpy 首帧超时'));
    }, FIRST_FRAME_TIMEOUT_MS);

    worker.postMessage({ type: 'start', deviceId: this.deviceId, canvas: offscreen, wsUrl }, [offscreen]);
  }

  handleMessage(msg) {
    if (!msg || this.destroyed) return;
    switch (msg.type) {
      case 'open':
        this.connectedFlag = true;
        this.onOpen?.();
        break;
      case 'frame':
        this.firstFrameEmitted = true;
        this.clearWatchdog();
        this.connectedFlag = true;
        this.onFrame?.();
        break;
      case 'stats':
        this.onStats?.({ fps: msg.fps ?? 0, kb: msg.kb ?? 0 });
        break;
      case 'error':
        this.onError?.(new Error(msg.message || 'scrcpy 通道异常'));
        break;
      case 'close':
        this.connectedFlag = false;
        this.clearWatchdog();
        this.notifyClose({ code: msg.code ?? 1006, reason: msg.reason || '' });
        break;
      default:
        break;
    }
  }

  clearWatchdog() {
    if (this.watchdog) {
      clearTimeout(this.watchdog);
      this.watchdog = null;
    }
  }

  notifyClose(ev) {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.connectedFlag = false;
    this.clearWatchdog();
    this.onClose?.(ev);
  }

  fail(err) {
    if (this.destroyed || this.failed) return;
    this.failed = true;
    const error = err instanceof Error ? err : new Error(String(err?.message || 'scrcpy 通道异常'));
    this.clearWatchdog();
    this.onError?.(error);
    try {
      this.worker?.postMessage({ type: 'destroy' });
      this.worker?.terminate();
    } catch {
      /* ignore */
    }
    this.worker = null;
    this.notifyClose({ code: 1006, reason: error.message });
  }

  sendJson(obj) {
    if (!this.connected || !this.worker) return false;
    try {
      this.worker.postMessage({ type: 'send', data: JSON.stringify(obj) });
      return true;
    } catch {
      return false;
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.connectedFlag = false;
    this.clearWatchdog();
    try {
      this.worker?.postMessage({ type: 'destroy' });
      this.worker?.terminate();
    } catch {
      /* ignore */
    }
    this.worker = null;
  }
}
