'use strict';

const crypto = require('crypto');

const DEFAULT_DANGEROUS_RULES = [
  {
    id: 'uboot_sf_erase',
    reason: 'SPI Flash erase (risk of erasing bootloader / env / RF calibration partition)',
    pattern: /\bsf\s+(erase|update)\b/i,
  },
  {
    id: 'uboot_nand_erase',
    reason: 'NAND Flash erase/scrub (scrub destroys factory bad-block markers!)',
    pattern: /\bnand\s+(erase(\.chip|\.part|\.spread)?|scrub)\b/i,
  },
  {
    id: 'uboot_mmc_erase',
    reason: 'eMMC/SD block erase or raw write',
    pattern: /\bmmc\s+erase\b/i,
  },
  {
    id: 'uboot_nor_erase',
    reason: 'Parallel NOR flash erase / unprotect',
    pattern: /(^|[;&|]\s*)(erase\s+(all|0x|\+)|protect\s+off)/i,
  },
  {
    id: 'uboot_env_reset',
    reason: 'Resetting U-Boot environment variables to defaults',
    pattern: /\benv\s+default\b|\bresetenv\b/i,
  },
  {
    id: 'linux_mtd_erase',
    reason: 'Linux MTD/flash erase or raw partition write',
    pattern: /\b(flash_erase|flash_eraseall|mtd\s+erase|mtd_debug\s+erase|ubiformat)\b/i,
  },
  {
    id: 'raw_disk_write',
    reason: 'Raw block/partition write or filesystem format (dd / mkfs / fdisk / parted)',
    pattern: /\b(dd\s+if=|mkfs(\.[a-z0-9]+)?\b|fdisk\b|parted\b|wipefs\b)/i,
  },
  {
    id: 'destructive_rm',
    reason: 'Recursive forced deletion (rm -rf)',
    pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r/i,
  },
  {
    id: 'chip_erase_tool',
    reason: 'Full chip/flash mass erase via host flasher',
    pattern: /\b(erase_flash|erase-flash|mass_erase|chip_erase|--erase-all)\b/i,
  },
];

class CommandGuard {
  constructor(eventBus, settingsManager, sessionManager) {
    this.eventBus = eventBus;
    this.settingsManager = settingsManager;
    this.sessionManager = sessionManager;
    this.approvals = new Map(); // id -> approval record
    this.waiters = new Map(); // id -> { resolve, timer }
  }

  inspect(commandText) {
    const cfg = this.settingsManager.get();
    if (!cfg.guardEnabled) {
      return { dangerous: false };
    }
    const text = String(commandText || '').trim();
    if (!text) return { dangerous: false };

    for (const rule of DEFAULT_DANGEROUS_RULES) {
      if (rule.pattern.test(text)) {
        return {
          dangerous: true,
          ruleId: rule.id,
          reason: rule.reason,
          command: text,
        };
      }
    }

    for (const rawPat of cfg.customGuardPatterns || []) {
      try {
        const re = new RegExp(rawPat, 'i');
        if (re.test(text)) {
          return {
            dangerous: true,
            ruleId: 'custom_rule',
            reason: `Matched custom guard pattern: ${rawPat}`,
            command: text,
          };
        }
      } catch {
        if (text.toLowerCase().includes(rawPat.toLowerCase())) {
          return {
            dangerous: true,
            ruleId: 'custom_rule',
            reason: `Matched custom guard keyword: ${rawPat}`,
            command: text,
          };
        }
      }
    }

    return { dangerous: false };
  }

  list() {
    return Array.from(this.approvals.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  getPending() {
    return this.list().filter((a) => a.status === 'pending');
  }

  requestApproval({ sessionId = null, channel = 'serial', command, reason, ruleId = 'guard', timeoutMs = 180000 }) {
    const id = `guard-${crypto.randomBytes(4).toString('hex')}`;
    const record = {
      id,
      sessionId,
      channel, // 'serial' | 'shell'
      command: String(command || ''),
      reason: String(reason || 'Potentially destructive embedded command'),
      ruleId,
      status: 'pending', // 'pending' | 'approved' | 'rejected' | 'timeout'
      note: '',
      createdAt: Date.now(),
      resolvedAt: null,
    };

    this.approvals.set(id, record);
    this.eventBus.emit('guard_approval', record);

    if (sessionId && this.sessionManager) {
      try {
        this.sessionManager.appendSystem(
          sessionId,
          `[GUARD BLOCKED] AI attempted dangerous command: "${record.command}" (${record.reason}). Waiting for user approval...`
        );
      } catch {
        // ignore if session closed
      }
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (record.status === 'pending') {
          record.status = 'timeout';
          record.resolvedAt = Date.now();
          this.waiters.delete(id);
          this.eventBus.emit('guard_approval_updated', record);
          resolve({ approved: false, record });
        }
      }, Math.max(5000, Math.min(timeoutMs, 600000)));

      this.waiters.set(id, { resolve, timer });
    });
  }

  resolveApproval(id, { approved = false, note = '' } = {}) {
    const record = this.approvals.get(id);
    if (!record) throw new Error(`Guard approval not found: ${id}`);
    if (record.status !== 'pending') return record;

    record.status = approved ? 'approved' : 'rejected';
    record.note = String(note || '');
    record.resolvedAt = Date.now();

    if (record.sessionId && this.sessionManager) {
      try {
        const tag = approved ? '[GUARD APPROVED]' : '[GUARD REJECTED]';
        const suffix = record.note ? ` — "${record.note}"` : '';
        this.sessionManager.appendSystem(
          record.sessionId,
          `${tag} "${record.command}"${suffix}`
        );
      } catch {
        // ignore
      }
    }

    const waiter = this.waiters.get(id);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.waiters.delete(id);
      waiter.resolve({ approved: Boolean(approved), record });
    }

    this.eventBus.emit('guard_approval_updated', record);
    return record;
  }
}

module.exports = { CommandGuard, DEFAULT_DANGEROUS_RULES };
