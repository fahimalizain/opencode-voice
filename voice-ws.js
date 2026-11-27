'use strict';

// Minimal RFC 6455 server for one same-origin client. No extensions, no
// permessage-deflate, masked client frames only.
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { URL } = require('node:url');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const MAX_CLIENT_BACKLOG = 1024 * 1024;

class WebSocketConnection extends EventEmitter {
  constructor(socket, head) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.closed = false;
    this.closeSent = false;
    this.paused = true;
    this.head = head && head.length ? head : null;

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.receive(chunk));
    socket.on('end', () => this.finish(1006, ''));
    socket.on('close', () => this.finish(1006, ''));
    socket.on('error', () => this.finish(1006, ''));
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    const head = this.head;
    this.head = null;
    if (head) this.receive(head);
    this.pump();
  }

  receive(chunk) {
    if (this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    this.pump();
  }

  pump() {
    if (this.paused) return;

    while (!this.closed) {
      const frame = this.readFrame();
      if (!frame) return;
      this.handleFrame(frame);
    }
  }

  readFrame() {
    if (this.buffer.length < 2) return null;
    const first = this.buffer[0];
    const second = this.buffer[1];
    const fin = Boolean(first & 0x80);
    const opcode = first & 0x0f;
    const masked = Boolean(second & 0x80);
    if (first & 0x70) {
      this.fail(1002, 'Reserved bits are not supported');
      return null;
    }
    let length = second & 0x7f;
    let offset = 2;

    if (length === 126) {
      if (this.buffer.length < 4) return null;
      length = this.buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (this.buffer.length < 10) return null;
      const big = this.buffer.readBigUInt64BE(2);
      if (big > BigInt(MAX_MESSAGE_BYTES)) {
        this.fail(1009, 'Message too large');
        return null;
      }
      length = Number(big);
      offset = 10;
    }

    if (length > MAX_MESSAGE_BYTES) {
      this.fail(1009, 'Message too large');
      return null;
    }

    if (opcode >= 0x8 && (!fin || length > 125)) {
      this.fail(1002, 'Invalid control frame');
      return null;
    }

    if (!masked) {
      this.fail(1002, 'Client frames must be masked');
      return null;
    }

    if (this.buffer.length < offset + 4 + length) return null;
    const mask = this.buffer.subarray(offset, offset + 4);
    offset += 4;

    const payload = Buffer.allocUnsafe(length);
    for (let index = 0; index < length; index += 1) {
      payload[index] = this.buffer[offset + index] ^ mask[index & 3];
    }

    this.buffer = this.buffer.subarray(offset + length);
    return { fin, opcode, payload };
  }

  handleFrame({ fin, opcode, payload }) {
    if (opcode >= 0x8) {
      if (!fin || payload.length > 125 || opcode > 0x0a) {
        this.fail(1002, 'Invalid control frame');
        return;
      }
      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        if (!this.closeSent) this.sendFrame(0x8, payload.subarray(0, Math.min(payload.length, 125)));
        this.closeSent = true;
        try {
          this.socket.end();
        } catch {}
        this.finish(code, reason);
        return;
      }
      if (opcode === 0x9) {
        this.sendFrame(0x0a, payload);
        return;
      }
      return;
    }

    if (opcode === 0x1 || opcode === 0x2) {
      if (this.fragmentOpcode) {
        this.fail(1002, 'Unexpected data frame');
        return;
      }
      if (fin) {
        this.deliver(opcode, payload);
        return;
      }
      this.fragmentOpcode = opcode;
      this.fragments = [payload];
      return;
    }

    if (opcode === 0x0) {
      if (!this.fragmentOpcode) {
        this.fail(1002, 'Unexpected continuation frame');
        return;
      }
      this.fragments.push(payload);
      const total = this.fragments.reduce((sum, item) => sum + item.length, 0);
      if (total > MAX_MESSAGE_BYTES) {
        this.fail(1009, 'Message too large');
        return;
      }
      if (!fin) return;
      const complete = Buffer.concat(this.fragments);
      const type = this.fragmentOpcode;
      this.fragments = [];
      this.fragmentOpcode = 0;
      this.deliver(type, complete);
      return;
    }

    this.fail(1002, 'Unsupported opcode');
  }

  deliver(opcode, payload) {
    try {
      this.emit('message', payload, opcode === 0x2);
    } catch {
      this.fail(1011, 'Handler failed');
    }
  }

  sendFrame(opcode, payload) {
    if (this.closed || !this.socket.writable) return false;
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    const length = body.length;
    let header;

    if (length < 126) {
      header = Buffer.from([0x80 | opcode, length]);
    } else if (length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }

    try {
      this.socket.write(Buffer.concat([header, body]));
      return true;
    } catch {
      return false;
    }
  }

  sendText(text) {
    return this.sendFrame(0x1, Buffer.from(String(text)));
  }

  sendBinary(data) {
    if (this.socket.writableLength > MAX_CLIENT_BACKLOG) return false;
    return this.sendFrame(0x2, Buffer.from(data));
  }

  ping() {
    return this.sendFrame(0x9, Buffer.alloc(0));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    if (!this.closeSent) {
      const text = Buffer.from(String(reason)).subarray(0, 123);
      const payload = Buffer.alloc(2 + text.length);
      payload.writeUInt16BE(code, 0);
      text.copy(payload, 2);
      this.sendFrame(0x8, payload);
      this.closeSent = true;
    }
    try {
      this.socket.end();
    } catch {}
    this.finish(code, reason);
  }

  fail(code, reason) {
    this.close(code, reason);
  }

  finish(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', code, reason);
  }
}

function reject(socket, status, message) {
  try {
    socket.write(
      `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
    socket.end();
  } catch {
    socket.destroy();
  }
}

function attachVoiceWebSocket(server, options = {}) {
  const pathname = options.path || '/local/voice';
  const onConnection = options.onConnection;
  const log = options.log || (() => {});

  if (typeof onConnection !== 'function') {
    throw new Error('attachVoiceWebSocket needs an onConnection handler');
  }

  const handler = (req, socket, head) => {
    let requestPath = '/';
    try {
      requestPath = new URL(req.url, 'http://localhost').pathname;
    } catch {
      reject(socket, 400, 'Bad Request');
      return;
    }

    if (requestPath !== pathname) {
      reject(socket, 404, 'Not Found');
      return;
    }

    if (req.method !== 'GET' || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      reject(socket, 400, 'Bad Request');
      return;
    }

    if (String(req.headers['sec-websocket-version'] || '') !== '13') {
      reject(socket, 426, 'Upgrade Required');
      return;
    }

    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin) {
      try {
        if (new URL(origin).host !== req.headers.host) {
          reject(socket, 403, 'Forbidden');
          return;
        }
      } catch {
        reject(socket, 400, 'Bad Request');
        return;
      }
    }

    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string' || !key) {
      reject(socket, 400, 'Bad Request');
      return;
    }

    const accept = crypto.createHash('sha1').update(`${key}${GUID}`).digest('base64');

    try {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n` +
          '\r\n',
      );
    } catch {
      socket.destroy();
      return;
    }

    const connection = new WebSocketConnection(socket, head);
    try {
      onConnection(connection, req);
    } catch (error) {
      log(`[voice-ws] handler failed: ${error && error.message ? error.message : error}`);
      connection.close(1011, 'Handler failed');
      return;
    }
    connection.resume();
  };

  server.on('upgrade', handler);
  return () => server.off('upgrade', handler);
}

module.exports = {
  GUID,
  MAX_MESSAGE_BYTES,
  WebSocketConnection,
  attachVoiceWebSocket,
};
