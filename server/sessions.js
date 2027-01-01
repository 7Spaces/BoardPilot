'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');
const { stripAnsi } = require('./analyzer');

const ROOT_DIR = path.resolve(__dirname, '..');
const BRIDGE_SCRIPT = path.join(ROOT_DIR, 'scripts', 'serial_bridge.py');
const PYTHON_BIN = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const DEFAULT_MAX_BUFFER = 10000;

function pad2(n) {
  return String(n).padStart(2, '0');
}
function pad3(n) {
  return String(n).padStart(3, '0');
}
function formatTimeMs(ts) {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
}
function formatFullMsTimestamp(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${formatTimeMs(ts)}`;
}
function sanitizeFilePart(name) {
  return String(name || 'session')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40) || 'session';
}

/**
 * Strip basic Telnet IAC negotiation bytes while replying WONT/DONT
 * so interactive shells behave cleanly without raw binary junk.
 */
function processTelnetBytes(buf, socket) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    if (buf[i] === 0xff && i + 1 < buf.length) {
      const cmd = buf[i + 1];
      if (cmd === 0xff) {
        out.push(0xff);
        i += 2;
        continue;
      }
      if ((cmd === 0xfb || cmd === 0xfc || cmd === 0xfd || cmd === 0xfe) && i + 2 < buf.length) {
        const opt = buf[i + 2];
        // Politely refuse WILL/DO negotiations we don't emulate
        if (socket && !socket.destroyed) {
          if (cmd === 0xfd) socket.write(Buffer.from([0xff, 0xfc, opt])); // DO -> WONT
          if (cmd === 0xfb) socket.write(Buffer.from([0xff, 0xfe, opt])); // WILL -> DONT
        }
        i += 3;
        continue;
      }
      if (cmd === 0xfa) {
        // Subnegotiation: skip until IAC SE (0xff 0xf0)
        let j = i + 2;
        while (j + 1 < buf.length && !(buf[j] === 0xff && buf[j + 1] === 0xf0)) j++;
        i = j + 2;
        continue;
      }
      i += 2;
      continue;
    }
    out.push(buf[i]);
    i++;
  }
  return Buffer.from(out);
}

/**
 * Built-in virtual embedded MCU simulator.
 * Reads live state from `<projectRoot>/build/firmware_state.json` (if present)
 * so editing source code + running Build + Flash actually fixes the simulated bug!
 */
class VirtualBoardRuntime {
  constructor(projectManager, emitData, mode = 'serial', onDisconnect = null, onRawData = null) {
    this.projectManager = projectManager;
    this.emitData = emitData;
    this.onRawData = onRawData;
    this.mode = mode;
    this.onDisconnect = onDisconnect;
    this.lineBuf = '';
    this.bootCount = 0;
    this.sensorReads = 0;
    this.ledState = false;
    this.timers = new Set();
    this.closed = false;
    this._xfer = null; // active virtual XMODEM/YMODEM/ZMODEM responder
    this._lastChar = '';
  }

  _sendRaw(buf) {
    if (this.closed) return;
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    if (typeof this.onRawData === 'function') {
      this.onRawData(b);
    } else {
      this.emitData(b.toString('utf8'));
    }
  }

  _getFirmwareState() {
    const project = this.projectManager.getActive();
    const fallback = {
      version: '1.0.0-buggy',
      i2cClockHz: 1000000,
      sensorAddr: '0x76',
      fixed: false,
      lastFlashedAt: null,
    };
    if (!project) return fallback;
    try {
      const stateFile = path.join(project.rootPath, 'build', 'firmware_state.json');
      if (fs.existsSync(stateFile)) {
        return { ...fallback, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) };
      }
      const cfgFile = path.join(project.rootPath, 'src', 'config.h');
      if (fs.existsSync(cfgFile)) {
        const content = fs.readFileSync(cfgFile, 'utf8');
        const match = content.match(/#define\s+I2C_CLOCK_HZ\s+(\d+)/);
        const hz = match ? Number(match[1]) : 1000000;
        return {
          ...fallback,
          i2cClockHz: hz,
          fixed: hz <= 400000,
          version: hz <= 400000 ? '1.0.1-fixed' : '1.0.0-buggy',
        };
      }
    } catch {
      // ignore
    }
    return fallback;
  }

  _send(text) {
    if (this.closed) return;
    this.emitData(text);
  }

  _later(ms, fn) {
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.closed) fn();
    }, ms);
    this.timers.add(t);
  }

  start() {
    this.boot();
  }

  boot() {
    this.bootCount++;
    const fw = this._getFirmwareState();

    if (this.mode === 'telnet') {
      this._send('\r\nBoardPilot Edge-Linux 6.6.12 (armv7l) - ttyS0 / telnet:2323\r\n');
      this._later(120, () => {
        this._send(`edge-node login: root (auto-authenticated virtual session)\r\n`);
        this._send(`[  0.420] eth0: link up, 100Mbps/Full, ip=192.168.10.42\r\n`);
        this._send(`[  0.815] mcu-bridge: fw=${fw.version} i2c_clk=${fw.i2cClockHz}Hz\r\n`);
        if (!fw.fixed) {
          this._send(`[  1.012] [ERROR] mcu-bridge: I2C NACK from sensor BME280@${fw.sensorAddr} at ${fw.i2cClockHz}Hz\r\n`);
        } else {
          this._send(`[  1.012] mcu-bridge: BME280@${fw.sensorAddr} online, SYSTEM_READY\r\n`);
        }
        this._send('root@edge-node:~# ');
      });
      return;
    }

    this._send(`\r\n=== BoardPilot Virtual MCU Boot #${this.bootCount} ===\r\n`);
    this._later(100, () => {
      this._send(`[INFO] Chip: ESP32-S3 (rev v0.2), Flash: 8MB, Heap free: 248192 B\r\n`);
      this._send(`[INFO] Firmware: ${fw.version}${fw.lastFlashedAt ? ` (flashed ${fw.lastFlashedAt})` : ''}\r\n`);
    });
    this._later(240, () => {
      this._send(`[INFO] Init I2C0 master @ ${fw.i2cClockHz} Hz (target BME280 @ ${fw.sensorAddr})\r\n`);
      if (!fw.fixed) {
        this._send(`[ERROR] I2C NACK timeout on addr ${fw.sensorAddr} (clock ${fw.i2cClockHz}Hz > max 400000Hz!)\r\n`);
        this._send(`[WARN] Sensor init failed. Retrying in fallback mode or fix I2C_CLOCK_HZ in src/config.h\r\n`);
        this._send(`mcu> `);
      } else {
        this._send(`[INFO] BME280 chip_id=0x60 verified (temp=24.8C, hum=48.2%, press=1013.1hPa)\r\n`);
        this._send(`[INFO] SYSTEM_READY\r\n`);
        this._send(`mcu> `);
      }
    });
  }

  write(data) {
    if (this.closed) return;
    if (this._ubootWaiting) {
      this._ubootWaiting = false;
      if (this._ubootTimer) clearTimeout(this._ubootTimer);
      this.lineBuf = '';
      this._send('\r\n=> ');
      return;
    }
    const str = String(data);
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (ch === '\x03') {
        this.lineBuf = '';
        this._send('^C\r\n' + (this.mode === 'telnet' ? 'root@edge-node:~# ' : 'mcu> '));
        continue;
      }
      if (ch === '\r' || ch === '\n') {
        if (ch === '\n' && this._lastChar === '\r') {
          this._lastChar = ch;
          continue;
        }
        this._lastChar = ch;
        const cmd = this.lineBuf.trim();
        this.lineBuf = '';
        this._send('\r\n');
        if (cmd) this._handleCommand(cmd);
        else this._prompt();
        continue;
      }
      this._lastChar = ch;
      if (ch === '\x7f' || ch === '\b') {
        if (this.lineBuf.length > 0) this.lineBuf = this.lineBuf.slice(0, -1);
        continue;
      }
      this.lineBuf += ch;
    }
  }

  _prompt() {
    if (this._suppressPromptOnce) return;
    this._send(this.mode === 'telnet' ? 'root@edge-node:~# ' : 'mcu> ');
  }

  _handleCommand(cmd) {
    const markerMatch = cmd.match(/^([\s\S]*?);\s*printf\s+'[^']*(__BP_END_[a-z0-9]+__)[^']*'\s+.*$/i);
    if (markerMatch) {
      const inner = markerMatch[1].trim();
      const token = markerMatch[2];
      let rc = 0;
      if (/not_exist|nonexistent|false/i.test(inner)) {
        this._send(`cat: /proc/not_exist: No such file or directory\r\n`);
        rc = 1;
      } else {
        this._suppressPromptOnce = true;
        this._handleCommand(inner);
        this._suppressPromptOnce = false;
      }
      this._send(`\r\n${token}:${rc}\r\n`);
      this._prompt();
      return;
    }

    const fw = this._getFirmwareState();
    const low = cmd.toLowerCase();

    if (low === 'help' || low === '?') {
      this._send(
        this.mode === 'telnet'
          ? 'Commands: status, dmesg, sensor read, ifconfig, reboot, led on, led off, help\r\n'
          : 'Commands: help, status, sensor read, dmesg, led on, led off, crash, reboot, version\r\n'
      );
      this._prompt();
      return;
    }

    if (low === 'version') {
      this._send(`Firmware: ${fw.version} | I2C_CLOCK_HZ=${fw.i2cClockHz}\r\n`);
      this._prompt();
      return;
    }

    if (low === 'status') {
      this._send(
        `[STATUS] fw=${fw.version} | boots=${this.bootCount} | i2c_clk=${fw.i2cClockHz}Hz | sensor=${fw.fixed ? 'OK' : 'NACK_ERROR'} | led=${this.ledState ? 'ON' : 'OFF'} | heap=246016B\r\n`
      );
      if (fw.fixed) this._send('[INFO] SYSTEM_READY\r\n');
      this._prompt();
      return;
    }

    if (low === 'sensor read' || low === 'sensor') {
      this.sensorReads++;
      if (!fw.fixed) {
        this._send(`[ERROR] I2C NACK timeout reading BME280@${fw.sensorAddr} at ${fw.i2cClockHz}Hz (expected <= 400000Hz)\r\n`);
      } else {
        const temp = (24.5 + (this.sensorReads % 5) * 0.2).toFixed(1);
        const hum = (48.0 + (this.sensorReads % 4) * 0.5).toFixed(1);
        this._send(`[SENSOR] BME280 temp=${temp}C hum=${hum}% press=1013.2hPa (read #${this.sensorReads})\r\n`);
      }
      this._prompt();
      return;
    }

    if (low === 'dmesg') {
      this._send(`[  0.102] boot: power-on reset\r\n`);
      this._send(`[  0.340] i2c0: configured clock=${fw.i2cClockHz}Hz\r\n`);
      if (!fw.fixed) {
        this._send(`[  0.415] [ERROR] i2c0: NACK timeout from ${fw.sensorAddr} (check I2C_CLOCK_HZ in src/config.h)\r\n`);
      } else {
        this._send(`[  0.415] bme280: probe succeeded, SYSTEM_READY\r\n`);
      }
      this._prompt();
      return;
    }

    if (low === 'ifconfig') {
      this._send('eth0: inet 192.168.10.42/24 up running | rx=1842 pkts tx=923 pkts\r\n');
      this._prompt();
      return;
    }

    if (low === 'led on') {
      this.ledState = true;
      this._send('[GPIO] User LED (GPIO2) -> ON\r\n');
      this._prompt();
      return;
    }

    if (low === 'led off') {
      this.ledState = false;
      this._send('[GPIO] User LED (GPIO2) -> OFF\r\n');
      this._prompt();
      return;
    }

    if (low === 'crash') {
      this._send('[CRITICAL] Guru Meditation Error: Core 0 panic (LoadProhibited) at PC=0x400d2a1c\r\n');
      this._send('Backtrace: 0x400d2a1c:0x3ffb1f00 0x400d1884:0x3ffb1f20\r\n');
      this._later(350, () => this.boot());
      return;
    }

    if (low === 'reboot-uboot') {
      this._send('\r\nU-Boot 2024.04 (BoardPilot Virtual Target)\r\n');
      this._send('DRAM:  512 MiB\r\nSF: Detected w25q128 with page size 256 Bytes\r\n');
      this._send('Hit any key to stop autoboot:  2 ');
      this._ubootWaiting = true;
      this._ubootTimer = setTimeout(() => {
        this.timers.delete(this._ubootTimer);
        if (this._ubootWaiting && !this.closed) {
          this._ubootWaiting = false;
          this._send('\r\nBooting default image...\r\n');
          this.boot();
        }
      }, 1500);
      this.timers.add(this._ubootTimer);
      return;
    }

    if (low === 'hexframe') {
      this._sendRaw(Buffer.from([0xaa, 0x55, 0x01, 0x04, 0x12, 0x34, 0x56, 0x78, 0x0d, 0x0a]));
      return;
    }

    if (low.startsWith('loadx') || low.startsWith('loady')) {
      const isY = low.startsWith('loady');
      this._send(`## Ready for binary (${isY ? 'ymodem' : 'xmodem'}) download...\r\n`);
      this._xfer = {
        mode: isY ? 'ymodem' : 'xmodem',
        buf: Buffer.alloc(0),
        gotHeader: !isY,
        bytesReceived: 0,
        filename: 'firmware.bin',
        blocks: 0,
        done: false,
      };
      this._later(30, () => {
        if (this._xfer && !this._xfer.done) this._sendRaw(Buffer.from([0x43])); // 'C'
      });
      return;
    }

    if (low === 'rz' || low.startsWith('rz ')) {
      this._send('rz waiting to receive.\r\n');
      this._xfer = { mode: 'zmodem', buf: Buffer.alloc(0), bytesReceived: 0, done: false };
      // Send standard ZRINIT hex header: **\x18B0100000023be50\r\n
      this._later(30, () => {
        if (this._xfer && !this._xfer.done) {
          this._sendRaw(Buffer.from('**\x18B0100000023be50\r\n\x11', 'latin1'));
        }
      });
      return;
    }

    if (low === 'disconnect') {
      this._send('[INFO] Simulating cable/link disconnect...\r\n');
      this.close();
      if (typeof this.onDisconnect === 'function') this.onDisconnect();
      return;
    }

    if (low === 'reboot' || low === 'reset') {
      this._send('[INFO] Rebooting target...\r\n');
      this._later(220, () => this.boot());
      return;
    }

    this._send(`OK (echo): ${cmd}\r\n`);
    this._prompt();
  }

  writeRaw(buf) {
    if (this.closed) return;
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    if (!this._xfer || this._xfer.done) {
      if (this._zmodemDrainOO && b.toString('ascii') === 'OO') {
        this._zmodemDrainOO = false;
        return;
      }
      this._zmodemDrainOO = false;
      this.write(b.toString('utf8'));
      return;
    }

    const x = this._xfer;
    if (x.mode === 'xmodem' || x.mode === 'ymodem') {
      x.buf = Buffer.concat([x.buf, b]);
      while (x.buf.length > 0 && !x.done) {
        const first = x.buf[0];
        if (first === 0x18) {
          // CAN abort
          x.done = true;
          this._xfer = null;
          this._send('\r\n[INFO] Transfer cancelled.\r\n');
          this._prompt();
          return;
        }
        if (first === 0x04) {
          // EOT
          x.buf = x.buf.subarray(1);
          this._sendRaw(Buffer.from([0x06])); // ACK
          if (x.mode === 'ymodem') {
            this._later(15, () => this._sendRaw(Buffer.from([0x43]))); // 'C' for closing empty block 0
            x.expectClosingZero = true;
          } else {
            x.done = true;
            const total = x.bytesReceived;
            this._xfer = null;
            this._later(20, () => {
              this._send(`\r\n## Total Size = ${total} Bytes (XMODEM OK)\r\n`);
              this._prompt();
            });
          }
          return;
        }
        if (first === 0x01 || first === 0x02) {
          const dataLen = first === 0x02 ? 1024 : 128;
          const pktLen = 3 + dataLen + 2; // SOH/STX + seq + ~seq + data + CRC16
          if (x.buf.length < pktLen) return; // wait for rest of packet
          const pkt = x.buf.subarray(0, pktLen);
          x.buf = x.buf.subarray(pktLen);
          const seq = pkt[1];
          const payload = pkt.subarray(3, 3 + dataLen);

          if (x.mode === 'ymodem' && seq === 0 && !x.gotHeader) {
            x.gotHeader = true;
            const nul = payload.indexOf(0);
            if (nul > 0) x.filename = payload.subarray(0, nul).toString('utf8');
            this._sendRaw(Buffer.from([0x06, 0x43])); // ACK + 'C'
          } else if (x.mode === 'ymodem' && seq === 0 && x.expectClosingZero) {
            this._sendRaw(Buffer.from([0x06])); // ACK closing batch
            x.done = true;
            const fname = x.filename;
            const total = x.bytesReceived;
            this._xfer = null;
            this._later(20, () => {
              this._send(`\r\n## YMODEM Received "${fname}" (${total} Bytes)\r\n`);
              this._prompt();
            });
            return;
          } else {
            x.blocks += 1;
            x.bytesReceived += dataLen;
            this._sendRaw(Buffer.from([0x06])); // ACK
          }
          continue;
        }
        // Discard unknown preamble byte
        x.buf = x.buf.subarray(1);
      }
      return;
    }

    if (x.mode === 'zmodem') {
      x.buf = Buffer.concat([x.buf, b]);
      const str = x.buf.toString('latin1');
      if (str.includes('**\x18B08')) {
        // ZFIN received -> reply ZFIN and finish
        x.done = true;
        const total = x.bytesReceived;
        this._xfer = null;
        this._zmodemDrainOO = true;
        this._sendRaw(Buffer.from('**\x18B0800000000022d\r\n', 'latin1'));
        this._later(30, () => {
          this.lineBuf = '';
          this._send(`\r\n[ZMODEM] Received ${total} bytes OK\r\n`);
          this._prompt();
        });
      } else if (str.includes('**\x18B0b')) {
        // ZEOF -> reply ZRINIT
        x.buf = Buffer.alloc(0);
        this._sendRaw(Buffer.from('**\x18B0100000023be50\r\n\x11', 'latin1'));
      } else if (str.includes('**\x18B04') || str.includes('*\x18A\x04')) {
        // ZFILE -> reply ZRPOS (offset 0)
        x.buf = Buffer.alloc(0);
        this._sendRaw(Buffer.from('**\x18B0900000000a87c\r\n\x11', 'latin1'));
      } else if (str.includes('**\x18B0a') || str.includes('*\x18A\x0a')) {
        // ZDATA -> count data bytes and reply ZACK if ZCRCW/ZCRCE
        x.bytesReceived += Math.max(0, b.length - 16);
      } else {
        x.bytesReceived += b.length;
      }
    }
  }

  close() {
    this.closed = true;
    this._xfer = null;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }
}

class RingBuffer {
  constructor(capacity = DEFAULT_MAX_BUFFER) {
    this.capacity = Math.max(16, Number(capacity) || DEFAULT_MAX_BUFFER);
    this._buf = new Array(this.capacity);
    this._head = 0;
    this._size = 0;
  }

  get length() {
    return this._size;
  }

  setCapacity(cap) {
    const nextCap = Math.max(16, Number(cap) || DEFAULT_MAX_BUFFER);
    if (nextCap === this.capacity) return;
    const all = this.toArray();
    const keep = all.length > nextCap ? all.slice(all.length - nextCap) : all;
    this.capacity = nextCap;
    this._buf = new Array(nextCap);
    for (let i = 0; i < keep.length; i++) this._buf[i] = keep[i];
    this._head = 0;
    this._size = keep.length;
  }

  push(item) {
    const idx = (this._head + this._size) % this.capacity;
    this._buf[idx] = item;
    if (this._size < this.capacity) {
      this._size += 1;
    } else {
      this._head = (this._head + 1) % this.capacity;
    }
  }

  get(i) {
    if (i < 0 || i >= this._size) return undefined;
    return this._buf[(this._head + i) % this.capacity];
  }

  first() {
    return this._size > 0 ? this._buf[this._head] : undefined;
  }

  last() {
    return this._size > 0 ? this._buf[(this._head + this._size - 1) % this.capacity] : undefined;
  }

  clear() {
    this._buf = new Array(this.capacity);
    this._head = 0;
    this._size = 0;
  }

  slice(start = 0, end = this._size) {
    const len = this._size;
    const s = start < 0 ? Math.max(0, len + start) : Math.min(len, start);
    const e = end === undefined ? len : (end < 0 ? Math.max(0, len + end) : Math.min(len, end));
    if (e <= s) return [];
    const out = new Array(e - s);
    for (let i = s; i < e; i++) {
      out[i - s] = this._buf[(this._head + i) % this.capacity];
    }
    return out;
  }

  toArray() {
    return this.slice(0, this._size);
  }

  findIndexAfterSeq(sinceSeq) {
    if (this._size === 0) return 0;
    if (!sinceSeq || sinceSeq <= 0) return 0;
    const firstSeq = this.first().seq;
    const lastSeq = this.last().seq;
    if (sinceSeq >= lastSeq) return this._size;
    const approxIdx = Math.max(0, sinceSeq - firstSeq + 1);
    if (
      approxIdx < this._size &&
      this.get(approxIdx).seq > sinceSeq &&
      (approxIdx === 0 || this.get(approxIdx - 1).seq <= sinceSeq)
    ) {
      return approxIdx;
    }
    let lo = 0;
    let hi = this._size;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.get(mid).seq <= sinceSeq) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  countAfterSeq(sinceSeq) {
    return Math.max(0, this._size - this.findIndexAfterSeq(sinceSeq));
  }

  sliceAfterSeq(sinceSeq, limit = Infinity) {
    if (this._size === 0) return [];
    const start = this.findIndexAfterSeq(sinceSeq);
    if (start >= this._size) return [];
    const end = Number.isFinite(limit) ? Math.min(this._size, start + Math.max(0, limit)) : this._size;
    return this.slice(start, end);
  }
}

class SessionManager {
  constructor(eventBus, projectManager, settingsManager = null) {
    this.eventBus = eventBus;
    this.projectManager = projectManager;
    this.settingsManager = settingsManager;
    this.sessions = new Map(); // id -> session
    this.waiters = new Set(); // active waitFor promises
    this.cursors = new Map(); // `${cursorId}:${sessionId}` -> lastSeq
    this.triggers = new Map(); // id -> trigger config
    this.controlMode = 'collaborative'; // 'manual' | 'collaborative' | 'autopilot'
  }

  _getSettings() {
    if (this.settingsManager) return this.settingsManager.get();
    return {
      logDir: path.join(ROOT_DIR, 'logs'),
      autoSaveLogs: true,
      maxBufferLines: DEFAULT_MAX_BUFFER,
      showTimestamps: true,
    };
  }

  _initLogFile(s) {
    const cfg = this._getSettings();
    if (!cfg.autoSaveLogs || !cfg.logDir) return;
    try {
      fs.mkdirSync(cfg.logDir, { recursive: true });
      const d = new Date();
      const stamp = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
      const fname = `${sanitizeFilePart(s.name)}-${s.id}-${stamp}.log`;
      s.logFile = path.join(cfg.logDir, fname);
      s.logStream = fs.createWriteStream(s.logFile, { flags: 'a', encoding: 'utf8' });
      s.logStream.on('error', () => {
        s.logStream = null;
      });
    } catch (err) {
      console.error('[sessions] Failed to open log file:', err.message);
      s.logFile = null;
      s.logStream = null;
    }
  }

  _appendDiskLog(s, entry) {
    const cfg = this._getSettings();
    if (!cfg.autoSaveLogs) return;
    if (!s.logStream && cfg.logDir) {
      this._initLogFile(s);
    }
    if (!s.logStream) return;
    const clean = stripAnsi(entry.text);
    const stamp = formatFullMsTimestamp(entry.ts);
    const tag = entry.source.toUpperCase();
    const lines = clean.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (i === lines.length - 1 && line === '') continue;
      s.logStream.write(`[${stamp}] [${tag}] ${line}\n`);
    }
  }

  _closeLogStream(s) {
    if (s.logStream) {
      try {
        s.logStream.end();
      } catch {
        // ignore
      }
      s.logStream = null;
    }
  }

  listPorts() {
    return new Promise((resolve) => {
      const py = spawn(PYTHON_BIN, [BRIDGE_SCRIPT, 'list'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      py.stdout.on('data', (d) => (out += d.toString()));
      py.on('close', () => {
        let parsed = { backend: 'none', ports: [] };
        try {
          parsed = JSON.parse(out.trim());
        } catch {
          // fallback empty
        }
        const virtualPorts = [
          {
            path: 'VIRTUAL://UART0',
            description: 'Virtual Embedded MCU (Demo Board Simulator)',
            manufacturer: 'BoardPilot',
            hwid: 'VIRTUAL-MCU-0',
            backend: 'virtual',
            virtual: true,
          },
          {
            path: 'VIRTUAL://UART1',
            description: 'Virtual Secondary UART (Aux Sensor Bus)',
            manufacturer: 'BoardPilot',
            hwid: 'VIRTUAL-MCU-1',
            backend: 'virtual',
            virtual: true,
          },
        ];
        resolve({
          backend: parsed.backend,
          ports: [...virtualPorts, ...(parsed.ports || [])],
        });
      });
      py.on('error', () => {
        resolve({
          backend: 'virtual-only',
          ports: [
            {
              path: 'VIRTUAL://UART0',
              description: 'Virtual Embedded MCU (Demo Board Simulator)',
              manufacturer: 'BoardPilot',
              hwid: 'VIRTUAL-MCU-0',
              backend: 'virtual',
              virtual: true,
            },
          ],
        });
      });
    });
  }

  list() {
    return Array.from(this.sessions.values()).map((s) => this._publicView(s));
  }

  get(id) {
    const s = this.sessions.get(id);
    return s ? this._publicView(s) : null;
  }

  _getActiveLock(s) {
    if (!s || !s.controlLock) return null;
    if (s.controlLock.expiresAt && Date.now() > s.controlLock.expiresAt) {
      s.controlLock = null;
      return null;
    }
    return s.controlLock;
  }

  getControlMode() {
    return { mode: this.controlMode };
  }

  setControlMode(mode) {
    const normalized = String(mode || '').toLowerCase();
    if (!['manual', 'collaborative', 'autopilot'].includes(normalized)) {
      throw new Error(`Invalid control mode: ${mode}. Expected manual, collaborative, or autopilot.`);
    }
    this.controlMode = normalized;
    if (normalized === 'manual') {
      for (const s of this.sessions.values()) {
        if (s.controlLock && s.controlLock.owner === 'ai') {
          s.controlLock = null;
          this._pushEntry(s, 'system', '[SYS] Switched to Manual mode: released AI session lock.\r\n');
          this._emitSessionUpdate(s);
        }
      }
    }
    this.eventBus.emit('control_mode_changed', { mode: this.controlMode });
    return { ok: true, mode: this.controlMode };
  }

  takeControl(id, options = {}) {
    const owner = options.owner === 'user' ? 'user' : 'ai';
    const reason = String(options.reason || (owner === 'ai' ? 'AI debugging operation' : 'User manual override'));
    const ttlMs = options.ttlMs !== undefined ? Number(options.ttlMs) : 120000;
    const force = Boolean(options.force);

    if (owner === 'ai' && this.controlMode === 'manual') {
      throw new Error('Cannot acquire AI control in Manual mode. Switch to Collaborative or Autopilot first.');
    }

    const targets = (!id || id === '*')
      ? Array.from(this.sessions.values())
      : [this.sessions.get(id)].filter(Boolean);

    if (targets.length === 0) {
      throw new Error(id && id !== '*' ? `Session not found: ${id}` : 'No active sessions available to lock.');
    }

    const results = [];
    for (const s of targets) {
      const existing = this._getActiveLock(s);
      if (existing && existing.owner !== owner && !force) {
        throw new Error(`Session ${s.id} is already locked by ${existing.owner} (${existing.reason}).`);
      }
      const now = Date.now();
      s.controlLock = {
        owner,
        reason,
        acquiredAt: now,
        expiresAt: ttlMs > 0 ? now + ttlMs : null,
      };
      this._pushEntry(s, 'system', `[SYS] Control lock acquired by ${owner.toUpperCase()}: ${reason}\r\n`);
      this._emitSessionUpdate(s);
      results.push({ sessionId: s.id, lock: s.controlLock });
    }

    return { ok: true, mode: this.controlMode, locks: results };
  }

  releaseControl(id, options = {}) {
    const owner = options.owner;
    const force = Boolean(options.force);
    const targets = (!id || id === '*')
      ? Array.from(this.sessions.values())
      : [this.sessions.get(id)].filter(Boolean);

    if (targets.length === 0) {
      throw new Error(id && id !== '*' ? `Session not found: ${id}` : 'No active sessions.');
    }

    const released = [];
    for (const s of targets) {
      const existing = this._getActiveLock(s);
      if (existing && owner && existing.owner !== owner && !force) {
        throw new Error(`Cannot release lock held by ${existing.owner} without force.`);
      }
      if (existing) {
        s.controlLock = null;
        this._pushEntry(s, 'system', `[SYS] Control lock released.\r\n`);
        this._emitSessionUpdate(s);
        released.push(s.id);
      }
    }

    return { ok: true, mode: this.controlMode, released };
  }

  _publicView(s) {
    return {
      id: s.id,
      name: s.name,
      type: s.type,
      status: s.status,
      config: s.config,
      txBytes: s.txBytes,
      rxBytes: s.rxBytes,
      lastSeq: s.seq,
      bufferLength: s.buffer.length,
      logFile: s.logFile || null,
      createdAt: s.createdAt,
      lastActivityAt: s.lastActivityAt,
      lastError: s.lastError,
      pausedForFlash: s.pausedForFlash,
      controlLock: this._getActiveLock(s),
      transferActive: Boolean(s._rawTransferHook),
      periodic: s._periodic
        ? {
            active: true,
            data: s._periodic.data,
            intervalMs: s._periodic.intervalMs,
            lineEnding: s._periodic.lineEnding,
            hex: s._periodic.hex,
            sentCount: s._periodic.sentCount,
            maxCount: s._periodic.maxCount,
          }
        : { active: false },
    };
  }

  getLastSeq(id) {
    const s = this.sessions.get(id);
    return s ? s.seq : 0;
  }

  _handleIncomingRaw(session, rawBuf) {
    const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
    if (!buf.length) return;
    if (typeof session._rawTransferHook === 'function') {
      session.rxBytes += buf.length;
      session.lastActivityAt = Date.now();
      session._rawTransferHook(buf);
      return;
    }
    const text = session.decoder ? session.decoder.write(buf) : buf.toString('utf8');
    this._pushEntry(session, 'device', text, buf);
  }

  _pushEntry(s, source, text, rawBuf = null) {
    const hasRaw = Buffer.isBuffer(rawBuf) && rawBuf.length > 0;
    if (!text && !hasRaw) return null;
    s.seq += 1;
    const ts = Date.now();
    const strText = String(text || '');
    const cleanLen = Buffer.byteLength(stripAnsi(strText), 'utf8');
    const entry = {
      seq: s.seq,
      ts,
      tsStr: formatTimeMs(ts),
      source, // 'device' | 'user' | 'ai' | 'system'
      text: strText,
    };
    if (source !== 'system') {
      const b = hasRaw ? rawBuf : Buffer.from(strText, 'utf8');
      if (b.length > 0 && b.length <= 16384) {
        entry.hex = b.toString('hex');
      }
    }
    Object.defineProperty(entry, '_bytes', { value: cleanLen, enumerable: false });
    const maxBuf = this._getSettings().maxBufferLines || DEFAULT_MAX_BUFFER;
    if (!(s.buffer instanceof RingBuffer)) {
      const rb = new RingBuffer(maxBuf);
      if (Array.isArray(s.buffer)) {
        for (const item of s.buffer) rb.push(item);
      }
      s.buffer = rb;
    } else if (s.buffer.capacity !== maxBuf) {
      s.buffer.setCapacity(maxBuf);
    }
    s.buffer.push(entry);
    if (source === 'device') {
      s.rxBytes += hasRaw ? rawBuf.length : Buffer.byteLength(entry.text, 'utf8');
    } else if (source === 'user' || source === 'ai') {
      s.txBytes += hasRaw ? rawBuf.length : Buffer.byteLength(entry.text, 'utf8');
    }
    s.lastActivityAt = ts;

    this._appendDiskLog(s, entry);
    if (source === 'device') {
      const clean = stripAnsi(entry.text);
      if (/(?:^|\r|\n)\s*(?:[\w.-]+@[\w.-]+:[^#$\r\n]*[#$]|root@[^#\r\n]*#|~?#)\s*$/.test(clean)) {
        s.detectedShell = 'linux';
      } else if (/(?:^|\r|\n)\s*(?:=>|U-Boot>|uboot>|boot>)\s*$/.test(clean)) {
        s.detectedShell = 'uboot';
      } else if (/(?:^|\r|\n)\s*msh\s*\/?>\s*$/.test(clean)) {
        s.detectedShell = 'msh';
      } else if (/(?:^|\r|\n)\s*mcu>\s*$/.test(clean)) {
        s.detectedShell = 'mcu';
      }
    }
    this.eventBus.emit('session_data', { sessionId: s.id, entry });
    this._checkWaiters(s.id, entry);
    if (source === 'device') {
      this._runTriggers(s, entry);
    }
    return entry;
  }

  appendSystem(id, message) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);
    return this._pushEntry(s, 'system', `${message}\r\n`);
  }

  _emitSessionUpdate(s) {
    this.eventBus.emit('session_updated', this._publicView(s));
  }

  openSerial(config = {}) {
    const port = String(config.port || 'VIRTUAL://UART0').trim();
    const isVirtual = port.toUpperCase().startsWith('VIRTUAL://');
    const baudRate = Number(config.baudRate || 115200);
    const dataBits = Number(config.dataBits || 8);
    const parity = String(config.parity || 'N').toUpperCase();
    const stopBits = Number(config.stopBits || 1);
    const name = String(config.name || (isVirtual ? `Virtual ${port.replace('VIRTUAL://', '')}` : path.basename(port)));

    const id = config.id || `ser-${crypto.randomBytes(3).toString('hex')}`;
    const session = {
      id,
      name,
      type: isVirtual ? 'virtual-serial' : 'serial',
      status: 'connecting',
      config: { port, baudRate, dataBits, parity, stopBits },
      buffer: new RingBuffer(this._getSettings().maxBufferLines || DEFAULT_MAX_BUFFER),
      seq: 0,
      txBytes: 0,
      rxBytes: 0,
      logFile: null,
      logStream: null,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      lastError: null,
      pausedForFlash: false,
      handle: null,
    };

    this._initLogFile(session);
    this.sessions.set(id, session);
    this._connectSerial(session);
    return this._publicView(session);
  }

  _connectSerial(session) {
    if (session.type === 'virtual-serial') {
      const runtime = new VirtualBoardRuntime(
        this.projectManager,
        (text) => this._pushEntry(session, 'device', text, Buffer.from(String(text), 'utf8')),
        'serial',
        () => {
          if (session.status !== 'closed' && session.status !== 'disconnected' && !session.pausedForFlash) {
            session.handle = null;
            session.status = 'disconnected';
            this._pushEntry(session, 'system', '[SYS] Serial disconnected. Press Enter to reconnect...\r\n');
            this._emitSessionUpdate(session);
          }
        },
        (rawBuf) => this._handleIncomingRaw(session, rawBuf)
      );
      session.handle = runtime;
      session.status = 'connected';
      session.lastError = null;
      this._pushEntry(session, 'system', `[SYS] Connected virtual serial ${session.config.port} @ ${session.config.baudRate} 8N1\r\n`);
      this._emitSessionUpdate(session);
      runtime.start();
      return;
    }

    const { port, baudRate, dataBits, parity, stopBits } = session.config;
    const proc = spawn(
      PYTHON_BIN,
      [BRIDGE_SCRIPT, 'open', port, String(baudRate), String(dataBits), parity, String(stopBits)],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );
    session.handle = proc;
    session.decoder = new StringDecoder('utf8');
    session.status = 'connected';
    session.lastError = null;
    this._pushEntry(session, 'system', `[SYS] Opened serial ${port} @ ${baudRate} ${dataBits}${parity}${stopBits}\r\n`);
    this._emitSessionUpdate(session);

    proc.stdout.on('data', (chunk) => {
      this._handleIncomingRaw(session, chunk);
    });

    proc.stdin.on('error', () => {
      // ignore EPIPE race if bridge exited
    });

    proc.stderr.on('data', (chunk) => {
      const msg = chunk.toString('utf8').trim();
      if (msg) {
        session.lastError = msg;
        this._pushEntry(session, 'system', `[SERIAL ERR] ${msg}\r\n`);
      }
    });

    proc.on('close', (code) => {
      if (session.handle !== proc) return;
      if (session.decoder) {
        const rem = session.decoder.end();
        if (rem) this._pushEntry(session, 'device', rem);
      }
      session.handle = null;
      if (!session.pausedForFlash && session.status !== 'closed') {
        session.status = 'disconnected';
        this._pushEntry(session, 'system', `[SYS] Serial disconnected (code ${code}). Press Enter to reconnect...\r\n`);
        this._emitSessionUpdate(session);
      }
    });

    proc.on('error', (err) => {
      if (session.handle !== proc) return;
      session.lastError = err.message;
      session.status = 'error';
      this._pushEntry(session, 'system', `[SYS ERR] Failed to start serial bridge: ${err.message}. Press Enter to retry...\r\n`);
      this._emitSessionUpdate(session);
    });
  }

  openTelnet(config = {}) {
    const host = String(config.host || '127.0.0.1').trim();
    const port = Number(config.port || 23);
    const isVirtual = Boolean(config.virtual) || host.toUpperCase() === 'VIRTUAL';
    const name = String(config.name || (isVirtual ? `Virtual Telnet :${port}` : `Telnet ${host}:${port}`));

    const id = config.id || `tel-${crypto.randomBytes(3).toString('hex')}`;
    const session = {
      id,
      name,
      type: isVirtual ? 'virtual-telnet' : 'telnet',
      status: 'connecting',
      config: { host, port, virtual: isVirtual },
      buffer: new RingBuffer(this._getSettings().maxBufferLines || DEFAULT_MAX_BUFFER),
      seq: 0,
      txBytes: 0,
      rxBytes: 0,
      logFile: null,
      logStream: null,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      lastError: null,
      pausedForFlash: false,
      handle: null,
    };

    this._initLogFile(session);
    this.sessions.set(id, session);
    this._connectTelnet(session);
    return this._publicView(session);
  }

  _connectTelnet(session) {
    if (session.type === 'virtual-telnet') {
      const runtime = new VirtualBoardRuntime(
        this.projectManager,
        (text) => this._pushEntry(session, 'device', text, Buffer.from(String(text), 'utf8')),
        'telnet',
        () => {
          if (session.status !== 'closed' && session.status !== 'disconnected') {
            session.handle = null;
            session.status = 'disconnected';
            this._pushEntry(session, 'system', '[SYS] Telnet disconnected. Press Enter to reconnect...\r\n');
            this._emitSessionUpdate(session);
          }
        },
        (rawBuf) => this._handleIncomingRaw(session, rawBuf)
      );
      session.handle = runtime;
      session.status = 'connected';
      session.lastError = null;
      this._pushEntry(session, 'system', `[SYS] Connected virtual Telnet ${session.config.host}:${session.config.port}\r\n`);
      this._emitSessionUpdate(session);
      runtime.start();
      return;
    }

    const { host, port } = session.config;
    const socket = net.createConnection({ host, port });
    session.handle = socket;
    session.decoder = new StringDecoder('utf8');
    this._pushEntry(session, 'system', `[SYS] Connecting Telnet ${host}:${port}...\r\n`);
    this._emitSessionUpdate(session);

    socket.setTimeout(8000);
    socket.on('timeout', () => {
      if (session.status === 'connecting') {
        session.lastError = 'Connection timeout';
        socket.destroy(new Error('Connection timeout'));
      }
    });

    socket.on('connect', () => {
      socket.setTimeout(0);
      session.status = 'connected';
      session.lastError = null;
      this._pushEntry(session, 'system', `[SYS] Telnet connected to ${host}:${port}\r\n`);
      this._emitSessionUpdate(session);
    });

    socket.on('data', (chunk) => {
      const cleaned = processTelnetBytes(chunk, socket);
      if (cleaned.length > 0) {
        this._handleIncomingRaw(session, cleaned);
      }
    });

    socket.on('error', (err) => {
      if (session.handle !== socket) return;
      session.lastError = err.message;
      session.status = 'error';
      this._pushEntry(session, 'system', `[TELNET ERR] ${err.message}\r\n`);
      this._emitSessionUpdate(session);
    });

    socket.on('close', () => {
      if (session.handle !== socket) return;
      if (session.decoder) {
        const rem = session.decoder.end();
        if (rem) this._pushEntry(session, 'device', rem);
      }
      session.handle = null;
      if (session.status !== 'closed') {
        session.status = 'disconnected';
        this._pushEntry(session, 'system', `[SYS] Telnet disconnected. Press Enter to reconnect...\r\n`);
        this._emitSessionUpdate(session);
      }
    });
  }

  send(id, data, options = {}) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);
    if (s.pausedForFlash) {
      throw new Error(`Session ${id} is temporarily paused for flashing.`);
    }
    if (s.status !== 'connected' || !s.handle) {
      throw new Error(`Session ${id} is not connected (status: ${s.status})`);
    }

    const source = options.source || 'user';
    const activeLock = this._getActiveLock(s);
    if (source === 'ai') {
      if (this.controlMode === 'manual') {
        throw new Error('Control mode is Manual (AI is read-only). Switch to Collaborative or Autopilot to allow AI writes.');
      }
      if (activeLock && activeLock.owner === 'user') {
        throw new Error(`Session ${id} is currently locked by user (${activeLock.reason}).`);
      }
    } else if (source === 'user') {
      if (activeLock && activeLock.owner === 'ai' && this.controlMode === 'collaborative') {
        throw new Error(`Session ${id} is temporarily locked by AI (${activeLock.reason}). Release lock or switch to Manual to take over.`);
      }
    }
    const lineEnding = options.lineEnding !== undefined ? options.lineEnding : '\r\n';
    const rawHex = Boolean(options.hex);

    let payloadBuf;
    let displayStr;

    if (rawHex) {
      const cleaned = String(data).replace(/[^0-9a-fA-F]/g, '');
      if (cleaned.length % 2 !== 0) throw new Error('Invalid hex string length');
      payloadBuf = Buffer.from(cleaned, 'hex');
      displayStr = `[HEX] ${cleaned.match(/.{1,2}/g)?.join(' ') || ''}\r\n`;
    } else if (options.control === 'ctrl-c') {
      payloadBuf = Buffer.from([0x03]);
      displayStr = '^C';
    } else if (options.control === 'ctrl-d') {
      payloadBuf = Buffer.from([0x04]);
      displayStr = '^D';
    } else if (options.control === 'break') {
      payloadBuf = Buffer.from([0x00]);
      displayStr = '<BREAK>';
    } else {
      const str = String(data) + lineEnding;
      payloadBuf = Buffer.from(str, 'utf8');
      displayStr = str;
    }

    const isRawTty = Boolean(options.raw);
    if (s.type === 'virtual-serial' || s.type === 'virtual-telnet') {
      if (!isRawTty) this._pushEntry(s, source, displayStr, payloadBuf);
      s.handle.write(payloadBuf.toString('utf8'));
    } else if (s.type === 'serial') {
      s.handle.stdin.write(payloadBuf);
      if (!isRawTty) this._pushEntry(s, source, displayStr, payloadBuf);
    } else if (s.type === 'telnet') {
      s.handle.write(payloadBuf);
      if (!isRawTty) this._pushEntry(s, source, displayStr, payloadBuf);
    }

    return { ok: true, sessionId: id, bytes: payloadBuf.length, source };
  }

  read(id, options = {}) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);

    const cursorId = options.cursorId || options.cursor_id || null;
    const cursorKey = cursorId ? `${cursorId}:${id}` : null;
    const explicitSeq = options.after_seq ?? options.afterSeq ?? options.sinceSeq;
    const sinceSeq = explicitSeq !== undefined
      ? Number(explicitSeq)
      : (cursorKey && this.cursors.has(cursorKey) ? this.cursors.get(cursorKey) : 0);

    const maxEntries = Number(options.limit || options.maxEntries || 200);
    const maxBytes = Number(options.max_bytes || options.maxBytes || 0);
    const sinceTs = Number(options.since_ts || options.sinceTs || 0);
    const untilTs = Number(options.until_ts || options.untilTs || 0);
    const dedupe = Boolean(options.dedupe);
    const patternStr = options.pattern ? String(options.pattern) : '';
    let filterRe = null;
    if (patternStr) {
      try {
        filterRe = new RegExp(patternStr, 'i');
      } catch {
        filterRe = null;
      }
    }

    let droppedLines = 0;
    const isRb = s.buffer instanceof RingBuffer;
    const firstEntry = isRb ? s.buffer.first() : s.buffer[0];
    if (sinceSeq > 0 && s.buffer.length > 0 && firstEntry && firstEntry.seq > sinceSeq + 1) {
      droppedLines = firstEntry.seq - sinceSeq - 1;
    }

    const mode = options.mode === 'tail'
      ? 'tail'
      : (options.mode === 'incremental' || explicitSeq !== undefined || cursorKey ? 'incremental' : 'tail');
    const format = ['text', 'entries', 'full'].includes(options.format) ? options.format : 'full';
    const offset = Math.max(0, Number(options.offset || 0));

    const hasPostFilter = sinceTs > 0 || untilTs > 0 || Boolean(filterRe) || Boolean(patternStr);
    let totalMatchingCount = null;
    let filtered;
    if (isRb && !hasPostFilter) {
      totalMatchingCount = s.buffer.countAfterSeq(sinceSeq);
      if (mode === 'incremental') {
        filtered = s.buffer.sliceAfterSeq(sinceSeq, maxEntries);
      } else {
        const minIdx = s.buffer.findIndexAfterSeq(sinceSeq);
        const startIdx = Math.max(minIdx, s.buffer.length - maxEntries);
        filtered = s.buffer.slice(startIdx, s.buffer.length);
      }
    } else {
      filtered = isRb
        ? (sinceSeq > 0 ? s.buffer.sliceAfterSeq(sinceSeq) : s.buffer.toArray())
        : (sinceSeq > 0 ? s.buffer.filter((e) => e.seq > sinceSeq) : s.buffer);
      if (sinceTs > 0) filtered = filtered.filter((e) => e.ts >= sinceTs);
      if (untilTs > 0) filtered = filtered.filter((e) => e.ts <= untilTs);
      if (filterRe) {
        filtered = filtered.filter((e) => filterRe.test(stripAnsi(e.text)));
      } else if (patternStr) {
        const needle = patternStr.toLowerCase();
        filtered = filtered.filter((e) => stripAnsi(e.text).toLowerCase().includes(needle));
      }
      totalMatchingCount = filtered.length;
    }

    const sliceUtf8Safe = (str, budget, fromEnd = false) => {
      if (!budget || budget <= 0) return '';
      const buf = Buffer.from(String(str || ''), 'utf8');
      if (buf.length <= budget) return str;
      if (!fromEnd) {
        let end = budget;
        while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
        return buf.subarray(0, end).toString('utf8');
      }
      let start = buf.length - budget;
      while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
      return buf.subarray(start).toString('utf8');
    };

    const entryCost = (e) => {
      if (format === 'text') {
        return e._bytes !== undefined ? e._bytes : Buffer.byteLength(stripAnsi(e.text), 'utf8');
      }
      if (e._jsonBytes === undefined) {
        Object.defineProperty(e, '_jsonBytes', {
          value: Buffer.byteLength(JSON.stringify(e), 'utf8'),
          enumerable: false,
        });
      }
      return e._jsonBytes + (format === 'full' ? (e._bytes || 0) : 0) + 1;
    };

    let entries = [];
    let truncated = false;
    let nextOffset = null;
    let consumedCount = 0;

    if (mode === 'incremental') {
      const cap = Math.min(filtered.length, maxEntries);
      let used = 0;
      for (let i = 0; i < cap; i++) {
        const e = filtered[i];
        const cost = entryCost(e);
        if (maxBytes > 0 && entries.length > 0 && used + cost > maxBytes) {
          break;
        }
        if (maxBytes > 0 && entries.length === 0 && (offset > 0 || cost > maxBytes)) {
          const clean = stripAnsi(e.text);
          const buf = Buffer.from(clean, 'utf8');
          let start = Math.min(offset, buf.length);
          while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
          let end = Math.min(buf.length, start + maxBytes);
          while (end > start && end < buf.length && (buf[end] & 0xc0) === 0x80) end--;
          if (end === start && start < buf.length) {
            throw new Error('max_bytes is too small for the next UTF-8 character');
          }
          const chunk = buf.subarray(start, end).toString('utf8');
          entries.push({ ...e, text: chunk });
          if (end < buf.length) {
            truncated = true;
            nextOffset = end;
          } else {
            consumedCount = 1;
          }
          break;
        }
        entries.push(e);
        used += cost;
        consumedCount += 1;
      }
    } else {
      const startIdx = Math.max(0, filtered.length - maxEntries);
      let used = 0;
      const picked = [];
      for (let i = filtered.length - 1; i >= startIdx; i--) {
        const e = filtered[i];
        const cost = entryCost(e);
        if (maxBytes > 0 && picked.length > 0 && used + cost > maxBytes) {
          break;
        }
        if (maxBytes > 0 && picked.length === 0 && cost > maxBytes) {
          const chunk = sliceUtf8Safe(stripAnsi(e.text), maxBytes, true);
          picked.push({ ...e, text: chunk });
          truncated = true;
          break;
        }
        picked.push(e);
        used += cost;
      }
      entries = picked.reverse();
      consumedCount = entries.length;
    }

    const remaining = mode === 'incremental'
      ? Math.max(0, totalMatchingCount - consumedCount)
      : 0;
    const hasMore = remaining > 0 || truncated;

    const firstSeq = entries.length > 0 ? entries[0].seq : sinceSeq;
    const lastDeliveredSeq = truncated && entries.length === 1
      ? sinceSeq
      : (entries.length > 0 ? entries[entries.length - 1].seq : sinceSeq);

    if (dedupe && entries.length > 1) {
      const merged = [];
      for (const e of entries) {
        const clean = stripAnsi(e.text).trim();
        const prev = merged[merged.length - 1];
        if (prev && prev._clean === clean && clean.length > 0) {
          prev._repeat = (prev._repeat || 1) + 1;
          prev.seq = e.seq;
          prev.ts = e.ts;
          prev.tsStr = e.tsStr;
          prev.text = `${e.text.replace(/[\r\n]+$/, '')} (x${prev._repeat})\r\n`;
        } else {
          merged.push({ ...e, _clean: clean, _repeat: 1 });
        }
      }
      entries = merged.map(({ _clean, _repeat, ...rest }) => rest);
    }

    const text = entries.map((e) => stripAnsi(e.text)).join('');

    if (cursorKey && (consumedCount > 0 || !this.cursors.has(cursorKey))) {
      this.cursors.set(cursorKey, lastDeliveredSeq);
    }

    const out = {
      sessionId: id,
      status: s.status,
      mode,
      format,
      first_seq: firstSeq,
      last_seq: lastDeliveredSeq,
      latest_seq: s.seq,
      lastSeq: s.seq,
      new_lines: entries.length,
      remaining,
      has_more: hasMore,
      truncated,
      dropped_lines: droppedLines,
    };
    if (nextOffset !== null) out.next_offset = nextOffset;
    if (format === 'entries' || format === 'full') out.entries = entries;
    if (format === 'text' || format === 'full') out.text = text;
    return out;
  }

  clear(id) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);
    if (s.buffer instanceof RingBuffer) s.buffer.clear();
    else s.buffer = new RingBuffer(this._getSettings().maxBufferLines || DEFAULT_MAX_BUFFER);
    this.eventBus.emit('session_cleared', { sessionId: id });
    return { ok: true, sessionId: id };
  }

  attachRawTransfer(id, onRxBuf) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);
    if (s.status !== 'connected' || !s.handle) {
      throw new Error(`Session ${id} is not connected (status: ${s.status})`);
    }
    if (s._rawTransferHook) {
      throw new Error(`Session ${id} already has an active file transfer`);
    }
    this.stopPeriodicSend(id, { silent: true });
    s._rawTransferHook = onRxBuf;
    this._emitSessionUpdate(s);
  }

  detachRawTransfer(id) {
    const s = this.sessions.get(id);
    if (!s) return;
    if (s._rawTransferHook) {
      s._rawTransferHook = null;
      this._emitSessionUpdate(s);
    }
  }

  writeRawBytes(id, buf) {
    const s = this.sessions.get(id);
    if (!s || s.status !== 'connected' || !s.handle) {
      throw new Error(`Session ${id} is not connected`);
    }
    const payload = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    if (s.type === 'virtual-serial' || s.type === 'virtual-telnet') {
      if (typeof s.handle.writeRaw === 'function') s.handle.writeRaw(payload);
      else s.handle.write(payload.toString('latin1'));
    } else if (s.type === 'serial') {
      s.handle.stdin.write(payload);
    } else if (s.type === 'telnet') {
      s.handle.write(payload);
    }
    s.txBytes += payload.length;
    s.lastActivityAt = Date.now();
  }

  startPeriodicSend(id, { data = '', intervalMs = 1000, lineEnding = '\r\n', hex = false, maxCount = 0 } = {}) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);
    if (s.status !== 'connected' || !s.handle) {
      throw new Error(`Session ${id} is not connected`);
    }
    const ms = Math.max(50, Math.min(Number(intervalMs || 1000), 3600000));
    const max = Math.max(0, Math.round(Number(maxCount || 0)));
    this.stopPeriodicSend(id, { silent: true });

    const stateObj = {
      data: String(data),
      intervalMs: ms,
      lineEnding: lineEnding !== undefined ? lineEnding : '\r\n',
      hex: Boolean(hex),
      maxCount: max,
      sentCount: 0,
      timer: null,
    };

    const tick = () => {
      if (!s._periodic || s._periodic !== stateObj) return;
      if (s.status !== 'connected' || !s.handle || s._rawTransferHook) {
        this.stopPeriodicSend(id);
        return;
      }
      try {
        this.send(id, stateObj.data, {
          source: 'user',
          lineEnding: stateObj.lineEnding,
          hex: stateObj.hex,
        });
        stateObj.sentCount += 1;
        this._emitSessionUpdate(s);
        if (stateObj.maxCount > 0 && stateObj.sentCount >= stateObj.maxCount) {
          this.stopPeriodicSend(id);
        }
      } catch {
        this.stopPeriodicSend(id);
      }
    };

    s._periodic = stateObj;
    this._pushEntry(
      s,
      'system',
      `[SYS] Periodic send started (every ${ms}ms${max > 0 ? `, max ${max}x` : ''}): ${stateObj.hex ? `[HEX] ${stateObj.data}` : stateObj.data}\r\n`
    );
    tick();
    if (s._periodic === stateObj) {
      stateObj.timer = setInterval(tick, ms);
      this._emitSessionUpdate(s);
    }
    return this._publicView(s);
  }

  stopPeriodicSend(id, { silent = false } = {}) {
    const s = this.sessions.get(id);
    if (!s || !s._periodic) return s ? this._publicView(s) : null;
    if (s._periodic.timer) clearInterval(s._periodic.timer);
    const count = s._periodic.sentCount;
    s._periodic = null;
    if (!silent) {
      this._pushEntry(s, 'system', `[SYS] Periodic send stopped (sent ${count} times).\r\n`);
      this._emitSessionUpdate(s);
    }
    return this._publicView(s);
  }

  _abortRawTransfer(s) {
    if (s._rawTransferHook) {
      s._rawTransferHook = null;
      this.eventBus.emit('transfer_abort', { sessionId: s.id });
    }
  }

  close(id) {
    const s = this.sessions.get(id);
    if (!s) return { ok: false, error: 'Session not found' };
    this.stopPeriodicSend(id, { silent: true });
    this._abortRawTransfer(s);
    s.status = 'closed';
    for (const waiter of Array.from(this.waiters)) {
      if (waiter.sessionId === id) {
        this.waiters.delete(waiter);
        if (typeof waiter.onClose === 'function') waiter.onClose();
      }
    }
    const suffix = `:${id}`;
    for (const key of Array.from(this.cursors.keys())) {
      if (key.endsWith(suffix)) this.cursors.delete(key);
    }
    for (const trig of this.triggers.values()) {
      trig._lastMatchEndBySession?.delete(id);
      trig._lastHitAtBySession?.delete(id);
    }
    this._destroyHandle(s);
    this._closeLogStream(s);
    this.sessions.delete(id);
    this.eventBus.emit('session_closed', { sessionId: id });
    return { ok: true, sessionId: id };
  }

  disconnect(id, { reason = '' } = {}) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);
    this.stopPeriodicSend(id, { silent: true });
    this._abortRawTransfer(s);
    if (s.status === 'disconnected' && !s.handle) {
      return this._publicView(s);
    }
    s.pausedForFlash = false;
    s.status = 'disconnected';
    s.lastError = null;
    this._destroyHandle(s);
    const endpoint = s.type.includes('serial') ? s.config.port : `${s.config.host}:${s.config.port}`;
    const note = reason ? ` (${reason})` : '';
    this._pushEntry(
      s,
      'system',
      `[SYS] Disconnected ${endpoint} — port released${note}. Click Connect or press Enter to reconnect...\r\n`
    );
    this._emitSessionUpdate(s);
    return this._publicView(s);
  }

  reconnect(id) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);
    this._destroyHandle(s);
    s.pausedForFlash = false;
    s.status = 'connecting';
    s.lastError = null;
    this._pushEntry(s, 'system', `[SYS] Reconnecting ${s.name}...\r\n`);
    this._emitSessionUpdate(s);
    if (s.type === 'serial' || s.type === 'virtual-serial') {
      this._connectSerial(s);
    } else {
      this._connectTelnet(s);
    }
    return this._publicView(s);
  }

  setBaudRate(id, baudRate) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);
    if (s.type !== 'serial' && s.type !== 'virtual-serial') {
      throw new Error('Baud rate can only be changed on serial sessions');
    }
    const nextBaud = Number(baudRate);
    if (!Number.isFinite(nextBaud) || nextBaud < 300 || nextBaud > 12000000) {
      throw new Error(`Invalid baud rate: ${baudRate}`);
    }
    s.config.baudRate = Math.round(nextBaud);
    if (s.status === 'disconnected' || s.status === 'paused') {
      this._pushEntry(s, 'system', `[SYS] Baud rate set to ${s.config.baudRate} (will apply on Connect)\r\n`);
      this._emitSessionUpdate(s);
      return this._publicView(s);
    }
    this._destroyHandle(s);
    s.pausedForFlash = false;
    s.status = 'connecting';
    this._pushEntry(s, 'system', `[SYS] Switching baud rate to ${s.config.baudRate}...\r\n`);
    this._emitSessionUpdate(s);
    this._connectSerial(s);
    return this._publicView(s);
  }

  searchSavedLog(id, { query = '', tailLines = 200, maxMatches = 100 } = {}) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);
    if (!s.logFile || !fs.existsSync(s.logFile)) {
      return { sessionId: id, logFile: s.logFile || null, exists: false, lines: [] };
    }
    const raw = fs.readFileSync(s.logFile, 'utf8');
    const allLines = raw.split(/\r?\n/).filter(Boolean);
    if (query) {
      let re;
      try {
        re = new RegExp(query, 'i');
      } catch {
        re = new RegExp(String(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      }
      const matched = [];
      for (let i = 0; i < allLines.length; i++) {
        if (re.test(allLines[i])) {
          matched.push({ lineNumber: i + 1, text: allLines[i] });
          if (matched.length >= maxMatches) break;
        }
      }
      return {
        sessionId: id,
        logFile: s.logFile,
        exists: true,
        totalLines: allLines.length,
        matches: matched,
      };
    }
    const tail = allLines.slice(-Math.max(1, Math.min(Number(tailLines || 200), 2000)));
    return {
      sessionId: id,
      logFile: s.logFile,
      exists: true,
      totalLines: allLines.length,
      lines: tail,
    };
  }

  _destroyHandle(s) {
    const handle = s.handle;
    s.handle = null;
    if (!handle) return;
    try {
      if (s.type === 'virtual-serial' || s.type === 'virtual-telnet') {
        handle.close();
      } else if (s.type === 'serial') {
        handle.kill('SIGTERM');
      } else if (s.type === 'telnet') {
        handle.destroy();
      }
    } catch {
      // ignore
    }
  }

  pauseSerialForFlash(targetSessionId = null) {
    const paused = [];
    for (const s of this.sessions.values()) {
      if (targetSessionId && s.id !== targetSessionId) continue;
      if ((s.type === 'serial' || s.type === 'virtual-serial') && s.status === 'connected') {
        s.pausedForFlash = true;
        s.status = 'paused';
        this._destroyHandle(s);
        this._pushEntry(s, 'system', '[SYS] Temporarily released port for firmware flashing...\r\n');
        this._emitSessionUpdate(s);
        paused.push(s.id);
      }
    }
    return paused;
  }

  resumeSerialAfterFlash(pausedIds = []) {
    for (const id of pausedIds) {
      const s = this.sessions.get(id);
      if (!s) continue;
      s.pausedForFlash = false;
      this._pushEntry(s, 'system', '[SYS] Re-opening serial port after flashing...\r\n');
      this._connectSerial(s);
    }
  }

  waitFor(id, pattern, timeoutOrOpts = 10000) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);

    const opts = timeoutOrOpts && typeof timeoutOrOpts === 'object' ? timeoutOrOpts : { timeoutMs: timeoutOrOpts };
    const rawTimeout = Number(opts.timeoutMs);
    const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(200, Math.min(rawTimeout, 600000)) : 10000;
    const sinceSeq = opts.sinceSeq !== undefined && opts.sinceSeq !== null ? Number(opts.sinceSeq) : null;

    let regex;
    try {
      regex = pattern instanceof RegExp ? pattern : new RegExp(pattern, 'i');
    } catch {
      regex = new RegExp(String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    }

    const startSeq = Number.isFinite(sinceSeq) ? sinceSeq : s.seq;
    let seedAcc = '';
    if (Number.isFinite(sinceSeq)) {
      const buffered = s.buffer instanceof RingBuffer ? s.buffer.sliceAfterSeq(sinceSeq) : s.buffer.filter((e) => e.seq > sinceSeq);
      for (const entry of buffered) {
        if (entry.source === 'user' || entry.source === 'ai') continue;
        seedAcc += entry._clean ?? stripAnsi(entry.text);
        const match = seedAcc.match(regex);
        if (match) {
          return Promise.resolve({
            matched: true,
            pattern: String(pattern),
            matchText: match[0],
            output: seedAcc,
            lastSeq: entry.seq,
            startSeq,
          });
        }
      }
    }

    return new Promise((resolve) => {
      let acc = seedAcc;
      let settled = false;
      const finish = (payload) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(waiter);
        resolve(payload);
      };

      const waiter = {
        sessionId: id,
        onClose: () => finish({
          matched: false,
          pattern: String(pattern),
          output: acc,
          lastSeq: s.seq,
          startSeq,
          closed: true,
        }),
        onEntry: (entry) => {
          if (entry.source === 'user' || entry.source === 'ai') return;
          acc += entry._clean ?? stripAnsi(entry.text);
          const match = acc.match(regex);
          if (match) {
            finish({
              matched: true,
              pattern: String(pattern),
              matchText: match[0],
              output: acc,
              lastSeq: entry.seq,
              startSeq,
            });
          }
        },
      };

      const timer = setTimeout(() => {
        finish({
          matched: false,
          pattern: String(pattern),
          output: acc,
          lastSeq: s.seq,
          startSeq,
          timedOut: true,
        });
      }, timeoutMs);

      this.waiters.add(waiter);
    });
  }

  /**
   * Deterministically intercept U-Boot / bootloader autoboot countdown in <10ms
   * without waiting for an LLM round-trip.
   */
  enterUboot(id, options = {}) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);

    const triggerStr = options.triggerPattern || 'Hit any key|stop autoboot|Press.*abort|interrupt autoboot';
    const promptStr = options.promptPattern || '(^|\\r|\\n)\\s*(=>|U-Boot>|uboot>|boot>)';
    const interruptKey = options.interruptKey !== undefined ? String(options.interruptKey) : '\r';
    const rebootCmd = options.rebootCmd ? String(options.rebootCmd) : '';
    const timeoutMs = Math.max(1000, Math.min(Number(options.timeoutMs || 30000), 300000));

    const makeRegex = (pat) => {
      try {
        return new RegExp(pat, 'im');
      } catch {
        return new RegExp(String(pat).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'im');
      }
    };

    const triggerRegex = makeRegex(triggerStr);
    const promptRegex = makeRegex(promptStr);
    const startSeq = s.seq;

    return new Promise((resolve) => {
      let acc = '';
      let triggered = false;
      let pulsesSent = 0;
      let pulseTimer = null;
      let finished = false;

      const sendInterrupt = () => {
        if (finished || s.status !== 'connected') return;
        try {
          if (interruptKey.toLowerCase() === 'ctrl-c') {
            this.send(id, '', { source: 'ai', control: 'ctrl-c' });
          } else {
            this.send(id, interruptKey, { source: 'ai', lineEnding: '' });
          }
          pulsesSent += 1;
        } catch {
          // ignore transient send errors
        }
      };

      const cleanup = () => {
        finished = true;
        clearTimeout(timer);
        if (pulseTimer) clearInterval(pulseTimer);
        this.waiters.delete(waiter);
      };

      const waiter = {
        sessionId: id,
        onClose: () => {
          if (finished) return;
          cleanup();
          resolve({
            entered: false,
            triggered,
            pulsesSent,
            output: acc,
            lastSeq: s.seq,
            startSeq,
            closed: true,
          });
        },
        onEntry: (entry) => {
          if (finished || entry.source === 'user' || entry.source === 'ai') return;
          acc += stripAnsi(entry.text);

          if (!triggered && triggerRegex.test(acc)) {
            triggered = true;
            // Fire interrupt key immediately (<10ms) and pulse up to 3 times until prompt appears
            sendInterrupt();
            pulseTimer = setInterval(() => {
              if (pulsesSent >= 3 || finished) {
                clearInterval(pulseTimer);
                pulseTimer = null;
                return;
              }
              sendInterrupt();
            }, 150);
          }

          const promptMatch = acc.match(promptRegex);
          if (promptMatch) {
            cleanup();
            resolve({
              entered: true,
              triggered,
              pulsesSent,
              promptMatch: promptMatch[0].trim(),
              output: acc,
              lastSeq: entry.seq,
              startSeq,
            });
          }
        },
      };

      const timer = setTimeout(() => {
        cleanup();
        resolve({
          entered: false,
          triggered,
          pulsesSent,
          output: acc,
          lastSeq: s.seq,
          startSeq,
          timedOut: true,
        });
      }, timeoutMs);

      // Arm listener BEFORE sending rebootCmd so there is zero race condition
      this.waiters.add(waiter);
      if (rebootCmd) {
        try {
          this.send(id, rebootCmd, { source: 'ai', lineEnding: '\r\n' });
        } catch (err) {
          cleanup();
          resolve({ entered: false, error: err.message, output: acc, lastSeq: s.seq, startSeq });
        }
      }
    });
  }

  exec(id, options = {}) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);
    const command = String(options.command ?? '');
    const timeoutMs = Number(options.timeout_ms ?? options.timeoutMs ?? 3000);
    const idleMs = Number(options.idle_ms ?? options.idleMs ?? 250);
    const waitPrompt = options.wait_prompt !== false && options.waitPrompt !== false;
    const lineEnding = options.lineEnding !== undefined ? options.lineEnding : '\r\n';
    const shellType = String(options.shell_type || options.shellType || 'auto').toLowerCase();
    const isLinux = shellType === 'linux' || (shellType === 'auto' && s.detectedShell === 'linux');
    const captureExitCode = isLinux && options.capture_exit_code !== false && command.trim().length > 0;
    const markerToken = captureExitCode ? `__BP_END_${crypto.randomBytes(2).toString('hex')}__` : null;
    const markerRe = markerToken
      ? new RegExp(`(?:^|\\r|\\n)${markerToken}:(\\d+)\\r?(?:\\n|$)`)
      : null;
    const wireCommand = captureExitCode
      ? `${command}; printf '\\n${markerToken}:%d\\n' "$?"`
      : command;

    const promptStr = options.promptPattern ||
      '(?:^|\\r|\\n)\\s*(?:[\\w.-]+@[\\w.-]+:[^#$\\r\\n]*[#$]|root@[^#\\r\\n]*#|#|\\$|=>|U-Boot>|uboot>|boot>|msh\\s*/?>|mcu>)\\s*$';
    const promptRe = new RegExp(promptStr);

    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      const startSeq = s.seq;
      let acc = '';
      let idleTimer = null;
      let done = false;

      const parseResult = (raw, timedOut) => {
        let out = stripAnsi(raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        let exitCode = null;
        if (markerRe) {
          const m = out.match(markerRe);
          if (m) {
            exitCode = Number(m[1]);
            out = out.replace(markerRe, '\n');
          }
        }
        const trimmedWire = wireCommand.trim();
        const trimmedCmd = command.trim();
        if (trimmedWire && out.startsWith(trimmedWire)) {
          const idx = out.indexOf('\n');
          out = idx >= 0 ? out.slice(idx + 1) : '';
        } else if (trimmedCmd && out.startsWith(trimmedCmd)) {
          const idx = out.indexOf('\n');
          out = idx >= 0 ? out.slice(idx + 1) : '';
        }
        const lines = out.split('\n');
        if (lines.length > 0 && promptRe.test(lines[lines.length - 1])) {
          lines.pop();
        }
        const completed = !timedOut;
        let success = completed;
        let verified = true;
        let reason = null;
        if (captureExitCode) {
          if (exitCode === null) {
            success = false;
            verified = false;
            reason = timedOut ? 'timeout' : 'missing_exit_marker';
          } else {
            success = completed && exitCode === 0;
            verified = true;
          }
        } else {
          verified = false;
          if (timedOut) reason = 'timeout';
        }
        return {
          completed,
          success,
          verified,
          reason,
          exit_code: exitCode,
          stdout: lines.join('\n').trim(),
        };
      };

      const finish = (timedOut) => {
        if (done) return;
        done = true;
        clearTimeout(hardTimer);
        clearTimeout(idleTimer);
        this.waiters.delete(waiter);
        const parsed = parseResult(acc, timedOut);
        const res = {
          completed: parsed.completed,
          success: parsed.success,
          verified: parsed.verified,
          command,
          exit_code: parsed.exit_code,
          elapsed_ms: Date.now() - t0,
          stdout: parsed.stdout,
          timed_out: timedOut,
          shell_type: shellType === 'auto' ? (s.detectedShell || 'unknown') : shellType,
          session: id,
          startSeq,
          lastSeq: s.seq,
        };
        if (parsed.reason) res.reason = parsed.reason;
        resolve(res);
      };

      const waiter = {
        sessionId: id,
        onClose: () => finish(false),
        onEntry: (entry) => {
          if (entry.source !== 'device') return;
          acc += stripAnsi(entry.text);
          if (waitPrompt && promptRe.test(acc)) {
            if (!markerRe || markerRe.test(acc)) {
              finish(false);
              return;
            }
          }
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            if (!waitPrompt) finish(false);
          }, idleMs);
        },
      };

      const hardTimer = setTimeout(() => finish(true), timeoutMs);
      this.waiters.add(waiter);

      try {
        this.send(id, wireCommand, {
          source: options.source || 'ai',
          lineEnding,
        });
      } catch (err) {
        done = true;
        clearTimeout(hardTimer);
        clearTimeout(idleTimer);
        this.waiters.delete(waiter);
        reject(err);
      }
    });
  }

  async execBatch(id, commands = [], options = {}) {
    const stopOnError = Boolean(options.stop_on_error ?? options.stopOnError);
    const results = [];
    const t0 = Date.now();
    for (const cmd of commands) {
      const res = await this.exec(id, { ...options, command: String(cmd) });
      results.push(res);
      if (stopOnError && !res.success) break;
    }
    return {
      success: results.every((r) => r.success),
      session: id,
      count: results.length,
      elapsed_ms: Date.now() - t0,
      results,
    };
  }

  addTrigger(config = {}) {
    const id = config.id || `trig-${crypto.randomBytes(3).toString('hex')}`;
    const patternStr = String(config.pattern || '').trim();
    if (!patternStr) throw new Error('pattern is required for trigger');
    const baseFlags = String(config.flags || 'i').replace(/[gy]/g, '');
    const compiledRe = new RegExp(patternStr, `${baseFlags}g`);
    const requestedAction = config.action ?? config.triggerAction;
    const action = ['send', 'notify', 'lock', 'snapshot'].includes(requestedAction) ? requestedAction : 'send';
    const cooldownScope = (config.cooldown_scope || config.cooldownScope) === 'global' ? 'global' : 'session';
    const trig = {
      id,
      name: String(config.name || patternStr.slice(0, 32)),
      sessionId: config.sessionId || config.session || '*',
      pattern: patternStr,
      flags: baseFlags,
      action,
      payload: config.payload !== undefined ? String(config.payload) : '',
      lineEnding: config.lineEnding !== undefined ? String(config.lineEnding) : '\r\n',
      cooldownMs: Number(config.cooldownMs ?? config.cooldown_ms ?? 1000),
      cooldownScope,
      once: Boolean(config.once),
      enabled: config.enabled !== false,
      hitCount: 0,
      lastHitAt: null,
      lastMatch: null,
      snapshots: [],
    };
    Object.defineProperty(trig, '_re', { value: compiledRe, enumerable: false });
    Object.defineProperty(trig, '_lastMatchEndBySession', { value: new Map(), enumerable: false });
    Object.defineProperty(trig, '_lastHitAtBySession', { value: new Map(), enumerable: false });
    this.triggers.set(id, trig);
    this.eventBus.emit('trigger_updated', { triggers: this.listTriggers() });
    return trig;
  }

  removeTrigger(id) {
    const ok = this.triggers.delete(id);
    if (ok) {
      this.eventBus.emit('trigger_updated', { triggers: this.listTriggers() });
    }
    return { ok, id };
  }

  listTriggers() {
    return Array.from(this.triggers.values()).map(({ snapshots, ...rest }) => ({
      ...rest,
      snapshotCount: snapshots.length,
    }));
  }

  _runTriggers(s, entry) {
    if (this.triggers.size === 0) return;
    const clean = stripAnsi(entry.text);
    const prevTail = s.triggerTail || '';
    const combined = prevTail + clean;
    const baseOffset = (s.triggerTotalChars || 0) - prevTail.length;
    s.triggerTotalChars = (s.triggerTotalChars || 0) + clean.length;

    for (const trig of this.triggers.values()) {
      if (!trig.enabled) continue;
      if (trig.sessionId !== '*' && trig.sessionId !== s.id) continue;

      const re = trig._re || new RegExp(trig.pattern, `${String(trig.flags || 'i').replace(/[gy]/g, '')}g`);
      re.lastIndex = 0;
      const lastEnd = trig._lastMatchEndBySession ? (trig._lastMatchEndBySession.get(s.id) || 0) : 0;

      for (const m of combined.matchAll(re)) {
        if (!trig.enabled) break;
        const matchText = m[0];
        if (!matchText) continue;
        const matchAbsEnd = baseOffset + m.index + matchText.length;
        if (matchAbsEnd <= lastEnd) continue;

        if (!trig._lastMatchEndBySession) {
          Object.defineProperty(trig, '_lastMatchEndBySession', { value: new Map(), enumerable: false });
        }
        trig._lastMatchEndBySession.set(s.id, matchAbsEnd);

        const hitTs = Date.now();
        if (!trig._lastHitAtBySession) {
          Object.defineProperty(trig, '_lastHitAtBySession', { value: new Map(), enumerable: false });
        }
        const prevHitAt = trig.cooldownScope === 'global'
          ? trig.lastHitAt
          : (trig._lastHitAtBySession.get(s.id) || null);
        if (prevHitAt && hitTs - prevHitAt < trig.cooldownMs) continue;

        trig.hitCount += 1;
        trig.lastHitAt = hitTs;
        trig._lastHitAtBySession.set(s.id, hitTs);
        trig.lastMatch = matchText;
        if (trig.once) trig.enabled = false;

        let executed = true;
        let reason = null;
        if (trig.action === 'send') {
          try {
            this.send(s.id, trig.payload, { source: 'ai', lineEnding: trig.lineEnding });
          } catch (err) {
            executed = false;
            reason = /Manual/i.test(err.message) ? 'manual_mode' : (/locked by user/i.test(err.message) ? 'session_locked_by_user' : err.message);
          }
        } else if (trig.action === 'lock') {
          try {
            this.takeControl(s.id, { owner: 'ai', reason: `Trigger: ${trig.name}`, force: false });
          } catch (err) {
            executed = false;
            reason = /Manual/i.test(err.message) ? 'manual_mode' : (/locked by user/i.test(err.message) ? 'session_locked_by_user' : err.message);
          }
        } else if (trig.action === 'snapshot') {
          const snap = s.buffer.slice(-100).map((e) => `[${e.tsStr}] ${stripAnsi(e.text)}`).join('');
          trig.snapshots.push({ ts: hitTs, match: matchText, sessionId: s.id, log: snap });
          if (trig.snapshots.length > 10) trig.snapshots.shift();
        }

        const statusSuffix = executed ? '' : ` (skipped: ${reason})`;
        this._pushEntry(s, 'system', `[TRIGGER:${trig.name}] matched "${matchText}" -> ${trig.action}${statusSuffix}\r\n`);
        this.eventBus.emit('trigger_fired', {
          triggerId: trig.id,
          name: trig.name,
          sessionId: s.id,
          match: matchText,
          action: trig.action,
          matched: true,
          executed,
          reason,
          ts: hitTs,
        });
      }
    }
    s.triggerTail = combined.slice(-1024);
  }

  _checkWaiters(sessionId, entry) {
    for (const waiter of Array.from(this.waiters)) {
      if (waiter.sessionId === sessionId) {
        waiter.onEntry(entry);
      }
    }
  }

  closeAll() {
    for (const id of Array.from(this.sessions.keys())) {
      this.close(id);
    }
  }
}

module.exports = { SessionManager, RingBuffer };
