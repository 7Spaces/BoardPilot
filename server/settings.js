'use strict';

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const DEFAULT_LOG_DIR = path.join(ROOT_DIR, 'logs');

function defaultSettings() {
  return {
    logDir: DEFAULT_LOG_DIR,
    autoSaveLogs: true,
    maxBufferLines: 10000,
    showTimestamps: true,
    guardEnabled: true,
    customGuardPatterns: [],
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
        return { ...def, ...parsed };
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
    return { ...this.settings };
  }

  update(patch = {}) {
    const next = { ...this.settings };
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
    this.settings = next;
    this._ensureLogDir();
    this._save();
    return this.get();
  }
}

module.exports = { SettingsManager, DEFAULT_LOG_DIR };
