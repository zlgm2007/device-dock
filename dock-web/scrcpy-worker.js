// Dedicated worker: scrcpy WebSocket + WebCodecs VideoDecoder + OffscreenCanvas drawing.
// 把 19 路 H.264 解码与逐帧 drawImage 从主线程搬到 worker，避免软件渲染环境下主线程被画布绘制占满，
// 导致点击/滑动等控制输入排队卡顿。控制消息由主线程 postMessage 转发到同一个 WebSocket。

const WS_MSG = { META: 0x01, VIDEO: 0x02, STATS: 0x03 };
const FIRST_FRAME_TIMEOUT_MS = 15000;
const HW_PROBE_TIMEOUT_MS = 1600;
const MAX_DECODE_QUEUE = 24;

let canvas = null;
let ctx = null;
let ws = null;
let codec = null;
let spsPps = null;
let decoder = null;
let decoderMode = 'hardware';
let decoderGen = 0;
let decoderProduced = false;
let hwProbeTimer = null;
let watchdog = null;
let lastKeyData = null;
let hasKeyFrame = false;
let firstFrameEmitted = false;
let destroyed = false;
let closeNotified = false;
let failed = false;

function toHex2(n) {
  return (n & 0xff).toString(16).padStart(2, '0').toUpperCase();
}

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

function post(msg) {
  try {
    self.postMessage(msg);
  } catch {
    /* ignore */
  }
}

function clearWatchdog() {
  if (watchdog) {
    clearTimeout(watchdog);
    watchdog = null;
  }
}

function clearHwProbe() {
  if (hwProbeTimer) {
    clearTimeout(hwProbeTimer);
    hwProbeTimer = null;
  }
}

function closeDecoder() {
  decoderGen += 1;
  clearHwProbe();
  if (decoder) {
    try {
      if (decoder.state !== 'closed') decoder.close();
    } catch {
      /* ignore */
    }
    decoder = null;
  }
}

function notifyClose(code, reason) {
  if (closeNotified) return;
  closeNotified = true;
  clearWatchdog();
  clearHwProbe();
  closeDecoder();
  post({ type: 'close', code, reason });
}

function fail(err) {
  if (destroyed || failed) return;
  failed = true;
  destroyed = true;
  const message = err instanceof Error ? err.message : String(err?.message || err || 'scrcpy 通道异常');
  clearWatchdog();
  clearHwProbe();
  closeDecoder();
  post({ type: 'error', message });
  try {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) ws.close();
  } catch {
    /* ignore */
  }
  if (!closeNotified) {
    closeNotified = true;
    post({ type: 'close', code: 1006, reason: message });
  }
}

function handleDecoderError(err) {
  if (destroyed || failed) return;
  if (decoderMode === 'hardware') {
    useSoftwareDecoder();
    return;
  }
  fail(err || new Error('视频解码失败'));
}

function ensureDecoder(nextCodec, force = false) {
  if (!force && decoder && decoder.state !== 'closed' && codec === nextCodec) return;
  closeDecoder();
  codec = nextCodec;
  hasKeyFrame = false;
  decoderProduced = false;
  const gen = ++decoderGen;
  const hardware = decoderMode === 'hardware';
  let dec;
  try {
    dec = new VideoDecoder({
      output: (frame) => {
        if (destroyed || gen !== decoderGen) {
          frame.close();
          return;
        }
        if (!decoderProduced) {
          decoderProduced = true;
          clearHwProbe();
        }
        try {
          if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
            canvas.width = frame.displayWidth;
            canvas.height = frame.displayHeight;
          }
          ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
        } catch (err) {
          frame.close();
          fail(err);
          return;
        }
        frame.close();
        if (!firstFrameEmitted) {
          firstFrameEmitted = true;
          clearWatchdog();
          post({ type: 'frame' });
        }
      },
      error: (err) => {
        if (destroyed || gen !== decoderGen) return;
        handleDecoderError(err);
      },
    });
    dec.configure({
      codec,
      optimizeForLatency: true,
      hardwareAcceleration: hardware ? 'prefer-hardware' : 'prefer-software',
    });
    decoder = dec;
  } catch (err) {
    if (hardware) {
      decoderMode = 'software';
      ensureDecoder(nextCodec, true);
    } else {
      fail(err);
    }
  }
}

function useSoftwareDecoder() {
  if (destroyed || failed || decoderMode === 'software') return;
  decoderMode = 'software';
  clearHwProbe();
  closeDecoder();
  decoderProduced = false;
  hasKeyFrame = false;
  if (!codec) return;
  ensureDecoder(codec, true);
  if (lastKeyData) {
    decodePacket({ isKeyFrame: true, tsMs: lastKeyData.tsMs, payload: lastKeyData.payload });
  } else {
    sendResetVideo();
  }
}

function sendResetVideo() {
  try {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'reset-video' }));
  } catch {
    /* ignore */
  }
}

function decodePacket({ isKeyFrame, tsMs, payload }) {
  if (destroyed || failed) return;
  if (!decoder || decoder.state === 'closed') {
    ensureDecoder(codec || 'avc1.42E01E');
  }
  if (!decoder || decoder.state === 'closed') return;
  if (!isKeyFrame && !hasKeyFrame) return;

  let chunkData = payload;
  if (isKeyFrame) {
    hasKeyFrame = true;
    if (spsPps) chunkData = concatBytes(spsPps, payload);
    if (decoderMode === 'hardware' && !decoderProduced && !hwProbeTimer) {
      const gen = decoderGen;
      hwProbeTimer = setTimeout(() => {
        hwProbeTimer = null;
        if (destroyed || failed || gen !== decoderGen || decoderProduced) return;
        useSoftwareDecoder();
      }, HW_PROBE_TIMEOUT_MS);
    }
  }

  if (!isKeyFrame && decoder.decodeQueueSize > MAX_DECODE_QUEUE) {
    hasKeyFrame = false;
    return;
  }

  try {
    decoder.decode(
      new EncodedVideoChunk({
        type: isKeyFrame ? 'key' : 'delta',
        timestamp: tsMs * 1000,
        data: chunkData,
      }),
    );
  } catch (err) {
    hasKeyFrame = false;
    handleDecoderError(err);
  }
}

function handleBinary(bytes) {
  if (destroyed || bytes.length < 1) return;
  const type = bytes[0];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (type === WS_MSG.META && bytes.length >= 9) {
    const w = view.getUint16(1);
    const h = view.getUint16(3);
    if (w > 0 && h > 0) {
      canvas.width = w;
      canvas.height = h;
    }
    return;
  }

  if (type === WS_MSG.STATS && bytes.length >= 5) {
    const fps = view.getUint16(1);
    const kb = view.getUint16(3);
    post({ type: 'stats', fps, kb });
    return;
  }

  if (type === WS_MSG.VIDEO && bytes.length > 6) {
    const flags = bytes[1];
    const isConfig = (flags & 1) !== 0;
    const isKey = (flags & 2) !== 0;
    const tsMs = view.getUint32(2);
    const payload = bytes.subarray(6);

    if (isConfig) {
      spsPps = new Uint8Array(payload);
      const nextCodec = extractAvcCodec(spsPps);
      ensureDecoder(nextCodec);
      return;
    }
    if (isKey) lastKeyData = { tsMs, payload: new Uint8Array(payload) };
    decodePacket({ isKeyFrame: isKey, tsMs, payload });
  }
}

function start(msg) {
  canvas = msg.canvas;
  ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) {
    fail(new Error('OffscreenCanvas 2D 上下文不可用'));
    return;
  }
  const wsUrl = msg.wsUrl;
  let sock;
  try {
    sock = new WebSocket(wsUrl);
  } catch (err) {
    fail(err);
    return;
  }
  sock.binaryType = 'arraybuffer';
  ws = sock;

  sock.onopen = () => {
    if (destroyed) return;
    post({ type: 'open' });
  };
  sock.onmessage = (ev) => {
    if (destroyed || !(ev.data instanceof ArrayBuffer)) return;
    handleBinary(new Uint8Array(ev.data));
  };
  sock.onerror = () => {
    if (!destroyed) post({ type: 'error', message: 'WebSocket 连接失败' });
  };
  sock.onclose = (ev) => {
    if (destroyed) return;
    notifyClose(ev.code, ev.reason);
    destroyed = true;
  };

  watchdog = setTimeout(() => {
    watchdog = null;
    if (!destroyed && !firstFrameEmitted) fail(new Error('等待 scrcpy 首帧超时'));
  }, FIRST_FRAME_TIMEOUT_MS);
}

function destroy() {
  if (destroyed) return;
  destroyed = true;
  clearWatchdog();
  clearHwProbe();
  closeDecoder();
  if (ws) {
    try {
      ws.close(1000);
    } catch {
      /* ignore */
    }
    ws = null;
  }
}

self.onmessage = (ev) => {
  const msg = ev.data || {};
  if (msg.type === 'start') start(msg);
  else if (msg.type === 'send') {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(msg.data);
      } catch {
        /* ignore */
      }
    }
  } else if (msg.type === 'destroy') destroy();
};
