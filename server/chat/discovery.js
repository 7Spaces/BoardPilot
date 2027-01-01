'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { getDshHome } = require('../mcp-config');
const { stripAnsiSimple, parseAgyModelsOutput } = require('./parsers');

const DEFAULT_MODELS = {
  agy: [
    { id: '', label: 'Auto (Antigravity default)' },
    { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
    { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
    { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
    { id: 'gemini-helium-high', label: 'Gemini Helium (High)' },
    { id: 'gemini-helium-xhigh', label: 'Gemini Helium (XHigh)' },
    { id: 'gemini-4-hydrogen-high', label: 'Gemini Hydrogen (High)' },
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  ],
  codex: [
    { id: '', label: 'Auto (Codex default)' },
    { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra (Latest)' },
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
    { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
    { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
    { id: 'gpt-6-sol', label: 'GPT-6 Sol' },
    { id: 'gpt-6-luna', label: 'GPT-6 Luna (Fast)' },
  ],
  dsh: [
    { id: '', label: 'Auto (DSH default)' },
    { id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash (Latest)' },
    { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
    { id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash' },
  ],
};

// Retired Codex models that fail with ChatGPT account sign-in in current Codex CLI
const RETIRED_CODEX_MODELS = new Set([
  'gpt-5.3-codex',
  'gpt-5.4',
  'gpt-5.4-mini',
  'gpt-5-codex',
  'gpt-5-codex-mini',
  'gpt-5.5',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'o3',
]);

// Retired DeepSeek API model aliases replaced by V4 / V4.1 Flash
const RETIRED_DSH_MODELS = new Set([
  'deepseek-chat',
  'deepseek-reasoner',
  'deepseek-v4',
]);

function pickBestBinaryCandidate(candidates, platform = process.platform) {
  const list = (candidates || []).map((s) => String(s || '').trim()).filter(Boolean);
  if (list.length === 0) return null;
  if (platform !== 'win32') return list[0];

  const rank = (p) => {
    const ext = path.extname(p).toLowerCase();
    if (ext === '.exe') return 0;
    if (ext === '.cmd') return 1;
    if (ext === '.bat') return 2;
    if (ext === '.com') return 3;
    return 9; // extensionless POSIX sh shim (e.g. npm\codex) cannot be executed by Windows CreateProcess
  };

  const sorted = [...list].sort((a, b) => rank(a) - rank(b));
  const best = sorted[0];
  // If only an extensionless shim was returned, check if sibling .exe / .cmd exists
  if (rank(best) === 9) {
    for (const ext of ['.exe', '.cmd', '.bat']) {
      if (fs.existsSync(`${best}${ext}`)) return `${best}${ext}`;
    }
  }
  return best;
}

function getExtraBinaryPaths(name, platform = process.platform, homeDir = os.homedir(), env = process.env) {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    const roamingAppData = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    const paths = [
      // Official Antigravity CLI Windows installer places agy.exe in %LOCALAPPDATA%\agy\bin\agy.exe
      path.join(localAppData, name, 'bin', `${name}.exe`),
      path.join(localAppData, name, `${name}.exe`),
      path.join(roamingAppData, 'npm', `${name}.cmd`),
      path.join(roamingAppData, 'npm', `${name}.exe`),
      path.join(localAppData, 'pnpm', `${name}.cmd`),
      path.join(localAppData, 'pnpm', `${name}.exe`),
      path.join(homeDir, '.local', 'bin', `${name}.exe`),
      path.join(homeDir, `.${name}`, 'bin', `${name}.exe`),
      path.join(homeDir, '.cargo', 'bin', `${name}.exe`),
      path.join(homeDir, 'scoop', 'shims', `${name}.exe`),
      path.join(homeDir, 'scoop', 'shims', `${name}.cmd`),
      path.join(localAppData, 'Programs', name, `${name}.exe`),
      path.join(localAppData, 'Programs', name, 'bin', `${name}.exe`),
    ];
    if (name === 'agy') {
      paths.push(path.join(homeDir, '.gemini', 'bin', 'agy.exe'));
    }
    if (name === 'dsh') {
      paths.push(
        path.join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'bin', 'dsh.exe'),
        path.join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'bin', 'dsh.cmd'),
        path.join(localAppData, 'Programs', 'deepseek-harness', 'resources', 'bin', 'dsh.exe')
      );
    }
    return paths;
  }

  const unixPaths = [
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
    path.join(homeDir, '.local', 'bin', name),
    path.join(homeDir, '.npm-global', 'bin', name),
    path.join(homeDir, '.cargo', 'bin', name),
    `/opt/antigravity/bin/${name}`,
  ];
  if (name === 'agy') {
    unixPaths.push(path.join(homeDir, '.gemini', 'bin', 'agy'));
  }
  return unixPaths;
}

function findBinary(name) {
  const isWin = process.platform === 'win32';
  const whichCmd = isWin ? 'where' : 'which';
  try {
    const out = execFileSync(whichCmd, [name], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    const chosen = pickBestBinaryCandidate(out.split(/\r?\n/));
    if (chosen) return chosen;
  } catch {
    // try common install paths (especially Windows installers that don't refresh PATH & macOS GUI apps)
  }

  for (const p of getExtraBinaryPaths(name)) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function isAntigravityIdeLauncher(binPath, platform = process.platform) {
  const norm = String(binPath || '').trim().replace(/\\/g, '/');
  if (!norm) return false;
  if (
    /\/(?:programs|program files(?: \(x86\))?)\/antigravity\/bin\/agy(?:\.(?:cmd|bat|exe))?$/i.test(norm) ||
    /\/antigravity\.app\//i.test(norm)
  ) {
    return true;
  }
  try {
    if (fs.existsSync(binPath)) {
      const binDir = path.dirname(binPath);
      if (path.basename(binDir).toLowerCase() === 'bin') {
        if (
          fs.existsSync(path.join(binDir, '..', 'Antigravity.exe')) ||
          fs.existsSync(path.join(binDir, '..', 'resources', 'app', 'out', 'cli.js'))
        ) {
          return true;
        }
      }
      const ext = path.extname(binPath).toLowerCase();
      if (ext === '.cmd' || ext === '.bat' || !ext) {
        const stat = fs.statSync(binPath);
        if (stat.isFile() && stat.size <= 16384) {
          const content = fs.readFileSync(binPath, 'utf8');
          if (/antigravity\.exe|resources[\\/]app[\\/]out[\\/]cli\.js|VSCODE_DEV|ELECTRON_RUN_AS_NODE/i.test(content)) {
            return true;
          }
        }
      }
    }
  } catch {
    // ignore read errors
  }
  return false;
}

function isIdeLauncherByHelp(binPath) {
  try {
    const spec = resolveSpawnCommand(binPath, ['--help'], process.env);
    const res = spawnSync(spec.cmd, spec.args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: spec.shell,
      env: spec.env,
      windowsHide: true,
      timeout: 3500,
    });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    return /--install-extension|--list-extensions|--disable-extensions/i.test(combined) && !/--output-format/i.test(combined);
  } catch {
    return false;
  }
}

function findAgyBinary() {
  const isWin = process.platform === 'win32';
  const rawCandidates = [];

  try {
    const out = isWin
      ? execFileSync('where', ['agy'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 3000,
        })
      : (() => {
          try {
            return execFileSync('which', ['-a', 'agy'], {
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'ignore'],
              timeout: 3000,
            });
          } catch {
            return execFileSync('which', ['agy'], {
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'ignore'],
              timeout: 3000,
            });
          }
        })();
    rawCandidates.push(...out.split(/\r?\n/));
  } catch {
    // fallback to common install paths below
  }

  rawCandidates.push(...getExtraBinaryPaths('agy'));

  const seen = new Set();
  const existing = [];
  for (const raw of rawCandidates) {
    const p = String(raw || '').trim();
    if (!p) continue;
    const key = isWin ? p.toLowerCase() : p;
    if (seen.has(key)) continue;
    seen.add(key);
    if (fs.existsSync(p)) existing.push(p);
  }

  const ideLaunchers = [];
  const cliCandidates = [];
  for (const p of existing) {
    if (isAntigravityIdeLauncher(p)) ideLaunchers.push(p);
    else cliCandidates.push(p);
  }

  if (isWin) {
    const rank = (p) => {
      const ext = path.extname(p).toLowerCase();
      if (ext === '.exe') return 0;
      if (ext === '.cmd') return 1;
      if (ext === '.bat') return 2;
      if (ext === '.com') return 3;
      return 9;
    };
    cliCandidates.sort((a, b) => rank(a) - rank(b));
  }

  let chosenCli = null;
  for (const p of cliCandidates) {
    if (isIdeLauncherByHelp(p)) {
      ideLaunchers.push(p);
      continue;
    }
    chosenCli = p;
    break;
  }

  return {
    binary: chosenCli || null,
    ideLauncher: chosenCli ? null : ideLaunchers[0] || null,
  };
}

/**
 * Parse an npm/pnpm/yarn Windows .cmd shim (e.g. C:\Users\...\npm\codex.cmd) to find
 * its underlying Node.js entry script so we can spawn Node directly with shell:false
 * (avoids ENOENT on extensionless shims, Node 22 EINVAL on .cmd, and cmd.exe newline/quote mangling).
 */
function parseNpmCmdShim(shimPath) {
  try {
    const content = fs.readFileSync(shimPath, 'utf8');
    const dir = path.dirname(shimPath);
    // Match both Windows .cmd shims ("%dp0%\node_modules\...\*.js" or "%~dp0node_modules\...\*.js")
    // and POSIX npm sh shims ("$basedir/node_modules/.../*.js")
    const jsMatch =
      content.match(/"?(?:%dp0%|%~dp0)[\\/]?([^"\r\n]+\.(?:[cm]?js))"?/i) ||
      content.match(/"?\$basedir[\\/]([^"\r\n]+\.(?:[cm]?js))"?/i);
    if (jsMatch) {
      const target = path.join(dir, jsMatch[1].replace(/[\\/]+/g, path.sep));
      if (fs.existsSync(target)) return { kind: 'node', target };
    }
    const exeMatch =
      content.match(/"?(?:%dp0%|%~dp0)[\\/]?([^"\r\n]+\.exe)"?/i) ||
      content.match(/"?\$basedir[\\/]([^"\r\n]+\.exe)"?/i);
    if (exeMatch) {
      const target = path.join(dir, exeMatch[1].replace(/[\\/]+/g, path.sep));
      if (fs.existsSync(target) && path.basename(target).toLowerCase() !== 'node.exe') {
        return { kind: 'exe', target };
      }
    }
    return null;
  } catch {
    return null;
  }
}

function resolveSpawnCommand(binPath, args = [], extraEnv = {}, platform = process.platform) {
  const isWin = platform === 'win32';
  let resolvedBin = binPath;

  if (isWin && resolvedBin) {
    const ext = path.extname(resolvedBin).toLowerCase();
    // Guard against stale extensionless npm shims (e.g. ...\npm\codex)
    if (!ext) {
      for (const candidateExt of ['.exe', '.cmd', '.bat']) {
        if (fs.existsSync(`${resolvedBin}${candidateExt}`)) {
          resolvedBin = `${resolvedBin}${candidateExt}`;
          break;
        }
      }
    }

    const finalExt = path.extname(resolvedBin).toLowerCase();
    if (finalExt === '.cmd' || finalExt === '.bat' || !finalExt) {
      const shim = parseNpmCmdShim(resolvedBin);
      if (shim && shim.kind === 'exe') {
        return {
          cmd: shim.target,
          args,
          shell: false,
          env: { ...extraEnv },
        };
      }
      if (shim && shim.kind === 'node') {
        const localNode = path.join(path.dirname(resolvedBin), 'node.exe');
        let nodeBin = fs.existsSync(localNode) ? localNode : null;
        const envOut = { ...extraEnv };
        if (!nodeBin) {
          if (!process.versions.electron) {
            nodeBin = process.execPath;
          } else {
            nodeBin = findBinary('node') || process.execPath;
            if (nodeBin === process.execPath) envOut.ELECTRON_RUN_AS_NODE = '1';
          }
        }
        return {
          cmd: nodeBin,
          args: [shim.target, ...args],
          shell: false,
          env: envOut,
        };
      }
      if (finalExt === '.cmd' || finalExt === '.bat') {
        return {
          cmd: resolvedBin,
          args,
          shell: true,
          env: { ...extraEnv },
        };
      }
    }
  }

  return {
    cmd: resolvedBin,
    args,
    shell: false,
    env: { ...extraEnv },
  };
}

function detectWslDistros() {
  if (process.platform !== 'win32') return [];
  try {
    const out = execFileSync('wsl.exe', ['-l', '-q'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });
    return out
      .replace(/\u0000/g, '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}


function runWslCommand(cmdArgs, wslDistro = '', timeout = 3000) {
  if (process.platform !== 'win32') return null;
  try {
    const args = [];
    if (wslDistro) args.push('-d', wslDistro);
    args.push('--', ...cmdArgs);
    return execFileSync('wsl.exe', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout,
    });
  } catch {
    return null;
  }
}

function probeModelsForAgy(agyBin, { useWsl = false, wslDistro = '' } = {}) {
  const attempts = [];
  if (agyBin) {
    attempts.push(() => {
      const spec = resolveSpawnCommand(agyBin, ['models', '--json'], process.env);
      return execFileSync(spec.cmd, spec.args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        shell: spec.shell,
        env: spec.env,
        windowsHide: true,
        timeout: 3000,
      });
    });
    attempts.push(() => {
      const spec = resolveSpawnCommand(agyBin, ['models'], process.env);
      return execFileSync(spec.cmd, spec.args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        shell: spec.shell,
        env: spec.env,
        windowsHide: true,
        timeout: 3000,
      });
    });
  }
  if (useWsl && process.platform === 'win32') {
    attempts.push(() => runWslCommand(['agy', 'models', '--json'], wslDistro));
    attempts.push(() => runWslCommand(['agy', 'models'], wslDistro));
  }

  for (const run of attempts) {
    try {
      const out = run();
      const mapped = parseAgyModelsOutput(out);
      if (mapped.length > 0) {
        return [{ id: '', label: 'Auto (Antigravity default)' }, ...mapped];
      }
    } catch {
      // try next probe strategy
    }
  }
  return DEFAULT_MODELS.agy;
}

function probeAgyVersion(agyBin) {
  if (!agyBin) return null;
  try {
    const spec = resolveSpawnCommand(agyBin, ['--version'], process.env);
    const res = spawnSync(spec.cmd, spec.args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: spec.shell,
      env: spec.env,
      windowsHide: true,
      timeout: 2000,
    });
    const raw = stripAnsiSimple(`${res.stdout || ''}\n${res.stderr || ''}`);
    const firstLine = raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    return firstLine ? firstLine.slice(0, 80) : null;
  } catch {
    return null;
  }
}

function getCodexHome(customHome) {
  return customHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

function readCodexDefaultModel(codexHome) {
  try {
    const cfgFile = path.join(getCodexHome(codexHome), 'config.toml');
    if (!fs.existsSync(cfgFile)) return '';
    const content = fs.readFileSync(cfgFile, 'utf8');
    // Match top-level `model = "..."` before the first [section]
    const topSection = content.split(/^\s*\[/m)[0] || '';
    const m = topSection.match(/^\s*model\s*=\s*["']([^"'\r\n]+)["']/m);
    return m ? m[1].trim() : '';
  } catch {
    return '';
  }
}

function parseCodexModelsCatalog(parsed) {
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.models)
      ? parsed.models
      : Array.isArray(parsed?.data)
        ? parsed.data
        : [];
  if (list.length === 0) return [];

  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item) continue;
    if (typeof item === 'string') {
      const id = item.trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push({ id, label: id });
      }
      continue;
    }
    if (item.hidden === true || item.visibility === 'hide' || item.deprecated === true || item.retired === true) {
      continue;
    }
    const id = String(item.slug || item.id || item.model || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = String(item.display_name || item.displayName || item.name || id).trim();
    const priority = typeof item.priority === 'number' ? item.priority : null;
    out.push({ id, label, _priority: priority });
  }

  if (out.some((m) => m._priority !== null)) {
    out.sort((a, b) => (a._priority ?? 9999) - (b._priority ?? 9999));
  }
  return out.map(({ id, label }) => ({ id, label }));
}

function probeModelsForCodex(codexBin, codexHome, { useWsl = false, wslDistro = '' } = {}) {
  const home = getCodexHome(codexHome);
  const configuredDefault = readCodexDefaultModel(home);
  const autoLabel = configuredDefault
    ? `Auto (Codex default: ${configuredDefault})`
    : 'Auto (Codex default)';

  // 1. Read local Codex CLI models_cache.json (populated automatically by Codex CLI for the signed-in account)
  try {
    const cacheFile = path.join(home, 'models_cache.json');
    if (fs.existsSync(cacheFile)) {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      const mapped = parseCodexModelsCatalog(parsed);
      if (mapped.length > 0) {
        return [{ id: '', label: autoLabel }, ...mapped];
      }
    }
  } catch {
    // ignore malformed cache
  }

  // 2. Fallback: ask installed Codex CLI for its built-in catalog via `codex debug models`
  if (codexBin) {
    try {
      const spec = resolveSpawnCommand(codexBin, ['debug', 'models'], process.env);
      const out = execFileSync(spec.cmd, spec.args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        shell: spec.shell,
        env: spec.env,
        windowsHide: true,
        timeout: 3000,
      });
      const parsed = JSON.parse(out);
      const mapped = parseCodexModelsCatalog(parsed);
      if (mapped.length > 0) {
        return [{ id: '', label: autoLabel }, ...mapped];
      }
    } catch {
      // older Codex builds may not support `codex debug models`
    }
  }

  // 3. WSL fallback on Windows when Codex runs inside WSL
  if (useWsl && process.platform === 'win32') {
    const wslCache = runWslCommand(['sh', '-lc', 'cat "$HOME/.codex/models_cache.json" 2>/dev/null'], wslDistro);
    if (wslCache) {
      try {
        const mapped = parseCodexModelsCatalog(JSON.parse(wslCache));
        if (mapped.length > 0) {
          return [{ id: '', label: autoLabel }, ...mapped];
        }
      } catch {
        // ignore invalid JSON
      }
    }
    const wslDebug = runWslCommand(['codex', 'debug', 'models'], wslDistro);
    if (wslDebug) {
      try {
        const mapped = parseCodexModelsCatalog(JSON.parse(wslDebug));
        if (mapped.length > 0) {
          return [{ id: '', label: autoLabel }, ...mapped];
        }
      } catch {
        // ignore invalid JSON
      }
    }
  }

  // 4. Fallback to up-to-date GPT-6.x Codex defaults
  return [{ id: '', label: autoLabel }, ...DEFAULT_MODELS.codex.slice(1)];
}

function probeModelsForDsh(dshHome) {
  const home = getDshHome(dshHome);
  const candidateFiles = [
    path.join(home, 'profiles', 'headless', 'cordis.patch.yml'),
    path.join(home, 'profiles', 'web', 'cordis.patch.yml'),
    path.join(home, 'profiles', 'desktop', 'cordis.patch.yml'),
    path.join(home, 'cordis.patch.yml'),
    path.join(home, 'settings.yaml'),
  ];

  let configuredDefault = '';
  const extraModels = [];
  const seen = new Set(DEFAULT_MODELS.dsh.map((m) => m.id).filter(Boolean));

  for (const file of candidateFiles) {
    if (!fs.existsSync(file)) continue;
    let content = '';
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }

    if (!configuredDefault) {
      const defBlock = content.match(/agent-default-model[\s\S]{0,300}?model:\s*['"]?([a-z0-9._:/-]+)['"]?/i);
      if (defBlock && defBlock[1]) {
        configuredDefault = defBlock[1].trim();
      }
    }

    // Collect custom model IDs listed under `models:` blocks in Cordis YAML patches
    const lines = content.split(/\r?\n/);
    let inModelsList = false;
    let modelsIndent = 0;
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const indent = rawLine.search(/\S/);
      if (/^models:\s*$/.test(trimmed)) {
        inModelsList = true;
        modelsIndent = indent;
        continue;
      }
      if (inModelsList) {
        if (indent <= modelsIndent && !trimmed.startsWith('-')) {
          inModelsList = false;
          continue;
        }
        const idMatch = trimmed.match(/^-?\s*id:\s*['"]?([a-z0-9._:/-]+)['"]?$/i);
        if (idMatch && idMatch[1]) {
          const mid = idMatch[1].trim();
          if (mid && !seen.has(mid)) {
            seen.add(mid);
            extraModels.push({ id: mid, label: `${mid} (configured)` });
          }
        }
      }
    }
  }

  if (configuredDefault && !seen.has(configuredDefault)) {
    seen.add(configuredDefault);
    extraModels.unshift({ id: configuredDefault, label: `${configuredDefault} (configured)` });
  }

  const autoLabel = configuredDefault
    ? `Auto (DSH default: ${configuredDefault})`
    : 'Auto (DSH default)';

  return [{ id: '', label: autoLabel }, ...DEFAULT_MODELS.dsh.slice(1), ...extraModels];
}

/**
 * Extract readable text delta / tool step / thread id from agy stream-json, codex --json, or dsh --profile headless --json JSONL lines.
 */

module.exports = {
  DEFAULT_MODELS,
  RETIRED_CODEX_MODELS,
  RETIRED_DSH_MODELS,
  pickBestBinaryCandidate,
  getExtraBinaryPaths,
  findBinary,
  isAntigravityIdeLauncher,
  isIdeLauncherByHelp,
  findAgyBinary,
  parseNpmCmdShim,
  resolveSpawnCommand,
  detectWslDistros,
  runWslCommand,
  probeModelsForAgy,
  probeAgyVersion,
  getCodexHome,
  readCodexDefaultModel,
  parseCodexModelsCatalog,
  probeModelsForCodex,
  probeModelsForDsh,
};
