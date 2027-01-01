'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');
const readline = require('readline');
const { ROOT_DIR, stripAnsi, pad2, formatTimeMs, formatFullMsTimestamp, compileSafeRegex } = require('./utils');
const { RingBuffer } = require('./ring-buffer');
const { VirtualBoardRuntime, VIRTUAL_PORTS } = require('./virtual-board');

const BRIDGE_SCRIPT = path.join(ROOT_DIR, 'scripts', 'serial_bridge.py');
const PYTHON_BIN = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const DEFAULT_MAX_BUFFER = 10000;
const SHELL_PROMPT_PATTERNS = {
  linux: /(?:^|\r|\n)\s*(?:[\w.-]+@[\w.-]+:[^#$\r\n]*[#$]|root@[^#\r\n]*#|~?#)\s*$/,
  mcu: /(?:^|\r|\n)\s*mcu>\s*$/,
  defaultExec: '(?:^|\\r|\\n)\\s*(?:[\\w.-]+@[\\w.-]+:[^#$\\r\\n]*[#$]|root@[^#\\r\\n]*#|#|\\$|=>|U-Boot>|uboot>|boot>|msh\\s*/?>|mcu>)\\s*$',
};

function sliceUtf8Safe(str, budget, fromEnd = false) {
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
  if (buf.indexOf(0xff) === -1) return buf;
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
    this._settingsCache = null;
    this._refreshSettingsCache();
    if (this.eventBus && typeof this.eventBus.on === 'function') {
      this.eventBus.on('settings_updated', (safeCfg) => {
        if (safeCfg) this._applySettingsCache(safeCfg);
        else this._refreshSettingsCache();
      });
    }
  }

  _applySettingsCache(cfg) {
    this._settingsCache = {
      logDir: cfg.logDir || path.join(ROOT_DIR, 'logs'),
      autoSaveLogs: cfg.autoSaveLogs !== false,
      maxBufferLines: Number(cfg.maxBufferLines) || DEFAULT_MAX_BUFFER,
    };
  }

  _refreshSettingsCache() {
    const cfg = this.settingsManager ? this.settingsManager.get() : {};
    this._applySettingsCache(cfg || {});
  }

  _getSettings() {
    if (!this._settingsCache) this._refreshSettingsCache();
    return this._settingsCache;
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
    const clean = entry._clean !== undefined ? entry._clean : stripAnsi(entry.text);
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
      let settled = false;
      const done = (payload) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(payload);
      };
      const timeout = setTimeout(() => {
        try { py.kill('SIGTERM'); } catch { /* ignore */ }
        done({ backend: 'virtual-only', ports: [VIRTUAL_PORTS[0]] });
      }, 5000);
      py.stdout.on('data', (d) => (out += d.toString()));
      py.on('close', () => {
        let parsed = { backend: 'none', ports: [] };
        try {
          parsed = JSON.parse(out.trim());
        } catch {
          // fallback empty
        }
        done({ backend: parsed.backend, ports: [...VIRTUAL_PORTS, ...(parsed.ports || [])] });
      });
      py.on('error', () => {
        done({ backend: 'virtual-only', ports: [VIRTUAL_PORTS[0]] });
      });
    });
  }

  list() {
    return Array.from(this.sessions.values()).map((s) => this._publicView(s));
  }

  _requireSession(id) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);
    return s;
  }

  _resolveTargets(id, emptyMsg = 'No active sessions.') {
    const targets = id && id !== '*' ? [this.sessions.get(id)].filter(Boolean) : Array.from(this.sessions.values());
    if (targets.length === 0) {
      throw new Error(id && id !== '*' ? `Session not found: ${id}` : emptyMsg);
    }
    return targets;
  }

  _createSession({ id, name, type, config }) {
    const session = {
      id,
      name,
      type,
      status: 'connecting',
      config,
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
    return session;
  }

  _connectVirtual(session, mode, banner, disconnectMsg) {
    const runtime = new VirtualBoardRuntime(
      this.projectManager,
      (text) => this._pushEntry(session, 'device', text, Buffer.from(String(text), 'utf8')),
      mode,
      () => {
        if (session.status !== 'closed' && session.status !== 'disconnected' && !session.pausedForFlash) {
          session.handle = null;
          session.status = 'disconnected';
          this._pushEntry(session, 'system', disconnectMsg);
          this._emitSessionUpdate(session);
        }
      },
      (rawBuf) => this._handleIncomingRaw(session, rawBuf)
    );
    session.handle = runtime;
    session.status = 'connected';
    session.lastError = null;
    this._pushEntry(session, 'system', banner);
    this._emitSessionUpdate(session);
    runtime.start();
  }

  _handleTransportClose(session, handle, msg, { ignoreIfPaused = false } = {}) {
    if (session.handle !== handle) return;
    if (session.decoder) {
      const rem = session.decoder.end();
      if (rem) this._pushEntry(session, 'device', rem);
    }
    session.handle = null;
    if (session.status !== 'closed' && !(ignoreIfPaused && session.pausedForFlash)) {
      session.status = 'disconnected';
      this._pushEntry(session, 'system', msg);
      this._emitSessionUpdate(session);
    }
  }

  _writeToHandle(session, payloadBuf) {
    if (session.type === 'virtual-serial' || session.type === 'virtual-telnet') {
      session.handle.writeRaw(payloadBuf);
    } else if (session.type === 'serial') {
      session.handle.stdin.write(payloadBuf);
    } else if (session.type === 'telnet') {
      session.handle.write(payloadBuf);
    }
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
    const cleanText = stripAnsi(strText);
    const cleanLen = Buffer.byteLength(cleanText, 'utf8');
    const entry = {
      seq: s.seq,
      ts,
      tsStr: formatTimeMs(ts),
      source, // 'device' | 'user' | 'ai' | 'system'
      text: strText,
    };
    const rawByteLen = hasRaw ? rawBuf.length : Buffer.byteLength(strText, 'utf8');
    if (source !== 'system') {
      const b = hasRaw ? rawBuf : Buffer.from(strText, 'utf8');
      if (b.length > 0 && b.length <= 16384) {
        entry.hex = b.toString('hex');
      }
    }
    Object.defineProperty(entry, '_bytes', { value: cleanLen, enumerable: false });
    Object.defineProperty(entry, '_clean', { value: cleanText, enumerable: false });
    const maxBuf = this._getSettings().maxBufferLines || DEFAULT_MAX_BUFFER;
    if (s.buffer.capacity !== maxBuf) {
      s.buffer.setCapacity(maxBuf);
    }
    s.buffer.push(entry);
    if (source === 'device') {
      s.rxBytes += rawByteLen;
    } else if (source === 'user' || source === 'ai') {
      s.txBytes += rawByteLen;
    }
    s.lastActivityAt = ts;

    this._appendDiskLog(s, entry);
    if (source === 'device') {
      const clean = cleanText;
      if (SHELL_PROMPT_PATTERNS.linux.test(clean)) {
        s.detectedShell = 'linux';
      } else if (/(?:^|\r|\n)\s*(?:=>|U-Boot>|uboot>|boot>)\s*$/.test(clean)) {
        s.detectedShell = 'uboot';
      } else if (/(?:^|\r|\n)\s*msh\s*\/?>\s*$/.test(clean)) {
        s.detectedShell = 'msh';
      } else if (SHELL_PROMPT_PATTERNS.mcu.test(clean)) {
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
    const s = this._requireSession(id);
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
    const session = this._createSession({
      id,
      name,
      type: isVirtual ? 'virtual-serial' : 'serial',
      config: { port, baudRate, dataBits, parity, stopBits },
    });
    this._connectSerial(session);
    return this._publicView(session);
  }

  _connectSerial(session) {
    if (session.type === 'virtual-serial') {
      this._connectVirtual(
        session,
        'serial',
        `[SYS] Connected virtual serial ${session.config.port} @ ${session.config.baudRate} 8N1\r\n`,
        '[SYS] Serial disconnected. Press Enter to reconnect...\r\n'
      );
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

    proc.stdout.on('data', (chunk) => this._handleIncomingRaw(session, chunk));
    proc.stdin.on('error', () => {});
    proc.stderr.on('data', (chunk) => {
      const msg = chunk.toString('utf8').trim();
      if (msg) {
        session.lastError = msg;
        this._pushEntry(session, 'system', `[SERIAL ERR] ${msg}\r\n`);
      }
    });
    proc.on('close', (code) => {
      this._handleTransportClose(
        session,
        proc,
        `[SYS] Serial disconnected (code ${code}). Press Enter to reconnect...\r\n`,
        { ignoreIfPaused: true }
      );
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
    const session = this._createSession({
      id,
      name,
      type: isVirtual ? 'virtual-telnet' : 'telnet',
      config: { host, port, virtual: isVirtual },
    });
    this._connectTelnet(session);
    return this._publicView(session);
  }

  _connectTelnet(session) {
    if (session.type === 'virtual-telnet') {
      this._connectVirtual(
        session,
        'telnet',
        `[SYS] Connected virtual Telnet ${session.config.host}:${session.config.port}\r\n`,
        '[SYS] Telnet disconnected. Press Enter to reconnect...\r\n'
      );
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
      if (cleaned.length > 0) this._handleIncomingRaw(session, cleaned);
    });
    socket.on('error', (err) => {
      if (session.handle !== socket) return;
      session.lastError = err.message;
      session.status = 'error';
      this._pushEntry(session, 'system', `[TELNET ERR] ${err.message}\r\n`);
      this._emitSessionUpdate(session);
    });
    socket.on('close', () => {
      this._handleTransportClose(session, socket, '[SYS] Telnet disconnected. Press Enter to reconnect...\r\n');
    });
  }

  send(id, data, options = {}) {
    const s = this._requireSession(id);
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
    const s = this._requireSession(id);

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
    const firstEntry = s.buffer.first();
    if (sinceSeq > 0 && s.buffer.length > 0 && firstEntry && firstEntry.seq > sinceSeq + 1) {
      droppedLines = firstEntry.seq - sinceSeq - 1;
    }

    const mode = options.mode === 'tail'
      ? 'tail'
      : (options.mode === 'incremental' || explicitSeq !== undefined || cursorKey ? 'incremental' : 'tail');
    const format = ['text', 'entries', 'full'].includes(options.format) ? options.format : 'full';
    const offset = Math.max(0, Number(options.offset || 0));

    const hasPostFilter = sinceTs > 0 || untilTs > 0 || Boolean(patternStr);
    let totalMatchingCount = null;
    let filtered;
    if (!hasPostFilter) {
      totalMatchingCount = s.buffer.countAfterSeq(sinceSeq);
      if (mode === 'incremental') {
        filtered = s.buffer.sliceAfterSeq(sinceSeq, maxEntries);
      } else {
        const minIdx = s.buffer.findIndexAfterSeq(sinceSeq);
        const startIdx = Math.max(minIdx, s.buffer.length - maxEntries);
        filtered = s.buffer.slice(startIdx, s.buffer.length);
      }
    } else {
      filtered = sinceSeq > 0 ? s.buffer.sliceAfterSeq(sinceSeq) : s.buffer.toArray();
      if (sinceTs > 0) filtered = filtered.filter((e) => e.ts >= sinceTs);
      if (untilTs > 0) filtered = filtered.filter((e) => e.ts <= untilTs);
      if (filterRe) {
        filtered = filtered.filter((e) => filterRe.test(e._clean ?? stripAnsi(e.text)));
      } else if (patternStr) {
        const needle = patternStr.toLowerCase();
        filtered = filtered.filter((e) => (e._clean ?? stripAnsi(e.text)).toLowerCase().includes(needle));
      }
      totalMatchingCount = filtered.length;
    }

    const entryCost = (e) => {
      if (format === 'text') {
        return e._bytes !== undefined ? e._bytes : Buffer.byteLength(e._clean ?? stripAnsi(e.text), 'utf8');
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
        const cost = maxBytes > 0 ? entryCost(e) : 0;
        if (maxBytes > 0 && entries.length > 0 && used + cost > maxBytes) {
          break;
        }
        if (maxBytes > 0 && entries.length === 0 && (offset > 0 || cost > maxBytes)) {
          const clean = e._clean ?? stripAnsi(e.text);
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
        const cost = maxBytes > 0 ? entryCost(e) : 0;
        if (maxBytes > 0 && picked.length > 0 && used + cost > maxBytes) {
          break;
        }
        if (maxBytes > 0 && picked.length === 0 && cost > maxBytes) {
          const chunk = sliceUtf8Safe(e._clean ?? stripAnsi(e.text), maxBytes, true);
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

    const text = (format === 'text' || format === 'full') ? entries.map((e) => e._clean ?? stripAnsi(e.text)).join('') : '';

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
    const s = this._requireSession(id);
    s.buffer.clear();
    this.eventBus.emit('session_cleared', { sessionId: id });
    return { ok: true, sessionId: id };
  }

  attachRawTransfer(id, onRxBuf) {
    const s = this._requireSession(id);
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
    const s = this._requireSession(id);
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
    const s = this._requireSession(id);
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
    const s = this._requireSession(id);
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
    const s = this._requireSession(id);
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

  async searchSavedLog(id, { query = '', tailLines = 200, maxMatches = 100 } = {}) {
    const s = this._requireSession(id);
    if (!s.logFile || !fs.existsSync(s.logFile)) {
      return { sessionId: id, logFile: s.logFile || null, exists: false, lines: [] };
    }
    let re = null;
    if (query) {
      re = compileSafeRegex(query, 'i');
    }
    const tailCap = Math.max(1, Math.min(Number(tailLines || 200), 2000));
    const tailRing = re ? null : new RingBuffer(tailCap);
    const matched = [];
    let totalLines = 0;
    const rl = readline.createInterface({
      input: fs.createReadStream(s.logFile, { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });
    for await (const line of rl) {
      if (!line) continue;
      totalLines += 1;
      if (re) {
        if (matched.length < maxMatches && re.test(line)) {
          matched.push({ lineNumber: totalLines, text: line });
        }
      } else {
        tailRing.push(line);
      }
    }
    if (re) {
      return { sessionId: id, logFile: s.logFile, exists: true, totalLines, matches: matched };
    }
    return { sessionId: id, logFile: s.logFile, exists: true, totalLines, lines: tailRing.toArray() };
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
    const s = this._requireSession(id);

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
      const buffered = s.buffer.sliceAfterSeq(sinceSeq);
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
    const s = this._requireSession(id);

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
          acc += entry._clean ?? stripAnsi(entry.text);
          if (acc.length > 262144) acc = acc.slice(-262144);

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
    const s = this._requireSession(id);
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
      SHELL_PROMPT_PATTERNS.defaultExec;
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
          acc += entry._clean ?? stripAnsi(entry.text);
          if (acc.length > 262144) acc = acc.slice(-262144);
          if (waitPrompt && promptRe.test(acc)) {
            if (!markerRe || markerRe.test(acc)) {
              finish(false);
              return;
            }
          }
          if (!waitPrompt) {
            clearTimeout(idleTimer);
            idleTimer = setTimeout(() => finish(false), idleMs);
          }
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
    const clean = entry._clean ?? stripAnsi(entry.text);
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

module.exports = { SessionManager, RingBuffer, VirtualBoardRuntime };
