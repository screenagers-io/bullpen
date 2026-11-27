// Minimal RFC 6455 WebSocket server side, enough for a terminal bridge: handshake, masked client
// frames (text/binary/ping/pong/close, fragmentation), unmasked server frames. No dependencies.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export function isWebSocketUpgrade(req) {
  return String(req.headers.upgrade || '').toLowerCase() === 'websocket' && /\bupgrade\b/i.test(String(req.headers.connection || ''));
}

export function acceptKey(key) { return crypto.createHash('sha1').update(key + GUID).digest('base64'); }

// Completes the handshake on `socket` and returns a WebSocket-like emitter: 'message' (data:Buffer, isBinary), 'close', 'error'.
export function acceptWebSocket(req, socket, head = Buffer.alloc(0)) {
  const key = req.headers['sec-websocket-key'];
  if (!key || req.headers['sec-websocket-version'] !== '13') { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); return null; }
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`);
  return new ServerSocket(socket, head);
}

export function frame(opcode, payload = Buffer.alloc(0), mask = false) {
  const len = payload.length;
  let header;
  if (len < 126) header = Buffer.from([0x80 | opcode, len | (mask ? 0x80 : 0)]);
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126 | (mask ? 0x80 : 0); header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127 | (mask ? 0x80 : 0); header.writeBigUInt64BE(BigInt(len), 2); }
  if (!mask) return Buffer.concat([header, payload]);
  const key = crypto.randomBytes(4); const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ key[i & 3];
  return Buffer.concat([header, key, masked]);
}

// Incremental frame parser shared by server and (test) client sides.
export class FrameParser {
  constructor(onFrame, { requireMask = true, maxPayload = 4 * 1024 * 1024 } = {}) { this.buf = Buffer.alloc(0); this.onFrame = onFrame; this.requireMask = requireMask; this.maxPayload = maxPayload; this.frag = null; }
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const b = this.buf; if (b.length < 2) return;
      const fin = !!(b[0] & 0x80), opcode = b[0] & 0x0f, masked = !!(b[1] & 0x80);
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; const big = b.readBigUInt64BE(2); if (big > BigInt(this.maxPayload)) throw new Error('frame too large'); len = Number(big); off = 10; }
      if (len > this.maxPayload) throw new Error('frame too large');
      if (masked) off += 4;
      if (b.length < off + len) return;
      if (this.requireMask && !masked && opcode !== 0x8) throw new Error('unmasked client frame');
      let payload = b.subarray(off, off + len);
      if (masked) { const key = b.subarray(off - 4, off); const out = Buffer.alloc(len); for (let i = 0; i < len; i++) out[i] = payload[i] ^ key[i & 3]; payload = out; }
      else payload = Buffer.from(payload);
      this.buf = b.subarray(off + len);
      if (opcode === 0x0) { // continuation
        if (!this.frag) throw new Error('unexpected continuation');
        this.frag.parts.push(payload);
        if (fin) { const f = this.frag; this.frag = null; this.onFrame(f.opcode, Buffer.concat(f.parts)); }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (fin) this.onFrame(opcode, payload); else this.frag = { opcode, parts: [payload] };
      } else this.onFrame(opcode, payload); // control frames are never fragmented
    }
  }
}

export class ServerSocket extends EventEmitter {
  constructor(socket, head) {
    super();
    this.socket = socket; this.closed = false;
    this.parser = new FrameParser((op, payload) => this.handle(op, payload), { requireMask: true });
    socket.on('data', (c) => { try { this.parser.push(c); } catch (err) { this.emit('error', err); this.close(1002, 'protocol error'); } });
    socket.on('close', () => { if (!this.closed) { this.closed = true; this.emit('close', 1006, ''); } });
    socket.on('error', (err) => this.emit('error', err));
    socket.setNoDelay(true);
    if (head && head.length) this.parser.push(head);
  }
  handle(op, payload) {
    if (op === 0x1) this.emit('message', payload, false);
    else if (op === 0x2) this.emit('message', payload, true);
    else if (op === 0x9) this.raw(0xA, payload); // ping -> pong
    else if (op === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005, reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
      if (!this.closed) { this.closed = true; try { this.socket.write(frame(0x8, payload.subarray(0, 2))); } catch { /* peer gone */ } this.socket.end(); this.emit('close', code, reason); }
    }
  }
  raw(op, payload) { if (!this.closed && this.socket.writable) this.socket.write(frame(op, payload)); }
  send(data) { const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8'); this.raw(Buffer.isBuffer(data) ? 0x2 : 0x1, buf); }
  sendText(text) { this.raw(0x1, Buffer.from(String(text), 'utf8')); }
  ping() { this.raw(0x9, Buffer.alloc(0)); }
  close(code = 1000, reason = '') {
    if (this.closed) return; this.closed = true;
    const r = Buffer.from(reason, 'utf8'); const p = Buffer.alloc(2 + r.length); p.writeUInt16BE(code, 0); r.copy(p, 2);
    try { this.socket.write(frame(0x8, p)); } catch { /* ignore */ }
    this.socket.end(); setTimeout(() => this.socket.destroy(), 1000).unref();
    this.emit('close', code, reason);
  }
}
