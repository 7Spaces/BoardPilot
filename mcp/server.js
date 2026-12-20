#!/usr/bin/env node
'use strict';

/**
 * BoardPilot Standalone Stdio MCP Server
 * Designed for direct integration with Codex CLI (~/.codex/config.toml)
 * and Antigravity (mcp_config.json).
 *
 * All tool calls are forwarded to the running BoardPilot HTTP backend so
 * every AI action is simultaneously visible in the user's visual terminal.
 */

const readline = require('readline');

const BASE_URL = (process.env.BOARDPILOT_URL || 'http://127.0.0.1:3456').replace(/\/+$/, '');

async function forwardJsonRpc(msg) {
  const res = await fetch(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(msg),
  });

  if (res.status === 204) return null;
  if (!res.ok) {
    throw new Error(`BoardPilot HTTP ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

let inFlight = 0;
let stdinClosed = false;

function maybeExit() {
  if (stdinClosed && inFlight === 0) {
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

  // Notifications require no response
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
          message: `Cannot reach BoardPilot backend at ${BASE_URL}. Start it with "npm start". Details: ${err.message}`,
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
