'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT_DIR = path.resolve(__dirname, '..');
const DOWNLOADS_DIR = path.join(ROOT_DIR, 'data', 'downloads');

// Standard XMODEM / YMODEM control bytes
const SOH = 0x01;
const STX = 0x02;
const EOT = 0x04;
const ACK = 0x06;
const NAK = 0x15;
const CAN = 0x18;
const SUB = 0x1a;
const CRC_REQ = 0x43; // 'C'

// Standard ZMODEM constants
const ZPAD = 0x2a; // '*'
const ZDLE = 0x18;
const ZHEX = 0x42; // 'B'
const ZBIN = 0x41; // 'A'
const ZRQINIT = 0;
const ZRINIT = 1;
const ZFILE = 4;
const ZFIN = 8;
const ZRPOS = 9;
const ZDATA = 10;
const ZEOF = 11;
const ZCRCE = 0x68; // 'h'
const ZCRCG = 0x69; // 'i'
const ZCRCW = 0x6b; // 'k'

/**
 * CRC-16/XMODEM (poly 0x1021, init 0x0000) — used by XMODEM-CRC, XMODEM-1K, YMODEM, and ZMODEM-16.
 */
function crc16Xmodem(buf, start = 0, end = buf.length) {
  let crc = 0x0000;
  for (let i = start; i < end; i++) {
    crc ^= buf[i] << 8;
    for (let b = 0; b < 8; b++) {
      if (crc & 0x8000) crc = ((crc << 1) ^ 0x1021) & 0xffff;
      else crc = (crc << 1) & 0xffff;
    }
  }
  return crc;
}

function checksum8(buf, start = 0, end = buf.length) {
  let sum = 0;
  for (let i = start; i < end; i++) sum = (sum + buf[i]) & 0xff;
  return sum;
}

function buildXmodemPacket(seq, dataSlice, blockSize, useCrc) {
  const headerByte = blockSize === 1024 ? STX : SOH;
  const trailerLen = useCrc ? 2 : 1;
  const pkt = Buffer.alloc(3 + blockSize + trailerLen, SUB);
  pkt[0] = headerByte;
  pkt[1] = seq & 0xff;
  pkt[2] = (0xff - (seq & 0xff)) & 0xff;
  dataSlice.copy(pkt, 3, 0, Math.min(dataSlice.length, blockSize));
  if (useCrc) {
    const crc = crc16Xmodem(pkt, 3, 3 + blockSize);
    pkt[3 + blockSize] = (crc >> 8) & 0xff;
    pkt[3 + blockSize + 1] = crc & 0xff;
  } else {
    pkt[3 + blockSize] = checksum8(pkt, 3, 3 + blockSize);
  }
  return pkt;
}

function buildYmodemHeaderPacket(filename, fileSize) {
  const pkt = Buffer.alloc(3 + 128 + 2, 0x00);
  pkt[0] = SOH;
  pkt[1] = 0x00;
  pkt[2] = 0xff;
  if (filename) {
    const mtimeOctal = Math.floor(Date.now() / 1000).toString(8);
    const meta = Buffer.from(`${filename}\0${fileSize} ${mtimeOctal} 100644\0`, 'utf8');
    meta.copy(pkt, 3, 0, Math.min(meta.length, 128));
  }
  const crc = crc16Xmodem(pkt, 3, 3 + 128);
  pkt[3 + 128] = (crc >> 8) & 0xff;
  pkt[3 + 128 + 1] = crc & 0xff;
  return pkt;
}

// ===== ZMODEM Helpers =====
function buildZmodemHexHeader(type, p0 = 0, p1 = 0, p2 = 0, p3 = 0) {
  const raw = Buffer.from([type & 0xff, p0 & 0xff, p1 & 0xff, p2 & 0xff, p3 & 0xff]);
  const crc = crc16Xmodem(raw);
  const full = Buffer.from([...raw, (crc >> 8) & 0xff, crc & 0xff]);
  const hex = full.toString('hex'); // lowercase per ZMODEM spec
  const suffix = type === ZFIN || type === ZRQINIT ? '\r\n' : '\r\n\x11';
  return Buffer.from(`**\x18B${hex}${suffix}`, 'latin1');
}

function zdleEscape(buf) {
  const out = [];
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (
      b === ZDLE ||
      b === 0x10 ||
      b === 0x11 ||
      b === 0x13 ||
      b === 0x90 ||
      b === 0x91 ||
      b === 0x93 ||
      b === 0x7f ||
      b === 0xff
    ) {
      out.push(ZDLE, b ^ 0x40);
    } else {
      out.push(b);
    }
  }
  return Buffer.from(out);
}

function buildZmodemSubpacket(dataBuf, frameEndByte) {
  const crcInput = Buffer.concat([dataBuf, Buffer.from([frameEndByte])]);
  const crc = crc16Xmodem(crcInput);
  const crcBuf = Buffer.from([(crc >> 8) & 0xff, crc & 0xff]);
  return Buffer.concat([zdleEscape(dataBuf), Buffer.from([ZDLE, frameEndByte]), zdleEscape(crcBuf)]);
}

function sanitizeFilename(name) {
  const base = path.basename(String(name || 'received.bin')).replace(/[^a-zA-Z0-9._-]/g, '_');
  return base || 'received.bin';
}

/**
 * Raw byte queue fed by SessionManager._rawTransferHook for clean async/await protocol state machines.
 */
class ByteStreamReader {
  constructor() {
    this.buf = Buffer.alloc(0);
    this.waiters = [];
    this.aborted = false;
    this.abortReason = '';
  }

  push(chunk) {
    if (this.aborted) return;
    this.buf = Buffer.concat([this.buf, chunk]);
    this._flush();
  }

  abort(reason = 'Transfer cancelled') {
    this.aborted = true;
    this.abortReason = reason;
    const list = this.waiters.splice(0);
    for (const w of list) {
      clearTimeout(w.timer);
      w.reject(new Error(reason));
    }
  }

  clear() {
    this.buf = Buffer.alloc(0);
  }

  _flush() {
    while (this.waiters.length > 0) {
      const w = this.waiters[0];
      if (w.predicate(this.buf)) {
        this.waiters.shift();
        clearTimeout(w.timer);
        const res = w.consume(this.buf);
        this.buf = res.rest;
        w.resolve(res.value);
      } else {
        break;
      }
    }
  }

  readBytes(count, timeoutMs = 10000) {
    if (this.aborted) return Promise.reject(new Error(this.abortReason));
    if (this.buf.length >= count) {
      const out = this.buf.subarray(0, count);
      this.buf = this.buf.subarray(count);
      return Promise.resolve(out);
    }
    return new Promise((resolve, reject) => {
      const w = {
        predicate: (b) => b.length >= count,
        consume: (b) => ({ value: b.subarray(0, count), rest: b.subarray(count) }),
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(w);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new Error(`Timeout waiting for ${count} byte(s)`));
        }, timeoutMs),
      };
      this.waiters.push(w);
    });
  }

  readByte(timeoutMs = 10000) {
    return this.readBytes(1, timeoutMs).then((b) => b[0]);
  }

  waitForRegex(regex, timeoutMs = 15000) {
    if (this.aborted) return Promise.reject(new Error(this.abortReason));
    const check = (b) => regex.exec(b.toString('latin1'));
    const existing = check(this.buf);
    if (existing) {
      const endIdx = existing.index + existing[0].length;
      this.buf = this.buf.subarray(endIdx);
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const w = {
        predicate: (b) => Boolean(check(b)),
        consume: (b) => {
          const m = check(b);
          return { value: m, rest: b.subarray(m.index + m[0].length) };
        },
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(w);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new Error(`Timeout waiting for protocol header (${regex})`));
        }, timeoutMs),
      };
      this.waiters.push(w);
    });
  }
}

class FileTransferManager {
  constructor({ eventBus, sessionManager, projectManager }) {
    this.eventBus = eventBus;
    this.sessionManager = sessionManager;
    this.projectManager = projectManager;
    this.activeBySession = new Map(); // sessionId -> { record, reader }
    this.history = [];
    fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
    if (this.eventBus) {
      this.eventBus.on('transfer_abort', ({ sessionId }) => {
        const active = this.activeBySession.get(sessionId);
        if (active) active.reader.abort('Session closed or disconnected');
      });
    }
  }

  list() {
    const downloads = [];
    try {
      for (const name of fs.readdirSync(DOWNLOADS_DIR)) {
        const full = path.join(DOWNLOADS_DIR, name);
        const st = fs.statSync(full);
        if (st.isFile()) {
          downloads.push({
            filename: name,
            size: st.size,
            updatedAt: st.mtime.toISOString(),
          });
        }
      }
    } catch {
      // ignore
    }
    downloads.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return {
      active: Array.from(this.activeBySession.values()).map((x) => x.record),
      history: this.history.slice(-20).reverse(),
      downloads: downloads.slice(0, 30),
    };
  }

  getDownloadPath(filename) {
    const safe = sanitizeFilename(filename);
    const full = path.join(DOWNLOADS_DIR, safe);
    if (!fs.existsSync(full)) throw new Error(`File not found: ${safe}`);
    return { full, filename: safe };
  }

  _emitProgress(record) {
    const elapsedSec = Math.max(0.05, (Date.now() - record.startedAt) / 1000);
    record.speedBps = Math.round(record.transferredBytes / elapsedSec);
    record.percent =
      record.totalBytes > 0
        ? Math.min(100, Math.round((record.transferredBytes / record.totalBytes) * 100))
        : record.status === 'completed'
          ? 100
          : 0;
    this.eventBus.emit('transfer_progress', { ...record });
  }

  cancel(sessionId) {
    const active = this.activeBySession.get(sessionId);
    if (!active) return { ok: false, message: 'No active file transfer on this session' };
    try {
      // Send 5x CAN + 5x BS to abort X/Y/ZMODEM cleanly
      this.sessionManager.writeRawBytes(
        sessionId,
        Buffer.from([CAN, CAN, CAN, CAN, CAN, 0x08, 0x08, 0x08, 0x08, 0x08])
      );
    } catch {
      // ignore
    }
    active.reader.abort('Cancelled by user');
    return { ok: true, id: active.record.id };
  }

  cancelAll() {
    for (const sid of Array.from(this.activeBySession.keys())) {
      this.cancel(sid);
    }
  }

  _resolveSendPath(filePath) {
    const proj = this.projectManager?.getActive();
    const rootDir = proj?.rootPath || ROOT_DIR;
    const candidate = path.isAbsolute(filePath) ? filePath : path.resolve(rootDir, filePath);
    if (!fs.existsSync(candidate)) throw new Error(`File not found: ${filePath}`);
    const realTarget = fs.realpathSync(candidate);
    const allowedRoots = [rootDir, DOWNLOADS_DIR].map((dir) => {
      try {
        return fs.realpathSync(dir);
      } catch {
        return path.resolve(dir);
      }
    });
    const isAllowed = allowedRoots.some(
      (root) => realTarget === root || realTarget.startsWith(root + path.sep)
    );
    if (!isAllowed) {
      throw new Error(`File path must be inside the active project or downloads directory: ${filePath}`);
    }
    return realTarget;
  }

  async sendFile(sessionId, { protocol = 'ymodem', filename = 'firmware.bin', contentBase64 = '', filePath = '', preCmd = '' } = {}) {
    if (this.activeBySession.has(sessionId)) {
      throw new Error(`Session ${sessionId} already has an active file transfer.`);
    }
    const proto = String(protocol || 'ymodem').toLowerCase();
    if (!['xmodem', 'xmodem-1k', 'ymodem', 'zmodem'].includes(proto)) {
      throw new Error(`Unsupported protocol: ${protocol}. Use xmodem, xmodem-1k, ymodem, or zmodem.`);
    }

    let fileBuf;
    let resolvedName = filename;
    if (filePath) {
      const fullPath = this._resolveSendPath(filePath);
      fileBuf = fs.readFileSync(fullPath);
      resolvedName = filename && filename !== 'firmware.bin' ? filename : path.basename(fullPath);
    } else if (contentBase64) {
      fileBuf = Buffer.from(String(contentBase64), 'base64');
    } else {
      throw new Error('Provide either contentBase64 or filePath to send.');
    }

    const safeName = sanitizeFilename(resolvedName);
    const reader = new ByteStreamReader();
    const record = {
      id: `xfer-${crypto.randomBytes(4).toString('hex')}`,
      sessionId,
      direction: 'send',
      protocol: proto,
      filename: safeName,
      totalBytes: fileBuf.length,
      transferredBytes: 0,
      percent: 0,
      block: 0,
      retries: 0,
      speedBps: 0,
      status: 'waiting_handshake',
      error: null,
      startedAt: Date.now(),
      finishedAt: null,
    };

    this.sessionManager.appendSystem(
      sessionId,
      `[XFER] Starting ${proto.toUpperCase()} send: "${safeName}" (${fileBuf.length} bytes)...`
    );

    this.sessionManager.attachRawTransfer(sessionId, (chunk) => reader.push(chunk));
    this.activeBySession.set(sessionId, { record, reader });
    this._emitProgress(record);

    if (preCmd && String(preCmd).trim()) {
      const cmdStr = String(preCmd).trim();
      this.sessionManager.appendSystem(sessionId, `[XFER] > ${cmdStr}`);
      this.sessionManager.writeRawBytes(sessionId, Buffer.from(`${cmdStr}\r\n`, 'utf8'));
    }

    try {
      if (proto === 'zmodem') {
        await this._sendZmodem(sessionId, fileBuf, safeName, reader, record);
      } else {
        await this._sendXYModem(sessionId, fileBuf, safeName, proto, reader, record);
      }
      record.status = 'completed';
      record.transferredBytes = fileBuf.length;
      record.finishedAt = Date.now();
      this._emitProgress(record);
      this.sessionManager.appendSystem(
        sessionId,
        `[XFER] ${proto.toUpperCase()} send COMPLETE: "${safeName}" (${fileBuf.length} bytes, ${(record.speedBps / 1024).toFixed(1)} KB/s)`
      );
      return { ...record };
    } catch (err) {
      record.status = err.message === 'Cancelled by user' ? 'cancelled' : 'error';
      record.error = err.message;
      record.finishedAt = Date.now();
      this._emitProgress(record);
      this.sessionManager.appendSystem(sessionId, `[XFER ERR] ${proto.toUpperCase()} send failed: ${err.message}`);
      throw err;
    } finally {
      this.activeBySession.delete(sessionId);
      this.sessionManager.detachRawTransfer(sessionId);
      this.history.push({ ...record });
      if (this.history.length > 50) this.history.shift();
    }
  }

  async _sendXYModem(sessionId, fileBuf, filename, proto, reader, record) {
    const isYmodem = proto === 'ymodem';
    const defaultBlockSize = proto === 'xmodem' ? 128 : 1024;

    // 1. Wait for receiver start byte ('C' for CRC-16, NAK for 8-bit checksum)
    let useCrc = true;
    const deadline = Date.now() + 30000;
    let gotStart = false;
    while (Date.now() < deadline) {
      const b = await reader.readByte(Math.max(500, deadline - Date.now()));
      if (b === CRC_REQ) {
        useCrc = true;
        gotStart = true;
        break;
      }
      if (b === NAK && !isYmodem) {
        useCrc = false;
        gotStart = true;
        break;
      }
      if (b === CAN) {
        throw new Error('Receiver aborted transfer (CAN)');
      }
    }
    if (!gotStart) throw new Error('Timed out waiting for receiver start signal (C / NAK)');

    record.status = 'transferring';
    this._emitProgress(record);

    // Helper: send a single block with up to 10 retries
    const sendPacketWithAck = async (pkt) => {
      for (let attempt = 0; attempt < 10; attempt++) {
        this.sessionManager.writeRawBytes(sessionId, pkt);
        const resp = await reader.readByte(10000);
        if (resp === ACK) return;
        if (resp === CAN) throw new Error('Receiver cancelled transfer (CAN)');
        record.retries += 1;
        this._emitProgress(record);
      }
      throw new Error('Too many NAK/retries sending block');
    };

    // 2. YMODEM Block 0 header (filename + exact size)
    if (isYmodem) {
      const hdr = buildYmodemHeaderPacket(filename, fileBuf.length);
      await sendPacketWithAck(hdr);
      // Wait for receiver 'C' to start data blocks
      const cByte = await reader.readByte(10000);
      if (cByte === CAN) throw new Error('Receiver rejected YMODEM file header (CAN)');
    }

    // 3. Stream data blocks
    let offset = 0;
    let seq = 1;
    let lastEmit = 0;
    while (offset < fileBuf.length || (fileBuf.length === 0 && seq === 1)) {
      const remaining = fileBuf.length - offset;
      const blockSize = isYmodem && remaining <= 128 ? 128 : defaultBlockSize;
      const slice = fileBuf.subarray(offset, offset + blockSize);
      const pkt = buildXmodemPacket(seq, slice, blockSize, useCrc);
      await sendPacketWithAck(pkt);
      offset += slice.length;
      record.block = seq;
      record.transferredBytes = Math.min(fileBuf.length, offset);
      seq = (seq + 1) & 0xff;
      const now = Date.now();
      if (now - lastEmit >= 120 || offset >= fileBuf.length) {
        lastEmit = now;
        this._emitProgress(record);
      }
      if (fileBuf.length === 0) break;
    }

    // 4. Send EOT (some YMODEM/U-Boot receivers NAK the first EOT and ACK the second)
    let eotAcked = false;
    for (let i = 0; i < 4; i++) {
      this.sessionManager.writeRawBytes(sessionId, Buffer.from([EOT]));
      const r = await reader.readByte(8000);
      if (r === ACK) {
        eotAcked = true;
        break;
      }
    }
    if (!eotAcked) throw new Error('Receiver did not ACK EOT');

    // 5. YMODEM closing empty Block 0 (end of batch)
    if (isYmodem) {
      try {
        const nextC = await reader.readByte(5000);
        if (nextC === CRC_REQ || nextC === NAK) {
          const endZero = buildYmodemHeaderPacket('', 0);
          await sendPacketWithAck(endZero);
        }
      } catch {
        // Some single-file bootloaders exit right after EOT ACK
      }
    }
  }

  async _sendZmodem(sessionId, fileBuf, filename, reader, record) {
    // 1. Send ZRQINIT and wait for ZRINIT (hex header **\x18B01...)
    this.sessionManager.writeRawBytes(sessionId, buildZmodemHexHeader(ZRQINIT));
    await reader.waitForRegex(/\*\*\x18B01[0-9a-fA-F]{12}/, 15000);

    record.status = 'transferring';
    this._emitProgress(record);

    // 2. Send ZFILE header + filename/size subpacket
    this.sessionManager.writeRawBytes(sessionId, buildZmodemHexHeader(ZFILE, 0, 0, 0, 0));
    const mtimeOctal = Math.floor(Date.now() / 1000).toString(8);
    const metaBuf = Buffer.from(`${filename}\0${fileBuf.length} ${mtimeOctal} 100644 0 1 ${fileBuf.length}\0`, 'utf8');
    this.sessionManager.writeRawBytes(sessionId, buildZmodemSubpacket(metaBuf, ZCRCW));

    // Wait for ZRPOS (hex header **\x18B09...)
    await reader.waitForRegex(/\*\*\x18B09[0-9a-fA-F]{12}/, 15000);

    // 3. Send ZDATA header + escaped 1024-byte subpackets
    this.sessionManager.writeRawBytes(sessionId, buildZmodemHexHeader(ZDATA, 0, 0, 0, 0));
    const chunkSize = 1024;
    let offset = 0;
    let blk = 0;
    let lastEmit = 0;
    while (offset < fileBuf.length) {
      const slice = fileBuf.subarray(offset, offset + chunkSize);
      const isLast = offset + slice.length >= fileBuf.length;
      const subpkt = buildZmodemSubpacket(slice, isLast ? ZCRCE : ZCRCG);
      this.sessionManager.writeRawBytes(sessionId, subpkt);
      offset += slice.length;
      blk += 1;
      record.block = blk;
      record.transferredBytes = offset;
      const now = Date.now();
      if (now - lastEmit >= 120 || isLast) {
        lastEmit = now;
        this._emitProgress(record);
      }
      await new Promise((r) => setTimeout(r, 4));
    }

    // 4. Send ZEOF with file size (little-endian 32-bit in header params)
    const len = fileBuf.length;
    this.sessionManager.writeRawBytes(
      sessionId,
      buildZmodemHexHeader(ZEOF, len & 0xff, (len >> 8) & 0xff, (len >> 16) & 0xff, (len >> 24) & 0xff)
    );
    await reader.waitForRegex(/\*\*\x18B01[0-9a-fA-F]{12}/, 10000);

    // 5. Send ZFIN -> wait ZFIN -> send OO
    this.sessionManager.writeRawBytes(sessionId, buildZmodemHexHeader(ZFIN));
    try {
      await reader.waitForRegex(/\*\*\x18B08[0-9a-fA-F]{12}/, 5000);
    } catch {
      // some receivers exit immediately
    }
    this.sessionManager.writeRawBytes(sessionId, Buffer.from('OO', 'ascii'));
  }

  async receiveFile(sessionId, { protocol = 'ymodem', filename = 'received.bin', preCmd = '' } = {}) {
    if (this.activeBySession.has(sessionId)) {
      throw new Error(`Session ${sessionId} already has an active file transfer.`);
    }
    const proto = String(protocol || 'ymodem').toLowerCase();
    if (!['xmodem', 'xmodem-1k', 'ymodem'].includes(proto)) {
      throw new Error(`Receive supports xmodem, xmodem-1k, or ymodem (got: ${protocol}).`);
    }

    const MAX_RETRIES = 20;
    const MAX_GARBAGE = 4096;
    const MAX_RECEIVE_BYTES = 64 * 1024 * 1024;
    const reader = new ByteStreamReader();
    const record = {
      id: `xfer-${crypto.randomBytes(4).toString('hex')}`,
      sessionId,
      direction: 'receive',
      protocol: proto,
      filename: sanitizeFilename(filename),
      totalBytes: 0,
      transferredBytes: 0,
      percent: 0,
      block: 0,
      retries: 0,
      speedBps: 0,
      status: 'waiting_handshake',
      error: null,
      startedAt: Date.now(),
      finishedAt: null,
    };

    this.sessionManager.appendSystem(sessionId, `[XFER] Waiting for ${proto.toUpperCase()} receive from board...`);
    this.sessionManager.attachRawTransfer(sessionId, (chunk) => reader.push(chunk));
    this.activeBySession.set(sessionId, { record, reader });
    this._emitProgress(record);

    if (preCmd && String(preCmd).trim()) {
      const cmdStr = String(preCmd).trim();
      this.sessionManager.appendSystem(sessionId, `[XFER] > ${cmdStr}`);
      this.sessionManager.writeRawBytes(sessionId, Buffer.from(`${cmdStr}\r\n`, 'utf8'));
    }

    try {
      const chunks = [];
      const isYmodem = proto === 'ymodem';
      let expectedSeq = isYmodem ? 0 : 1;
      let expectedSize = null;
      let started = false;

      // Poll with 'C' until sender starts transmitting
      let firstByte = null;
      for (let i = 0; i < 15; i++) {
        this.sessionManager.writeRawBytes(sessionId, Buffer.from([CRC_REQ]));
        try {
          firstByte = await reader.readByte(2000);
          if (firstByte === SOH || firstByte === STX || firstByte === EOT || firstByte === CAN) {
            started = true;
            break;
          }
        } catch {
          // retry 'C'
        }
      }
      if (!started) throw new Error('Timed out waiting for sender to transmit');

      record.status = 'transferring';
      this._emitProgress(record);

      let head = firstByte;
      let garbageBytes = 0;
      let lastEmit = 0;
      while (true) {
        if (head === CAN) throw new Error('Sender cancelled transfer (CAN)');
        if (head === EOT) {
          this.sessionManager.writeRawBytes(sessionId, Buffer.from([ACK]));
          if (isYmodem) {
            // Request closing empty Block 0
            this.sessionManager.writeRawBytes(sessionId, Buffer.from([CRC_REQ]));
            try {
              const closeHead = await reader.readByte(3000);
              if (closeHead === SOH || closeHead === STX) {
                const len = closeHead === STX ? 1024 : 128;
                await reader.readBytes(2 + len + 2, 5000);
                this.sessionManager.writeRawBytes(sessionId, Buffer.from([ACK]));
              }
            } catch {
              // ignore
            }
          }
          break;
        }
        if (head !== SOH && head !== STX) {
          garbageBytes += 1;
          if (garbageBytes > MAX_GARBAGE) {
            throw new Error('Too many unexpected bytes during receive');
          }
          head = await reader.readByte(10000);
          continue;
        }
        garbageBytes = 0;
        const blockSize = head === STX ? 1024 : 128;
        const body = await reader.readBytes(2 + blockSize + 2, 10000);
        const seq = body[0];
        const seqInv = body[1];
        const payload = body.subarray(2, 2 + blockSize);
        const rxCrc = (body[2 + blockSize] << 8) | body[2 + blockSize + 1];
        const calcCrc = crc16Xmodem(payload);

        if (((seq + seqInv) & 0xff) !== 0xff || rxCrc !== calcCrc) {
          record.retries += 1;
          if (record.retries > MAX_RETRIES) {
            throw new Error(`Too many CRC/framing retries (${MAX_RETRIES})`);
          }
          this.sessionManager.writeRawBytes(sessionId, Buffer.from([NAK]));
          head = await reader.readByte(10000);
          continue;
        }

        // Retransmitted previous block (e.g., lost ACK): ACK without duplicating payload
        if (seq === ((expectedSeq - 1) & 0xff)) {
          record.retries += 1;
          this.sessionManager.writeRawBytes(sessionId, Buffer.from([ACK]));
          head = await reader.readByte(10000);
          continue;
        }

        if (seq !== expectedSeq) {
          record.retries += 1;
          if (record.retries > MAX_RETRIES) {
            throw new Error(`Sequence mismatch (expected ${expectedSeq}, got ${seq})`);
          }
          this.sessionManager.writeRawBytes(sessionId, Buffer.from([NAK]));
          head = await reader.readByte(10000);
          continue;
        }

        if (isYmodem && seq === 0 && expectedSeq === 0) {
          const nul = payload.indexOf(0);
          if (nul > 0) {
            record.filename = sanitizeFilename(payload.subarray(0, nul).toString('utf8'));
            const rest = payload.subarray(nul + 1).toString('utf8');
            const sizeMatch = rest.match(/^(\d+)/);
            if (sizeMatch) {
              expectedSize = Number(sizeMatch[1]);
              if (expectedSize > MAX_RECEIVE_BYTES) {
                throw new Error(`Incoming file exceeds 64MB limit (${expectedSize} bytes)`);
              }
              record.totalBytes = expectedSize;
            }
          }
          expectedSeq = 1;
          this.sessionManager.writeRawBytes(sessionId, Buffer.from([ACK, CRC_REQ]));
          head = await reader.readByte(10000);
          continue;
        }

        if (record.transferredBytes + payload.length > MAX_RECEIVE_BYTES) {
          throw new Error('Received data exceeds 64MB limit');
        }
        chunks.push(Buffer.from(payload));
        record.block = seq;
        record.transferredBytes += payload.length;
        expectedSeq = (expectedSeq + 1) & 0xff;
        this.sessionManager.writeRawBytes(sessionId, Buffer.from([ACK]));
        const now = Date.now();
        if (now - lastEmit >= 120) {
          lastEmit = now;
          this._emitProgress(record);
        }
        head = await reader.readByte(10000);
      }

      let finalBuf = Buffer.concat(chunks);
      if (expectedSize !== null && expectedSize <= finalBuf.length) {
        finalBuf = finalBuf.subarray(0, expectedSize);
      }
      fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
      const outPath = path.join(DOWNLOADS_DIR, record.filename);
      fs.writeFileSync(outPath, finalBuf);

      record.status = 'completed';
      record.totalBytes = finalBuf.length;
      record.transferredBytes = finalBuf.length;
      record.finishedAt = Date.now();
      this._emitProgress(record);
      this.sessionManager.appendSystem(
        sessionId,
        `[XFER] ${proto.toUpperCase()} receive COMPLETE: saved "${record.filename}" (${finalBuf.length} bytes)`
      );
      return { ...record, downloadUrl: `/api/transfers/download/${encodeURIComponent(record.filename)}` };
    } catch (err) {
      record.status = err.message === 'Cancelled by user' ? 'cancelled' : 'error';
      record.error = err.message;
      record.finishedAt = Date.now();
      this._emitProgress(record);
      this.sessionManager.appendSystem(sessionId, `[XFER ERR] ${proto.toUpperCase()} receive failed: ${err.message}`);
      throw err;
    } finally {
      this.activeBySession.delete(sessionId);
      this.sessionManager.detachRawTransfer(sessionId);
      this.history.push({ ...record });
      if (this.history.length > 50) this.history.shift();
    }
  }
}

module.exports = { FileTransferManager, crc16Xmodem, DOWNLOADS_DIR };
