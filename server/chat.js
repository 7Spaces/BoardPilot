'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const { ROOT_DIR, DATA_DIR, writeJsonAtomic } = require('./utils');
const { getDshHome, upsertDshCordisPatch, linkDeepSeekHarness, autoLinkMcpConfigs } = require('./mcp-config');
const { maskSecret } = require('./settings');
const {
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
} = require('./chat/discovery');
const {
  stripAnsiSimple,
  parseWslUncPath,
  isAgyAuthPromptText,
  isAgyAuthErrorText,
  extractAuthUrl,
  parseAgyModelsOutput,
  parseProviderJsonLine,
} = require('./chat/parsers');
const {
  CUSTOM_API_TOOL_NAMES,
  buildCustomEndpointUrl,
  buildCustomModelsUrl,
  buildCustomApiTools,
  buildCustomModelsList,
  fetchCustomApiModels,
  runCustomApiTurn,
} = require('./chat/custom-api');
const {
  buildAgyExecArgs,
  buildDshExecArgs,
  buildCodexExecArgs,
  spawnCliTurn,
} = require('./chat/cli-runner');

const CHATS_FILE = path.join(DATA_DIR, 'chats.json');
const VALID_PROVIDERS = new Set(['agy', 'codex', 'dsh', 'custom']);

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
      writeJsonAtomic(CHATS_FILE, this.state, 2);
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

  fetchCustomApiModels(opts) {
    return fetchCustomApiModels.call(this, opts);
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

  _runCustomApiTurn(opts) {
    return runCustomApiTurn.call(this, opts);
  }

  _spawnCliTurn(opts) {
    return spawnCliTurn.call(this, opts);
  }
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

