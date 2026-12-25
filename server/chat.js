'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { buildDshPatchYaml } = require('./mcp-handler');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const CHATS_FILE = path.join(DATA_DIR, 'chats.json');
const MCP_ENTRY = path.join(ROOT_DIR, 'mcp', 'server.js');
const SKILL_SRC = path.join(ROOT_DIR, 'skills', 'boardpilot-debug', 'SKILL.md');
const VALID_PROVIDERS = new Set(['agy', 'codex', 'dsh']);

const DEFAULT_MODELS = {
  agy: [
    { id: '', label: 'Auto (Antigravity default)' },
    { id: 'gemini-4-neon', label: 'Gemini Neon' },
    { id: 'gemini-4-carbon', label: 'Gemini Carbon' },
    { id: 'gemini-helium', label: 'Gemini Helium' },
    { id: 'gemini-4-hydrogen', label: 'Gemini Hydrogen' },
  ],
  codex: [
    { id: '', label: 'Auto (Codex default)' },
    { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' },
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
    { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
    { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
    { id: 'gpt-6-sol', label: 'GPT-6 Sol' },
    { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
  ],
  dsh: [
    { id: '', label: 'Auto (DSH default)' },
    { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
    { id: 'deepseek-v4', label: 'DeepSeek V4' },
    { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' },
    { id: 'deepseek-chat', label: 'DeepSeek Chat' },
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
      paths.push(
        path.join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.exe'),
        path.join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.cmd'),
        path.join(localAppData, 'Antigravity', 'bin', 'agy.exe')
      );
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

  return [
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
    path.join(homeDir, '.local', 'bin', name),
    path.join(homeDir, '.npm-global', 'bin', name),
    path.join(homeDir, '.cargo', 'bin', name),
    `/opt/antigravity/bin/${name}`,
  ];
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

function probeModelsForAgy(agyBin) {
  if (!agyBin) return DEFAULT_MODELS.agy;
  try {
    const spec = resolveSpawnCommand(agyBin, ['models', '--json'], process.env);
    const out = execFileSync(spec.cmd, spec.args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: spec.shell,
      env: spec.env,
      windowsHide: true,
      timeout: 3000,
    });
    const parsed = JSON.parse(out);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.models) ? parsed.models : [];
    if (list.length > 0) {
      const mapped = list
        .map((m) => {
          if (typeof m === 'string') return { id: m, label: m };
          return {
            id: m.id || m.name || m.slug || '',
            label: m.displayName || m.label || m.name || m.id || '',
          };
        })
        .filter((m) => m.id);
      if (mapped.length > 0) {
        return [{ id: '', label: 'Auto (Antigravity default)' }, ...mapped];
      }
    }
  } catch {
    // fallback to defaults
  }
  return DEFAULT_MODELS.agy;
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

function probeModelsForCodex(codexBin, codexHome) {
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

  // 3. Fallback to up-to-date GPT-6.x Codex defaults
  return [{ id: '', label: autoLabel }, ...DEFAULT_MODELS.codex.slice(1)];
}

function getDshHome(customHome) {
  return customHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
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
    return { text: line + '\n' };
  }

  if (provider === 'codex') {
    if (obj.type === 'thread.started' && obj.thread_id) {
      return { threadId: obj.thread_id };
    }
    // Codex JSONL events: item.completed / item.updated / agent_message / delta
    const item = obj.item || obj;
    if (obj.type === 'item.completed' && item.type === 'agent_message' && item.text) {
      return { finalText: item.text };
    }
    if (item.type === 'command_execution' && item.command) {
      return { toolEvent: `cmd: ${item.command}` };
    }
    if (item.type === 'mcp_tool_call' && (item.tool || item.name)) {
      return { toolEvent: `mcp: ${item.tool || item.name}` };
    }
    if (obj.delta && typeof obj.delta === 'string') {
      return { text: obj.delta };
    }
    if (obj.type === 'turn.failed' || obj.type === 'error') {
      const errMsg =
        typeof obj.error === 'string'
          ? obj.error
          : obj.error?.message || obj.message || 'Codex turn failed';
      return { error: errMsg };
    }
    return {};
  }

  if (provider === 'dsh') {
    const ev = obj.type || obj.event || '';
    const sessionId =
      obj.sessionId || obj.session_id || obj.session?.id || obj.data?.sessionId || null;

    if (ev === 'session' || ev === 'session.started' || ev === 'session_started') {
      return { threadId: sessionId };
    }
    if (
      ev === 'tool_call' ||
      ev === 'tool_use' ||
      ev === 'tool_start' ||
      ev === 'tool.started' ||
      ev === 'tool.call'
    ) {
      const tName = obj.name || obj.tool || obj.toolName || obj.tool_name || obj.data?.name || 'tool';
      return { toolEvent: `tool: ${tName}`, threadId: sessionId };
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
      return { text: String(delta), threadId: sessionId };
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
      return {
        finalText: typeof resp === 'string' ? resp : '',
        threadId: sessionId,
        error: obj.status === 'error' || obj.ok === false ? obj.error || obj.message || 'DSH error' : null,
      };
    }
    if (ev === 'error' || obj.error) {
      return {
        error:
          typeof obj.error === 'string'
            ? obj.error
            : obj.error?.message || obj.message || 'DSH error',
        threadId: sessionId,
      };
    }
    if (typeof obj.text === 'string') {
      return { text: obj.text, threadId: sessionId };
    }
    return { threadId: sessionId };
  }

  // Antigravity (agy --output-format stream-json)
  const ev = obj.event || obj.type || '';
  const stepType = obj.step_type || '';
  const sessionId = obj.session_id || obj.conversation_id || obj.conversationId || obj.thread_id || null;

  if (stepType === 'tool' || ev === 'tool_use' || ev === 'tool_call' || ev === 'tool_start') {
    const tName = obj.tool_name || obj.name || obj.tool || 'tool';
    return { toolEvent: `tool: ${tName}`, threadId: sessionId };
  }
  if (stepType === 'agent_response') {
    if (typeof obj.text_delta === 'string' && obj.text_delta) {
      return { text: obj.text_delta, threadId: sessionId };
    }
    if (obj.state === 'DONE' && typeof obj.text === 'string' && obj.text) {
      return { finalText: obj.text, threadId: sessionId };
    }
  }
  if (ev === 'text_delta' || ev === 'content_block_delta') {
    const delta = obj.delta?.text ?? obj.text_delta ?? obj.text ?? obj.content ?? '';
    return { text: String(delta), threadId: sessionId };
  }
  if (ev === 'result' || ev === 'turn_complete' || ev === 'completed') {
    const resp = obj.response || obj.result?.text || obj.message?.content || '';
    return {
      finalText: typeof resp === 'string' ? resp : '',
      threadId: sessionId,
      error: obj.status === 'error' ? obj.error || 'Agent error' : null,
    };
  }
  if (ev === 'error' || obj.error) {
    return { error: typeof obj.error === 'string' ? obj.error : obj.error?.message || obj.message || 'CLI error', threadId: sessionId };
  }
  if (typeof obj.text === 'string') {
    return { text: obj.text, threadId: sessionId };
  }
  return { threadId: sessionId };
}

class ChatManager {
  constructor({ eventBus, projectManager, sessionManager, serverUrl }) {
    this.eventBus = eventBus;
    this.projectManager = projectManager;
    this.sessionManager = sessionManager;
    this.serverUrl = serverUrl || 'http://127.0.0.1:3456';

    this.runningProcs = new Map(); // chatId -> ChildProcess
    this.state = this._load();
    this.providers = null;
    this.detectProviders({ autoLink: true });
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

  _save() {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(CHATS_FILE, JSON.stringify(this.state, null, 2), 'utf8');
    } catch (err) {
      console.error('[chat] Failed to save chats.json:', err.message);
    }
  }

  detectProviders({ autoLink = false } = {}) {
    const agyBin = findBinary('agy');
    const codexBin = findBinary('codex');
    const dshBin = findBinary('dsh');
    const wslDistros = detectWslDistros();

    const agyModels = probeModelsForAgy(agyBin);
    const codexModels = probeModelsForCodex(codexBin);
    const codexModelIds = new Set(codexModels.map((m) => m.id).filter(Boolean));
    const providers = {
      agy: {
        id: 'agy',
        name: 'Antigravity CLI (agy)',
        available: Boolean(agyBin),
        binary: agyBin,
        models: agyModels,
        authHint: 'Install via `irm https://antigravity.google/cli/install.ps1 | iex` (Windows) or `curl -fsSL https://antigravity.google/cli/install.sh | bash` (macOS/Linux), then run `agy` once to sign in.',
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
        models: DEFAULT_MODELS.dsh,
        authHint: 'Uses your local DeepSeek Harness config (~/.dsh/). Install with `npm i -g @deepseek-ai/dsh`.',
      },
      wsl: {
        supported: process.platform === 'win32' && wslDistros.length > 0,
        distros: wslDistros,
      },
      defaultProvider: agyBin ? 'agy' : codexBin ? 'codex' : dshBin ? 'dsh' : 'agy',
      mcpLinked: { agy: false, codex: false, dsh: false },
    };

    if (autoLink) {
      providers.mcpLinked = autoLinkMcpConfigs(this.serverUrl, providers);
    }

    this.providers = providers;

    // Auto-migrate legacy threads pinned to retired Codex models (e.g. gpt-5.3-codex)
    // unless that model is explicitly present in the user's probed Codex catalog.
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

  getOverview() {
    return {
      providers: this.providers || this.detectProviders(),
      activeThreadId: this.state.activeThreadId,
      threads: this.state.threads.map((t) => ({
        ...t,
        running: this.runningProcs.has(t.id),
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
    this._save();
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
    this.stopThread(id);
    const idx = this.state.threads.findIndex((t) => t.id === id);
    if (idx === -1) throw new Error(`Chat thread not found: ${id}`);
    this.state.threads.splice(idx, 1);
    if (this.state.threads.length === 0) {
      this.createThread({ title: 'Debug Session #1' });
    } else if (this.state.activeThreadId === id) {
      this.state.activeThreadId = this.state.threads[0].id;
      this._save();
    } else {
      this._save();
    }
    this.eventBus.emit('chat_threads_updated', this.getOverview());
    return this.getOverview();
  }

  stopThread(id) {
    const proc = this.runningProcs.get(id);
    if (proc) {
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.runningProcs.delete(id);
      this.eventBus.emit('chat_stopped', { threadId: id });
      return { ok: true, stopped: true };
    }
    return { ok: true, stopped: false };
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

  async sendMessage(threadId, { text, quotes = [], activeSessionId = null, provider, model } = {}) {
    const thread = this.getThread(threadId);
    if (!thread) throw new Error(`Chat thread not found: ${threadId}`);
    if (this.runningProcs.has(threadId)) {
      throw new Error('This chat is already waiting for a response. Click Stop first or open a new chat.');
    }

    if (provider && VALID_PROVIDERS.has(provider)) {
      this.updateThread(threadId, { provider });
    }
    if (model !== undefined) {
      thread.model = String(model).trim();
    }

    const cleanText = String(text || '').trim();
    if (!cleanText) throw new Error('Message cannot be empty');

    // Auto-title thread from first message
    if (thread.messages.length === 0 && /^Debug (Session|Chat) #\d+$/.test(thread.title)) {
      thread.title = cleanText.slice(0, 32) + (cleanText.length > 32 ? '…' : '');
    }

    const userMsg = {
      id: `msg-${crypto.randomBytes(4).toString('hex')}`,
      role: 'user',
      text: cleanText,
      quotes: Array.isArray(quotes) ? quotes.map((q) => ({ label: q.label || 'Quote', content: String(q.content || '') })) : [],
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

    const fullPrompt = this._buildPromptPayload(cleanText, quotes, activeSessionId);
    const project = this.projectManager.getActive();
    const cwd = project && fs.existsSync(project.rootPath) ? project.rootPath : ROOT_DIR;

    this._spawnCliTurn({ thread, assistantMsg, fullPrompt, cwd });

    return { ok: true, threadId, userMsg, assistantMsg };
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
      assistantMsg.text = `Local CLI \`${cliName}\` was not found on this machine.\n\n${installHint}`;
      this._save();
      this.eventBus.emit('chat_done', { threadId: thread.id, assistantMsg });
      return;
    }

    let spawnCmd;
    let spawnArgs;
    let pipePromptOnStdin = false;

    if (thread.provider === 'codex') {
      const cliArgs = buildCodexExecArgs({
        model: thread.model,
        externalThreadId: thread.externalThreadId,
      });
      pipePromptOnStdin = true;

      if (useWsl) {
        spawnCmd = 'wsl.exe';
        spawnArgs = [];
        if (thread.wslDistro) spawnArgs.push('-d', thread.wslDistro);
        if (thread.wslPath) spawnArgs.push('--cd', thread.wslPath);
        spawnArgs.push('--', 'codex', ...cliArgs);
      } else {
        spawnCmd = provInfo.binary;
        spawnArgs = cliArgs;
      }
    } else if (thread.provider === 'dsh') {
      // DeepSeek Harness (dsh) headless NDJSON mode
      const cliArgs = ['--profile', 'headless', '--json', '--approval-policy', 'never'];
      if (thread.externalThreadId) {
        cliArgs.push('--session-id', thread.externalThreadId);
      }
      if (thread.model) {
        cliArgs.push('--model', thread.model);
      }
      cliArgs.push(fullPrompt);

      if (useWsl) {
        spawnCmd = 'wsl.exe';
        spawnArgs = [];
        if (thread.wslDistro) spawnArgs.push('-d', thread.wslDistro);
        if (thread.wslPath) spawnArgs.push('--cd', thread.wslPath);
        spawnArgs.push('--', 'dsh', ...cliArgs);
      } else {
        spawnCmd = provInfo.binary;
        spawnArgs = cliArgs;
      }
    } else {
      // Antigravity CLI (agy) headless streaming JSON
      const cliArgs = ['-p', fullPrompt, '--output-format', 'stream-json'];
      if (thread.model) {
        cliArgs.push('--model', thread.model);
      }
      if (thread.externalThreadId) {
        cliArgs.push('--resume', thread.externalThreadId);
      }

      if (useWsl) {
        spawnCmd = 'wsl.exe';
        spawnArgs = [];
        if (thread.wslDistro) spawnArgs.push('-d', thread.wslDistro);
        if (thread.wslPath) spawnArgs.push('--cd', thread.wslPath);
        spawnArgs.push('--', 'agy', ...cliArgs);
      } else {
        spawnCmd = provInfo.binary;
        spawnArgs = cliArgs;
      }
    }

    const launchSpec = useWsl
      ? { cmd: spawnCmd, args: spawnArgs, shell: false, env: { ...process.env, BOARDPILOT_URL: this.serverUrl } }
      : resolveSpawnCommand(spawnCmd, spawnArgs, { ...process.env, BOARDPILOT_URL: this.serverUrl });

    let proc;
    try {
      proc = spawn(launchSpec.cmd, launchSpec.args, {
        cwd: useWsl ? undefined : cwd,
        env: launchSpec.env,
        shell: launchSpec.shell,
        windowsHide: true,
        stdio: [pipePromptOnStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
      if (pipePromptOnStdin && proc.stdin) {
        proc.stdin.on('error', () => {});
        proc.stdin.end(fullPrompt, 'utf8');
      }
    } catch (err) {
      assistantMsg.status = 'error';
      assistantMsg.text = `Failed to launch ${launchSpec.cmd}: ${err.message}`;
      this._save();
      this.eventBus.emit('chat_done', { threadId: thread.id, assistantMsg });
      return;
    }

    this.runningProcs.set(thread.id, proc);
    let stdoutBuf = '';
    let stderrAcc = '';
    let gotFinalText = false;

    const handleLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      const parsed = parseProviderJsonLine(thread.provider, line);

      if (parsed.threadId) {
        thread.externalThreadId = parsed.threadId;
      }
      if (parsed.toolEvent) {
        assistantMsg.tools.push(parsed.toolEvent);
        this.eventBus.emit('chat_tool', {
          threadId: thread.id,
          messageId: assistantMsg.id,
          toolEvent: parsed.toolEvent,
        });
      }
      if (parsed.text) {
        assistantMsg.text += parsed.text;
        this.eventBus.emit('chat_delta', {
          threadId: thread.id,
          messageId: assistantMsg.id,
          delta: parsed.text,
        });
      }
      if (parsed.finalText) {
        if (!assistantMsg.text) {
          assistantMsg.text = parsed.finalText;
          this.eventBus.emit('chat_delta', {
            threadId: thread.id,
            messageId: assistantMsg.id,
            delta: parsed.finalText,
          });
        }
        gotFinalText = true;
      }
      if (parsed.error) {
        stderrAcc += `\n${parsed.error}`;
      }
    };

    proc.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const l of lines) handleLine(l);
    });

    proc.stderr.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      stderrAcc += str;
    });

    proc.on('close', (code) => {
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      this.runningProcs.delete(thread.id);

      if (code === 0 || gotFinalText) {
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
        assistantMsg.text += (assistantMsg.text ? '\n\n' : '') + `[CLI exited with code ${code}]${errTail ? `\n${errTail}` : ''}`;
      }
      thread.updatedAt = Date.now();
      this._save();
      this.eventBus.emit('chat_done', { threadId: thread.id, assistantMsg });
    });

    proc.on('error', (err) => {
      this.runningProcs.delete(thread.id);
      assistantMsg.status = 'error';
      assistantMsg.text = `Process error: ${err.message}`;
      thread.updatedAt = Date.now();
      this._save();
      this.eventBus.emit('chat_done', { threadId: thread.id, assistantMsg });
    });
  }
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
  pickBestBinaryCandidate,
  getExtraBinaryPaths,
  parseNpmCmdShim,
  resolveSpawnCommand,
  probeModelsForCodex,
  buildCodexExecArgs,
  upsertDshCordisPatch,
  linkDeepSeekHarness,
  parseProviderJsonLine,
};
