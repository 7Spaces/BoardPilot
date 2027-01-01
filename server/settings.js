'use strict';

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const DEFAULT_LOG_DIR = path.join(ROOT_DIR, 'logs');

const DEFAULT_PERMISSIONS = {
  serialWrite: 'allow',
  fileWrite: 'allow',
  shellExec: 'allow',
  flashFirmware: 'allow',
  destructiveCmd: 'ask',
};

const DEFAULT_PROTECTED_REGIONS = [
  { name: 'Bootloader / U-Boot', start: '0x00000000', end: '0x00080000' },
];

const DEFAULT_HIGHLIGHTS = [
  {
    id: 'hl-err',
    pattern: '\\b(ERROR|ERR|FATAL|PANIC|HardFault|Guru Meditation|NACK|TIMEOUT|FAIL(?:ED)?)\\b',
    color: 'red',
    bold: true,
    enabled: true,
  },
  {
    id: 'hl-warn',
    pattern: '\\b(WARN(?:ING)?|RETRY|DEPRECATED)\\b',
    color: 'yellow',
    bold: false,
    enabled: true,
  },
  {
    id: 'hl-ok',
    pattern: '\\b(SYSTEM_READY|INIT_OK|PASS(?:ED)?|SUCCESS|READY)\\b',
    color: 'green',
    bold: true,
    enabled: true,
  },
];

const DEFAULT_CUSTOM_API = {
  name: 'Custom API',
  protocol: 'openai', // 'openai' | 'anthropic'
  baseUrl: '',
  apiKey: '',
  model: '',
  models: [],
  enableTools: true,
};

function maskSecret(secret) {
  const s = String(secret || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '***';
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

function defaultSettings() {
  return {
    logDir: DEFAULT_LOG_DIR,
    autoSaveLogs: true,
    maxBufferLines: 10000,
    showTimestamps: true,
    guardEnabled: true,
    customGuardPatterns: [],
    highlights: DEFAULT_HIGHLIGHTS.map((h) => ({ ...h })),
    customApi: { ...DEFAULT_CUSTOM_API, models: [] },
    security: {
      mode: 'supervised', // 'read_only' | 'supervised' | 'autonomous'
      permissions: { ...DEFAULT_PERMISSIONS },
      protectedRegions: DEFAULT_PROTECTED_REGIONS.map((r) => ({ ...r })),
      trustedRules: [],
      apiToken: '',
    },
  };
}

class SettingsManager {
  constructor() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    this.settings = this._load();
    this._ensureLogDir();
  }

  _load() {
    const def = defaultSettings();
    try {
      if (fs.existsSync(SETTINGS_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
        return {
          ...def,
          ...parsed,
          highlights: Array.isArray(parsed.highlights) ? parsed.highlights : def.highlights,
          customApi: {
            ...DEFAULT_CUSTOM_API,
            ...(parsed.customApi || {}),
            models: Array.isArray(parsed.customApi?.models)
              ? parsed.customApi.models.map((s) => String(s || '').trim()).filter(Boolean)
              : [],
          },
          security: {
            ...def.security,
            ...(parsed.security || {}),
            permissions: {
              ...DEFAULT_PERMISSIONS,
              ...(parsed.security?.permissions || {}),
            },
            protectedRegions: Array.isArray(parsed.security?.protectedRegions)
              ? parsed.security.protectedRegions
              : def.security.protectedRegions,
          },
        };
      }
    } catch (err) {
      console.error('[settings] Failed to load settings.json, using defaults:', err.message);
    }
    this._save(def);
    return def;
  }

  _save(data = this.settings) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(data, null, 2) + '\n', 'utf8');
  }

  _ensureLogDir() {
    try {
      if (this.settings.logDir) {
        fs.mkdirSync(this.settings.logDir, { recursive: true });
      }
    } catch (err) {
      console.error('[settings] Failed to create logDir:', err.message);
    }
  }

  get() {
    return JSON.parse(JSON.stringify(this.settings));
  }

  getSafe() {
    const out = this.get();
    const rawKey = String(out.customApi?.apiKey || '').trim();
    out.customApi = {
      ...DEFAULT_CUSTOM_API,
      ...(out.customApi || {}),
      models: Array.isArray(out.customApi?.models) ? out.customApi.models : [],
      apiKey: '',
      hasApiKey: Boolean(rawKey),
      apiKeyMasked: maskSecret(rawKey),
    };
    const rawToken = String(out.security?.apiToken || '').trim();
    out.security = {
      ...(out.security || {}),
      apiToken: '',
      hasApiToken: Boolean(rawToken),
      apiTokenMasked: maskSecret(rawToken),
    };
    return out;
  }

  getEffectiveToken() {
    return (process.env.BOARDPILOT_TOKEN || this.settings.security?.apiToken || '').trim();
  }

  update(patch = {}) {
    const next = this.get();
    if (patch.logDir !== undefined && String(patch.logDir).trim()) {
      next.logDir = path.resolve(String(patch.logDir).trim());
    }
    if (patch.autoSaveLogs !== undefined) {
      next.autoSaveLogs = Boolean(patch.autoSaveLogs);
    }
    if (patch.maxBufferLines !== undefined) {
      const n = Number(patch.maxBufferLines);
      if (Number.isFinite(n) && n >= 200) {
        next.maxBufferLines = Math.min(Math.round(n), 200000);
      }
    }
    if (patch.showTimestamps !== undefined) {
      next.showTimestamps = Boolean(patch.showTimestamps);
    }
    if (patch.guardEnabled !== undefined) {
      next.guardEnabled = Boolean(patch.guardEnabled);
    }
    if (Array.isArray(patch.customGuardPatterns)) {
      next.customGuardPatterns = patch.customGuardPatterns
        .map((s) => String(s).trim())
        .filter(Boolean)
        .slice(0, 50);
    }
    if (Array.isArray(patch.highlights)) {
      const allowedColors = new Set([
        'red',
        'yellow',
        'green',
        'cyan',
        'blue',
        'magenta',
        'bg-red',
        'bg-yellow',
        'bg-green',
        'bg-cyan',
      ]);
      next.highlights = patch.highlights
        .filter((h) => h && String(h.pattern || '').trim())
        .map((h, i) => ({
          id: String(h.id || `hl-${Date.now()}-${i}`),
          pattern: String(h.pattern).trim().slice(0, 200),
          color: allowedColors.has(h.color) ? h.color : 'yellow',
          bold: Boolean(h.bold),
          enabled: h.enabled !== false,
        }))
        .slice(0, 50);
    }
    if (patch.customApi && typeof patch.customApi === 'object') {
      const ca = patch.customApi;
      next.customApi = {
        ...DEFAULT_CUSTOM_API,
        ...(next.customApi || {}),
      };
      if (ca.name !== undefined) {
        next.customApi.name = String(ca.name || '').trim().slice(0, 40) || 'Custom API';
      }
      if (ca.protocol === 'openai' || ca.protocol === 'anthropic') {
        next.customApi.protocol = ca.protocol;
      }
      if (ca.baseUrl !== undefined) {
        next.customApi.baseUrl = String(ca.baseUrl || '').trim().replace(/\/+$/, '');
      }
      if (ca.clearApiKey === true) {
        next.customApi.apiKey = '';
      } else if (ca.apiKey !== undefined && String(ca.apiKey).trim() !== '') {
        next.customApi.apiKey = String(ca.apiKey).trim();
      }
      if (ca.model !== undefined) {
        next.customApi.model = String(ca.model || '').trim();
      }
      if (Array.isArray(ca.models)) {
        const seen = new Set();
        const models = [];
        for (const item of ca.models) {
          const id = String(item || '').trim();
          if (id && !seen.has(id)) {
            seen.add(id);
            models.push(id);
            if (models.length >= 100) break;
          }
        }
        next.customApi.models = models;
      }
      if (ca.enableTools !== undefined) {
        next.customApi.enableTools = Boolean(ca.enableTools);
      }
    }
    if (patch.security && typeof patch.security === 'object') {
      const sec = patch.security;
      if (sec.mode && ['read_only', 'supervised', 'autonomous'].includes(sec.mode)) {
        next.security.mode = sec.mode;
      }
      if (sec.permissions && typeof sec.permissions === 'object') {
        for (const k of Object.keys(DEFAULT_PERMISSIONS)) {
          const v = sec.permissions[k];
          if (v && ['allow', 'ask', 'deny'].includes(v)) {
            next.security.permissions[k] = v;
          }
        }
      }
      if (Array.isArray(sec.protectedRegions)) {
        next.security.protectedRegions = sec.protectedRegions
          .filter((r) => r && r.start !== undefined && r.end !== undefined)
          .map((r) => ({
            name: String(r.name || 'Protected Partition').trim(),
            start: String(r.start).trim(),
            end: String(r.end).trim(),
          }))
          .slice(0, 30);
      }
      if (Array.isArray(sec.trustedRules)) {
        const seen = new Set();
        const rules = [];
        for (const r of sec.trustedRules) {
          const rule = String(r || '').trim();
          if (rule && rule !== 'protected_flash_region' && !seen.has(rule)) {
            seen.add(rule);
            rules.push(rule);
            if (rules.length >= 100) break;
          }
        }
        next.security.trustedRules = rules;
      }
      if (sec.apiToken !== undefined) {
        next.security.apiToken = String(sec.apiToken).trim();
      }
    }

    this.settings = next;
    this._ensureLogDir();
    this._save();
    return this.get();
  }
}

module.exports = {
  SettingsManager,
  DEFAULT_LOG_DIR,
  DEFAULT_PERMISSIONS,
  DEFAULT_PROTECTED_REGIONS,
  DEFAULT_CUSTOM_API,
  maskSecret,
};
