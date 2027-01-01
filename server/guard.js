'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const AUDIT_FILE = path.join(DATA_DIR, 'audit.jsonl');

const DEFAULT_DANGEROUS_RULES = [
  {
    id: 'uboot_sf_erase',
    reason: 'SPI Flash erase/update (risk of erasing bootloader / env / RF calibration partition)',
    pattern: /\bsf\s+(erase|update)\b/i,
  },
  {
    id: 'uboot_nand_erase',
    reason: 'NAND Flash erase/scrub (scrub destroys factory bad-block markers!)',
    pattern: /\bnand\s+(erase(\.chip|\.part|\.spread)?|scrub)\b/i,
  },
  {
    id: 'uboot_mmc_erase',
    reason: 'eMMC/SD block erase',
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
    reason: 'Linux MTD/flash erase or raw partition format',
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

function parseHexOrInt(val) {
  if (val === undefined || val === null) return NaN;
  const s = String(val).trim().replace(/^\+/, '');
  if (/^0x[0-9a-f]+$/i.test(s)) return parseInt(s, 16);
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  return NaN;
}

/**
 * Inspect U-Boot flash commands (sf erase/write, nand erase/write) for overlap
 * with user-locked flash address ranges (e.g. bootloader 0x0-0x80000).
 */
function checkProtectedFlashRegions(commandText, regions = []) {
  if (!commandText || !Array.isArray(regions) || regions.length === 0) return null;
  const text = String(commandText);
  const ranges = [];

  // Inspect ALL occurrences so chained commands ("sf write safe && sf erase 0x0 0x80000") cannot bypass locks.
  const eraseRe = /\b(?:sf|nand)\s+(?:erase(?:\.chip|\.part|\.spread)?|scrub)\s+(0x[0-9a-f]+|\d+)(?:\s+(\+?0x[0-9a-f]+|\+?\d+))?/gi;
  let m;
  while ((m = eraseRe.exec(text)) !== null) {
    const offset = parseHexOrInt(m[1]);
    const len = m[2] ? (parseHexOrInt(m[2]) || 0x1000) : 0x1000;
    if (Number.isFinite(offset)) ranges.push({ start: offset, end: offset + Math.max(1, len) });
  }

  const writeRe = /\b(?:sf|nand)\s+(?:write|update)\s+(?:0x[0-9a-f]+|\d+|\$\{?[a-z0-9_]+\}?)\s+(0x[0-9a-f]+|\d+)(?:\s+(0x[0-9a-f]+|\d+))?/gi;
  while ((m = writeRe.exec(text)) !== null) {
    const offset = parseHexOrInt(m[1]);
    const len = m[2] ? (parseHexOrInt(m[2]) || 0x1000) : 0x1000;
    if (Number.isFinite(offset)) ranges.push({ start: offset, end: offset + Math.max(1, len) });
  }

  if (ranges.length === 0) return null;

  for (const cmd of ranges) {
    for (const r of regions) {
      const rStart = parseHexOrInt(r.start);
      const rEnd = parseHexOrInt(r.end);
      if (!Number.isFinite(rStart) || !Number.isFinite(rEnd)) continue;
      if (cmd.start < rEnd && cmd.end > rStart) {
        return {
          region: r,
          cmdRange: `0x${cmd.start.toString(16)}-0x${cmd.end.toString(16)}`,
          reason: `Address range 0x${cmd.start.toString(16)}-0x${cmd.end.toString(16)} overlaps protected partition "${r.name}" (${r.start}-${r.end})!`,
        };
      }
    }
  }
  return null;
}

class CommandGuard {
  constructor(eventBus, settingsManager, sessionManager) {
    this.eventBus = eventBus;
    this.settingsManager = settingsManager;
    this.sessionManager = sessionManager;
    this.approvals = new Map(); // id -> approval record
    this.waiters = new Map(); // id -> { resolve, timer }
    this.auditLog = this._loadRecentAudit();
  }

  _loadRecentAudit() {
    try {
      if (fs.existsSync(AUDIT_FILE)) {
        const lines = fs.readFileSync(AUDIT_FILE, 'utf8').split(/\r?\n/).filter(Boolean);
        return lines
          .slice(-200)
          .map((l) => {
            try {
              return JSON.parse(l);
            } catch {
              return null;
            }
          })
          .filter(Boolean);
      }
    } catch {
      // ignore
    }
    return [];
  }

  recordAudit({ tool = '', category = '', channel = '', sessionId = null, command = '', decision = 'allowed', reason = '' }) {
    const entry = {
      id: `aud-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      ts: Date.now(),
      tool,
      category,
      channel,
      sessionId,
      command: String(command || '').slice(0, 240),
      decision, // 'allowed' | 'approved' | 'rejected' | 'denied' | 'timeout'
      reason: String(reason || '').slice(0, 240),
    };
    this.auditLog.push(entry);
    if (this.auditLog.length > 500) this.auditLog.shift();
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.appendFileSync(AUDIT_FILE, JSON.stringify(entry) + '\n', 'utf8');
    } catch {
      // ignore disk write errors
    }
    this.eventBus.emit('audit_entry', entry);
    return entry;
  }

  getAudit(limit = 100) {
    return this.auditLog.slice(-Math.max(1, Math.min(Number(limit || 100), 500))).reverse();
  }

  inspect(commandText) {
    const cfg = this.settingsManager.get();
    const text = String(commandText || '').trim();
    if (!text) return { dangerous: false };

    // Always check protected flash regions first (even in autonomous mode!)
    const regionHit = checkProtectedFlashRegions(text, cfg.security?.protectedRegions || []);
    if (regionHit) {
      return {
        dangerous: true,
        protectedRegionHit: true,
        ruleId: 'protected_flash_region',
        reason: regionHit.reason,
        command: text,
      };
    }

    if (!cfg.guardEnabled) {
      return { dangerous: false };
    }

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

  /**
   * Unified hardware permission & safety gate for all AI mutating actions.
   * Categories: 'serialWrite' | 'fileWrite' | 'shellExec' | 'flashFirmware' | 'destructiveCmd'
   */
  async authorize({ tool = '', category = 'serialWrite', command = '', sessionId = null, channel = 'serial' }) {
    const cfg = this.settingsManager.get();
    const sec = cfg.security || {};
    const mode = sec.mode || 'supervised';
    const perms = sec.permissions || {};

    // 1. Read-Only mode immediately blocks all mutating operations
    if (mode === 'read_only') {
      const reason = `Security Mode is READ-ONLY: "${category}" operations are locked.`;
      this.recordAudit({ tool, category, channel, sessionId, command, decision: 'denied', reason });
      return {
        allowed: false,
        blockedByGuard: true,
        status: 'denied',
        ruleId: 'read_only_mode',
        reason,
        command,
        message: reason,
      };
    }

    // 2. Check protected flash regions & destructive command rules
    const inspection = this.inspect(command);
    const effectiveCategory = inspection.dangerous ? 'destructiveCmd' : category;

    // Protected partition hits ALWAYS require approval (even in autonomous mode)
    const ruleId = inspection.ruleId || `ask_${effectiveCategory}`;
    const trustedRules = Array.isArray(sec.trustedRules) ? sec.trustedRules : [];
    let policy = perms[effectiveCategory] || (effectiveCategory === 'destructiveCmd' ? 'ask' : 'allow');
    if (inspection.protectedRegionHit) {
      policy = 'ask';
    } else if (mode === 'autonomous' && !inspection.dangerous && policy === 'ask') {
      policy = 'allow';
    }
    if (policy === 'ask' && !inspection.protectedRegionHit && trustedRules.includes(ruleId)) {
      policy = 'allow';
    }

    if (policy === 'deny') {
      const reason = inspection.dangerous
        ? `Policy DENY: ${inspection.reason}`
        : `Permission "${effectiveCategory}" is set to DENY in Security Settings.`;
      this.recordAudit({ tool, category: effectiveCategory, channel, sessionId, command, decision: 'denied', reason });
      return {
        allowed: false,
        blockedByGuard: true,
        status: 'denied',
        ruleId: inspection.ruleId || `deny_${effectiveCategory}`,
        reason,
        command,
        message: reason,
      };
    }

    if (policy === 'ask') {
      const reason = inspection.dangerous
        ? inspection.reason
        : `Permission "${effectiveCategory}" requires user confirmation.`;
      const decision = await this.requestApproval({
        sessionId,
        channel,
        category: effectiveCategory,
        command: command || `${tool} (${effectiveCategory})`,
        reason,
        ruleId,
      });
      this.recordAudit({
        tool,
        category: effectiveCategory,
        channel,
        sessionId,
        command,
        decision: decision.approved ? 'approved' : decision.record.status,
        reason,
      });
      if (decision.approved) {
        return { allowed: true, approvedByUser: true };
      }
      return {
        allowed: false,
        blockedByGuard: true,
        status: decision.record.status,
        ruleId: inspection.ruleId || `ask_${effectiveCategory}`,
        reason,
        command,
        note: decision.record.note || '',
        message: `Blocked by BoardPilot Security Policy (${decision.record.status}): ${reason}`,
      };
    }

    // Allowed
    this.recordAudit({ tool, category: effectiveCategory, channel, sessionId, command, decision: 'allowed', reason: `mode=${mode}` });
    return { allowed: true };
  }

  _prune() {
    if (this.approvals.size <= 200) return;
    for (const [id, rec] of this.approvals) {
      if (this.approvals.size <= 200) break;
      if (rec.status !== 'pending') this.approvals.delete(id);
    }
  }

  dispose() {
    for (const waiter of this.waiters.values()) {
      clearTimeout(waiter.timer);
    }
    this.waiters.clear();
  }

  list() {
    return Array.from(this.approvals.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  getPending() {
    return this.list().filter((a) => a.status === 'pending');
  }

  requestApproval({ sessionId = null, channel = 'serial', category = 'destructiveCmd', command, reason, ruleId = 'guard', timeoutMs = 180000 }) {
    const id = `guard-${crypto.randomBytes(4).toString('hex')}`;
    const record = {
      id,
      sessionId,
      channel,
      category,
      command: String(command || ''),
      reason: String(reason || 'Potentially destructive embedded command'),
      ruleId,
      status: 'pending',
      note: '',
      createdAt: Date.now(),
      resolvedAt: null,
    };

    this.approvals.set(id, record);
    this._prune();
    this.eventBus.emit('guard_approval', record);

    if (sessionId && this.sessionManager) {
      try {
        this.sessionManager.appendSystem(
          sessionId,
          `[GUARD BLOCKED] AI attempted guarded action: "${record.command}" (${record.reason}). Waiting for user approval...`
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

  resolveApproval(id, { approved = false, alwaysAllow = false, note = '' } = {}) {
    const record = this.approvals.get(id);
    if (!record) throw new Error(`Guard approval not found: ${id}`);
    if (record.status !== 'pending') return record;

    record.status = approved ? 'approved' : 'rejected';
    record.alwaysAllow = Boolean(approved && alwaysAllow && record.ruleId !== 'protected_flash_region');
    record.note = String(note || '');
    record.resolvedAt = Date.now();

    if (record.alwaysAllow && this.settingsManager) {
      const sec = this.settingsManager.get().security || {};
      const nextRules = Array.from(new Set([...(sec.trustedRules || []), record.ruleId].filter(Boolean)));
      const secPatch = { trustedRules: nextRules };
      if (record.category && record.category !== 'destructiveCmd' && record.ruleId === `ask_${record.category}`) {
        secPatch.permissions = { [record.category]: 'allow' };
      }
      this.settingsManager.update({ security: secPatch });
      this.eventBus.emit('settings_updated', this.settingsManager.getSafe());
    }

    if (record.sessionId && this.sessionManager) {
      try {
        const tag = approved ? (record.alwaysAllow ? '[GUARD ALWAYS ALLOWED]' : '[GUARD APPROVED]') : '[GUARD REJECTED]';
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

module.exports = { CommandGuard, DEFAULT_DANGEROUS_RULES, checkProtectedFlashRegions };
