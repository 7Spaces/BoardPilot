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
const { analyzeLogs } = require('./analyzer');
const { symbolizeCrash, findElfFiles } = require('./symbolizer');
const { McpDispatcher, MCP_TOOLS, buildMcpConfigs } = require('./mcp-handler');

const PORT = Number(process.env.PORT || 3456);
const HOST = process.env.HOST || '127.0.0.1';
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

const eventBus = new EventEmitter();
eventBus.setMaxListeners(50);

const settingsManager = new SettingsManager();
const projectManager = new ProjectManager();
const sessionManager = new SessionManager(eventBus, projectManager, settingsManager);
const guard = new CommandGuard(eventBus, settingsManager, sessionManager);
const prompts = new UserActionQueue(eventBus, sessionManager);
const builder = new BuildFlashRunner(eventBus, projectManager, sessionManager);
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
    version: '0.2.0',
    activeProject: projectManager.getActive(),
    settings: settingsManager.get(),
    sessionCount: sessionManager.list().length,
    pendingPrompts: prompts.getPending().length,
    pendingApprovals: guard.getPending().length,
    mcpUrl: `http://${HOST}:${PORT}/mcp`,
  });
});

// Global Settings (log dir, max lines, ms timestamps, guard toggle)
app.get('/api/settings', wrap(() => settingsManager.get()));
app.put('/api/settings', wrap((req) => {
  const updated = settingsManager.update(req.body || {});
  eventBus.emit('settings_updated', updated);
  return updated;
}));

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
  const serverUrl = `http://${req.headers.host || `${HOST}:${PORT}`}`;
  res.json({
    ...buildMcpConfigs(serverUrl),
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

eventBus.on('session_data', (payload) => broadcast('session_data', payload));
eventBus.on('session_updated', (payload) => broadcast('session_updated', payload));
eventBus.on('session_cleared', (payload) => broadcast('session_cleared', payload));
eventBus.on('session_closed', (payload) => broadcast('session_closed', payload));
eventBus.on('project_changed', (payload) => broadcast('project_changed', payload));
eventBus.on('settings_updated', (payload) => broadcast('settings_updated', payload));
eventBus.on('file_changed', (payload) => broadcast('file_changed', payload));
eventBus.on('job_started', (payload) => broadcast('job_started', payload));
eventBus.on('job_output', (payload) => broadcast('job_output', payload));
eventBus.on('job_finished', (payload) => broadcast('job_finished', payload));
eventBus.on('user_prompt', (payload) => broadcast('user_prompt', payload));
eventBus.on('user_prompt_updated', (payload) => broadcast('user_prompt_updated', payload));
eventBus.on('guard_approval', (payload) => broadcast('guard_approval', payload));
eventBus.on('guard_approval_updated', (payload) => broadcast('guard_approval_updated', payload));
eventBus.on('mcp_activity', (payload) => broadcast('mcp_activity', payload));

wss.on('connection', (ws) => {
  // Send initial snapshot
  ws.send(
    JSON.stringify({
      type: 'snapshot',
      payload: {
        projects: projectManager.list(),
        settings: settingsManager.get(),
        sessions: sessionManager.list(),
        prompts: prompts.list(),
        guardApprovals: guard.list(),
        jobs: builder.getHistory(),
        mcpActivity: mcpDispatcher.getActivity(),
      },
    })
  );

  // Allow direct terminal input over WebSocket for low-latency collaboration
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

// Auto-open the default sample virtual board session on startup if none are open,
// so users see a live terminal immediately on first run (disable with NO_DEMO_SESSION=1).
if (process.env.NO_DEMO_SESSION !== '1') {
  sessionManager.openSerial({
    id: 'demo-uart0',
    name: 'UART0 Console',
    port: 'VIRTUAL://UART0',
    baudRate: 115200,
  });
}

server.listen(PORT, HOST, () => {
  console.log(`\n  BoardPilot v0.2.0 is running!`);
  console.log(`  Web Terminal UI : http://${HOST}:${PORT}`);
  console.log(`  MCP HTTP URL    : http://${HOST}:${PORT}/mcp`);
  console.log(`  MCP Stdio Entry : node ${path.join(ROOT_DIR, 'mcp', 'server.js')}\n`);
});

process.on('SIGINT', () => {
  sessionManager.closeAll();
  process.exit(0);
});
process.on('SIGTERM', () => {
  sessionManager.closeAll();
  process.exit(0);
});
