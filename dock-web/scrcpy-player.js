// Low-latency scrcpy H.264 player using WebSocket + WebCodecs VideoDecoder + <canvas>.
// Falls back to MJPEG <img> automatically if WebCodecs is unavailable or stream errors.

const WS_MSG = {
  META: 0x01,
  VIDEO: 0x02,
  STATS: 0x03,
};

const FIRST_FRAME_TIMEOUT_MS = 15000;
const HW_PROBE_TIMEOUT_MS = 1600;
const MAX_DECODE_QUEUE = 24;

export function isWebCodecsSupported() {
  return typeof window !== 'undefined' && typeof window.VideoDecoder === 'function' && typeof window.EncodedVideoChunk === 'function';
}

function toHex2(n) {
  return (n & 0xff).toString(16).padStart(2, '0').toUpperCase();
}

/** Extract avc1.PPCCLL codec string from Annex B SPS NAL unit. */
function extractAvcCodec(buf) {
  for (let i = 0; i < buf.length - 4; i++) {
    let start = -1;
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) start = i + 3;
    else if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1) start = i + 4;
    if (start >= 0 && start + 3 < buf.length && (buf[start] & 0x1f) === 7) {
      return `avc1.${toHex2(buf[start + 1])}${toHex2(buf[start + 2])}${toHex2(buf[start + 3])}`;
    }
  }
  return 'avc1.42E01E';
}

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export class ScrcpyPlayer {
  constructor({ deviceId, canvas, onOpen, onFrame, onStats, onError, onClose }) {
    this.deviceId = deviceId;
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.onOpen = onOpen;
    this.onFrame = onFrame;
    this.onStats = onStats;
    this.onError = onError;
    this.onClose = onClose;

    this.ws = null;
    this.decoder = null;
    this.codec = null;
    this.spsPps = null;
    this.hasKeyFrame = false;
    this.firstFrameEmitted = false;
    this.destroyed = false;
    this.closeNotified = false;
    this.failed = false;

    // 解码器策略：优先硬件解码（多路并发时省 CPU），硬件无输出/报错自动切软件解码。
    this.decoderMode = 'hardware';
    this.decoderGen = 0;
    this.decoderProduced = false;
    this.hwProbeTimer = null;
    this.watchdog = null;
    this.lastKeyData = null;
  }

  get connected() {
    return Boolean(!this.destroyed && this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  start() {
    if (this.destroyed) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}/api/devices/${encodeURIComponent(this.deviceId)}/ws`;
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      if (this.destroyed) return;
      this.onOpen?.();
    };

    ws.onmessage = (ev) => {
      if (this.destroyed || !(ev.data instanceof ArrayBuffer)) return;
      this.handleBinary(new Uint8Array(ev.data));
    };

    ws.onerror = () => {
      if (!this.destroyed) this.onError?.(new Error('WebSocket 连接失败'));
    };

    ws.onclose = (ev) => {
      if (!this.destroyed) this.notifyClose(ev);
    };

    // 连接/握手/首帧总超时：避免解码器无输出时画面永远停在「正在建立…」
    this.watchdog = setTimeout(() => {
      this.watchdog = null;
      if (!this.destroyed && !this.firstFrameEmitted) this.fail(new Error('等待 scrcpy 首帧超时'));
    }, FIRST_FRAME_TIMEOUT_MS);
  }

  clearWatchdog() {
    if (this.watchdog) {
      clearTimeout(this.watchdog);
      this.watchdog = null;
    }
  }

  clearHwProbe() {
    if (this.hwProbeTimer) {
      clearTimeout(this.hwProbeTimer);
      this.hwProbeTimer = null;
    }
  }

  notifyClose(ev) {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.clearWatchdog();
    this.clearHwProbe();
    this.onClose?.(ev);
  }

  fail(err) {
    if (this.destroyed || this.failed) return;
    this.failed = true;
    this.clearWatchdog();
    this.clearHwProbe();
    this.closeDecoder();
    const error = err instanceof Error ? err : new Error(String(err?.message || 'scrcpy 通道异常'));
    this.onError?.(error);
    try {
      if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) this.ws.close();
    } catch {
      /* ignore */
    }
    this.notifyClose({ code: 1006, reason: error.message });
  }

  ensureDecoder(codec, force = false) {
    if (!force && this.decoder && this.decoder.state !== 'closed' && this.codec === codec) return;
    this.closeDecoder();
    this.codec = codec;
    this.hasKeyFrame = false;
    this.decoderProduced = false;
    const gen = ++this.decoderGen;
    const hardware = this.decoderMode === 'hardware';
    let dec;
    try {
      dec = new VideoDecoder({
        output: (frame) => {
          if (this.destroyed || gen !== this.decoderGen) {
            frame.close();
            return;
          }
          if (!this.decoderProduced) {
            this.decoderProduced = true;
            this.clearHwProbe();
          }
          if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
            this.canvas.width = frame.displayWidth;
            this.canvas.height = frame.displayHeight;
          }
          this.ctx.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
          frame.close();
          if (!this.firstFrameEmitted) {
            this.firstFrameEmitted = true;
            this.clearWatchdog();
            this.onFrame?.();
          }
        },
        error: (err) => {
          if (this.destroyed || gen !== this.decoderGen) return;
          this.handleDecoderError(err);
        },
      });
      dec.configure({
        codec,
        optimizeForLatency: true,
        hardwareAcceleration: hardware ? 'prefer-hardware' : 'prefer-software',
      });
      this.decoder = dec;
    } catch (err) {
      if (hardware) {
        this.decoderMode = 'software';
        this.ensureDecoder(codec, true);
      } else {
        this.fail(err);
      }
    }
  }

  handleDecoderError(err) {
    if (this.destroyed || this.failed) return;
    if (this.decoderMode === 'hardware') {
      // 部分浏览器/多路并发下硬件解码器不可用（甚至不触发 output/error），切软件解码兜底
      this.useSoftwareDecoder();
      return;
    }
    this.fail(err || new Error('视频解码失败'));
  }

  useSoftwareDecoder() {
    if (this.destroyed || this.failed || this.decoderMode === 'software') return;
    this.decoderMode = 'software';
    this.clearHwProbe();
    this.closeDecoder();
    this.decoderProduced = false;
    this.hasKeyFrame = false;
    if (!this.codec) return; // 等 codec config 到达后再建解码器
    this.ensureDecoder(this.codec, true);
    if (this.lastKeyData) {
      // 无需等服务端重发：用缓存的 SPS/PPS + 最近关键帧立即恢复解码
      this.decodePacket({ isKeyFrame: true, tsMs: this.lastKeyData.tsMs, payload: this.lastKeyData.payload });
    } else {
      this.requestKeyFrame();
    }
  }

  requestKeyFrame() {
    if (!this.connected) return false;
    try {
      this.ws.send(JSON.stringify({ type: 'reset-video' }));
      return true;
    } catch {
      return false;
    }
  }

  handleBinary(bytes) {
    if (bytes.length < 1) return;
    const type = bytes[0];
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    if (type === WS_MSG.META && bytes.length >= 9) {
      const w = view.getUint16(1);
      const h = view.getUint16(3);
      if (w > 0 && h > 0) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
      return;
    }

    if (type === WS_MSG.STATS && bytes.length >= 5) {
      const fps = view.getUint16(1);
      const kb = view.getUint16(3);
      this.onStats?.({ fps, kb });
      return;
    }

    if (type === WS_MSG.VIDEO && bytes.length > 6) {
      const flags = bytes[1];
      const isConfig = (flags & 1) !== 0;
      const isKey = (flags & 2) !== 0;
      const tsMs = view.getUint32(2);
      const payload = bytes.subarray(6);

      if (isConfig) {
        this.spsPps = new Uint8Array(payload);
        const codec = extractAvcCodec(this.spsPps);
        this.ensureDecoder(codec);
        return;
      }

      if (isKey) this.lastKeyData = { tsMs, payload: new Uint8Array(payload) };
      this.decodePacket({ isKeyFrame: isKey, tsMs, payload });
    }
  }

  decodePacket({ isKeyFrame, tsMs, payload }) {
    if (this.destroyed || this.failed) return;
    if (!this.decoder || this.decoder.state === 'closed') {
      this.ensureDecoder(this.codec || 'avc1.42E01E');
    }
    if (!this.decoder || this.decoder.state === 'closed') return;
    if (!isKeyFrame && !this.hasKeyFrame) return;

    let chunkData = payload;
    if (isKeyFrame) {
      this.hasKeyFrame = true;
      if (this.spsPps) chunkData = concatBytes(this.spsPps, payload);
      // 硬件解码探针：喂入关键帧后若迟迟没有解码输出，自动切软件解码
      if (this.decoderMode === 'hardware' && !this.decoderProduced && !this.hwProbeTimer) {
        const gen = this.decoderGen;
        this.hwProbeTimer = setTimeout(() => {
          this.hwProbeTimer = null;
          if (this.destroyed || this.failed || gen !== this.decoderGen || this.decoderProduced) return;
          this.useSoftwareDecoder();
        }, HW_PROBE_TIMEOUT_MS);
      }
    }

    // H.264 P 帧强依赖前一帧：绝不能只丢单个 P 帧而继续解码后续 P 帧（否则必现花屏/绿块）。
    // 仅在解码队列严重积压时整体放弃当前 GOP，等待下一个 IDR 关键帧恢复。
    if (!isKeyFrame && this.decoder.decodeQueueSize > MAX_DECODE_QUEUE) {
      this.hasKeyFrame = false;
      return;
    }

    try {
      this.decoder.decode(
        new EncodedVideoChunk({
          type: isKeyFrame ? 'key' : 'delta',
          timestamp: tsMs * 1000,
          data: chunkData,
        }),
      );
    } catch (err) {
      this.hasKeyFrame = false;
      this.handleDecoderError(err);
    }
  }

  sendJson(obj) {
    if (!this.connected) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  }

  closeDecoder() {
    this.decoderGen += 1;
    this.clearHwProbe();
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') this.decoder.close();
      } catch {
        /* ignore */
      }
      this.decoder = null;
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearWatchdog();
    this.clearHwProbe();
    this.closeDecoder();
    if (this.ws) {
      try {
        this.ws.close(1000);
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
  }
}
