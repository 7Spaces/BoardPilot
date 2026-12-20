'use strict';

/**
 * Embedded Log Analyzer
 * Scans serial/Telnet session logs for panics, faults, boot failures,
 * peripheral errors, watchdogs, and encoding issues.
 */

const RULES = [
  {
    id: 'hardfault',
    severity: 'critical',
    title: 'MCU HardFault / Exception',
    pattern: /(HardFault|BusFault|MemManage|UsageFault|Guru Meditation Error|LoadProhibited|StoreProhibited|InstrFetchProhibited)/i,
    hint: 'Check null pointer dereference, unaligned access, stack overflow, or invalid peripheral register pointer.',
  },
  {
    id: 'kernel_panic',
    severity: 'critical',
    title: 'Kernel Panic / Oops',
    pattern: /(Kernel panic|Unable to handle kernel|Oops:|Call Trace:|segfault at)/i,
    hint: 'Inspect the stack trace / PC address, verify device tree, rootfs mount args, or driver initialization.',
  },
  {
    id: 'watchdog',
    severity: 'critical',
    title: 'Watchdog Reset / Timeout',
    pattern: /(TG\dWDT|WDT[_ ]?RESET|watchdog.*(reset|timeout|expired)|Task watchdog got triggered|SW_RESET)/i,
    hint: 'A blocking loop or deadlock prevented feeding the watchdog. Check busy-waits, mutex deadlocks, or ISR latency.',
  },
  {
    id: 'assert_fail',
    severity: 'critical',
    title: 'Assertion Failure',
    pattern: /(assert failed|ASSERT\(|ESP_ERROR_CHECK failed|BUG_ON|PANIC:)/i,
    hint: 'Locate the failing file/line from the assertion message and inspect the precondition or return code.',
  },
  {
    id: 'sensor_i2c_spi',
    severity: 'error',
    title: 'Bus / Peripheral Error (I2C/SPI/UART/DMA)',
    pattern: /(I2C.*(NACK|timeout|error|fail)|SPI.*(timeout|error|fail)|DMA.*error|CRC (mismatch|error|fail)|sensor.*(init fail|timeout|not found)|bad checksum)/i,
    hint: 'Verify bus clock/pull-ups, slave address, CS pin timing, baud/SPI mode, or packet framing/CRC logic.',
  },
  {
    id: 'config_mismatch',
    severity: 'error',
    title: 'Invalid Config / Threshold / Boot Failure',
    pattern: /(invalid (config|param|baud|threshold)|boot failed|mount failed|no such file or directory|ERR_INVALID|CONFIG_ERROR|calibration fail)/i,
    hint: 'Check firmware configuration headers/constants, NVS/flash partitions, or environment variables.',
  },
  {
    id: 'oom',
    severity: 'error',
    title: 'Out of Memory / Allocation Failure',
    pattern: /(Out of memory|malloc fail|heap_caps_malloc|ENOMEM|stack overflow|Heap free:\s*0\b)/i,
    hint: 'Check memory leaks, reduce static/task stack buffers, or inspect heap fragmentation.',
  },
  {
    id: 'network_fail',
    severity: 'warning',
    title: 'Network / Connection Error',
    pattern: /(connection refused|link down|DHCP.*fail|wifi.*disconnect|ETIMEDOUT|host unreachable)/i,
    hint: 'Verify interface link status, IP/gateway configuration, firewall, or target daemon status.',
  },
  {
    id: 'generic_error',
    severity: 'warning',
    title: 'Generic Error Log',
    pattern: /(\[ERR(OR)?\]|\bERR\b:|\bERROR\b:|\bFAIL(ED)?\b)/i,
    hint: 'Review surrounding context lines to determine whether this error is fatal or transient.',
  },
];

function stripAnsi(str) {
  // eslint-disable-next-line no-control-regex
  return String(str).replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
}

function analyzeLogs(entries, options = {}) {
  const maxLines = options.maxLines || 500;
  const recent = Array.isArray(entries) ? entries.slice(-maxLines) : [];
  const findings = [];
  const seenKeys = new Set();

  let errorCount = 0;
  let criticalCount = 0;
  let warningCount = 0;
  let nonAsciiCount = 0;
  let totalChars = 0;

  for (let i = 0; i < recent.length; i++) {
    const entry = recent[i];
    if (entry.source === 'user' || entry.source === 'ai') continue;
    const clean = stripAnsi(entry.text || '');
    const lines = clean.split(/\r?\n/);

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      totalChars += line.length;
      for (let c = 0; c < line.length; c++) {
        const code = line.charCodeAt(c);
        if (code === 0xfffd || (code > 127 && code < 160)) {
          nonAsciiCount++;
        }
      }

      for (const rule of RULES) {
        if (rule.pattern.test(line)) {
          const dedupKey = `${rule.id}:${line.slice(0, 80)}`;
          if (seenKeys.has(dedupKey)) continue;
          seenKeys.add(dedupKey);

          if (rule.severity === 'critical') criticalCount++;
          else if (rule.severity === 'error') errorCount++;
          else warningCount++;

          findings.push({
            id: rule.id,
            severity: rule.severity,
            title: rule.title,
            hint: rule.hint,
            line,
            timestamp: entry.ts || null,
            seq: entry.seq || i,
          });
          break;
        }
      }
    }
  }

  // Baud rate mismatch heuristic
  if (totalChars > 30 && nonAsciiCount / totalChars > 0.15) {
    warningCount++;
    findings.unshift({
      id: 'baud_mismatch',
      severity: 'warning',
      title: 'Possible Baud Rate Mismatch',
      hint: 'High ratio of garbled/replacement characters detected. Try switching baud rate (e.g., 115200, 921600, 9600, 57600).',
      line: `Detected ${nonAsciiCount} garbled chars out of ${totalChars}`,
      timestamp: Date.now(),
      seq: -1,
    });
  }

  const health =
    criticalCount > 0
      ? 'critical'
      : errorCount > 0
        ? 'error'
        : warningCount > 0
          ? 'warning'
          : 'healthy';

  const summary =
    health === 'healthy'
      ? 'No errors or anomalies detected in recent logs.'
      : `Found ${criticalCount} critical, ${errorCount} error, and ${warningCount} warning item(s).`;

  return {
    health,
    summary,
    counts: { critical: criticalCount, error: errorCount, warning: warningCount },
    scannedEntries: recent.length,
    findings: findings.slice(0, 50),
  };
}

module.exports = { analyzeLogs, stripAnsi };
