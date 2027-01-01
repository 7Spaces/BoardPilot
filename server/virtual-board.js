'use strict';

const fs = require('fs');
const path = require('path');

const VIRTUAL_PORTS = [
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

    const low = cmd.toLowerCase();
    const fw = /^(version|status|sensor|dmesg)/.test(low) ? this._getFirmwareState() : null;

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

module.exports = { VirtualBoardRuntime, VIRTUAL_PORTS };
