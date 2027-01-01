'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const PROJECTS_FILE = path.join(DATA_DIR, 'projects.json');
const SAMPLE_DIR = path.join(ROOT_DIR, 'samples', 'demo-mcu');

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function defaultState() {
  return {
    activeProjectId: 'demo-mcu',
    projects: [
      {
        id: 'demo-mcu',
        name: 'Demo MCU Sensor Node',
        rootPath: SAMPLE_DIR,
        board: 'ESP32-S3 / STM32 Virtual Target',
        description: 'Built-in sample embedded firmware project with a deliberate I2C clock bug you can diagnose, patch, rebuild, flash, and verify live.',
        buildCmd: 'bash scripts/build.sh',
        flashCmd: 'bash scripts/flash.sh',
        autoReopenSerial: true,
        verifyPattern: 'SYSTEM_READY',
        connections: [
          {
            id: 'demo-uart0',
            name: 'UART0 Console',
            type: 'virtual-serial',
            port: 'VIRTUAL://UART0',
            baudRate: 115200,
          },
          {
            id: 'demo-telnet0',
            name: 'Edge Linux Telnet',
            type: 'virtual-telnet',
            host: '127.0.0.1',
            port: 2323,
          },
        ],
        macros: [
          { label: 'status', cmd: 'status' },
          { label: 'help', cmd: 'help' },
          { label: 'reboot', cmd: 'reboot' },
          { label: 'sensor read', cmd: 'sensor read' },
          { label: 'dmesg', cmd: 'dmesg' },
        ],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ],
  };
}

class ProjectManager {
  constructor() {
    ensureDataDir();
    this.state = this._load();
  }

  _load() {
    try {
      if (fs.existsSync(PROJECTS_FILE)) {
        const raw = fs.readFileSync(PROJECTS_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.projects) && parsed.projects.length > 0) {
          return parsed;
        }
      }
    } catch (err) {
      console.error('[projects] Failed to load projects.json, using defaults:', err.message);
    }
    const def = defaultState();
    this._save(def);
    return def;
  }

  _save(state = this.state) {
    ensureDataDir();
    fs.writeFileSync(PROJECTS_FILE, JSON.stringify(state, null, 2), 'utf8');
  }

  list() {
    return {
      activeProjectId: this.state.activeProjectId,
      projects: this.state.projects,
    };
  }

  getActive() {
    return (
      this.state.projects.find((p) => p.id === this.state.activeProjectId) ||
      this.state.projects[0] ||
      null
    );
  }

  getById(id) {
    return this.state.projects.find((p) => p.id === id) || null;
  }

  select(id) {
    const project = this.getById(id);
    if (!project) {
      throw new Error(`Project not found: ${id}`);
    }
    this.state.activeProjectId = id;
    this._save();
    return project;
  }

  create(payload) {
    const id = payload.id || `proj-${crypto.randomBytes(4).toString('hex')}`;
    if (this.getById(id)) {
      throw new Error(`Project ID already exists: ${id}`);
    }
    const resolvedRoot = path.resolve(payload.rootPath || SAMPLE_DIR);
    const inferredName = path.basename(resolvedRoot) || 'Embedded Project';
    const now = new Date().toISOString();
    const project = {
      id,
      name: String(payload.name || inferredName).trim(),
      rootPath: resolvedRoot,
      board: String(payload.board || '').trim(),
      description: String(payload.description || '').trim(),
      buildCmd: String(payload.buildCmd || '').trim(),
      flashCmd: String(payload.flashCmd || '').trim(),
      autoReopenSerial: payload.autoReopenSerial !== false,
      verifyPattern: String(payload.verifyPattern || '').trim(),
      connections: Array.isArray(payload.connections) ? payload.connections : [],
      macros: Array.isArray(payload.macros)
        ? payload.macros
        : [
            { label: 'help', cmd: 'help' },
            { label: 'status', cmd: 'status' },
            { label: 'reboot', cmd: 'reboot' },
          ],
      createdAt: now,
      updatedAt: now,
    };
    this.state.projects.push(project);
    this.state.activeProjectId = project.id;
    this._save();
    return project;
  }

  browseDirectory(targetPath) {
    const start = targetPath ? path.resolve(String(targetPath)) : os.homedir();
    const resolved = fs.existsSync(start) && fs.statSync(start).isDirectory() ? start : os.homedir();
    const parent = path.dirname(resolved);
    let entries = [];
    try {
      entries = fs.readdirSync(resolved, { withFileTypes: true });
    } catch {
      entries = [];
    }
    const directories = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => ({
        name: e.name,
        path: path.join(resolved, e.name),
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 120);

    return {
      currentPath: resolved,
      parentPath: parent !== resolved ? parent : null,
      homePath: os.homedir(),
      directories,
    };
  }

  update(id, patch) {
    const idx = this.state.projects.findIndex((p) => p.id === id);
    if (idx === -1) throw new Error(`Project not found: ${id}`);
    const current = this.state.projects[idx];
    const allowed = [
      'name',
      'rootPath',
      'board',
      'description',
      'buildCmd',
      'flashCmd',
      'autoReopenSerial',
      'verifyPattern',
      'connections',
      'macros',
      'profileId',
    ];
    const cleanPatch = {};
    for (const key of allowed) {
      if (patch && Object.prototype.hasOwnProperty.call(patch, key)) {
        cleanPatch[key] = patch[key];
      }
    }
    const updated = {
      ...current,
      ...cleanPatch,
      id: current.id,
      rootPath: cleanPatch.rootPath ? path.resolve(cleanPatch.rootPath) : current.rootPath,
      updatedAt: new Date().toISOString(),
    };
    this.state.projects[idx] = updated;
    this._save();
    return updated;
  }

  remove(id) {
    if (this.state.projects.length <= 1) {
      throw new Error('Cannot delete the last remaining project.');
    }
    const idx = this.state.projects.findIndex((p) => p.id === id);
    if (idx === -1) throw new Error(`Project not found: ${id}`);
    this.state.projects.splice(idx, 1);
    if (this.state.activeProjectId === id) {
      this.state.activeProjectId = this.state.projects[0].id;
    }
    this._save();
    return { deleted: id, activeProjectId: this.state.activeProjectId };
  }

  _resolveSafePath(project, relPath) {
    if (!project) throw new Error('No active project');
    const root = path.resolve(project.rootPath);
    const cleaned = String(relPath || '').replace(/^[/\\]+/, '');
    const resolved = path.resolve(root, cleaned);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      throw new Error(`Path escapes project root: ${relPath}`);
    }
    let realRoot = root;
    try {
      realRoot = fs.realpathSync(root);
    } catch {
      return { root, resolved };
    }
    let checkPath = resolved;
    while (!fs.existsSync(checkPath) && path.dirname(checkPath) !== checkPath) {
      checkPath = path.dirname(checkPath);
    }
    try {
      const realCheck = fs.realpathSync(checkPath);
      if (realCheck !== realRoot && !realCheck.startsWith(realRoot + path.sep)) {
        throw new Error(`Path escapes project root via symlink: ${relPath}`);
      }
    } catch (err) {
      if (err && /escapes project root/.test(err.message)) throw err;
    }
    return { root, resolved };
  }

  listFiles(projectId) {
    const project = projectId ? this.getById(projectId) : this.getActive();
    if (!project) throw new Error('Project not found');
    const root = path.resolve(project.rootPath);
    if (!fs.existsSync(root)) return [];

    const results = [];
    const ignore = new Set(['node_modules', '.git', 'build', 'dist', '__pycache__']);

    const walk = (dir, depth = 0) => {
      if (depth > 4 || results.length >= 200) return;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      for (const entry of entries) {
        if (ignore.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        const rel = path.relative(root, full).replace(/\\/g, '/');
        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else {
          let size = 0;
          try {
            size = fs.statSync(full).size;
          } catch {
            // ignore
          }
          results.push({ path: rel, size, name: entry.name });
        }
      }
    };

    walk(root);
    return results;
  }

  readFile(relPath, projectId) {
    const project = projectId ? this.getById(projectId) : this.getActive();
    const { resolved } = this._resolveSafePath(project, relPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`File not found: ${relPath}`);
    }
    const stat = fs.statSync(resolved);
    if (stat.size > 512 * 1024) {
      throw new Error('File too large to display (>512KB)');
    }
    return {
      path: relPath,
      content: fs.readFileSync(resolved, 'utf8'),
      size: stat.size,
      updatedAt: stat.mtime.toISOString(),
    };
  }

  writeFile(relPath, content, projectId) {
    const project = projectId ? this.getById(projectId) : this.getActive();
    const { resolved } = this._resolveSafePath(project, relPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });

    let previous = null;
    if (fs.existsSync(resolved)) {
      previous = fs.readFileSync(resolved, 'utf8');
    }

    fs.writeFileSync(resolved, String(content), 'utf8');
    return {
      path: relPath,
      bytes: Buffer.byteLength(String(content), 'utf8'),
      changed: previous !== String(content),
      updatedAt: new Date().toISOString(),
    };
  }
}

module.exports = { ProjectManager, SAMPLE_DIR, ROOT_DIR };
