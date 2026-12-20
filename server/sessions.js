'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { stripAnsi } = require('./analyzer');

const ROOT_DIR = path.resolve(__dirname, '..');
const BRIDGE_SCRIPT = path.join(ROOT_DIR, 'scripts', 'serial_bridge.py');
const PYTHON_BIN = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const MAX_BUFFER_ENTRIES = 2000;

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
  constructor(projectManager, emitData, mode = 'serial') {
    this.projectManager = projectManager;
    this.emitData = emitData;
    this.mode = mode;
    this.lineBuf = '';
    this.bootCount = 0;
    this.sensorReads = 0;
    this.ledState = false;
    this.timers = [];
    this.closed = false;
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
      if (!this.closed) fn();
    }, ms);
    this.timers.push(t);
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
        if (this.lineBuf.length > 0 || ch === '\n' || ch === '\r') {
          const cmd = this.lineBuf.trim();
          this.lineBuf = '';
          this._send('\r\n');
          if (cmd) this._handleCommand(cmd);
          else this._prompt();
        }
        continue;
      }
      if (ch === '\x7f' || ch === '\b') {
        if (this.lineBuf.length > 0) this.lineBuf = this.lineBuf.slice(0, -1);
        continue;
      }
      this.lineBuf += ch;
    }
  }

  _prompt() {
    this._send(this.mode === 'telnet' ? 'root@edge-node:~# ' : 'mcu> ');
  }

  _handleCommand(cmd) {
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
        if (this._ubootWaiting && !this.closed) {
          this._ubootWaiting = false;
          this._send('\r\nBooting default image...\r\n');
          this.boot();
        }
      }, 1500);
      this.timers.push(this._ubootTimer);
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

  close() {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }
}

class SessionManager {
  constructor(eventBus, projectManager) {
    this.eventBus = eventBus;
    this.projectManager = projectManager;
    this.sessions = new Map(); // id -> session
    this.waiters = new Set(); // active waitFor promises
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
      createdAt: s.createdAt,
      lastActivityAt: s.lastActivityAt,
      lastError: s.lastError,
      pausedForFlash: s.pausedForFlash,
    };
  }

  getLastSeq(id) {
    const s = this.sessions.get(id);
    return s ? s.seq : 0;
  }

  _pushEntry(s, source, text) {
    if (!text) return null;
    s.seq += 1;
    const entry = {
      seq: s.seq,
      ts: Date.now(),
      source, // 'device' | 'user' | 'ai' | 'system'
      text: String(text),
    };
    s.buffer.push(entry);
    if (s.buffer.length > MAX_BUFFER_ENTRIES) {
      s.buffer.splice(0, s.buffer.length - MAX_BUFFER_ENTRIES);
    }
    if (source === 'device') {
      s.rxBytes += Buffer.byteLength(entry.text, 'utf8');
    } else if (source === 'user' || source === 'ai') {
      s.txBytes += Buffer.byteLength(entry.text, 'utf8');
    }
    s.lastActivityAt = entry.ts;

    this.eventBus.emit('session_data', { sessionId: s.id, entry });
    this._checkWaiters(s.id, entry);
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
      buffer: [],
      seq: 0,
      txBytes: 0,
      rxBytes: 0,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      lastError: null,
      pausedForFlash: false,
      handle: null,
    };

    this.sessions.set(id, session);
    this._connectSerial(session);
    return this._publicView(session);
  }

  _connectSerial(session) {
    if (session.type === 'virtual-serial') {
      const runtime = new VirtualBoardRuntime(
        this.projectManager,
        (text) => this._pushEntry(session, 'device', text),
        'serial'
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
    session.status = 'connected';
    session.lastError = null;
    this._pushEntry(session, 'system', `[SYS] Opened serial ${port} @ ${baudRate} ${dataBits}${parity}${stopBits}\r\n`);
    this._emitSessionUpdate(session);

    proc.stdout.on('data', (chunk) => {
      this._pushEntry(session, 'device', chunk.toString('utf8'));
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
      session.handle = null;
      if (!session.pausedForFlash && session.status !== 'closed') {
        session.status = 'disconnected';
        this._pushEntry(session, 'system', `[SYS] Serial closed (code ${code})\r\n`);
        this._emitSessionUpdate(session);
      }
    });

    proc.on('error', (err) => {
      session.lastError = err.message;
      session.status = 'error';
      this._pushEntry(session, 'system', `[SYS ERR] Failed to start serial bridge: ${err.message}\r\n`);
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
      buffer: [],
      seq: 0,
      txBytes: 0,
      rxBytes: 0,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      lastError: null,
      pausedForFlash: false,
      handle: null,
    };

    this.sessions.set(id, session);
    this._connectTelnet(session);
    return this._publicView(session);
  }

  _connectTelnet(session) {
    if (session.type === 'virtual-telnet') {
      const runtime = new VirtualBoardRuntime(
        this.projectManager,
        (text) => this._pushEntry(session, 'device', text),
        'telnet'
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
        this._pushEntry(session, 'device', cleaned.toString('utf8'));
      }
    });

    socket.on('error', (err) => {
      session.lastError = err.message;
      session.status = 'error';
      this._pushEntry(session, 'system', `[TELNET ERR] ${err.message}\r\n`);
      this._emitSessionUpdate(session);
    });

    socket.on('close', () => {
      if (session.handle !== socket) return;
      session.handle = null;
      if (session.status !== 'closed') {
        session.status = 'disconnected';
        this._pushEntry(session, 'system', `[SYS] Telnet disconnected\r\n`);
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

    if (s.type === 'virtual-serial' || s.type === 'virtual-telnet') {
      this._pushEntry(s, source, displayStr);
      s.handle.write(payloadBuf.toString('utf8'));
    } else if (s.type === 'serial') {
      s.handle.stdin.write(payloadBuf);
      this._pushEntry(s, source, displayStr);
    } else if (s.type === 'telnet') {
      s.handle.write(payloadBuf);
      this._pushEntry(s, source, displayStr);
    }

    return { ok: true, sessionId: id, bytes: payloadBuf.length, source };
  }

  read(id, options = {}) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);
    const sinceSeq = Number(options.sinceSeq || 0);
    const maxEntries = Number(options.maxEntries || 200);
    const filtered = sinceSeq > 0 ? s.buffer.filter((e) => e.seq > sinceSeq) : s.buffer;
    const entries = filtered.slice(-maxEntries);
    const text = entries.map((e) => stripAnsi(e.text)).join('');
    return {
      sessionId: id,
      status: s.status,
      lastSeq: s.seq,
      entries,
      text,
    };
  }

  clear(id) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);
    s.buffer = [];
    this.eventBus.emit('session_cleared', { sessionId: id });
    return { ok: true, sessionId: id };
  }

  close(id) {
    const s = this.sessions.get(id);
    if (!s) return { ok: false, error: 'Session not found' };
    s.status = 'closed';
    this._destroyHandle(s);
    this.sessions.delete(id);
    this.eventBus.emit('session_closed', { sessionId: id });
    return { ok: true, sessionId: id };
  }

  _destroyHandle(s) {
    if (!s.handle) return;
    try {
      if (s.type === 'virtual-serial' || s.type === 'virtual-telnet') {
        s.handle.close();
      } else if (s.type === 'serial') {
        s.handle.kill('SIGTERM');
      } else if (s.type === 'telnet') {
        s.handle.destroy();
      }
    } catch {
      // ignore
    }
    s.handle = null;
  }

  pauseSerialForFlash() {
    const paused = [];
    for (const s of this.sessions.values()) {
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

  waitFor(id, pattern, timeoutMs = 10000) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);

    let regex;
    try {
      regex = pattern instanceof RegExp ? pattern : new RegExp(pattern, 'i');
    } catch {
      regex = new RegExp(String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    }

    const startSeq = s.seq;
    return new Promise((resolve) => {
      let acc = '';
      const waiter = {
        sessionId: id,
        onEntry: (entry) => {
          if (entry.source === 'user' || entry.source === 'ai') return;
          acc += stripAnsi(entry.text);
          const match = acc.match(regex);
          if (match) {
            clearTimeout(timer);
            this.waiters.delete(waiter);
            resolve({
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
        this.waiters.delete(waiter);
        resolve({
          matched: false,
          pattern: String(pattern),
          output: acc,
          lastSeq: s.seq,
          startSeq,
          timedOut: true,
        });
      }, Math.max(200, Math.min(timeoutMs, 600000)));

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

module.exports = { SessionManager };
