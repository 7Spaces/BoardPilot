#!/usr/bin/env node
'use strict';

/**
 * BoardPilot Standalone Stdio MCP Server
 * Integrates natively with Antigravity App (including embedded MCP Apps UI in
 * aux_pane & global sidebar), Antigravity CLI/IDE, and Codex CLI.
 *
 * Zero-config auto-start:
 * If BOARDPILOT_URL points to localhost (default http://127.0.0.1:3456) and no
 * backend is running yet, this bridge automatically starts BoardPilot silently
 * (logging to stderr only so stdout stays 100% clean JSON-RPC 2.0).
 */

const readline = require('readline');

const BASE_URL = (process.env.BOARDPILOT_URL || 'http://127.0.0.1:3456').replace(/\/+$/, '');
const AUTO_START = process.env.BOARDPILOT_NO_AUTOSTART !== '1';

let embeddedServer = null;
let autoStartPromise = null;

function parseLocalTarget(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
      return { host: '127.0.0.1', port: Number(u.port || 3456) };
    }
  } catch {
    // ignore
  }
  return null;
}

let mcpSessionId = null;
let mcpProtocolVersion = null;

async function ensureBackendRunning() {
  if (!AUTO_START) return false;
  const local = parseLocalTarget(BASE_URL);
  if (!local) return false;

  if (!autoStartPromise) {
    autoStartPromise = (async () => {
      try {
        const { createBoardPilotServer } = require('../server/index');
        const bp = createBoardPilotServer({
          port: local.port,
          host: local.host,
          quiet: true,
        });
        await bp.start();
        embeddedServer = bp;
        return true;
      } catch (err) {
        if (err && err.code === 'EADDRINUSE') {
          // Another BoardPilot instance started concurrently — great!
          return true;
        }
        console.error('[boardpilot-mcp] Auto-start failed:', err.message);
        autoStartPromise = null;
        return false;
      }
    })();
  }
  return autoStartPromise;
}

async function postRpc(msg) {
  const headers = { 'Content-Type': 'application/json' };
  const token = (process.env.BOARDPILOT_TOKEN || '').trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (mcpSessionId) headers['Mcp-Session-Id'] = mcpSessionId;
  if (mcpProtocolVersion) headers['Mcp-Protocol-Version'] = mcpProtocolVersion;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120000);
  try {
    const res = await fetch(`${BASE_URL}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify(msg),
      signal: ctrl.signal,
    });
    const sid = res.headers.get('mcp-session-id');
    const ver = res.headers.get('mcp-protocol-version');
    if (sid) mcpSessionId = sid;
    if (ver) mcpProtocolVersion = ver;
    if (res.status === 202 || res.status === 204) return null;
    if (!res.ok) {
      const httpErr = new Error(`BoardPilot HTTP ${res.status}: ${await res.text()}`);
      httpErr.isHttpError = true;
      throw httpErr;
    }
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  } finally {
    clearTimeout(timer);
  }
}

async function forwardJsonRpc(msg) {
  try {
    return await postRpc(msg);
  } catch (err) {
    if (err && err.isHttpError) throw err;
    const started = await ensureBackendRunning();
    if (started) {
      return await postRpc(msg);
    }
    throw err;
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

let inFlight = 0;
let stdinClosed = false;

function maybeExit() {
  if (stdinClosed && inFlight === 0) {
    if (embeddedServer) embeddedServer.stop();
    process.exit(0);
  }
}

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    const errResp = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
    process.stdout.write(JSON.stringify(errResp) + '\n');
    return;
  }

  if (msg.method && msg.method.startsWith('notifications/')) {
    return;
  }

  inFlight += 1;
  try {
    const response = await forwardJsonRpc(msg);
    if (response) {
      process.stdout.write(JSON.stringify(response) + '\n');
    }
  } catch (err) {
    if (msg.id !== undefined) {
      const errorResp = {
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32000,
          message: `Cannot reach BoardPilot backend at ${BASE_URL}. Details: ${err.message}`,
        },
      };
      process.stdout.write(JSON.stringify(errorResp) + '\n');
    }
  } finally {
    inFlight -= 1;
    maybeExit();
  }
});

rl.on('close', () => {
  stdinClosed = true;
  maybeExit();
});

process.on('SIGINT', () => {
  if (embeddedServer) embeddedServer.stop();
  process.exit(0);
});
process.on('SIGTERM', () => {
  if (embeddedServer) embeddedServer.stop();
  process.exit(0);
});
