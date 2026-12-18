'use strict';

// Zero-dependency RFC 6455 WebSocket server & frame codec.

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const OPCODE = {
  CONT: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
};

function encodeWsFrame(opcode, payload = Buffer.alloc(0), { mask = false } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  const maskBit = mask ? 0x80 : 0x00;

  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen = 4;
  else if (len > 0xffff) headerLen = 10;

  const maskOffset = headerLen;
  const totalHeader = headerLen + (mask ? 4 : 0);
  const out = Buffer.allocUnsafe(totalHeader + len);

  out[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    out[1] = maskBit | len;
  } else if (len <= 0xffff) {
    out[1] = maskBit | 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = maskBit | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
  }

  if (mask) {
    const key = crypto.randomBytes(4);
    key.copy(out, maskOffset);
    for (let i = 0; i < len; i++) {
      out[totalHeader + i] = data[i] ^ key[i & 3];
    }
  } else if (len > 0) {
    data.copy(out, totalHeader);
  }
  return out;
}

class WsFrameParser extends EventEmitter {
  constructor({ maxPayload = 8 * 1024 * 1024 } = {}) {
    super();
    this.maxPayload = maxPayload;
    this.buf = Buffer.alloc(0);
    this.fragOpcode = null;
    this.fragChunks = [];
    this.fragSize = 0;
  }

  push(chunk) {
    if (!chunk || !chunk.length) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;

    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const bigLen = this.buf.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxPayload)) {
          this.emit('error', new Error('WebSocket payload too large'));
          return;
        }
        len = Number(bigLen);
        offset = 10;
      }

      if (len > this.maxPayload) {
        this.emit('error', new Error('WebSocket payload too large'));
        return;
      }

      const maskBytes = masked ? 4 : 0;
      if (this.buf.length < offset + maskBytes + len) return;

      let payload = this.buf.subarray(offset + maskBytes, offset + maskBytes + len);
      if (masked) {
        const key = this.buf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ key[i & 3];
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }

      this.buf = this.buf.subarray(offset + maskBytes + len);
      this.handleFrame(fin, opcode, payload);
    }
  }

  handleFrame(fin, opcode, payload) {
    // Control frames may be injected between fragmented data frames.
    if (opcode >= 0x8) {
      if (opcode === OPCODE.CLOSE) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        this.emit('close', code, payload.subarray(2).toString('utf8'));
      } else if (opcode === OPCODE.PING) {
        this.emit('ping', payload);
      } else if (opcode === OPCODE.PONG) {
        this.emit('pong', payload);
      }
      return;
    }

    if (opcode !== OPCODE.CONT) {
      if (fin) {
        this.emit(opcode === OPCODE.TEXT ? 'text' : 'binary', opcode === OPCODE.TEXT ? payload.toString('utf8') : payload);
        return;
      }
      this.fragOpcode = opcode;
      this.fragChunks = [payload];
      this.fragSize = payload.length;
      return;
    }

    if (this.fragOpcode === null) return;
    this.fragSize += payload.length;
    if (this.fragSize > this.maxPayload) {
      this.fragOpcode = null;
      this.fragChunks = [];
      this.fragSize = 0;
      this.emit('error', new Error('WebSocket fragmented message too large'));
      return;
    }
    this.fragChunks.push(payload);
    if (fin) {
      const full = Buffer.concat(this.fragChunks);
      const op = this.fragOpcode;
      this.fragOpcode = null;
      this.fragChunks = [];
      this.fragSize = 0;
      this.emit(op === OPCODE.TEXT ? 'text' : 'binary', op === OPCODE.TEXT ? full.toString('utf8') : full);
    }
  }
}

class WsConnection extends EventEmitter {
  constructor(socket, head) {
    super();
    this.socket = socket;
    this.closed = false;
    this.parser = new WsFrameParser();

    socket.setNoDelay?.(true);

    this.parser.on('text', (msg) => this.emit('text', msg));
    this.parser.on('binary', (buf) => this.emit('binary', buf));
    this.parser.on('ping', (payload) => {
      if (!this.closed) this.writeRaw(encodeWsFrame(OPCODE.PONG, payload));
    });
    this.parser.on('close', (code, reason) => {
      if (!this.closed) {
        this.writeRaw(encodeWsFrame(OPCODE.CLOSE, Buffer.alloc(0)));
        this.destroy(code, reason);
      }
    });
    this.parser.on('error', (err) => {
      this.emit('error', err);
      this.close(1002);
    });

    socket.on('data', (chunk) => {
      if (!this.closed) this.parser.push(chunk);
    });
    socket.on('close', () => this.destroy(1006, ''));
    socket.on('error', (err) => {
      this.emit('error', err);
      this.destroy(1006, err.message);
    });

    if (head && head.length) this.parser.push(head);
  }

  writeRaw(frame) {
    if (this.closed || this.socket.destroyed || !this.socket.writable) return false;
    return this.socket.write(frame);
  }

  sendBinary(buf) {
    return this.writeRaw(encodeWsFrame(OPCODE.BINARY, buf));
  }

  sendText(text) {
    return this.writeRaw(encodeWsFrame(OPCODE.TEXT, Buffer.from(String(text), 'utf8')));
  }

  ping() {
    return this.writeRaw(encodeWsFrame(OPCODE.PING, Buffer.alloc(0)));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const reasonBuf = Buffer.from(String(reason || ''), 'utf8');
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    this.writeRaw(encodeWsFrame(OPCODE.CLOSE, payload));
    this.destroy(code, reason);
  }

  destroy(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.end();
      this.socket.destroy();
    } catch {
      /* ignore */
    }
    this.emit('close', code, reason);
  }
}

function acceptWebSocket(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  if (!key || upgrade !== 'websocket') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }
  const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'),
  );
  return new WsConnection(socket, head);
}

module.exports = {
  OPCODE,
  encodeWsFrame,
  WsFrameParser,
  WsConnection,
  acceptWebSocket,
};
