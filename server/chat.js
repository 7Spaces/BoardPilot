'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile, execFileSync, spawnSync } = require('child_process');
const { promisify } = require('util');
const { StringDecoder } = require('string_decoder');
const execFileAsync = promisify(execFile);
const { buildDshPatchYaml, MCP_TOOLS } = require('./mcp-handler');
const { maskSecret } = require('./settings');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const CHATS_FILE = path.join(DATA_DIR, 'chats.json');
const MCP_ENTRY = path.join(ROOT_DIR, 'mcp', 'server.js');
const SKILL_SRC = path.join(ROOT_DIR, 'skills', 'boardpilot-debug', 'SKILL.md');
const VALID_PROVIDERS = new Set(['agy', 'codex', 'dsh', 'custom']);

const CUSTOM_API_TOOL_NAMES = new Set([
  'boardpilot_snapshot',
  'boardpilot_list_sessions',
  'boardpilot_list_ports',
  'boardpilot_read',
  'boardpilot_send',
  'boardpilot_exec',
  'boardpilot_wait_for',
  'boardpilot_enter_uboot',
  'boardpilot_analyze_logs',
  'boardpilot_symbolize_crash',
  'boardpilot_search_saved_logs',
  'boardpilot_list_files',
  'boardpilot_read_file',
  'boardpilot_write_file',
  'boardpilot_run_command',
  'boardpilot_build_flash_verify',
  'boardpilot_disconnect',
  'boardpilot_request_user_action',
]);

function buildCustomEndpointUrl(baseUrl, protocol = 'openai') {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (protocol === 'anthropic') {
    if (/\/messages$/i.test(clean)) return clean;
    if (/\/v\d+$/i.test(clean)) return `${clean}/messages`;
    return `${clean}/v1/messages`;
  }
  if (/\/chat\/completions$/i.test(clean)) return clean;
  if (/\/(?:v\d+(?:beta)?|openai)(?:\/openai)?$/i.test(clean)) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

function buildCustomModelsUrl(baseUrl) {
  let clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  clean = clean.replace(/\/(?:chat\/completions|messages)$/i, '').replace(/\/+$/, '');
  if (!clean) return '';
  if (/\/models$/i.test(clean)) return clean;
  if (/\/(?:v\d+(?:beta)?|openai)(?:\/openai)?$/i.test(clean)) return `${clean}/models`;
  return `${clean}/v1/models`;
}

function buildCustomApiTools(protocol = 'openai') {
  const selected = (MCP_TOOLS || []).filter((t) => CUSTOM_API_TOOL_NAMES.has(t.name));
  return selected.map((t) => {
    const schema = t.inputSchema || {};
    const params = {
      type: 'object',
      properties: schema.properties || {},
    };
    if (Array.isArray(schema.required) && schema.required.length > 0) {
      params.required = schema.required;
    }
    if (protocol === 'anthropic') {
      return {
        name: t.name,
        description: t.description || '',
        input_schema: params,
      };
    }
    return {
      type: 'function',
      function: {
        name: t.name,
        description: t.description || '',
        parameters: params,
      },
    };
  });
}

function buildCustomModelsList(cfg = {}) {
  const seen = new Set();
  const ids = [];
  const rawList = [cfg.model, ...(Array.isArray(cfg.models) ? cfg.models : [])];
  for (const raw of rawList) {
    const id = String(raw || '').trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  const autoLabel = cfg.model
    ? `Auto (Default: ${cfg.model})`
    : 'Auto (Custom API default)';
  return [
    { id: '', label: autoLabel },
    ...ids.map((id) => ({ id, label: id })),
  ];
}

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

function stripAnsiSimple(str) {
  return String(str || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function parseWslUncPath(winPath) {
  const m = String(winPath || '').trim().match(/^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(?:\\(.*))?$/i);
  if (!m) return null;
  const rel = (m[2] || '').replace(/\\/g, '/').replace(/^\/+/, '');
  return {
    distro: m[1],
    linuxPath: '/' + rel,
  };
}

function isAgyAuthPromptText(str) {
  const clean = stripAnsiSimple(str);
  return (
    /waiting for authentication\s*\(timeout/i.test(clean) ||
    /paste the authorization code here/i.test(clean) ||
    (/accounts\.google\.com\/o\/oauth2/i.test(clean) && /antigravity\.google\/oauth-callback/i.test(clean))
  );
}

function isAgyAuthErrorText(str) {
  const clean = stripAnsiSimple(str);
  return /authentication (?:required|failed|timed out)|not logged into antigravity|auth expired|sign in required|please (?:log|sign) in/i.test(
    clean
  );
}

function extractAuthUrl(str) {
  const clean = stripAnsiSimple(str);
  const m =
    clean.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/i) ||
    clean.match(/https:\/\/[^\s"'<>]*oauth[^\s"'<>]*/i) ||
    clean.match(/https:\/\/antigravity\.google\/[^\s"'<>]+/i);
  if (!m) return '';
  return m[0].replace(/[.,;)\]]+$/, '');
}

function parseAgyModelsOutput(raw) {
  const cleaned = stripAnsiSimple(raw).trim();
  if (!cleaned) return [];

  // 1. JSON format (e.g. `agy models --json`)
  try {
    const parsed = JSON.parse(cleaned);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.models) ? parsed.models : [];
    if (list.length > 0) {
      const seen = new Set();
      const mapped = [];
      for (const m of list) {
        if (!m) continue;
        const id = typeof m === 'string' ? m.trim() : String(m.id || m.name || m.slug || '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const label = typeof m === 'string'
          ? id
          : String(m.displayName || m.display_name || m.label || m.name || id).trim();
        mapped.push({ id, label });
      }
      if (mapped.length > 0) return mapped;
    }
  } catch {
    // Fall through to plain-text table parsing
  }

  // 2. Plain-text table/list format (e.g. `agy models`)
  const seen = new Set();
  const mapped = [];
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^[-*•]\s+/, '');
    if (!line) continue;
    if (/^(model|id|slug|available(\s+models)?|name)\b(\s+(label|display|description|name|status|plan))*\s*:?$/i.test(line) || /^[-=─━\s|+]+$/.test(line)) {
      continue;
    }
    const m = line.match(/^([a-z0-9][a-z0-9._:/-]{2,})(?:\s{2,}|\t+|\s+[|—–-]\s+|\s+)(.+)?$/i);
    if (!m) {
      if (/^[a-z0-9][a-z0-9._:/-]{2,}$/i.test(line) && !seen.has(line)) {
        seen.add(line);
        mapped.push({ id: line, label: line });
      }
      continue;
    }
    const id = m[1].trim();
    if (!id || seen.has(id)) continue;
    // Skip column headers accidentally matching slug pattern
    if (/^(model|id|slug|name|status|default)$/i.test(id)) continue;
    seen.add(id);
    const rest = (m[2] || '').trim().replace(/\s+\|\s+.*$/, '').trim();
    mapped.push({ id, label: rest || id });
  }
  return mapped;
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

function getDshHome(customHome) {
  return customHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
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

function upsertDshCordisPatch(filePath, yamlBlock, { overwrite = false } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const normalizedBlock = String(yamlBlock || '').trim();
  const existedFile = fs.existsSync(filePath);
  const existing = existedFile ? fs.readFileSync(filePath, 'utf8') : '';

  if (!existing.trim()) {
    fs.writeFileSync(filePath, normalizedBlock + '\n', 'utf8');
    return { filePath, updated: true, existed: false };
  }

  const lines = existing.split(/\r?\n/);
  const blocks = [];
  let current = [];
  let seenListItem = false;

  for (const line of lines) {
    if (/^-\s+/.test(line)) {
      if (current.length > 0) blocks.push(current.join('\n'));
      current = [line];
      seenListItem = true;
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) blocks.push(current.join('\n'));

  const bpRe = /^\s+id:\s*['"]?mcp-boardpilot['"]?\s*$/m;
  const matchIdx = blocks.findIndex((b) => /^-\s+/.test(b) && bpRe.test(b));

  if (matchIdx >= 0) {
    if (!overwrite) {
      return { filePath, updated: false, existed: true };
    }
    blocks[matchIdx] = normalizedBlock;
    const out = blocks.map((b) => b.trimEnd()).filter(Boolean).join('\n\n') + '\n';
    fs.writeFileSync(filePath, out, 'utf8');
    return { filePath, updated: true, existed: true };
  }

  const prefix = seenListItem ? existing.trimEnd() + '\n\n' : existing.trimEnd() + '\n';
  fs.writeFileSync(filePath, prefix + normalizedBlock + '\n', 'utf8');
  return { filePath, updated: true, existed: false };
}

function linkDeepSeekHarness({
  serverUrl = 'http://127.0.0.1:3456',
  transport = 'stdio',
  dshHome,
  profiles = ['web', 'headless', 'desktop'],
  overwrite = true,
  nodeBin = process.execPath,
} = {}) {
  const homeDir = getDshHome(dshHome);
  const yamlBlock = buildDshPatchYaml({
    transport,
    serverUrl,
    mcpEntry: MCP_ENTRY,
    nodeBin,
  });

  const results = [];
  for (const prof of profiles) {
    const patchFile = path.join(homeDir, 'profiles', prof, 'cordis.patch.yml');
    results.push({
      profile: prof,
      ...upsertDshCordisPatch(patchFile, yamlBlock, { overwrite }),
    });
  }

  let skillInstalled = null;
  if (fs.existsSync(SKILL_SRC)) {
    const skillDir = path.join(homeDir, 'skills', 'boardpilot-debug');
    fs.mkdirSync(skillDir, { recursive: true });
    const dest = path.join(skillDir, 'SKILL.md');
    fs.copyFileSync(SKILL_SRC, dest);
    skillInstalled = dest;
  }

  return {
    ok: true,
    dshHome: homeDir,
    transport: transport === 'http' || transport === 'streamable-http' ? 'streamable-http' : 'stdio',
    serverUrl,
    profiles: results,
    skillPath: skillInstalled,
  };
}

function autoLinkMcpConfigs(serverUrl, providers) {
  const linked = { agy: false, codex: false, dsh: false };

  // Auto-link Antigravity MCP + Skill if ~/.gemini exists or agy is installed
  try {
    const geminiDir = path.join(os.homedir(), '.gemini', 'config');
    if (providers.agy.available || fs.existsSync(path.join(os.homedir(), '.gemini'))) {
      fs.mkdirSync(geminiDir, { recursive: true });
      const cfgFile = path.join(geminiDir, 'mcp_config.json');
      let cfg = {};
      try {
        cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      } catch {
        cfg = {};
      }
      cfg.mcpServers = cfg.mcpServers || {};
      if (!cfg.mcpServers.boardpilot) {
        cfg.mcpServers.boardpilot = {
          command: process.execPath,
          args: [MCP_ENTRY],
          env: { BOARDPILOT_URL: serverUrl },
        };
        fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      }
      if (fs.existsSync(SKILL_SRC)) {
        const skillDir = path.join(geminiDir, 'skills', 'boardpilot-debug');
        fs.mkdirSync(skillDir, { recursive: true });
        fs.copyFileSync(SKILL_SRC, path.join(skillDir, 'SKILL.md'));
      }
      linked.agy = true;
    }
  } catch {
    // non-fatal
  }

  // Auto-link Codex MCP if ~/.codex exists or codex is installed
  try {
    const codexDir = path.join(os.homedir(), '.codex');
    if (providers.codex.available || fs.existsSync(codexDir)) {
      fs.mkdirSync(codexDir, { recursive: true });
      const cfgFile = path.join(codexDir, 'config.toml');
      let content = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : '';
      if (!content.includes('[mcp_servers.boardpilot]')) {
        const block = [
          '[mcp_servers.boardpilot]',
          `command = ${JSON.stringify(process.execPath)}`,
          `args = [${JSON.stringify(MCP_ENTRY)}]`,
          `env = { BOARDPILOT_URL = ${JSON.stringify(serverUrl)} }`,
        ].join('\n');
        content = (content.trimEnd() ? content.trimEnd() + '\n\n' : '') + block + '\n';
        fs.writeFileSync(cfgFile, content, 'utf8');
      }
      linked.codex = true;
    }
  } catch {
    // non-fatal
  }

  // Auto-link DeepSeek Harness (dsh) MCP + Skill if ~/.dsh exists or dsh is installed
  try {
    const dshHome = getDshHome();
    if (providers.dsh?.available || fs.existsSync(dshHome)) {
      linkDeepSeekHarness({
        serverUrl,
        transport: 'stdio',
        dshHome,
        profiles: ['web', 'headless', 'desktop'],
        overwrite: false,
        nodeBin: process.execPath,
      });
      linked.dsh = true;
    }
  } catch {
    // non-fatal
  }

  return linked;
}

/**
 * Extract readable text delta / tool step / thread id from agy stream-json, codex --json, or dsh --profile headless --json JSONL lines.
 */
function parseProviderJsonLine(provider, line) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return { text: line + '\n', _isJson: false };
  }

  if (provider === 'codex') {
    if (obj.type === 'thread.started' && obj.thread_id) {
      return { threadId: obj.thread_id, _isJson: true };
    }
    // Codex JSONL events: item.completed / item.updated / agent_message / delta
    const item = obj.item || obj;
    if (obj.type === 'item.completed' && item.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
      return { textBlock: item.text, finalText: item.text, _isJson: true };
    }
    if (item.type === 'command_execution' && item.command) {
      return {
        toolEvent: `cmd: ${item.command}`,
        toolId: item.id || null,
        toolPhase: obj.type === 'item.completed' ? 'completed' : obj.type === 'item.started' ? 'started' : '',
        _isJson: true,
      };
    }
    if (item.type === 'mcp_tool_call' && (item.tool || item.name)) {
      return {
        toolEvent: `mcp: ${item.tool || item.name}`,
        toolId: item.id || null,
        toolPhase: obj.type === 'item.completed' ? 'completed' : obj.type === 'item.started' ? 'started' : '',
        _isJson: true,
      };
    }
    if (obj.type === 'item.completed' && item.type === 'file_change' && Array.isArray(item.changes) && item.changes.length > 0) {
      const paths = item.changes.map((c) => c?.path).filter(Boolean).slice(0, 3).join(', ');
      if (paths) {
        return {
          toolEvent: `edit: ${paths}`,
          toolId: item.id || null,
          toolPhase: 'completed',
          _isJson: true,
        };
      }
    }
    if (obj.type === 'item.completed' && item.type === 'error' && item.message) {
      return { error: String(item.message), nonFatal: true, _isJson: true };
    }
    if (obj.delta && typeof obj.delta === 'string') {
      return { text: obj.delta, _isJson: true };
    }
    if (obj.type === 'turn.failed' || obj.type === 'error') {
      const errMsg =
        typeof obj.error === 'string'
          ? obj.error
          : obj.error?.message || obj.message || 'Codex turn failed';
      const nonFatal = obj.type === 'error' && /^reconnecting\b/i.test(String(errMsg).trim());
      return { error: errMsg, nonFatal, _isJson: true };
    }
    return { _isJson: true };
  }

  if (provider === 'dsh') {
    const ev = obj.type || obj.event || '';
    const sessionId =
      obj.sessionId || obj.session_id || obj.session?.id || obj.data?.sessionId || null;

    if (ev === 'session' || ev === 'session.started' || ev === 'session_started') {
      return { threadId: sessionId, _isJson: true };
    }
    if (
      ev === 'tool_call' ||
      ev === 'tool_use' ||
      ev === 'tool_start' ||
      ev === 'tool.started' ||
      ev === 'tool.call'
    ) {
      const tName = obj.name || obj.tool || obj.toolName || obj.tool_name || obj.data?.name || 'tool';
      return { toolEvent: `tool: ${tName}`, threadId: sessionId, _isJson: true };
    }
    if (
      ev === 'text_delta' ||
      ev === 'assistant_delta' ||
      ev === 'content_block_delta' ||
      ev === 'delta'
    ) {
      const delta =
        typeof obj.delta === 'string'
          ? obj.delta
          : obj.delta?.text ?? obj.text ?? obj.content ?? obj.data?.text ?? '';
      return { text: String(delta), threadId: sessionId, _isJson: true };
    }
    if (
      ev === 'result' ||
      ev === 'done' ||
      ev === 'completed' ||
      ev === 'final' ||
      ev === 'assistant_message' ||
      ev === 'turn.completed'
    ) {
      const resp =
        obj.text ??
        obj.answer ??
        obj.output ??
        obj.response ??
        obj.result?.text ??
        obj.message?.content ??
        obj.content ??
        '';
      const reasonErr =
        ev === 'final' && obj.reason && obj.reason.kind && obj.reason.kind !== 'completed'
          ? obj.reason.message || obj.reason.code || obj.reason.kind
          : null;
      const out = {
        finalText: typeof resp === 'string' ? resp : '',
        threadId: sessionId,
        error:
          reasonErr ||
          (obj.status === 'error' || obj.ok === false ? obj.error || obj.message || 'DSH error' : null),
        _isJson: true,
      };
      if (ev === 'assistant_message' && typeof resp === 'string' && resp) {
        out.textBlock = resp;
      }
      return out;
    }
    if (ev === 'error' || obj.error) {
      return {
        error:
          typeof obj.error === 'string'
            ? obj.error
            : obj.error?.message || obj.message || 'DSH error',
        threadId: sessionId,
        _isJson: true,
      };
    }
    if (typeof obj.text === 'string') {
      return { text: obj.text, threadId: sessionId, _isJson: true };
    }
    return { threadId: sessionId, _isJson: true };
  }

  // Antigravity (agy --input-format stream-json --output-format stream-json)
  const extractContentText = (val) => {
    if (typeof val === 'string') return val;
    if (Array.isArray(val)) {
      return val
        .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
        .join('');
    }
    return '';
  };

  const ev = obj.event || obj.type || '';
  if (ev === 'init') {
    return { threadId: obj.conversation_id || obj.init?.conversation_id || null, _isJson: true };
  }

  const su =
    ev === 'step_update' && obj.step_update && typeof obj.step_update === 'object'
      ? obj.step_update
      : obj;
  const stepType = su.step_type || '';
  const sessionId =
    su.conversation_id ||
    obj.conversation_id ||
    obj.result?.conversation_id ||
    obj.session_id ||
    obj.conversationId ||
    obj.thread_id ||
    null;

  if (stepType === 'tool' || ev === 'tool_use' || ev === 'tool_call' || ev === 'tool_start') {
    // Skip duplicate ACTIVE step_update notifications; emit when DONE (or flat events with no state)
    if (ev === 'step_update' && su.state === 'ACTIVE') {
      return { threadId: sessionId, _isJson: true };
    }
    const tName = su.tool_name || su.tool_info?.name || su.name || su.tool || 'tool';
    return { toolEvent: `tool: ${tName}`, threadId: sessionId, _isJson: true };
  }
  if (stepType === 'agent_response') {
    if (typeof su.text_delta === 'string' && su.text_delta) {
      return { text: su.text_delta, threadId: sessionId, _isJson: true };
    }
    if (su.state === 'DONE') {
      const doneText = extractContentText(su.text ?? su.content ?? su.message?.content);
      if (doneText) {
        return { textBlock: doneText, finalText: doneText, threadId: sessionId, _isJson: true };
      }
    }
  }
  if (ev === 'text_delta' || ev === 'content_block_delta') {
    const delta = su.delta?.text ?? su.text_delta ?? su.text ?? su.content ?? '';
    return { text: String(delta), threadId: sessionId, _isJson: true };
  }
  if (ev === 'result' || ev === 'turn_complete' || ev === 'completed') {
    const resObj = obj.result && typeof obj.result === 'object' ? obj.result : obj;
    const resp = extractContentText(
      resObj.response ?? resObj.text ?? resObj.output ?? obj.response ?? obj.message?.content ?? ''
    );
    const isErr = resObj.status && !/^(success|ok|completed)$/i.test(String(resObj.status));
    const deniedActions = Array.isArray(resObj.denied_actions)
      ? resObj.denied_actions
      : Array.isArray(obj.denied_actions)
        ? obj.denied_actions
        : [];
    const deniedErr =
      !isErr && !String(resp || '').trim() && deniedActions.length > 0
        ? `Tool permission denied in headless mode: ${deniedActions
            .map((a) => (typeof a === 'string' ? a : a?.tool || a?.action || JSON.stringify(a)))
            .join(', ')}`
        : null;
    const rawErr = resObj.error ?? obj.error;
    const normErr =
      rawErr === undefined || rawErr === null || rawErr === ''
        ? ''
        : typeof rawErr === 'string'
          ? rawErr
          : rawErr?.message || JSON.stringify(rawErr);
    const errStr = isErr
      ? normErr || `Antigravity ended with status: ${resObj.status}`
      : deniedErr || null;
    return {
      finalText: resp,
      threadId: sessionId,
      error: errStr,
      isTerminalResult: ev === 'result',
      _isJson: true,
    };
  }
  if (ev === 'error' || obj.error || su.error) {
    const errVal = obj.error || su.error;
    return {
      error: typeof errVal === 'string' ? errVal : errVal?.message || obj.message || 'CLI error',
      threadId: sessionId,
      _isJson: true,
    };
  }
  if (typeof su.text === 'string' && su.text) {
    return { text: su.text, threadId: sessionId, _isJson: true };
  }
  return { threadId: sessionId, _isJson: true };
}

class ChatManager {
  constructor({ eventBus, projectManager, sessionManager, serverUrl, settingsManager = null, mcpDispatcher = null }) {
    this.eventBus = eventBus;
    this.projectManager = projectManager;
    this.sessionManager = sessionManager;
    this.serverUrl = serverUrl || 'http://127.0.0.1:3456';
    this.settingsManager = settingsManager;
    this.mcpDispatcher = mcpDispatcher;

    this.runningProcs = new Map(); // chatId -> { proc, assistantMsg, interrupted, pauseQueue, closed, killTimer, cleanup }
    this.queues = new Map(); // chatId -> Array<{ id, text, quotes, activeSessionId, provider, model, ts }>
    this.agyAuth = null;
    this.state = this._load();
    this._detectVersion = 0;
    this._saveTimer = null;
    this._saveDirty = false;
    this.providers = this._buildDefaultProvidersSkeleton();
    this._ensureInitialThread();
    this.refreshCustomProvider();
  }

  _buildCustomProviderObj() {
    const customCfg = this.getCustomApiConfig();
    const customReady = Boolean(customCfg.baseUrl && customCfg.apiKey);
    return {
      id: 'custom',
      name: customCfg.name || 'Custom API',
      available: customReady,
      binary: customCfg.baseUrl || null,
      protocol: customCfg.protocol,
      baseUrl: customCfg.baseUrl,
      hasApiKey: Boolean(customCfg.apiKey),
      apiKeyMasked: maskSecret(customCfg.apiKey),
      defaultModel: customCfg.model,
      enableTools: customCfg.enableTools !== false,
      models: buildCustomModelsList(customCfg),
      authHint: 'Configure your company relay Base URL & API Key in the AI Chat settings drawer (supports OpenAI Chat Completions & Anthropic Messages with built-in BoardPilot MCP tools).',
    };
  }

  _buildDefaultProvidersSkeleton() {
    const custom = this._buildCustomProviderObj();
    return {
      agy: {
        id: 'agy',
        name: 'Antigravity CLI (agy)',
        available: false,
        binary: null,
        version: null,
        diagnosticsVersion: 2,
        ideLauncher: null,
        models: DEFAULT_MODELS.agy.map((m) => ({ ...m })),
        authHint: 'Install via `irm https://antigravity.google/cli/install.ps1 | iex` (Windows) or `curl -fsSL https://antigravity.google/cli/install.sh | bash` (macOS/Linux), then run `agy` once to sign in.',
      },
      codex: {
        id: 'codex',
        name: 'Codex CLI (codex)',
        available: false,
        binary: null,
        models: DEFAULT_MODELS.codex.map((m) => ({ ...m })),
        authHint: 'Uses your local ChatGPT/Codex account login (run `codex login` once).',
      },
      dsh: {
        id: 'dsh',
        name: 'DeepSeek Harness (dsh)',
        available: false,
        binary: null,
        models: DEFAULT_MODELS.dsh.map((m) => ({ ...m })),
        authHint: 'Uses your local DeepSeek Harness config (~/.dsh/). Install with `npm i -g @deepseek-ai/dsh`.',
      },
      custom,
      wsl: {
        supported: false,
        distros: [],
      },
      defaultProvider: custom.available ? 'custom' : 'agy',
      mcpLinked: { agy: false, codex: false, dsh: false },
    };
  }

  _ensureInitialThread() {
    if (this.state.threads.length === 0) {
      this.createThread({
        title: 'Debug Session #1',
        provider: this.providers?.defaultProvider || 'agy',
      });
    } else if (!this.state.activeThreadId) {
      this.state.activeThreadId = this.state.threads[0].id;
    }
  }

  refreshCustomProvider() {
    if (!this.providers) {
      this.providers = this._buildDefaultProvidersSkeleton();
    }
    const custom = this._buildCustomProviderObj();
    this.providers.custom = custom;
    if (!this.providers.agy?.available && !this.providers.codex?.available && !this.providers.dsh?.available) {
      this.providers.defaultProvider = custom.available ? 'custom' : 'agy';
    }
    return this.providers;
  }

  async _runAsyncProbe(bin, args, timeout = 3000, { includeStderr = false } = {}) {
    try {
      const spec = resolveSpawnCommand(bin, args, process.env);
      const { stdout, stderr } = await execFileAsync(spec.cmd, spec.args, {
        encoding: 'utf8',
        windowsHide: true,
        timeout,
        shell: spec.shell,
        env: spec.env,
      });
      return includeStderr ? `${stdout || ''}\n${stderr || ''}` : (stdout || '');
    } catch {
      return null;
    }
  }

  async _runWslAsync(cmdArgs, wslDistro = '', timeout = 3000) {
    if (process.platform !== 'win32') return null;
    try {
      const args = [];
      if (wslDistro) args.push('-d', wslDistro);
      args.push('--', ...cmdArgs);
      const { stdout } = await execFileAsync('wsl.exe', args, {
        encoding: 'utf8',
        windowsHide: true,
        timeout,
      });
      return stdout || '';
    } catch {
      return null;
    }
  }

  async _locateBinaryAsync(name) {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    try {
      const { stdout } = await execFileAsync(cmd, [name], { encoding: 'utf8', timeout: 3000, windowsHide: true });
      const lines = (stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const picked = pickBestBinaryCandidate(lines, process.platform);
      if (picked && fs.existsSync(picked)) return picked;
    } catch {
      // fall through
    }
    const extras = getExtraBinaryPaths(name);
    for (const cand of extras) {
      try {
        if (fs.existsSync(cand)) return cand;
      } catch {
        // ignore
      }
    }
    return null;
  }

  async detectProvidersAsync({ autoLink = false, useWsl = false, wslDistro = '' } = {}) {
    const myVersion = ++this._detectVersion;
    const [agyFoundPath, codexBin, dshBin, wslOut] = await Promise.all([
      this._locateBinaryAsync('agy'),
      this._locateBinaryAsync('codex'),
      this._locateBinaryAsync('dsh'),
      process.platform === 'win32'
        ? this._runAsyncProbe('wsl.exe', ['-l', '-q'], 2500)
        : Promise.resolve(null),
    ]);

    let agyBin = agyFoundPath;
    let ideLauncher = null;
    if (agyBin && isAntigravityIdeLauncher(agyBin)) {
      ideLauncher = agyBin;
      agyBin = null;
    } else if (agyBin) {
      const helpOut = await this._runAsyncProbe(agyBin, ['--help'], 3500, { includeStderr: true });
      if (helpOut && /--install-extension|--list-extensions|--disable-extensions/i.test(helpOut) && !/--output-format/i.test(helpOut)) {
        ideLauncher = agyBin;
        agyBin = null;
      }
    }

    const codexHome = getCodexHome();
    const configuredCodexDefault = readCodexDefaultModel(codexHome);
    const codexAutoLabel = configuredCodexDefault
      ? `Auto (Codex default: ${configuredCodexDefault})`
      : 'Auto (Codex default)';
    let codexCacheModels = null;
    try {
      const cachePath = path.join(codexHome, 'models_cache.json');
      if (fs.existsSync(cachePath)) {
        const parsed = parseCodexModelsCatalog(JSON.parse(fs.readFileSync(cachePath, 'utf8')));
        if (parsed.length > 0) codexCacheModels = parsed;
      }
    } catch {
      // ignore malformed cache
    }

    const [agyVerOut, agyJsonOut, codexDebugOut] = await Promise.all([
      agyBin ? this._runAsyncProbe(agyBin, ['--version'], 2000, { includeStderr: true }) : Promise.resolve(null),
      agyBin ? this._runAsyncProbe(agyBin, ['models', '--json'], 3000) : Promise.resolve(null),
      (!codexCacheModels && codexBin) ? this._runAsyncProbe(codexBin, ['debug', 'models'], 3000) : Promise.resolve(null),
    ]);

    let agyMapped = agyJsonOut ? parseAgyModelsOutput(agyJsonOut) : [];
    if (agyMapped.length === 0 && agyBin) {
      const agyPlainOut = await this._runAsyncProbe(agyBin, ['models'], 3000);
      if (agyPlainOut) agyMapped = parseAgyModelsOutput(agyPlainOut);
    }
    if (agyMapped.length === 0 && useWsl && process.platform === 'win32') {
      const wslAgyJson = await this._runWslAsync(['agy', 'models', '--json'], wslDistro);
      if (wslAgyJson) agyMapped = parseAgyModelsOutput(wslAgyJson);
      if (agyMapped.length === 0) {
        const wslAgyPlain = await this._runWslAsync(['agy', 'models'], wslDistro);
        if (wslAgyPlain) agyMapped = parseAgyModelsOutput(wslAgyPlain);
      }
    }

    let codexMapped = codexCacheModels || [];
    if (codexMapped.length === 0 && codexDebugOut) {
      try {
        codexMapped = parseCodexModelsCatalog(JSON.parse(codexDebugOut));
      } catch {
        // fallback to WSL / defaults
      }
    }
    if (codexMapped.length === 0 && useWsl && process.platform === 'win32') {
      const wslCache = await this._runWslAsync(['sh', '-lc', 'cat "$HOME/.codex/models_cache.json" 2>/dev/null'], wslDistro);
      if (wslCache) {
        try {
          codexMapped = parseCodexModelsCatalog(JSON.parse(wslCache));
        } catch {
          // ignore
        }
      }
      if (codexMapped.length === 0) {
        const wslDebug = await this._runWslAsync(['codex', 'debug', 'models'], wslDistro);
        if (wslDebug) {
          try {
            codexMapped = parseCodexModelsCatalog(JSON.parse(wslDebug));
          } catch {
            // ignore
          }
        }
      }
    }

    if (myVersion !== this._detectVersion) {
      return this.providers;
    }

    const agyVersion = agyVerOut
      ? (stripAnsiSimple(agyVerOut).split(/\r?\n/).map((s) => s.trim()).find(Boolean) || '').slice(0, 80) || null
      : null;
    const agyModels = agyMapped.length > 0
      ? [{ id: '', label: 'Auto (Antigravity default)' }, ...agyMapped]
      : DEFAULT_MODELS.agy;
    const codexModels = codexMapped.length > 0
      ? [{ id: '', label: codexAutoLabel }, ...codexMapped]
      : [{ id: '', label: codexAutoLabel }, ...DEFAULT_MODELS.codex.slice(1)];

    const dshModels = probeModelsForDsh();
    const wslDistros = wslOut
      ? wslOut.replace(/\0/g, '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      : [];
    const custom = this._buildCustomProviderObj();
    const agyAuthHint = !agyBin && ideLauncher
      ? `Detected Antigravity IDE launcher (${ideLauncher}), not the standalone Antigravity CLI (agy). Install standalone CLI via \`irm https://antigravity.google/cli/install.ps1 | iex\` (Windows) or \`curl -fsSL https://antigravity.google/cli/install.sh | bash\` (macOS/Linux), run \`agy\` once to sign in, then click ↻ Re-scan.`
      : 'Install via `irm https://antigravity.google/cli/install.ps1 | iex` (Windows) or `curl -fsSL https://antigravity.google/cli/install.sh | bash` (macOS/Linux), then run `agy` once to sign in.';

    const prev = this.providers || {};
    const providers = {
      agy: {
        ...prev.agy,
        id: 'agy',
        name: 'Antigravity CLI (agy)',
        available: Boolean(agyBin),
        binary: agyBin,
        version: agyVersion,
        diagnosticsVersion: 2,
        ideLauncher: ideLauncher || null,
        models: agyModels,
        authHint: agyAuthHint,
      },
      codex: {
        ...prev.codex,
        id: 'codex',
        name: 'Codex CLI (codex)',
        available: Boolean(codexBin),
        binary: codexBin,
        models: codexModels,
        authHint: 'Uses your local ChatGPT/Codex account login (run `codex login` once).',
      },
      dsh: {
        ...prev.dsh,
        id: 'dsh',
        name: 'DeepSeek Harness (dsh)',
        available: Boolean(dshBin),
        binary: dshBin,
        models: dshModels,
        authHint: 'Uses your local DeepSeek Harness config (~/.dsh/). Install with `npm i -g @deepseek-ai/dsh`.',
      },
      custom,
      wsl: {
        supported: process.platform === 'win32' && wslDistros.length > 0,
        distros: wslDistros,
      },
      defaultProvider: agyBin ? 'agy' : codexBin ? 'codex' : dshBin ? 'dsh' : custom.available ? 'custom' : 'agy',
      mcpLinked: { ...(prev.mcpLinked || { agy: false, codex: false, dsh: false }) },
    };

    if (autoLink) {
      providers.mcpLinked = autoLinkMcpConfigs(this.serverUrl, providers);
    }

    this.providers = providers;
    this._migrateRetiredModels(providers);
    this._ensureInitialThread();
    return providers;
  }

  _migrateRetiredModels(providers) {
    const codexModelIds = new Set((providers.codex?.models || []).map((m) => m.id).filter(Boolean));
    const dshModelIds = new Set((providers.dsh?.models || []).map((m) => m.id).filter(Boolean));
    let migrated = false;
    for (const t of this.state.threads) {
      if (t.provider === 'codex' && t.model && RETIRED_CODEX_MODELS.has(t.model) && !codexModelIds.has(t.model)) {
        t.model = '';
        t.externalThreadId = null;
        migrated = true;
      } else if (t.provider === 'dsh' && t.model && RETIRED_DSH_MODELS.has(t.model) && !dshModelIds.has(t.model)) {
        t.model = '';
        t.externalThreadId = null;
        migrated = true;
      }
    }
    if (migrated) this._save();
  }

  getAgyAuthStatus() {
    const s = this.agyAuth;
    if (!s) {
      return {
        active: false,
        status: 'idle',
        authUrl: '',
        useWsl: false,
        wslDistro: '',
        message: '',
        outputTail: '',
        cliCmd: '',
      };
    }
    return {
      active: Boolean(s.proc),
      status: s.status,
      authUrl: s.authUrl,
      useWsl: s.useWsl,
      wslDistro: s.wslDistro,
      message: s.message,
      outputTail: stripAnsiSimple(s.rawOutput).trim().slice(-600),
      cliCmd: s.cliCmd,
    };
  }

  startAgyAuth({ useWsl = false, wslDistro = '', binaryOverride = null } = {}) {
    if (this.agyAuth) {
      if (this.agyAuth.timer) {
        clearTimeout(this.agyAuth.timer);
        this.agyAuth.timer = null;
      }
      if (this.agyAuth.proc) {
        try {
          this.agyAuth.proc.kill('SIGTERM');
        } catch {
          // ignore
        }
        this.agyAuth.proc = null;
      }
    }

    const effectiveUseWsl = Boolean(useWsl && process.platform === 'win32');
    const cleanDistro = String(wslDistro || '').trim();
    let spawnCmd;
    let spawnArgs;
    let cliCmd;

    if (effectiveUseWsl) {
      spawnCmd = 'wsl.exe';
      spawnArgs = [];
      if (cleanDistro) spawnArgs.push('-d', cleanDistro);
      spawnArgs.push('--', 'agy', 'login', '--no-browser');
      cliCmd = `wsl${cleanDistro ? ` -d ${cleanDistro}` : ''} -- agy login --no-browser`;
    } else {
      const bin = binaryOverride || this.providers?.agy?.binary;
      if (!bin) {
        throw new Error('Standalone Antigravity CLI (agy) was not found. Install agy CLI first, then retry.');
      }
      spawnCmd = bin;
      spawnArgs = ['login', '--no-browser'];
      cliCmd = 'agy login --no-browser';
    }

    const childEnv = {
      ...process.env,
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    };
    const launchSpec = effectiveUseWsl
      ? { cmd: spawnCmd, args: spawnArgs, shell: false, env: childEnv }
      : resolveSpawnCommand(spawnCmd, spawnArgs, childEnv);

    const proc = spawn(launchSpec.cmd, launchSpec.args, {
      env: launchSpec.env,
      shell: launchSpec.shell,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (proc.stdin) {
      proc.stdin.on('error', () => {});
    }

    const session = {
      proc,
      status: 'starting',
      authUrl: '',
      useWsl: effectiveUseWsl,
      wslDistro: cleanDistro,
      message: 'Starting Antigravity sign-in…',
      rawOutput: '',
      cliCmd,
      timer: null,
    };
    this.agyAuth = session;

    session.timer = setTimeout(() => {
      if (this.agyAuth !== session || !session.proc) return;
      try {
        session.proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      session.proc = null;
      session.status = 'error';
      session.message = 'Sign-in timed out after 5 minutes. Click Retry to start a fresh sign-in link.';
      this.eventBus.emit('chat_agy_auth', this.getAgyAuthStatus());
    }, 5 * 60 * 1000);
    if (typeof session.timer.unref === 'function') session.timer.unref();

    const handleChunk = (chunk) => {
      if (this.agyAuth !== session) return;
      const text = chunk.toString('utf8');
      session.rawOutput = (session.rawOutput + text).slice(-8000);
      let changed = false;

      const foundUrl = extractAuthUrl(session.rawOutput);
      if (foundUrl && foundUrl !== session.authUrl && foundUrl.length >= session.authUrl.length) {
        session.authUrl = foundUrl;
        changed = true;
      }
      if (
        session.status === 'starting' &&
        (session.authUrl || /paste.*authorization code|enter.*code|press enter/i.test(stripAnsiSimple(session.rawOutput)))
      ) {
        session.status = 'awaiting_code';
        session.message = 'Open the Google sign-in link below, then paste the 4/0A... authorization code here.';
        changed = true;
      }
      if (changed) {
        this.eventBus.emit('chat_agy_auth', this.getAgyAuthStatus());
      }
    };

    proc.stdout?.on('data', handleChunk);
    proc.stderr?.on('data', handleChunk);

    proc.on('close', (code) => {
      if (session.timer) {
        clearTimeout(session.timer);
        session.timer = null;
      }
      session.proc = null;
      if (this.agyAuth !== session) return;
      if (session.status === 'canceled') {
        this.eventBus.emit('chat_agy_auth', this.getAgyAuthStatus());
        return;
      }
      if (code === 0) {
        session.status = 'success';
        session.message = 'Antigravity CLI signed in! You can resend your message now.';
        this.eventBus.emit('chat_agy_auth', this.getAgyAuthStatus());
        this.detectProvidersAsync({ autoLink: false, useWsl: effectiveUseWsl, wslDistro: cleanDistro })
          .then(() => this.eventBus.emit('chat_threads_updated', this.getOverview()))
          .catch(() => {});
      } else {
        session.status = 'error';
        const tail = stripAnsiSimple(session.rawOutput).trim().slice(-400);
        session.message = tail
          ? `Antigravity sign-in exited with code ${code}: ${tail}`
          : `Antigravity sign-in exited with code ${code}.`;
        this.eventBus.emit('chat_agy_auth', this.getAgyAuthStatus());
      }
    });

    proc.on('error', (err) => {
      if (session.timer) {
        clearTimeout(session.timer);
        session.timer = null;
      }
      session.proc = null;
      if (this.agyAuth !== session) return;
      session.status = 'error';
      session.message = `Failed to run ${cliCmd}: ${err.message}`;
      this.eventBus.emit('chat_agy_auth', this.getAgyAuthStatus());
    });

    this.eventBus.emit('chat_agy_auth', this.getAgyAuthStatus());
    return this.getAgyAuthStatus();
  }

  submitAgyAuthCode(code) {
    const cleanCode = String(code || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    if (!cleanCode) {
      throw new Error('Please paste the Google authorization code (starts with 4/0A...)');
    }
    if (!this.agyAuth || !this.agyAuth.proc || !this.agyAuth.proc.stdin || this.agyAuth.proc.stdin.destroyed) {
      throw new Error('No active Antigravity sign-in session. Click "Sign in to Antigravity" first.');
    }
    this.agyAuth.status = 'submitting';
    this.agyAuth.message = 'Verifying authorization code with Antigravity CLI…';
    this.eventBus.emit('chat_agy_auth', this.getAgyAuthStatus());
    this.agyAuth.proc.stdin.write(`${cleanCode}\n`, 'utf8');
    return this.getAgyAuthStatus();
  }

  cancelAgyAuth() {
    if (this.agyAuth) {
      if (this.agyAuth.timer) {
        clearTimeout(this.agyAuth.timer);
        this.agyAuth.timer = null;
      }
      this.agyAuth.status = 'canceled';
      this.agyAuth.message = '';
      if (this.agyAuth.proc) {
        try {
          this.agyAuth.proc.kill('SIGTERM');
        } catch {
          // ignore
        }
        this.agyAuth.proc = null;
      }
      this.eventBus.emit('chat_agy_auth', this.getAgyAuthStatus());
    }
    return this.getAgyAuthStatus();
  }

  getCustomApiConfig() {
    const saved = this.settingsManager?.get()?.customApi || {};
    const protocolRaw = String(saved.protocol || process.env.BOARDPILOT_CUSTOM_API_PROTOCOL || 'openai').trim().toLowerCase();
    const protocol = protocolRaw === 'anthropic' ? 'anthropic' : 'openai';
    const baseUrl = String(saved.baseUrl || process.env.BOARDPILOT_CUSTOM_API_URL || '').trim().replace(/\/+$/, '');
    const apiKey = String(saved.apiKey || process.env.BOARDPILOT_CUSTOM_API_KEY || '').trim();
    const model = String(saved.model || process.env.BOARDPILOT_CUSTOM_API_MODEL || '').trim();
    const models = Array.isArray(saved.models)
      ? saved.models.map((s) => String(s || '').trim()).filter(Boolean)
      : [];
    return {
      name: String(saved.name || 'Custom API').trim() || 'Custom API',
      protocol,
      baseUrl,
      apiKey,
      model,
      models,
      enableTools: saved.enableTools !== false,
    };
  }

  _load() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    try {
      if (fs.existsSync(CHATS_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf8'));
        if (parsed && Array.isArray(parsed.threads)) {
          return parsed;
        }
      }
    } catch (err) {
      console.error('[chat] Failed to load chats.json:', err.message);
    }
    return { activeThreadId: null, threads: [] };
  }

  _save({ immediate = false } = {}) {
    this._saveDirty = true;
    if (immediate) {
      this.flushSave();
      return;
    }
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.flushSave();
    }, 150);
    if (typeof this._saveTimer.unref === 'function') this._saveTimer.unref();
  }

  flushSave() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (!this._saveDirty) return;
    this._saveDirty = false;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = `${CHATS_FILE}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      fs.renameSync(tmp, CHATS_FILE);
    } catch (err) {
      console.error('[chat] Failed to save chats.json:', err.message);
    }
  }

  detectProviders({ autoLink = false, useWsl = false, wslDistro = '' } = {}) {
    const agyFound = findAgyBinary();
    const agyBin = agyFound.binary;
    const agyVersion = agyBin ? probeAgyVersion(agyBin) : null;
    const codexBin = findBinary('codex');
    const dshBin = findBinary('dsh');
    const wslDistros = detectWslDistros();

    const agyModels = probeModelsForAgy(agyBin, { useWsl, wslDistro });
    const codexModels = probeModelsForCodex(codexBin, undefined, { useWsl, wslDistro });
    const dshModels = probeModelsForDsh();
    const codexModelIds = new Set(codexModels.map((m) => m.id).filter(Boolean));
    const dshModelIds = new Set(dshModels.map((m) => m.id).filter(Boolean));
    const agyAuthHint = !agyBin && agyFound.ideLauncher
      ? `Detected Antigravity IDE launcher (${agyFound.ideLauncher}), not the standalone Antigravity CLI (agy). Install standalone CLI via \`irm https://antigravity.google/cli/install.ps1 | iex\` (Windows) or \`curl -fsSL https://antigravity.google/cli/install.sh | bash\` (macOS/Linux), run \`agy\` once to sign in, then click ↻ Re-scan.`
      : 'Install via `irm https://antigravity.google/cli/install.ps1 | iex` (Windows) or `curl -fsSL https://antigravity.google/cli/install.sh | bash` (macOS/Linux), then run `agy` once to sign in.';
    const customCfg = this.getCustomApiConfig();
    const customReady = Boolean(customCfg.baseUrl && customCfg.apiKey);
    const providers = {
      agy: {
        id: 'agy',
        name: 'Antigravity CLI (agy)',
        available: Boolean(agyBin),
        binary: agyBin,
        version: agyVersion,
        diagnosticsVersion: 2,
        ideLauncher: agyFound.ideLauncher || null,
        models: agyModels,
        authHint: agyAuthHint,
      },
      codex: {
        id: 'codex',
        name: 'Codex CLI (codex)',
        available: Boolean(codexBin),
        binary: codexBin,
        models: codexModels,
        authHint: 'Uses your local ChatGPT/Codex account login (run `codex login` once).',
      },
      dsh: {
        id: 'dsh',
        name: 'DeepSeek Harness (dsh)',
        available: Boolean(dshBin),
        binary: dshBin,
        models: dshModels,
        authHint: 'Uses your local DeepSeek Harness config (~/.dsh/). Install with `npm i -g @deepseek-ai/dsh`.',
      },
      custom: {
        id: 'custom',
        name: customCfg.name || 'Custom API',
        available: customReady,
        binary: customCfg.baseUrl || null,
        protocol: customCfg.protocol,
        baseUrl: customCfg.baseUrl,
        hasApiKey: Boolean(customCfg.apiKey),
        apiKeyMasked: maskSecret(customCfg.apiKey),
        defaultModel: customCfg.model,
        enableTools: customCfg.enableTools !== false,
        models: buildCustomModelsList(customCfg),
        authHint: 'Configure your company relay Base URL & API Key in the AI Chat settings drawer (supports OpenAI Chat Completions & Anthropic Messages with built-in BoardPilot MCP tools).',
      },
      wsl: {
        supported: process.platform === 'win32' && wslDistros.length > 0,
        distros: wslDistros,
      },
      defaultProvider: agyBin ? 'agy' : codexBin ? 'codex' : dshBin ? 'dsh' : customReady ? 'custom' : 'agy',
      mcpLinked: { agy: false, codex: false, dsh: false },
    };

    if (autoLink) {
      providers.mcpLinked = autoLinkMcpConfigs(this.serverUrl, providers);
    }

    this.providers = providers;

    // Auto-migrate legacy threads pinned to retired Codex / DSH models
    // unless that model is explicitly present in the user's probed catalog.
    let migrated = false;
    for (const t of this.state.threads) {
      if (
        t.provider === 'codex' &&
        t.model &&
        RETIRED_CODEX_MODELS.has(t.model) &&
        !codexModelIds.has(t.model)
      ) {
        t.model = '';
        t.externalThreadId = null;
        migrated = true;
      } else if (
        t.provider === 'dsh' &&
        t.model &&
        RETIRED_DSH_MODELS.has(t.model) &&
        !dshModelIds.has(t.model)
      ) {
        t.model = '';
        t.externalThreadId = null;
        migrated = true;
      }
    }
    if (migrated) this._save();

    // Ensure at least one default chat thread exists on first open
    if (this.state.threads.length === 0) {
      this.createThread({
        title: 'Debug Session #1',
        provider: providers.defaultProvider,
      });
    } else if (!this.state.activeThreadId) {
      this.state.activeThreadId = this.state.threads[0].id;
      this._save();
    }

    return providers;
  }

  async fetchCustomApiModels({ baseUrl, apiKey, protocol } = {}) {
    const saved = this.getCustomApiConfig();
    const resolvedBaseUrl = String(baseUrl !== undefined && String(baseUrl).trim() ? baseUrl : saved.baseUrl)
      .trim()
      .replace(/\/+$/, '');
    const resolvedKey = String(apiKey !== undefined && String(apiKey).trim() ? apiKey : saved.apiKey).trim();
    const resolvedProtocol = protocol === 'anthropic' || protocol === 'openai' ? protocol : saved.protocol;

    if (!resolvedBaseUrl) {
      throw new Error('Base URL is required to fetch models');
    }
    if (!resolvedKey) {
      throw new Error('API Key is required to fetch models');
    }

    const url = buildCustomModelsUrl(resolvedBaseUrl);
    if (!url) {
      throw new Error('Invalid Base URL');
    }

    const headers =
      resolvedProtocol === 'anthropic'
        ? {
            'x-api-key': resolvedKey,
            'anthropic-version': '2023-06-01',
            Authorization: `Bearer ${resolvedKey}`,
          }
        : {
            Authorization: `Bearer ${resolvedKey}`,
          };

    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(10000),
    });
    const rawText = await res.text();
    if (!res.ok) {
      const snippet = rawText.slice(0, 300).split(resolvedKey).join('[redacted]');
      throw new Error(`HTTP ${res.status} from ${url}: ${snippet || res.statusText}`);
    }

    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      throw new Error(`Invalid JSON response from ${url}`);
    }

    const list = Array.isArray(data)
      ? data
      : Array.isArray(data?.data)
        ? data.data
        : Array.isArray(data?.models)
          ? data.models
          : [];
    const seen = new Set();
    const models = [];
    for (const item of list) {
      const id =
        typeof item === 'string'
          ? item.trim()
          : String(item?.id || item?.name || item?.slug || '').trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        models.push(id);
      }
    }
    models.sort((a, b) => a.localeCompare(b));
    return { ok: true, url, models };
  }

  getOverview() {
    return {
      providers: this.providers || this.detectProviders(),
      activeThreadId: this.state.activeThreadId,
      agyAuth: this.getAgyAuthStatus(),
      threads: this.state.threads.map((t) => ({
        ...t,
        running: this.runningProcs.has(t.id),
        queue: (this.queues.get(t.id) || []).map((q) => ({ ...q })),
      })),
    };
  }

  getThread(id) {
    return this.state.threads.find((t) => t.id === id) || null;
  }

  createThread({ title, provider, model = '', useWsl = false, wslDistro = '', wslPath = '' } = {}) {
    const prov = provider || this.providers?.defaultProvider || 'agy';
    const id = `chat-${crypto.randomBytes(4).toString('hex')}`;
    const num = this.state.threads.length + 1;
    const thread = {
      id,
      title: String(title || `Debug Chat #${num}`).trim(),
      provider: VALID_PROVIDERS.has(prov) ? prov : 'agy',
      model: String(model || '').trim(),
      useWsl: Boolean(useWsl),
      wslDistro: String(wslDistro || '').trim(),
      wslPath: String(wslPath || '').trim(),
      externalThreadId: null,
      messages: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.state.threads.unshift(thread);
    this.state.activeThreadId = id;
    this._save({ immediate: true });
    this.eventBus.emit('chat_threads_updated', this.getOverview());
    return thread;
  }

  updateThread(id, patch = {}) {
    const t = this.getThread(id);
    if (!t) throw new Error(`Chat thread not found: ${id}`);
    if (patch.title !== undefined) t.title = String(patch.title).trim() || t.title;
    if (patch.provider !== undefined && VALID_PROVIDERS.has(patch.provider)) {
      if (t.provider !== patch.provider) {
        t.provider = patch.provider;
        t.externalThreadId = null; // reset CLI thread id when switching provider
      }
    }
    if (patch.model !== undefined) t.model = String(patch.model).trim();
    if (patch.useWsl !== undefined) t.useWsl = Boolean(patch.useWsl);
    if (patch.wslDistro !== undefined) t.wslDistro = String(patch.wslDistro).trim();
    if (patch.wslPath !== undefined) t.wslPath = String(patch.wslPath).trim();
    t.updatedAt = Date.now();
    this._save();
    this.eventBus.emit('chat_threads_updated', this.getOverview());
    return t;
  }

  selectThread(id) {
    const t = this.getThread(id);
    if (!t) throw new Error(`Chat thread not found: ${id}`);
    this.state.activeThreadId = id;
    this._save();
    this.eventBus.emit('chat_threads_updated', this.getOverview());
    return t;
  }

  deleteThread(id) {
    this.stopThread(id, { clearQueue: true });
    this.queues.delete(id);
    const idx = this.state.threads.findIndex((t) => t.id === id);
    if (idx === -1) throw new Error(`Chat thread not found: ${id}`);
    this.state.threads.splice(idx, 1);
    if (this.state.threads.length === 0) {
      this.createThread({ title: 'Debug Session #1' });
    } else if (this.state.activeThreadId === id) {
      this.state.activeThreadId = this.state.threads[0].id;
      this._save({ immediate: true });
    } else {
      this._save({ immediate: true });
    }
    this.eventBus.emit('chat_threads_updated', this.getOverview());
    return this.getOverview();
  }

  _killEntry(entry) {
    if (!entry || entry.closed) return;
    try {
      entry.proc.kill('SIGTERM');
    } catch {
      // ignore
    }
    if (!entry.killTimer) {
      entry.killTimer = setTimeout(() => {
        if (!entry.closed) {
          try {
            entry.proc.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, 1500);
      if (typeof entry.killTimer.unref === 'function') entry.killTimer.unref();
    }
  }

  _interruptForNext(threadId) {
    const entry = this.runningProcs.get(threadId);
    if (!entry) {
      this._drainQueue(threadId);
      return;
    }
    entry.interrupted = true;
    entry.pauseQueue = false;
    this._killEntry(entry);
  }

  stopThread(id, { clearQueue = false } = {}) {
    if (clearQueue) {
      this.queues.delete(id);
      this.eventBus.emit('chat_queue_updated', { threadId: id, queue: [] });
    }
    const entry = this.runningProcs.get(id);
    if (entry) {
      entry.interrupted = true;
      entry.pauseQueue = true;
      this._killEntry(entry);
      this.eventBus.emit('chat_stopped', { threadId: id });
      return { ok: true, stopped: true };
    }
    return { ok: true, stopped: false };
  }

  stopAll() {
    this.cancelAgyAuth();
    this.queues.clear();
    for (const entry of Array.from(this.runningProcs.values())) {
      entry.interrupted = true;
      entry.pauseQueue = true;
      if (entry.killTimer) {
        clearTimeout(entry.killTimer);
        entry.killTimer = null;
      }
      if (entry.proc) {
        try {
          entry.proc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
      if (typeof entry.cleanup === 'function') {
        try {
          entry.cleanup();
        } catch {
          // ignore
        }
      }
    }
    this.runningProcs.clear();
    this.flushSave();
  }

  removeQueuedMessage(threadId, queueId) {
    const q = (this.queues.get(threadId) || []).filter((item) => item.id !== queueId);
    this.queues.set(threadId, q);
    this.eventBus.emit('chat_queue_updated', { threadId, queue: q.map((item) => ({ ...item })) });
    return { ok: true, threadId, queue: q };
  }

  clearQueue(threadId) {
    this.queues.set(threadId, []);
    this.eventBus.emit('chat_queue_updated', { threadId, queue: [] });
    return { ok: true, threadId, queue: [] };
  }

  sendQueuedNow(threadId, queueId) {
    const q = this.queues.get(threadId) || [];
    const idx = q.findIndex((item) => item.id === queueId);
    if (idx === -1) return { ok: false, threadId, queue: q };
    const [item] = q.splice(idx, 1);
    q.unshift(item);
    this.queues.set(threadId, q);
    this.eventBus.emit('chat_queue_updated', { threadId, queue: q.map((x) => ({ ...x })) });
    if (this.runningProcs.has(threadId)) {
      this._interruptForNext(threadId);
    } else {
      this._drainQueue(threadId);
    }
    return { ok: true, threadId, queue: q };
  }

  _drainQueue(threadId) {
    if (this.runningProcs.has(threadId)) return;
    const thread = this.getThread(threadId);
    if (!thread) return;
    const q = this.queues.get(threadId);
    if (!q || q.length === 0) return;
    const next = q.shift();
    this.eventBus.emit('chat_queue_updated', { threadId, queue: q.map((item) => ({ ...item })) });
    this._dispatchTurn(thread, next);
  }

  _buildPromptPayload(userText, quotes = [], activeSessionId = null) {
    const project = this.projectManager.getActive();
    const sessions = this.sessionManager.list();
    const contextLines = [
      `[BoardPilot Live Context]`,
      `- Active Project: ${project ? `${project.name} (${project.rootPath})` : 'none'}`,
      `- Active Session ID: ${activeSessionId || sessions[0]?.id || 'none'}`,
      `- Open Sessions: ${sessions.map((s) => `${s.id} (${s.name}, ${s.type}, ${s.status})`).join(', ') || 'none'}`,
      `- Use BoardPilot MCP tools (boardpilot_read, boardpilot_send, boardpilot_enter_uboot, boardpilot_analyze_logs, boardpilot_symbolize_crash, boardpilot_request_user_action, etc.) to inspect/control live hardware.`,
    ];

    const parts = [contextLines.join('\n')];

    if (Array.isArray(quotes) && quotes.length > 0) {
      parts.push('\n[Quoted Context from BoardPilot Terminal/Diagnostics]');
      for (const q of quotes) {
        parts.push(`--- ${q.label || 'Quote'} ---\n${String(q.content || '').slice(0, 12000)}\n--- End Quote ---`);
      }
    }

    parts.push(`\n[User Request]\n${userText}`);
    return parts.join('\n');
  }

  async sendMessage(threadId, { text, quotes = [], activeSessionId = null, provider, model, mode = 'queue' } = {}) {
    const thread = this.getThread(threadId);
    if (!thread) throw new Error(`Chat thread not found: ${threadId}`);

    const cleanText = String(text || '').trim();
    if (!cleanText) throw new Error('Message cannot be empty');

    const cleanQuotes = Array.isArray(quotes)
      ? quotes.map((q) => ({ label: q.label || 'Quote', content: String(q.content || '') }))
      : [];

    if (this.runningProcs.has(threadId)) {
      const item = {
        id: `q-${crypto.randomBytes(4).toString('hex')}`,
        text: cleanText,
        quotes: cleanQuotes,
        activeSessionId,
        provider: provider && VALID_PROVIDERS.has(provider) ? provider : thread.provider,
        model: model !== undefined ? String(model).trim() : thread.model,
        ts: Date.now(),
      };
      const q = this.queues.get(threadId) || [];
      if (mode === 'interrupt') {
        q.unshift(item);
        this.queues.set(threadId, q);
        this.eventBus.emit('chat_queue_updated', { threadId, queue: q.map((x) => ({ ...x })) });
        this._interruptForNext(threadId);
        return { ok: true, queued: true, interrupting: true, threadId, item, queue: q };
      }
      q.push(item);
      this.queues.set(threadId, q);
      this.eventBus.emit('chat_queue_updated', { threadId, queue: q.map((x) => ({ ...x })) });
      return { ok: true, queued: true, threadId, item, queue: q };
    }

    const { userMsg, assistantMsg } = this._dispatchTurn(thread, {
      text: cleanText,
      quotes: cleanQuotes,
      activeSessionId,
      provider,
      model,
    });
    return { ok: true, queued: false, threadId, userMsg, assistantMsg };
  }

  _dispatchTurn(thread, { text, quotes = [], activeSessionId = null, provider, model } = {}) {
    const threadId = thread.id;
    if (provider && VALID_PROVIDERS.has(provider) && provider !== thread.provider) {
      this.updateThread(threadId, { provider });
    }
    if (model !== undefined) {
      thread.model = String(model).trim();
    }

    const cleanText = String(text || '').trim();
    const cleanQuotes = Array.isArray(quotes)
      ? quotes.map((q) => ({ label: q.label || 'Quote', content: String(q.content || '') }))
      : [];

    // Auto-title thread from first message
    if (thread.messages.length === 0 && /^Debug (Session|Chat) #\d+$/.test(thread.title)) {
      thread.title = cleanText.slice(0, 32) + (cleanText.length > 32 ? '…' : '');
    }

    const userMsg = {
      id: `msg-${crypto.randomBytes(4).toString('hex')}`,
      role: 'user',
      text: cleanText,
      quotes: cleanQuotes,
      ts: Date.now(),
    };

    const assistantMsg = {
      id: `msg-${crypto.randomBytes(4).toString('hex')}`,
      role: 'assistant',
      provider: thread.provider,
      model: thread.model || 'auto',
      text: '',
      tools: [],
      status: 'streaming',
      ts: Date.now(),
    };

    thread.messages.push(userMsg, assistantMsg);
    thread.updatedAt = Date.now();
    this._save();

    this.eventBus.emit('chat_message_added', { threadId, userMsg, assistantMsg });

    const fullPrompt = this._buildPromptPayload(cleanText, cleanQuotes, activeSessionId);
    if (thread.provider === 'custom') {
      this._runCustomApiTurn({ thread, userMsg, assistantMsg, fullPrompt }).catch((err) => {
        console.error('[chat] Custom API turn error:', err.message);
      });
      return { userMsg, assistantMsg };
    }

    const project = this.projectManager.getActive();
    const cwd = project && fs.existsSync(project.rootPath) ? project.rootPath : ROOT_DIR;

    this._spawnCliTurn({ thread, assistantMsg, fullPrompt, cwd });
    return { userMsg, assistantMsg };
  }

  async _runCustomApiTurn({ thread, userMsg, assistantMsg, fullPrompt }) {
    const cfg = this.getCustomApiConfig();
    const effectiveModel = String(thread.model || cfg.model || '').trim();
    const missing = [];
    if (!cfg.baseUrl) missing.push('Base URL');
    if (!cfg.apiKey) missing.push('API Key');
    if (!effectiveModel) missing.push('Model ID');

    if (missing.length > 0) {
      assistantMsg.status = 'error';
      assistantMsg.text = `Custom API 尚未配置完整（缺少：${missing.join('、')}）。\n\n请点击 AI Chat 右上角设置按钮，展开 **Custom API / 公司中转站**，填写 Base URL、API Key 与 Model ID 后点击 Save。`;
      this._save({ immediate: true });
      this.eventBus.emit('chat_done', { threadId: thread.id, assistantMsg });
      this._drainQueue(thread.id);
      return;
    }

    assistantMsg.model = effectiveModel;
    const abortController = new AbortController();
    const entry = {
      proc: {
        kill: () => {
          try {
            abortController.abort();
          } catch {
            // ignore
          }
        },
      },
      assistantMsg,
      interrupted: false,
      pauseQueue: false,
      closed: false,
      killTimer: null,
      cleanup: () => {},
    };
    this.runningProcs.set(thread.id, entry);

    const emitDelta = (delta) => {
      if (!delta) return;
      assistantMsg.text += delta;
      this.eventBus.emit('chat_delta', {
        threadId: thread.id,
        messageId: assistantMsg.id,
        delta,
      });
    };

    const project = this.projectManager.getActive();
    const sessions = this.sessionManager.list();
    const systemPrompt = [
      'You are BoardPilot AI, an embedded debugging assistant integrated directly into the BoardPilot multi-serial & Telnet workbench.',
      `Active Project: ${project ? `${project.name} (${project.rootPath})` : 'none'}`,
      `Open Sessions: ${sessions.map((s) => `${s.id} (${s.name}, ${s.type}, ${s.status})`).join(', ') || 'none'}`,
      'Use the provided BoardPilot tools to read logs, analyze errors, inspect/patch project files, execute commands, or request user hardware actions.',
      'Reply concisely in the same language as the user.',
    ].join('\n');

    const priorMsgs = (thread.messages || [])
      .filter((m) => m.id !== userMsg?.id && m.id !== assistantMsg.id && (m.role === 'user' || m.role === 'assistant'))
      .filter((m) => m.status !== 'error' && String(m.text || '').trim())
      .slice(-20)
      .map((m) => ({ role: m.role, content: String(m.text) }));

    const messages = [...priorMsgs, { role: 'user', content: fullPrompt }];
    const tools = cfg.enableTools !== false && this.mcpDispatcher ? buildCustomApiTools(cfg.protocol) : [];
    const endpointUrl = buildCustomEndpointUrl(cfg.baseUrl, cfg.protocol);
    const MAX_TOOL_ROUNDS = 12;

    const { StringDecoder } = require('string_decoder');

    const readResponseEvents = async (res, onEventData) => {
      const ctype = (res.headers.get('content-type') || '').toLowerCase();
      if (!res.body || typeof res.body.getReader !== 'function') {
        const text = await res.text();
        return { isSse: false, rawText: text };
      }
      const reader = res.body.getReader();
      const decoder = new StringDecoder('utf8');
      let isSse = ctype.includes('text/event-stream');
      let decided = isSse;
      let buf = '';
      let rawText = '';

      const flushSseLines = (final = false) => {
        const lines = buf.split(/\r?\n/);
        buf = final ? '' : lines.pop() || '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || line.startsWith(':')) continue;
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          let parsed;
          try {
            parsed = JSON.parse(payload);
          } catch {
            continue;
          }
          onEventData(parsed);
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = decoder.write(Buffer.from(value));
        if (!decided) {
          rawText += chunk;
          const trimmed = rawText.trimStart();
          if (!trimmed) continue;
          if (trimmed.startsWith('data:') || trimmed.startsWith('event:')) {
            isSse = true;
            decided = true;
            buf = rawText;
            rawText = '';
            flushSseLines(false);
          } else {
            isSse = false;
            decided = true;
          }
        } else if (isSse) {
          buf += chunk;
          flushSseLines(false);
        } else {
          rawText += chunk;
        }
      }

      const tail = decoder.end();
      if (isSse) {
        buf += tail;
        flushSseLines(true);
        return { isSse: true, rawText: '' };
      }
      rawText += tail;
      return { isSse: false, rawText };
    };

    const execToolCall = async (toolName, rawArgs) => {
      const toolLabel = `mcp: ${toolName}`;
      assistantMsg.tools.push(toolLabel);
      this.eventBus.emit('chat_tool', {
        threadId: thread.id,
        messageId: assistantMsg.id,
        toolEvent: toolLabel,
      });

      let parsedArgs = {};
      if (rawArgs && typeof rawArgs === 'object') {
        parsedArgs = rawArgs;
      } else if (typeof rawArgs === 'string' && rawArgs.trim()) {
        try {
          parsedArgs = JSON.parse(rawArgs);
        } catch {
          parsedArgs = {};
        }
      }
      try {
        const result = await this.mcpDispatcher.callTool(toolName, parsedArgs);
        return JSON.stringify(result).slice(0, 24000);
      } catch (err) {
        return `Error: ${err.message || 'Tool execution failed'}`;
      }
    };

    const sanitizeErr = (text) =>
      String(text || '')
        .slice(0, 600)
        .split(cfg.apiKey)
        .join('[redacted]');

    let caughtErr = null;
    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
        if (entry.interrupted) break;
        let roundNeedSep = round > 0 && Boolean(assistantMsg.text) && !assistantMsg.text.endsWith('\n');

        const emitRoundText = (txt) => {
          if (!txt) return;
          if (roundNeedSep && !txt.startsWith('\n')) {
            emitDelta('\n\n' + txt);
          } else {
            emitDelta(txt);
          }
          roundNeedSep = false;
        };

        if (cfg.protocol === 'anthropic') {
          const body = {
            model: effectiveModel,
            max_tokens: 4096,
            system: systemPrompt,
            messages,
            stream: true,
          };
          if (tools.length > 0) body.tools = tools;

          const res = await fetch(endpointUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-api-key': cfg.apiKey,
              'anthropic-version': '2023-06-01',
            },
            body: JSON.stringify(body),
            signal: abortController.signal,
          });
          if (!res.ok) {
            const errText = await res.text().catch(() => '');
            throw new Error(`HTTP ${res.status}: ${sanitizeErr(errText) || res.statusText}`);
          }

          const blocksByIdx = new Map();
          const { isSse, rawText } = await readResponseEvents(res, (ev) => {
            if (ev.type === 'content_block_start' && typeof ev.index === 'number' && ev.content_block) {
              const blk = ev.content_block;
              if (blk.type === 'tool_use') {
                blocksByIdx.set(ev.index, {
                  type: 'tool_use',
                  id: blk.id || `toolu_${ev.index}`,
                  name: blk.name || '',
                  inputJson: '',
                });
              } else if (blk.type === 'text') {
                blocksByIdx.set(ev.index, { type: 'text', text: String(blk.text || '') });
                if (blk.text) emitRoundText(String(blk.text));
              }
            } else if (ev.type === 'content_block_delta' && typeof ev.index === 'number' && ev.delta) {
              const target = blocksByIdx.get(ev.index);
              if (ev.delta.type === 'text_delta' && ev.delta.text) {
                if (target) target.text += ev.delta.text;
                emitRoundText(ev.delta.text);
              } else if (ev.delta.type === 'input_json_delta' && ev.delta.partial_json !== undefined) {
                if (target && target.type === 'tool_use') {
                  target.inputJson += ev.delta.partial_json;
                }
              }
            } else if (ev.type === 'error' && ev.error) {
              throw new Error(sanitizeErr(ev.error.message || JSON.stringify(ev.error)));
            }
          });

          const assistantBlocks = [];
          const toolUseBlocks = [];
          if (!isSse && rawText.trim()) {
            const json = JSON.parse(rawText);
            if (json.error) {
              throw new Error(sanitizeErr(json.error.message || JSON.stringify(json.error)));
            }
            for (const blk of Array.isArray(json.content) ? json.content : []) {
              if (blk.type === 'text' && blk.text) {
                emitRoundText(blk.text);
                assistantBlocks.push({ type: 'text', text: blk.text });
              } else if (blk.type === 'tool_use') {
                assistantBlocks.push(blk);
                toolUseBlocks.push(blk);
              }
            }
          } else {
            const ordered = [...blocksByIdx.entries()].sort((a, b) => a[0] - b[0]);
            for (const [, blk] of ordered) {
              if (blk.type === 'text' && blk.text) {
                assistantBlocks.push({ type: 'text', text: blk.text });
              } else if (blk.type === 'tool_use') {
                let parsedInput = {};
                if (blk.inputJson && blk.inputJson.trim()) {
                  try {
                    parsedInput = JSON.parse(blk.inputJson);
                  } catch {
                    parsedInput = {};
                  }
                }
                const toolObj = { type: 'tool_use', id: blk.id, name: blk.name, input: parsedInput };
                assistantBlocks.push(toolObj);
                toolUseBlocks.push(toolObj);
              }
            }
          }

          if (toolUseBlocks.length > 0 && this.mcpDispatcher) {
            messages.push({ role: 'assistant', content: assistantBlocks });
            const toolResultBlocks = [];
            for (const blk of toolUseBlocks) {
              if (entry.interrupted) break;
              const resultStr = await execToolCall(blk.name, blk.input);
              toolResultBlocks.push({
                type: 'tool_result',
                tool_use_id: blk.id,
                content: resultStr,
              });
            }
            messages.push({ role: 'user', content: toolResultBlocks });
            continue;
          }
          break;
        }

        // OpenAI-compatible Chat Completions protocol
        const body = {
          model: effectiveModel,
          messages: [{ role: 'system', content: systemPrompt }, ...messages],
          stream: true,
        };
        if (tools.length > 0) {
          body.tools = tools;
          body.tool_choice = 'auto';
        }

        const res = await fetch(endpointUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${cfg.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: abortController.signal,
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          throw new Error(`HTTP ${res.status}: ${sanitizeErr(errText) || res.statusText}`);
        }

        let roundText = '';
        const toolCallsMap = new Map();
        const { isSse, rawText } = await readResponseEvents(res, (ev) => {
          if (ev.error) {
            throw new Error(sanitizeErr(ev.error.message || JSON.stringify(ev.error)));
          }
          const choice = Array.isArray(ev.choices) ? ev.choices[0] : null;
          const delta = choice?.delta || {};
          if (typeof delta.content === 'string' && delta.content) {
            roundText += delta.content;
            emitRoundText(delta.content);
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = typeof tc.index === 'number' ? tc.index : 0;
              const cur = toolCallsMap.get(idx) || {
                id: '',
                type: 'function',
                function: { name: '', arguments: '' },
              };
              if (tc.id) cur.id = tc.id;
              if (tc.function?.name) cur.function.name += tc.function.name;
              if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
              toolCallsMap.set(idx, cur);
            }
          }
        });

        let toolCalls = [];
        if (!isSse && rawText.trim()) {
          const json = JSON.parse(rawText);
          if (json.error) {
            throw new Error(sanitizeErr(json.error.message || JSON.stringify(json.error)));
          }
          const msg = json.choices?.[0]?.message || {};
          if (typeof msg.content === 'string' && msg.content) {
            roundText = msg.content;
            emitRoundText(msg.content);
          }
          if (Array.isArray(msg.tool_calls)) {
            toolCalls = msg.tool_calls.map((tc, idx) => ({
              id: tc.id || `call_${round}_${idx}`,
              type: 'function',
              function: {
                name: tc.function?.name || '',
                arguments:
                  typeof tc.function?.arguments === 'string'
                    ? tc.function.arguments
                    : JSON.stringify(tc.function?.arguments || {}),
              },
            }));
          }
        } else {
          toolCalls = [...toolCallsMap.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([idx, tc]) => ({
              id: tc.id || `call_${round}_${idx}`,
              type: 'function',
              function: {
                name: tc.function.name,
                arguments: tc.function.arguments,
              },
            }));
        }

        if (toolCalls.length > 0 && this.mcpDispatcher) {
          messages.push({ role: 'assistant', content: roundText || null, tool_calls: toolCalls });
          for (const tc of toolCalls) {
            if (entry.interrupted) break;
            const resultStr = await execToolCall(tc.function.name, tc.function.arguments);
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: resultStr,
            });
          }
          continue;
        }
        break;
      }
    } catch (err) {
      caughtErr = err;
    } finally {
      entry.closed = true;
      if (entry.killTimer) {
        clearTimeout(entry.killTimer);
        entry.killTimer = null;
      }
      if (this.runningProcs.get(thread.id) === entry) {
        this.runningProcs.delete(thread.id);
      }

      if (entry.interrupted || caughtErr?.name === 'AbortError') {
        assistantMsg.status = 'stopped';
        if (!assistantMsg.text.trim()) assistantMsg.text = '(Stopped)';
      } else if (caughtErr) {
        assistantMsg.status = 'error';
        const errLine = `[Custom API error] ${sanitizeErr(caughtErr.message || String(caughtErr))}`;
        assistantMsg.text += (assistantMsg.text ? '\n\n' : '') + errLine;
      } else {
        assistantMsg.status = 'done';
        if (!assistantMsg.text.trim()) assistantMsg.text = '(Completed with no text output.)';
      }

      thread.updatedAt = Date.now();
      this._save({ immediate: true });
      this.eventBus.emit('chat_done', { threadId: thread.id, assistantMsg });
      if (!entry.pauseQueue) {
        this._drainQueue(thread.id);
      }
    }
  }

  _spawnCliTurn({ thread, assistantMsg, fullPrompt, cwd }) {
    const provInfo = this.providers?.[thread.provider];
    const useWsl = Boolean(thread.useWsl && process.platform === 'win32');

    if (!useWsl && (!provInfo || !provInfo.available)) {
      const cliName = thread.provider === 'codex' ? 'codex' : thread.provider === 'dsh' ? 'dsh' : 'agy';
      assistantMsg.status = 'error';
      const agyInstallCmd =
        process.platform === 'win32'
          ? 'PowerShell: `irm https://antigravity.google/cli/install.ps1 | iex` (installs to `%LOCALAPPDATA%\\agy\\bin\\agy.exe`)'
          : 'Terminal: `curl -fsSL https://antigravity.google/cli/install.sh | bash` (installs to `~/.local/bin/agy`)';
      const installHint =
        thread.provider === 'codex'
          ? 'Install Codex CLI (`npm i -g @openai/codex`) and sign in with `codex login`, or switch the provider dropdown / enable WSL mode.'
          : thread.provider === 'dsh'
            ? 'Install DeepSeek Harness (`npm i -g @deepseek-ai/dsh`) and configure your model key via `dsh web` (or `~/.dsh/.credentials.yaml`), or switch the provider dropdown / enable WSL mode.'
            : `Antigravity CLI (\`agy\`) is separate from Antigravity IDE/App.\nInstall via ${agyInstallCmd}, run \`agy\` once to sign in, then click ↻ to re-detect (or switch to Codex / DeepSeek Harness / WSL mode).`;
      assistantMsg.text =
        thread.provider === 'agy' && provInfo?.ideLauncher
          ? `Detected Antigravity IDE editor launcher (\`${provInfo.ideLauncher}\`), not the standalone Antigravity CLI (\`agy\`).\n\n${installHint}`
          : `Local CLI \`${cliName}\` was not found on this machine.\n\n${installHint}`;
      this._save({ immediate: true });
      this.eventBus.emit('chat_done', { threadId: thread.id, assistantMsg });
      this._drainQueue(thread.id);
      return;
    }

    let spawnCmd;
    let spawnArgs;
    let stdinPayload = null;
    let tempPatchPath = null;
    const cleanup = () => {
      if (tempPatchPath) {
        try {
          if (fs.existsSync(tempPatchPath)) fs.unlinkSync(tempPatchPath);
        } catch {
          // ignore
        }
        tempPatchPath = null;
      }
    };

    const parsedUnc = useWsl ? parseWslUncPath(cwd) : null;
    const effectiveDistro = thread.wslDistro || parsedUnc?.distro || '';
    const effectiveWslPath = thread.wslPath || parsedUnc?.linuxPath || '';

    if (thread.provider === 'codex') {
      const cliArgs = buildCodexExecArgs({
        model: thread.model,
        externalThreadId: thread.externalThreadId,
      });
      stdinPayload = fullPrompt;

      if (useWsl) {
        spawnCmd = 'wsl.exe';
        spawnArgs = [];
        if (effectiveDistro) spawnArgs.push('-d', effectiveDistro);
        if (effectiveWslPath) spawnArgs.push('--cd', effectiveWslPath);
        spawnArgs.push('--', 'codex', ...cliArgs);
      } else {
        spawnCmd = provInfo.binary;
        spawnArgs = cliArgs;
      }
    } else if (thread.provider === 'dsh') {
      // DeepSeek Harness (dsh) headless NDJSON mode (never pass --model; use Cordis --patch overlay instead)
      if (thread.model && !useWsl) {
        const rawModel = String(thread.model).trim();
        const sepIdx = rawModel.indexOf('::');
        const dshProvider = sepIdx > 0 ? rawModel.slice(0, sepIdx).trim() : 'deepseek-official';
        const dshModelId = sepIdx > 0 ? rawModel.slice(sepIdx + 2).trim() : rawModel;
        if (dshModelId) {
          tempPatchPath = path.join(os.tmpdir(), `bp-dsh-model-${crypto.randomBytes(6).toString('hex')}.yml`);
          const patchYaml = [
            '- id: agent-default-model',
            "  name: '@deepseek-ai/dsh-agent-default-model'",
            '  config:',
            `    provider: ${JSON.stringify(dshProvider)}`,
            `    model: ${JSON.stringify(dshModelId)}`,
            '',
          ].join('\n');
          try {
            fs.writeFileSync(tempPatchPath, patchYaml, 'utf8');
          } catch {
            tempPatchPath = null;
          }
        }
      }

      const cliArgs = buildDshExecArgs({
        externalThreadId: thread.externalThreadId,
        patchPath: tempPatchPath,
      });
      stdinPayload = fullPrompt;

      if (useWsl) {
        spawnCmd = 'wsl.exe';
        spawnArgs = [];
        if (effectiveDistro) spawnArgs.push('-d', effectiveDistro);
        if (effectiveWslPath) spawnArgs.push('--cd', effectiveWslPath);
        spawnArgs.push('--', 'dsh', ...cliArgs);
      } else {
        spawnCmd = provInfo.binary;
        spawnArgs = cliArgs;
      }
    } else {
      // Antigravity CLI (agy) streaming JSON over stdin (avoids Windows 32KB argv limits & quote issues)
      const cliArgs = buildAgyExecArgs({
        model: thread.model,
        externalThreadId: thread.externalThreadId,
      });
      stdinPayload = JSON.stringify({ event: 'user', message: { content: fullPrompt } }) + '\n';

      if (useWsl) {
        spawnCmd = 'wsl.exe';
        spawnArgs = [];
        if (effectiveDistro) spawnArgs.push('-d', effectiveDistro);
        if (effectiveWslPath) spawnArgs.push('--cd', effectiveWslPath);
        spawnArgs.push('--', 'agy', ...cliArgs);
      } else {
        spawnCmd = provInfo.binary;
        spawnArgs = cliArgs;
      }
    }

    const childEnv = {
      ...process.env,
      BOARDPILOT_URL: this.serverUrl,
      ...(thread.provider === 'agy' ? { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } : {}),
    };
    const launchSpec = useWsl
      ? { cmd: spawnCmd, args: spawnArgs, shell: false, env: childEnv }
      : resolveSpawnCommand(spawnCmd, spawnArgs, childEnv);

    let proc;
    try {
      proc = spawn(launchSpec.cmd, launchSpec.args, {
        cwd: useWsl ? undefined : cwd,
        env: launchSpec.env,
        shell: launchSpec.shell,
        windowsHide: true,
        stdio: [stdinPayload !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
      if (stdinPayload !== null && proc.stdin) {
        proc.stdin.on('error', () => {});
        proc.stdin.end(stdinPayload, 'utf8');
      }
    } catch (err) {
      cleanup();
      assistantMsg.status = 'error';
      assistantMsg.text = `Failed to launch ${launchSpec.cmd}: ${err.message}`;
      this._save({ immediate: true });
      this.eventBus.emit('chat_done', { threadId: thread.id, assistantMsg });
      this._drainQueue(thread.id);
      return;
    }

    const entry = {
      proc,
      assistantMsg,
      interrupted: false,
      pauseQueue: false,
      closed: false,
      killTimer: null,
      cleanup,
    };
    this.runningProcs.set(thread.id, entry);
    const stdoutDecoder = new StringDecoder('utf8');
    let stdoutBuf = '';
    let stderrAcc = '';
    let gotFinalText = false;
    let streamError = null;
    let receivedStdoutLines = 0;
    let receivedJsonEvents = 0;
    const rawStdoutSamples = [];
    let lastEventWasTool = false;
    const seenToolIds = new Set();
    let resultGraceTimer = null;
    let authRequiredTriggered = false;

    const handleAgyAuthRequired = (triggerSample = '') => {
      if (authRequiredTriggered || entry.closed) return;
      authRequiredTriggered = true;
      entry.pauseQueue = true;
      thread.externalThreadId = null;
      assistantMsg.authRequired = {
        provider: 'agy',
        useWsl,
        wslDistro: effectiveDistro,
      };
      this._killEntry(entry);

      const envLabel = useWsl ? `WSL${effectiveDistro ? ` (${effectiveDistro})` : ''}` : 'local environment';
      const loginCmd = useWsl
        ? `wsl${effectiveDistro ? ` -d ${effectiveDistro}` : ''} -- agy login --no-browser`
        : 'agy login --no-browser';
      const wslNote = useWsl
        ? '\n\nWSL Linux and Windows keep separate Antigravity logins, so signing in once on Windows does not sign in inside WSL.'
        : '';
      const verTag = provInfo?.version ? ` (${provInfo.version})` : '';
      const cleanTriggerLine = (
        stripAnsiSimple(triggerSample)
          .trim()
          .split(/\r?\n/)
          .find((l) => isAgyAuthPromptText(l)) || ''
      )
        .replace(/(https:\/\/accounts\.google\.com\/[^\s?]+)\?[^\s]+/gi, '$1?...')
        .slice(0, 160);
      const diagBlock = `\n\nBinary: \`${spawnCmd}\`${verTag}${cleanTriggerLine ? `\nDetected: \`${cleanTriggerLine}\`` : ''}`;
      finalize(
        'error',
        `Antigravity CLI (\`agy\`) in **${envLabel}** is not signed in yet.${wslNote}\n\nClick **Sign in to Antigravity** below to open Google Sign-In and paste the \`4/0A...\` authorization code directly without interrupting chat, or run:\n\n\`\`\`bash\n${loginCmd}\n\`\`\`${diagBlock}`
      );
    };

    const handleLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      if (thread.provider === 'agy' && receivedJsonEvents === 0 && isAgyAuthPromptText(line)) {
        handleAgyAuthRequired(line);
        return;
      }
      receivedStdoutLines += 1;
      rawStdoutSamples.push(line.slice(0, 240));
      if (rawStdoutSamples.length > 8) rawStdoutSamples.shift();
      const parsed = parseProviderJsonLine(thread.provider, line);
      if (parsed._isJson) receivedJsonEvents += 1;

      if (parsed.threadId && parsed.threadId !== thread.externalThreadId) {
        thread.externalThreadId = parsed.threadId;
        this._save();
      }
      if (parsed.toolEvent) {
        const isDupById = parsed.toolId && seenToolIds.has(parsed.toolId);
        const isDupByPhase =
          !parsed.toolId &&
          parsed.toolPhase === 'completed' &&
          assistantMsg.tools.length > 0 &&
          assistantMsg.tools[assistantMsg.tools.length - 1] === parsed.toolEvent;
        if (!isDupById && !isDupByPhase) {
          if (parsed.toolId) seenToolIds.add(parsed.toolId);
          assistantMsg.tools.push(parsed.toolEvent);
          lastEventWasTool = true;
          this.eventBus.emit('chat_tool', {
            threadId: thread.id,
            messageId: assistantMsg.id,
            toolEvent: parsed.toolEvent,
          });
        }
      }
      if (parsed.text) {
        const prefix =
          lastEventWasTool && assistantMsg.text && !assistantMsg.text.endsWith('\n') && !parsed.text.startsWith('\n')
            ? '\n\n'
            : '';
        lastEventWasTool = false;
        const delta = prefix + parsed.text;
        assistantMsg.text += delta;
        this.eventBus.emit('chat_delta', {
          threadId: thread.id,
          messageId: assistantMsg.id,
          delta,
        });
      }
      if (parsed.textBlock) {
        const block = String(parsed.textBlock);
        if (!assistantMsg.text) {
          assistantMsg.text = block;
          this.eventBus.emit('chat_delta', {
            threadId: thread.id,
            messageId: assistantMsg.id,
            delta: block,
          });
        } else if (
          assistantMsg.text.trim() !== block.trim() &&
          !assistantMsg.text.trimEnd().endsWith(block.trim())
        ) {
          const sep = assistantMsg.text.endsWith('\n\n')
            ? ''
            : assistantMsg.text.endsWith('\n')
              ? '\n'
              : '\n\n';
          const delta = sep + block;
          assistantMsg.text += delta;
          this.eventBus.emit('chat_delta', {
            threadId: thread.id,
            messageId: assistantMsg.id,
            delta,
          });
        }
        gotFinalText = true;
        lastEventWasTool = false;
      } else if (parsed.finalText) {
        const finalStr = String(parsed.finalText);
        if (!assistantMsg.text.trim()) {
          assistantMsg.text = finalStr;
          this.eventBus.emit('chat_delta', {
            threadId: thread.id,
            messageId: assistantMsg.id,
            delta: finalStr,
          });
        } else if (finalStr.trim() && !assistantMsg.text.includes(finalStr.trim())) {
          const sep = assistantMsg.text.endsWith('\n\n')
            ? ''
            : assistantMsg.text.endsWith('\n')
              ? '\n'
              : '\n\n';
          const delta = sep + finalStr;
          assistantMsg.text += delta;
          this.eventBus.emit('chat_delta', {
            threadId: thread.id,
            messageId: assistantMsg.id,
            delta,
          });
        }
        gotFinalText = true;
        lastEventWasTool = false;
      }
      if (parsed.error) {
        if (!stderrAcc.includes(parsed.error)) {
          stderrAcc += `\n${parsed.error}`;
        }
        if (!parsed.nonFatal) {
          streamError = parsed.error;
        }
      }
      if (thread.provider === 'agy' && parsed.isTerminalResult && !resultGraceTimer) {
        resultGraceTimer = setTimeout(() => {
          if (!entry.closed) {
            this._killEntry(entry);
          }
        }, 5000);
        if (typeof resultGraceTimer.unref === 'function') resultGraceTimer.unref();
      }
    };

    const finalize = (statusOverride, errMsg = null) => {
      if (entry.closed) return;
      entry.closed = true;
      if (resultGraceTimer) {
        clearTimeout(resultGraceTimer);
        resultGraceTimer = null;
      }
      if (entry.killTimer) {
        clearTimeout(entry.killTimer);
        entry.killTimer = null;
      }
      entry.cleanup?.();
      if (this.runningProcs.get(thread.id) === entry) {
        this.runningProcs.delete(thread.id);
      }

      if (entry.interrupted) {
        assistantMsg.status = 'stopped';
        if (!assistantMsg.text.trim()) {
          assistantMsg.text = '(Stopped)';
        }
      } else if (statusOverride === 'error') {
        assistantMsg.status = 'error';
        assistantMsg.text = errMsg || assistantMsg.text;
      } else if (statusOverride === 'done') {
        assistantMsg.status = 'done';
        if (!assistantMsg.text.trim()) {
          assistantMsg.text = '(Completed with no text output.)';
        }
      } else {
        assistantMsg.status = 'error';
        const errTail = stderrAcc.trim().slice(-800);
        // Reset externalThreadId if the session itself failed to start/resume or hit an unsupported model
        if (
          !assistantMsg.text.trim() ||
          /model is not supported|thread\/resume failed|not resumable/i.test(stderrAcc)
        ) {
          thread.externalThreadId = null;
        }
        assistantMsg.text += (assistantMsg.text ? '\n\n' : '') + (errMsg || `[CLI exited]${errTail ? `\n${errTail}` : ''}`);
      }

      thread.updatedAt = Date.now();
      this._save({ immediate: true });
      this.eventBus.emit('chat_done', { threadId: thread.id, assistantMsg });
      if (!entry.pauseQueue) {
        this._drainQueue(thread.id);
      }
    };

    const maybeAttachAgyAuth = () => {
      if (
        thread.provider === 'agy' &&
        !assistantMsg.authRequired &&
        (isAgyAuthErrorText(stderrAcc) || isAgyAuthErrorText(streamError || ''))
      ) {
        assistantMsg.authRequired = {
          provider: 'agy',
          useWsl,
          wslDistro: effectiveDistro,
        };
      }
    };

    proc.stdout.on('data', (chunk) => {
      const text = stdoutDecoder.write(chunk);
      const authWindow = stdoutBuf.slice(-512) + text;
      stdoutBuf += text;
      if (thread.provider === 'agy' && receivedJsonEvents === 0 && isAgyAuthPromptText(authWindow)) {
        handleAgyAuthRequired(authWindow);
        return;
      }
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const l of lines) handleLine(l);
    });

    proc.stderr.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      const authWindow = stderrAcc.slice(-512) + str;
      stderrAcc += str;
      if (stderrAcc.length > 16384) stderrAcc = stderrAcc.slice(-16384);
      if (thread.provider === 'agy' && receivedJsonEvents === 0 && isAgyAuthPromptText(authWindow)) {
        handleAgyAuthRequired(authWindow);
      }
    });

    proc.on('close', (code) => {
      stdoutBuf += stdoutDecoder.end();
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      if (entry.interrupted) {
        finalize('done');
      } else if (streamError) {
        maybeAttachAgyAuth();
        const errTail = stderrAcc.trim().slice(-800);
        const detail = errTail && !errTail.includes(streamError) ? `${streamError}\n${errTail}` : errTail || streamError;
        finalize('failed', detail);
      } else if (code === 0 || gotFinalText) {
        if (!assistantMsg.text.trim()) {
          thread.externalThreadId = null;
          maybeAttachAgyAuth();
          const errTail = stderrAcc.trim().slice(-800);
          const verTag = provInfo?.version ? ` (${provInfo.version})` : '';
          const sampleBlock =
            rawStdoutSamples.length > 0
              ? `\nRaw stdout (${receivedStdoutLines} line${receivedStdoutLines === 1 ? '' : 's'}):\n${rawStdoutSamples.join('\n')}`
              : '';
          if (errTail) {
            finalize(
              'failed',
              `[${thread.provider} exited with code ${code} and no text output]\nBinary: ${spawnCmd}${verTag}\n${errTail}${sampleBlock}`
            );
          } else if (receivedStdoutLines === 0) {
            if (thread.provider === 'agy') {
              finalize(
                'failed',
                `[agy exited with code ${code} with no output]\nBinary: ${spawnCmd}${verTag}\nPossible causes: (1) \`agy\` resolved to the Antigravity IDE launcher instead of the standalone Antigravity CLI (\`%LOCALAPPDATA%\\\\agy\\\\bin\\\\agy.exe\`); (2) CLI is not signed in (run \`agy login\` in a terminal); (3) CLI version is outdated (run \`agy update\`).`
              );
            } else {
              finalize(
                'failed',
                `[${thread.provider} exited with code ${code} with no output]\nBinary: ${spawnCmd}${verTag}`
              );
            }
          } else {
            const agyHint =
              thread.provider === 'agy'
                ? '\nHint: If `agy` is outdated or not signed in, run `agy update` and `agy` once in a terminal, then retry.'
                : '';
            finalize(
              'failed',
              `[${thread.provider} exited with code ${code} with no text output]\nBinary: ${spawnCmd}${verTag}${sampleBlock}${agyHint}`
            );
          }
        } else {
          finalize('done');
        }
      } else {
        maybeAttachAgyAuth();
        const errTail = stderrAcc.trim().slice(-800);
        finalize('failed', `[CLI exited with code ${code}]${errTail ? `\n${errTail}` : ''}`);
      }
    });

    proc.on('error', (err) => {
      finalize('error', `Process error: ${err.message}`);
    });
  }
}

function buildAgyExecArgs({ model = '', externalThreadId = null, skipPermissions = true } = {}) {
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
  if (skipPermissions) args.push('--dangerously-skip-permissions');
  const cleanModel = String(model || '').trim();
  if (cleanModel) args.push('--model', cleanModel);
  if (externalThreadId) args.push('--conversation', String(externalThreadId));
  return args;
}

function buildDshExecArgs({ externalThreadId = null, patchPath = null } = {}) {
  // Launcher flags first (--profile, --patch), then headless app flags; never pass --model
  const args = ['--profile', 'headless'];
  if (patchPath) args.push('--patch', String(patchPath));
  args.push('--json', '--approval-policy', 'never');
  if (externalThreadId) args.push('--session-id', String(externalThreadId));
  args.push('-');
  return args;
}

function buildCodexExecArgs({ model = '', externalThreadId = null } = {}) {
  const cleanModel = String(model || '').trim();
  if (externalThreadId) {
    const args = [
      'exec',
      '--sandbox',
      'workspace-write',
      'resume',
      '--json',
      '--skip-git-repo-check',
      '-c',
      'approval_policy="never"',
    ];
    if (cleanModel) args.push('-m', cleanModel);
    args.push(String(externalThreadId), '-');
    return args;
  }

  const args = [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '--sandbox',
    'workspace-write',
    '-c',
    'approval_policy="never"',
  ];
  if (cleanModel) args.push('-m', cleanModel);
  args.push('-');
  return args;
}

module.exports = {
  ChatManager,
  DEFAULT_MODELS,
  RETIRED_CODEX_MODELS,
  RETIRED_DSH_MODELS,
  pickBestBinaryCandidate,
  getExtraBinaryPaths,
  isAntigravityIdeLauncher,
  findAgyBinary,
  parseNpmCmdShim,
  resolveSpawnCommand,
  parseAgyModelsOutput,
  probeModelsForAgy,
  probeModelsForCodex,
  probeModelsForDsh,
  buildAgyExecArgs,
  buildDshExecArgs,
  buildCodexExecArgs,
  upsertDshCordisPatch,
  linkDeepSeekHarness,
  parseProviderJsonLine,
  parseWslUncPath,
  isAgyAuthPromptText,
  isAgyAuthErrorText,
  extractAuthUrl,
  CUSTOM_API_TOOL_NAMES,
  buildCustomEndpointUrl,
  buildCustomModelsUrl,
  buildCustomApiTools,
  buildCustomModelsList,
};
