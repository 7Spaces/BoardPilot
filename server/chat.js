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
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon' },
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
    { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
  ],
  codex: [
    { id: '', label: 'Auto (Codex default)' },
    { id: 'gpt-5.4', label: 'GPT-5.4' },
    { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' },
    { id: 'gpt-5-codex', label: 'GPT-5 Codex' },
    { id: 'o3', label: 'o3' },
  ],
  dsh: [
    { id: '', label: 'Auto (DSH default)' },
    { id: 'deepseek-chat', label: 'DeepSeek Chat' },
    { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' },
  ],
};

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
    // try common install paths (especially macOS GUI apps where PATH is minimal)
  }

  const extraPaths = isWin
    ? [
        path.join(os.homedir(), 'AppData', 'Roaming', 'npm', `${name}.cmd`),
        path.join(os.homedir(), '.local', 'bin', `${name}.exe`),
        path.join(os.homedir(), 'AppData', 'Local', 'Programs', name, `${name}.exe`),
      ]
    : [
        `/opt/homebrew/bin/${name}`,
        `/usr/local/bin/${name}`,
        path.join(os.homedir(), '.local', 'bin', name),
        path.join(os.homedir(), '.npm-global', 'bin', name),
        path.join(os.homedir(), '.cargo', 'bin', name),
        `/opt/antigravity/bin/${name}`,
      ];

  for (const p of extraPaths) {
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

  const bpRe = /^\s*(?:-\s+)?id:\s*['"]?mcp-boardpilot['"]?\s*$/m;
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
  profiles = ['web', 'headless'],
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
    const existingProfiles = ['web', 'headless'].filter((profile) =>
      fs.existsSync(path.join(dshHome, 'profiles', profile, 'package.json'))
    );
    if ((providers.dsh?.available || fs.existsSync(dshHome)) && existingProfiles.length > 0) {
      linkDeepSeekHarness({
        serverUrl,
        transport: 'stdio',
        dshHome,
        profiles: existingProfiles,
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
    if (obj.type === 'error' && (obj.message || obj.error)) {
      return { error: obj.message || obj.error };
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
  const sessionId = obj.session_id || obj.conversation_id || obj.conversationId || obj.thread_id || null;

  if (ev === 'text_delta' || ev === 'content_block_delta') {
    const delta = obj.delta?.text ?? obj.text ?? obj.content ?? '';
    return { text: String(delta), threadId: sessionId };
  }
  if (ev === 'tool_use' || ev === 'tool_call' || ev === 'tool_start') {
    const tName = obj.name || obj.tool || obj.tool_name || 'tool';
    return { toolEvent: `tool: ${tName}`, threadId: sessionId };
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
    const providers = {
      agy: {
        id: 'agy',
        name: 'Antigravity CLI (agy)',
        available: Boolean(agyBin),
        binary: agyBin,
        models: agyModels,
        authHint: 'Uses your local Antigravity account login (run `agy` once to sign in).',
      },
      codex: {
        id: 'codex',
        name: 'Codex CLI (codex)',
        available: Boolean(codexBin),
        binary: codexBin,
        models: DEFAULT_MODELS.codex,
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
      const installHint =
        thread.provider === 'codex'
          ? 'Install Codex CLI (`npm i -g @openai/codex`) and sign in with `codex login`, or switch the provider dropdown / enable WSL mode.'
          : thread.provider === 'dsh'
            ? 'Install DeepSeek Harness (`npm i -g @deepseek-ai/dsh`) and configure your model key via `dsh web` (or `~/.dsh/.credentials.yaml`), or switch the provider dropdown / enable WSL mode.'
            : 'Install Antigravity CLI (`agy`) and sign in once with `agy`, or switch the provider dropdown / enable WSL mode.';
      assistantMsg.text = `Local CLI \`${cliName}\` was not found on this machine.\n\n${installHint}`;
      this._save();
      this.eventBus.emit('chat_done', { threadId: thread.id, assistantMsg });
      return;
    }

    let spawnCmd;
    let spawnArgs;

    if (thread.provider === 'codex') {
      const cliArgs = ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write'];
      if (thread.model) {
        cliArgs.push('-m', thread.model);
      }
      if (thread.externalThreadId) {
        cliArgs.push('resume', thread.externalThreadId, fullPrompt);
      } else {
        cliArgs.push(fullPrompt);
      }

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
      const cliArgs = ['--profile', 'headless', '--json'];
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
        stdio: ['ignore', 'pipe', 'pipe'],
      });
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

module.exports = {
  ChatManager,
  DEFAULT_MODELS,
  pickBestBinaryCandidate,
  parseNpmCmdShim,
  resolveSpawnCommand,
  upsertDshCordisPatch,
  linkDeepSeekHarness,
  parseProviderJsonLine,
};
