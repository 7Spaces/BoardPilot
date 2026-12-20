#!/usr/bin/env node
'use strict';

const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const express = require('express');
const { WebSocketServer } = require('ws');

const { SettingsManager } = require('./settings');
const { ProjectManager } = require('./projects');
const { SessionManager } = require('./sessions');
const { CommandGuard } = require('./guard');
const { UserActionQueue } = require('./prompts');
const { BuildFlashRunner } = require('./builder');
const { ChatManager } = require('./chat');
const { analyzeLogs } = require('./analyzer');
const { symbolizeCrash, findElfFiles } = require('./symbolizer');
const { McpDispatcher, MCP_TOOLS, buildMcpConfigs } = require('./mcp-handler');

const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

function createBoardPilotServer(options = {}) {
  const PORT = Number(options.port ?? process.env.PORT ?? 3456);
  const HOST = options.host ?? process.env.HOST ?? '127.0.0.1';
  const serverUrl = `http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`;

  const eventBus = new EventEmitter();
  eventBus.setMaxListeners(50);

  const settingsManager = new SettingsManager();
  const projectManager = new ProjectManager();
  const sessionManager = new SessionManager(eventBus, projectManager, settingsManager);
  const guard = new CommandGuard(eventBus, settingsManager, sessionManager);
  const prompts = new UserActionQueue(eventBus, sessionManager);
  const builder = new BuildFlashRunner(eventBus, projectManager, sessionManager);
  const chatManager = new ChatManager({
    eventBus,
    projectManager,
    sessionManager,
    serverUrl,
  });
  const mcpDispatcher = new McpDispatcher({
    eventBus,
    settingsManager,
    projectManager,
    sessionManager,
    guard,
    builder,
    prompts,
  });

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use(express.static(PUBLIC_DIR));

  // Serve local xterm.js assets offline (no CDN required)
  app.use('/vendor/xterm', express.static(path.join(ROOT_DIR, 'node_modules', '@xterm', 'xterm')));
  app.use('/vendor/xterm-fit', express.static(path.join(ROOT_DIR, 'node_modules', '@xterm', 'addon-fit')));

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
    res.json({
      ok: true,
      name: 'BoardPilot',
      version: '0.4.0',
      activeProject: projectManager.getActive(),
      settings: settingsManager.get(),
      providers: chatManager.providers,
      sessionCount: sessionManager.list().length,
      pendingPrompts: prompts.getPending().length,
      pendingApprovals: guard.getPending().length,
      mcpUrl: `${serverUrl}/mcp`,
    });
  });

  // Global Settings (log dir, max lines, ms timestamps, guard toggle)
  app.get('/api/settings', wrap(() => settingsManager.get()));
  app.put('/api/settings', wrap((req) => {
    const updated = settingsManager.update(req.body || {});
    eventBus.emit('settings_updated', updated);
    return updated;
  }));

  // Embedded AI Chat (Antigravity agy / Codex CLI — auto-detected, multi-thread, context quoting)
  app.get('/api/chat', wrap(() => chatManager.getOverview()));
  app.post('/api/chat/detect', wrap((req) => ({
    providers: chatManager.detectProviders({ autoLink: req.body?.autoLink !== false }),
    overview: chatManager.getOverview(),
  })));
  app.post('/api/chat/threads', wrap((req) => chatManager.createThread(req.body || {})));
  app.put('/api/chat/threads/:id', wrap((req) => chatManager.updateThread(req.params.id, req.body || {})));
  app.post('/api/chat/threads/:id/select', wrap((req) => chatManager.selectThread(req.params.id)));
  app.delete('/api/chat/threads/:id', wrap((req) => chatManager.deleteThread(req.params.id)));
  app.post('/api/chat/threads/:id/messages', wrap((req) => chatManager.sendMessage(req.params.id, req.body || {})));
  app.post('/api/chat/threads/:id/stop', wrap((req) => chatManager.stopThread(req.params.id)));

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
  app.post('/api/sessions/:id/reconnect', wrap((req) => sessionManager.reconnect(req.params.id)));
  app.post('/api/sessions/:id/baudrate', wrap((req) => sessionManager.setBaudRate(req.params.id, req.body?.baudRate)));
  app.post('/api/sessions/:id/send', wrap((req) => {
    return sessionManager.send(req.params.id, req.body.data || '', {
      source: req.body.source || 'user',
      lineEnding: req.body.lineEnding !== undefined ? req.body.lineEnding : '\r\n',
      hex: Boolean(req.body.hex),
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
  app.delete('/api/sessions/:id', wrap((req) => sessionManager.close(req.params.id)));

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

  // Dangerous Command Guardrail Approvals
  app.get('/api/guard/approvals', wrap(() => ({ approvals: guard.list() })));
  app.post('/api/guard/approvals/:id/resolve', wrap((req) => guard.resolveApproval(req.params.id, req.body || {})));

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

  // MCP Info, Config Snippets, Activity & HTTP JSON-RPC endpoint
  app.get('/api/mcp/info', (req, res) => {
    const reqUrl = `http://${req.headers.host || `${HOST}:${PORT}`}`;
    res.json({
      ...buildMcpConfigs(reqUrl),
      tools: MCP_TOOLS,
      activity: mcpDispatcher.getActivity(),
    });
  });

  app.post('/mcp', async (req, res) => {
    const response = await mcpDispatcher.handleJsonRpc(req.body);
    if (response === null) {
      res.status(204).end();
      return;
    }
    res.json(response);
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  function broadcast(type, payload) {
    const message = JSON.stringify({ type, payload });
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        client.send(message);
      }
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
    'mcp_activity',
    'chat_threads_updated',
    'chat_message_added',
    'chat_delta',
    'chat_tool',
    'chat_done',
    'chat_stopped',
  ];
  for (const ev of events) {
    eventBus.on(ev, (payload) => broadcast(ev, payload));
  }

  wss.on('connection', (ws) => {
    ws.send(
      JSON.stringify({
        type: 'snapshot',
        payload: {
          projects: projectManager.list(),
          settings: settingsManager.get(),
          chat: chatManager.getOverview(),
          sessions: sessionManager.list(),
          prompts: prompts.list(),
          guardApprovals: guard.list(),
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
            control: msg.control,
          });
        } else if (msg.type === 'reconnect' && msg.sessionId) {
          sessionManager.reconnect(msg.sessionId);
        }
      } catch (err) {
        ws.send(JSON.stringify({ type: 'error', payload: { message: err.message } }));
      }
    });
  });

  if (process.env.NO_DEMO_SESSION !== '1' && !options.noDemoSession) {
    sessionManager.openSerial({
      id: 'demo-uart0',
      name: 'UART0 Console',
      port: 'VIRTUAL://UART0',
      baudRate: 115200,
    });
  }

  return {
    app,
    server,
    sessionManager,
    chatManager,
    start: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(PORT, HOST, () => {
          const addr = server.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
          const url = `http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${actualPort}`;
          const log = options.quiet ? console.error : console.log;
          log(`\n  BoardPilot v0.4.0 is running!`);
          log(`  Web Terminal UI : ${url}`);
          log(`  MCP HTTP URL    : ${url}/mcp`);
          log(`  MCP Stdio Entry : node ${path.join(ROOT_DIR, 'mcp', 'server.js')}`);
          const p = chatManager.providers;
          log(`  Local AI CLIs   : agy=${p.agy.available ? 'ready' : 'not found'} | codex=${p.codex.available ? 'ready' : 'not found'}\n`);
          resolve({ url, port: actualPort, server });
        });
      }),
    stop: () => {
      sessionManager.closeAll();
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
