#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const express = require('express');
const { WebSocketServer } = require('ws');

const { SettingsManager } = require('./settings');
const { ProjectManager } = require('./projects');
const { SessionManager } = require('./sessions');
const { CommandGuard } = require('./guard');
const { UserActionQueue } = require('./prompts');
const { BuildFlashRunner } = require('./builder');
const { ChatManager, linkDeepSeekHarness } = require('./chat');
const { TimelineAggregator } = require('./timeline');
const { DebugWorkflowEngine } = require('./workflow');
const { ProfileManager } = require('./profiles');
const { HilTestRunner } = require('./test-runner');
const { FileTransferManager } = require('./transfer');
const { analyzeLogs } = require('./analyzer');
const { symbolizeCrash, findElfFiles } = require('./symbolizer');
const { McpDispatcher, MCP_TOOLS, buildMcpConfigs } = require('./mcp-handler');

const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const PKG_VERSION = require('../package.json').version || '0.8.2';

function createBoardPilotServer(options = {}) {
  const PORT = Number(options.port ?? process.env.PORT ?? 3456);
  const HOST = options.host ?? process.env.HOST ?? '127.0.0.1';
  const serverUrl = `http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`;
  const startedAt = Date.now();
  const chatModulePath = path.join(__dirname, 'chat.js');
  let bootChatMtime = 0;
  try {
    bootChatMtime = fs.statSync(chatModulePath).mtimeMs;
  } catch {
    bootChatMtime = 0;
  }
  const isBackendStale = () => {
    if (!bootChatMtime) return false;
    try {
      return fs.statSync(chatModulePath).mtimeMs !== bootChatMtime;
    } catch {
      return false;
    }
  };

  const eventBus = new EventEmitter();
  eventBus.setMaxListeners(80);

  const settingsManager = new SettingsManager();
  const projectManager = new ProjectManager();
  const sessionManager = new SessionManager(eventBus, projectManager, settingsManager);
  const guard = new CommandGuard(eventBus, settingsManager, sessionManager);
  const prompts = new UserActionQueue(eventBus, sessionManager);
  const builder = new BuildFlashRunner(eventBus, projectManager, sessionManager);
  const timeline = new TimelineAggregator(eventBus, sessionManager);
  const workflow = new DebugWorkflowEngine({ eventBus, projectManager, sessionManager, builder });
  const profiles = new ProfileManager({ projectManager, settingsManager });
  const testRunner = new HilTestRunner({ eventBus, sessionManager, profileManager: profiles });
  const transferManager = new FileTransferManager({ eventBus, sessionManager, projectManager });
  const mcpDispatcher = new McpDispatcher({
    eventBus,
    settingsManager,
    projectManager,
    sessionManager,
    guard,
    builder,
    prompts,
    timeline,
    workflow,
    profiles,
    testRunner,
    transferManager,
    serverUrl,
  });
  const chatManager = new ChatManager({
    eventBus,
    projectManager,
    sessionManager,
    serverUrl,
    settingsManager,
    mcpDispatcher,
  });

  const app = express();
  app.use(express.json({ limit: '50mb' }));
  app.use(express.static(PUBLIC_DIR));

  // Serve local xterm.js assets offline (no CDN required)
  app.use('/vendor/xterm', express.static(path.join(ROOT_DIR, 'node_modules', '@xterm', 'xterm')));
  app.use('/vendor/xterm-fit', express.static(path.join(ROOT_DIR, 'node_modules', '@xterm', 'addon-fit')));

  // Optional API Token authentication for LAN / Remote Lab mode
  function extractToken(req) {
    const auth = req.headers.authorization || '';
    if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
    if (req.headers['x-boardpilot-token']) return String(req.headers['x-boardpilot-token']).trim();
    if (req.query && req.query.token) return String(req.query.token).trim();
    return '';
  }

  function tokensEqual(a, b) {
    if (!a || !b) return false;
    const ba = Buffer.from(String(a), 'utf8');
    const bb = Buffer.from(String(b), 'utf8');
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
  }

  app.use((req, res, next) => {
    const requiredToken = settingsManager.getEffectiveToken();
    if (!requiredToken) return next();
    if (req.path === '/api/health') return next();
    if (!req.path.startsWith('/api/') && req.path !== '/mcp') return next();
    const provided = extractToken(req);
    if (tokensEqual(provided, requiredToken)) return next();
    res.status(401).json({ error: 'Unauthorized: valid BoardPilot API token required' });
  });

  // Helper for async route errors
  const wrap = (fn) => async (req, res) => {
    try {
      const data = await fn(req, res);
      if (!res.headersSent) res.json(data);
    } catch (err) {
      if (!res.headersSent) {
        res.status(400).json({ error: err.message || 'Request failed' });
      }
    }
  };

  // Health & overview
  app.get('/api/health', (req, res) => {
    const safeSettings = settingsManager.getSafe();
    const authRequired = Boolean(settingsManager.getEffectiveToken());
    if (authRequired) {
      safeSettings.security = { ...(safeSettings.security || {}), hasApiToken: true };
    }
    res.json({
      ok: true,
      name: 'BoardPilot',
      version: PKG_VERSION,
      pid: process.pid,
      startedAt,
      staleBackend: isBackendStale(),
      capabilities: { customApi: true, agyDiagnostics: 2 },
      authRequired,
      activeProject: projectManager.getActive(),
      settings: safeSettings,
      providers: chatManager.providers,
      sessionCount: sessionManager.list().length,
      pendingPrompts: prompts.getPending().length,
      pendingApprovals: guard.getPending().length,
      workflowState: workflow.current?.state || 'IDLE',
      mcpUrl: `${serverUrl}/mcp`,
    });
  });

  // Global Settings (log dir, max lines, ms timestamps, guard toggle)
  app.get('/api/settings', wrap(() => settingsManager.getSafe()));
  app.put('/api/settings', wrap((req) => {
    settingsManager.update(req.body || {});
    const safe = settingsManager.getSafe();
    eventBus.emit('settings_updated', safe);
    if (req.body && req.body.customApi) {
      chatManager.refreshCustomProvider();
      eventBus.emit('chat_threads_updated', chatManager.getOverview());
    }
    return safe;
  }));

  // Embedded AI Chat (Antigravity agy / Codex CLI / DSH / Custom API relay — auto-detected, multi-thread, context quoting)
  app.get('/api/chat', wrap(() => chatManager.getOverview()));
  app.put('/api/chat/custom-api', wrap((req) => {
    settingsManager.update({ customApi: req.body || {} });
    chatManager.refreshCustomProvider();
    const overview = chatManager.getOverview();
    const safeSettings = settingsManager.getSafe();
    eventBus.emit('settings_updated', safeSettings);
    eventBus.emit('chat_threads_updated', overview);
    return {
      ok: true,
      custom: overview.providers.custom,
      overview,
      settings: safeSettings,
    };
  }));
  app.post('/api/chat/custom-api/models', wrap((req) => chatManager.fetchCustomApiModels(req.body || {})));
  app.post('/api/chat/detect', wrap(async (req) => ({
    providers: await chatManager.detectProvidersAsync({
      autoLink: req.body?.autoLink !== false,
      useWsl: Boolean(req.body?.useWsl),
      wslDistro: req.body?.wslDistro || '',
    }),
    overview: chatManager.getOverview(),
  })));
  app.get('/api/chat/agy-auth', wrap(() => chatManager.getAgyAuthStatus()));
  app.post('/api/chat/agy-auth/start', wrap((req) => chatManager.startAgyAuth({
    useWsl: Boolean(req.body?.useWsl),
    wslDistro: req.body?.wslDistro || '',
  })));
  app.post('/api/chat/agy-auth/submit', wrap((req) => chatManager.submitAgyAuthCode(req.body?.code || '')));
  app.post('/api/chat/agy-auth/cancel', wrap(() => chatManager.cancelAgyAuth()));
  app.post('/api/chat/threads', wrap((req) => chatManager.createThread(req.body || {})));
  app.put('/api/chat/threads/:id', wrap((req) => chatManager.updateThread(req.params.id, req.body || {})));
  app.post('/api/chat/threads/:id/select', wrap((req) => chatManager.selectThread(req.params.id)));
  app.delete('/api/chat/threads/:id', wrap((req) => chatManager.deleteThread(req.params.id)));
  app.post('/api/chat/threads/:id/messages', wrap((req) => chatManager.sendMessage(req.params.id, req.body || {})));
  app.post('/api/chat/threads/:id/stop', wrap((req) => chatManager.stopThread(req.params.id, req.body || {})));
  app.delete('/api/chat/threads/:id/queue', wrap((req) => chatManager.clearQueue(req.params.id)));
  app.delete('/api/chat/threads/:id/queue/:qid', wrap((req) => chatManager.removeQueuedMessage(req.params.id, req.params.qid)));
  app.post('/api/chat/threads/:id/queue/:qid/send-now', wrap((req) => chatManager.sendQueuedNow(req.params.id, req.params.qid)));

  // Projects
  app.get('/api/projects', wrap(() => projectManager.list()));
  app.post('/api/projects', wrap((req) => {
    const created = projectManager.create(req.body || {});
    eventBus.emit('project_changed', created);
    return created;
  }));
  app.post('/api/projects/select', wrap((req) => {
    const selected = projectManager.select(req.body.projectId);
    eventBus.emit('project_changed', selected);
    return selected;
  }));
  app.put('/api/projects/:id', wrap((req) => {
    const updated = projectManager.update(req.params.id, req.body || {});
    eventBus.emit('project_changed', updated);
    return updated;
  }));
  app.delete('/api/projects/:id', wrap((req) => {
    const res = projectManager.remove(req.params.id);
    eventBus.emit('project_changed', projectManager.getActive());
    return res;
  }));

  // Filesystem folder browser (for choosing any local embedded project or log directory)
  app.get('/api/fs/browse', wrap((req) => projectManager.browseDirectory(req.query.path)));

  // Project files
  app.get('/api/files', wrap((req) => ({ files: projectManager.listFiles(req.query.projectId) })));
  app.get('/api/files/read', wrap((req) => projectManager.readFile(req.query.path, req.query.projectId)));
  app.post('/api/files/write', wrap((req) => {
    const result = projectManager.writeFile(req.body.path, req.body.content, req.body.projectId);
    eventBus.emit('file_changed', { path: req.body.path, source: req.body.source || 'user' });
    return result;
  }));

  // Serial ports
  app.get('/api/ports', wrap(() => sessionManager.listPorts()));

  // Sessions (multi-serial & multi-Telnet)
  app.get('/api/sessions', wrap(() => ({ sessions: sessionManager.list() })));
  app.post('/api/sessions/serial', wrap((req) => sessionManager.openSerial(req.body || {})));
  app.post('/api/sessions/telnet', wrap((req) => sessionManager.openTelnet(req.body || {})));
  app.post('/api/sessions/:id/disconnect', wrap((req) => sessionManager.disconnect(req.params.id, req.body || {})));
  app.post('/api/sessions/:id/reconnect', wrap((req) => sessionManager.reconnect(req.params.id)));
  app.post('/api/sessions/:id/baudrate', wrap((req) => sessionManager.setBaudRate(req.params.id, req.body?.baudRate)));
  app.post('/api/sessions/:id/send', wrap((req) => {
    return sessionManager.send(req.params.id, req.body.data || '', {
      source: req.body.source || 'user',
      lineEnding: req.body.lineEnding !== undefined ? req.body.lineEnding : '\r\n',
      hex: Boolean(req.body.hex),
      raw: Boolean(req.body.raw),
      control: req.body.control,
    });
  }));
  app.get('/api/sessions/:id/read', wrap((req) => {
    return sessionManager.read(req.params.id, {
      sinceSeq: req.query.sinceSeq,
      maxEntries: req.query.maxEntries,
    });
  }));
  app.get('/api/sessions/:id/saved-log', wrap((req) => {
    return sessionManager.searchSavedLog(req.params.id, {
      query: req.query.query || '',
      tailLines: req.query.tailLines,
      maxMatches: req.query.maxMatches,
    });
  }));
  app.post('/api/sessions/:id/clear', wrap((req) => sessionManager.clear(req.params.id)));
  app.post('/api/sessions/:id/periodic/start', wrap((req) => sessionManager.startPeriodicSend(req.params.id, req.body || {})));
  app.post('/api/sessions/:id/periodic/stop', wrap((req) => sessionManager.stopPeriodicSend(req.params.id)));
  app.post('/api/sessions/:id/transfer/send', wrap((req) => transferManager.sendFile(req.params.id, req.body || {})));
  app.post('/api/sessions/:id/transfer/receive', wrap((req) => transferManager.receiveFile(req.params.id, req.body || {})));
  app.post('/api/sessions/:id/transfer/cancel', wrap((req) => transferManager.cancel(req.params.id)));
  app.get('/api/transfers', wrap(() => transferManager.list()));
  app.get('/api/transfers/download/:filename', (req, res) => {
    try {
      const { full, filename } = transferManager.getDownloadPath(req.params.filename);
      res.download(full, filename);
    } catch (err) {
      res.status(404).json({ error: err.message });
    }
  });
  app.delete('/api/sessions/:id', wrap((req) => sessionManager.close(req.params.id)));

  // Control mode & session locks (Manual / Collaborative / Autopilot)
  app.get('/api/control-mode', wrap(() => sessionManager.getControlMode()));
  app.post('/api/control-mode', wrap((req) => sessionManager.setControlMode(req.body?.mode)));
  app.post('/api/sessions/:id/take-control', wrap((req) => sessionManager.takeControl(req.params.id, {
    owner: req.body?.owner || 'user',
    reason: req.body?.reason,
    ttlMs: req.body?.ttlMs,
    force: req.body?.force,
  })));
  app.post('/api/sessions/:id/release-control', wrap((req) => sessionManager.releaseControl(req.params.id, {
    owner: req.body?.owner,
    force: req.body?.force,
  })));
  app.post('/api/sessions/:id/exec', wrap((req) => {
    const body = req.body || {};
    if (Array.isArray(body.commands)) {
      return sessionManager.execBatch(req.params.id, body.commands, body);
    }
    return sessionManager.exec(req.params.id, body);
  }));

  // Local event triggers
  app.get('/api/triggers', wrap(() => ({ triggers: sessionManager.listTriggers() })));
  app.post('/api/triggers', wrap((req) => sessionManager.addTrigger(req.body || {})));
  app.delete('/api/triggers/:id', wrap((req) => sessionManager.removeTrigger(req.params.id)));

  // Log analyzer & Crash Symbolizer (addr2line)
  app.get('/api/sessions/:id/analyze', wrap((req) => {
    const read = sessionManager.read(req.params.id, { maxEntries: Number(req.query.maxLines || 500) });
    return analyzeLogs(read.entries, { maxLines: Number(req.query.maxLines || 500) });
  }));
  app.get('/api/elfs', wrap((req) => {
    const proj = req.query.projectId ? projectManager.getById(req.query.projectId) : projectManager.getActive();
    return { elfs: proj ? findElfFiles(proj.rootPath) : [] };
  }));
  app.post('/api/symbolize', wrap((req) => {
    const body = req.body || {};
    const proj = body.projectId ? projectManager.getById(body.projectId) : projectManager.getActive();
    let logText = body.logText || '';
    if (!logText && body.sessionId) {
      const read = sessionManager.read(body.sessionId, { maxEntries: 500 });
      logText = read.text || '';
    }
    return symbolizeCrash({
      logText,
      addresses: body.addresses,
      elfPath: body.elfPath || '',
      addr2linePath: body.addr2linePath || '',
      projectRoot: proj ? proj.rootPath : '',
    });
  }));

  // Dangerous Command Guardrail Approvals & Security Audit
  app.get('/api/guard/approvals', wrap(() => ({ approvals: guard.list() })));
  app.post('/api/guard/approvals/:id/resolve', wrap((req) => guard.resolveApproval(req.params.id, req.body || {})));
  app.get('/api/security/audit', wrap((req) => ({ audit: guard.getAudit(req.query.limit) })));

  // Multi-Core Unified Timeline
  app.get('/api/timeline', wrap((req) => {
    const sessionIds = req.query.sessions
      ? String(req.query.sessions).split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    return timeline.query({
      sessionIds,
      level: req.query.level || 'all',
      q: req.query.q || '',
      sinceId: Number(req.query.sinceId || 0),
      limit: Number(req.query.limit || 300),
    });
  }));
  app.post('/api/timeline/offset', wrap((req) => timeline.setOffset(req.body.sessionId, req.body.offsetMs)));
  app.post('/api/timeline/clear', wrap(() => timeline.clear()));
  app.get('/api/timeline/correlate', wrap((req) =>
    timeline.correlate({
      windowMs: Number(req.query.windowMs || 500),
      maxClusters: Number(req.query.maxClusters || 10),
    })
  ));

  // AI Closed-Loop Debugging State Machine
  app.get('/api/workflow', wrap(() => workflow.getStatus()));
  app.post('/api/workflow/start', wrap((req) => workflow.start(req.body || {})));
  app.post('/api/workflow/step', wrap((req) => workflow.transition(req.body || {})));
  app.post('/api/workflow/stop', wrap((req) => workflow.stop(req.body?.reason || 'Aborted by user')));
  app.post('/api/workflow/auto', wrap((req) => workflow.runAutoCycle(req.body || {})));

  // Board Profiles & Automated HIL Test Runner
  app.get('/api/profiles', wrap(() => ({ profiles: profiles.list() })));
  app.post('/api/profiles', wrap((req) => profiles.create(req.body || {})));
  app.post('/api/profiles/apply', wrap((req) => {
    const res = profiles.applyToProject(req.body.profileId, {
      projectId: req.body.projectId || null,
      applyCommands: req.body.applyCommands !== false,
      applyProtectedRegions: req.body.applyProtectedRegions !== false,
    });
    eventBus.emit('project_changed', res.project);
    eventBus.emit('settings_updated', settingsManager.getSafe());
    return res;
  }));
  app.get('/api/tests/runs', wrap((req) => ({ runs: testRunner.getRuns(req.query.limit) })));
  app.post('/api/tests/run', wrap((req) => testRunner.runSuite(req.body || {})));

  // Build, Flash, Generic Exec, and Closed-Loop Verify
  app.get('/api/jobs', wrap(() => ({ jobs: builder.getHistory() })));
  app.post('/api/exec', wrap((req) => builder.runShell(req.body || {})));
  app.post('/api/build', wrap((req) => builder.build(req.body?.projectId, req.body?.customCmd)));
  app.post('/api/flash', wrap((req) => builder.flash(req.body?.projectId, req.body || {})));
  app.post('/api/verify', wrap((req) => builder.buildFlashVerify(req.body || {})));

  // AI -> User collaborative prompts
  app.get('/api/prompts', wrap(() => ({ prompts: prompts.list() })));
  app.post('/api/prompts', wrap((req) => prompts.requestAction({
    sessionId: req.body?.sessionId || null,
    title: req.body?.title,
    instruction: req.body?.instruction,
    timeoutMs: req.body?.timeoutMs || 120000,
    wait: Boolean(req.body?.wait),
  })));
  app.post('/api/prompts/:id/resolve', wrap((req) => prompts.resolveAction(req.params.id, req.body || {})));

  // MCP Info, Config Snippets, One-Click DSH Linker & Streamable HTTP JSON-RPC endpoint
  const mcpHttpSessions = new Map(); // sessionId -> { createdAt, protocolVersion }
  const MCP_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
  function pruneMcpSessions() {
    const now = Date.now();
    for (const [sid, info] of mcpHttpSessions) {
      if (!info || now - info.createdAt > MCP_SESSION_TTL_MS || mcpHttpSessions.size > 500) {
        mcpHttpSessions.delete(sid);
      }
    }
  }

  app.get('/api/mcp/info', (req, res) => {
    const reqUrl = `http://${req.headers.host || `${HOST}:${PORT}`}`;
    res.json({
      ...buildMcpConfigs(reqUrl),
      host: HOST,
      bindAll: HOST === '0.0.0.0' || HOST === '::',
      activeHttpSessions: mcpHttpSessions.size,
      tools: MCP_TOOLS,
      activity: mcpDispatcher.getActivity(),
    });
  });

  app.post('/api/mcp/link-dsh', wrap(async (req) => {
    const transport = req.body?.transport === 'streamable-http' || req.body?.transport === 'http'
      ? 'streamable-http'
      : 'stdio';
    const targetUrl = String(req.body?.serverUrl || serverUrl).trim() || serverUrl;
    const result = linkDeepSeekHarness({
      serverUrl: targetUrl,
      transport,
      dshHome: req.body?.dshHome || undefined,
      overwrite: true,
    });
    const providers = await chatManager.detectProvidersAsync({ autoLink: false });
    providers.mcpLinked = { ...(providers.mcpLinked || {}), dsh: true };
    eventBus.emit('chat_threads_updated', chatManager.getOverview());
    return result;
  }));

  function setMcpCorsHeaders(req, res) {
    const origin = req.headers.origin;
    const hasToken = Boolean(settingsManager.getEffectiveToken());
    if (origin) {
      const isLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin);
      if (hasToken || isLoopback) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
    }
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Authorization, X-BoardPilot-Token, Mcp-Session-Id, Mcp-Protocol-Version');
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, Mcp-Protocol-Version');
  }

  app.options('/mcp', (req, res) => {
    setMcpCorsHeaders(req, res);
    res.status(204).end();
  });

  app.get('/mcp', (req, res) => {
    setMcpCorsHeaders(req, res);
    res.setHeader('Allow', 'POST, DELETE');
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method Not Allowed: use POST for Streamable HTTP JSON-RPC requests' },
      id: null,
    });
  });

  app.delete('/mcp', (req, res) => {
    setMcpCorsHeaders(req, res);
    const sid = req.headers['mcp-session-id'];
    if (sid) mcpHttpSessions.delete(String(sid));
    res.status(204).end();
  });

  app.post('/mcp', async (req, res) => {
    setMcpCorsHeaders(req, res);
    pruneMcpSessions();
    const incomingSid = req.headers['mcp-session-id'] ? String(req.headers['mcp-session-id']) : null;

    if (Array.isArray(req.body)) {
      const responses = [];
      let negotiatedVersion = null;
      let sessionId = incomingSid;
      for (const msg of req.body) {
        const r = await mcpDispatcher.handleJsonRpc(msg);
        if (r !== null) {
          if (msg?.method === 'initialize' && r?.result?.protocolVersion) {
            negotiatedVersion = r.result.protocolVersion;
            if (!sessionId) {
              sessionId = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
              mcpHttpSessions.set(sessionId, { createdAt: Date.now(), protocolVersion: negotiatedVersion });
            }
          }
          responses.push(r);
        }
      }
      if (sessionId) res.setHeader('Mcp-Session-Id', sessionId);
      if (negotiatedVersion) res.setHeader('Mcp-Protocol-Version', negotiatedVersion);
      if (responses.length === 0) {
        res.status(202).end();
        return;
      }
      res.json(responses);
      return;
    }

    const response = await mcpDispatcher.handleJsonRpc(req.body);
    let sessionId = incomingSid;
    if (req.body?.method === 'initialize' && response?.result?.protocolVersion) {
      if (!sessionId) {
        sessionId = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
      }
      mcpHttpSessions.set(sessionId, {
        createdAt: Date.now(),
        protocolVersion: response.result.protocolVersion,
      });
      res.setHeader('Mcp-Protocol-Version', response.result.protocolVersion);
    } else if (sessionId && mcpHttpSessions.has(sessionId)) {
      const sess = mcpHttpSessions.get(sessionId);
      if (sess?.protocolVersion) res.setHeader('Mcp-Protocol-Version', sess.protocolVersion);
    }
    if (sessionId) {
      res.setHeader('Mcp-Session-Id', sessionId);
    }
    if (response === null) {
      res.status(202).end();
      return;
    }
    res.json(response);
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  function broadcast(type, payload) {
    let message = null;
    for (const client of wss.clients) {
      if (client.readyState !== 1) continue;
      if (type === 'timeline_event' && !client._timelineSubscribed) continue;
      if (message === null) {
        message = JSON.stringify({ type, payload });
      }
      client.send(message);
    }
  }

  const events = [
    'session_data',
    'session_updated',
    'session_cleared',
    'session_closed',
    'project_changed',
    'settings_updated',
    'file_changed',
    'job_started',
    'job_output',
    'job_finished',
    'user_prompt',
    'user_prompt_updated',
    'guard_approval',
    'guard_approval_updated',
    'audit_entry',
    'timeline_event',
    'workflow_updated',
    'test_run_started',
    'test_step_done',
    'test_run_finished',
    'mcp_activity',
    'chat_threads_updated',
    'chat_message_added',
    'chat_delta',
    'chat_tool',
    'chat_done',
    'chat_stopped',
    'chat_queue_updated',
    'chat_agy_auth',
    'control_mode_changed',
    'trigger_updated',
    'trigger_fired',
    'transfer_progress',
  ];
  for (const ev of events) {
    eventBus.on(ev, (payload) => broadcast(ev, payload));
  }

  const runtimeMode = (options.mode || process.env.BOARDPILOT_MODE || 'standalone').toLowerCase() === 'plugin'
    ? 'plugin'
    : 'standalone';

  wss.on('connection', (ws, req) => {
    const requiredToken = settingsManager.getEffectiveToken();
    if (requiredToken) {
      let provided = '';
      try {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        provided = u.searchParams.get('token') || '';
      } catch {
        provided = '';
      }
      if (!tokensEqual(provided, requiredToken)) {
        ws.close(1008, 'Unauthorized: valid API token required');
        return;
      }
    }

    ws._timelineSubscribed = false;

    ws.send(
      JSON.stringify({
        type: 'snapshot',
        payload: {
          mode: runtimeMode,
          projects: projectManager.list(),
          settings: settingsManager.getSafe(),
          chat: chatManager.getOverview(),
          sessions: sessionManager.list(),
          controlMode: sessionManager.getControlMode().mode,
          triggers: sessionManager.listTriggers(),
          prompts: prompts.list(),
          guardApprovals: guard.list(),
          audit: guard.getAudit(60),
          workflow: workflow.getStatus(),
          profiles: profiles.list(),
          testRuns: testRunner.getRuns(20),
          jobs: builder.getHistory(),
          mcpActivity: mcpDispatcher.getActivity(),
        },
      })
    );

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'send' && msg.sessionId) {
          sessionManager.send(msg.sessionId, msg.data || '', {
            source: msg.source || 'user',
            lineEnding: msg.lineEnding !== undefined ? msg.lineEnding : '\r\n',
            hex: Boolean(msg.hex),
            raw: Boolean(msg.raw),
            control: msg.control,
          });
        } else if (msg.type === 'disconnect' && msg.sessionId) {
          sessionManager.disconnect(msg.sessionId);
        } else if (msg.type === 'reconnect' && msg.sessionId) {
          sessionManager.reconnect(msg.sessionId);
        } else if (msg.type === 'timeline_subscribe') {
          ws._timelineSubscribed = Boolean(msg.active);
        }
      } catch (err) {
        ws.send(JSON.stringify({ type: 'error', payload: { message: err.message } }));
      }
    });
  });

  const shouldOpenDemo =
    process.env.NO_DEMO_SESSION !== '1' &&
    !options.noDemoSession &&
    (process.env.DEMO_SESSION === '1' || options.demoSession === true);
  if (shouldOpenDemo) {
    sessionManager.openSerial({
      id: 'demo-uart0',
      name: 'UART0 Console',
      port: 'VIRTUAL://UART0',
      baudRate: 115200,
    });
  }

  let stopped = false;

  return {
    app,
    server,
    sessionManager,
    chatManager,
    timeline,
    workflow,
    profiles,
    testRunner,
    start: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(PORT, HOST, () => {
          const addr = server.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
          const url = `http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${actualPort}`;
          const log = options.quiet ? console.error : console.log;
          log(`\n  BoardPilot v${PKG_VERSION} is running!`);
          log(`  Web Terminal UI : ${url}`);
          log(`  MCP HTTP URL    : ${url}/mcp`);
          log(`  MCP Stdio Entry : node ${path.join(ROOT_DIR, 'mcp', 'server.js')}`);
          log(`  Local AI CLIs   : detecting in background...\n`);
          chatManager.detectProvidersAsync({ autoLink: true })
            .then(() => {
              if (!stopped) eventBus.emit('chat_threads_updated', chatManager.getOverview());
            })
            .catch(() => {});
          resolve({ url, port: actualPort, server });
        });
      }),
    stop: () => {
      stopped = true;
      transferManager.cancelAll();
      guard.dispose();
      prompts.dispose();
      chatManager.stopAll();
      sessionManager.closeAll();
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      try {
        wss.close();
      } catch {
        // ignore
      }
      try {
        server.close();
      } catch {
        // ignore
      }
    },
  };
}

if (require.main === module) {
  const bp = createBoardPilotServer();
  bp.start().catch((err) => {
    console.error('[BoardPilot] Failed to start:', err.message);
    process.exit(1);
  });
  process.on('SIGINT', () => {
    bp.stop();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    bp.stop();
    process.exit(0);
  });
}

module.exports = { createBoardPilotServer };
