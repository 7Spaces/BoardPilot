#!/usr/bin/env node
'use strict';

/**
 * Cross-platform (macOS / Linux / WSL / Windows) one-command MCP & Skill installer
 * for Antigravity and Codex CLI.
 *
 * Usage:
 *   node scripts/setup-mcp.js antigravity [--url http://127.0.0.1:3456]
 *   node scripts/setup-mcp.js codex       [--url http://127.0.0.1:3456]
 */

const fs = require('fs');
const path = require('path');
const {
  MCP_ENTRY,
  linkAntigravityMcp,
  linkCodexMcp,
  linkDeepSeekHarness,
} = require('../server/mcp-config');

const args = process.argv.slice(2);
const target = (args[0] || 'antigravity').toLowerCase();
const urlIdx = args.indexOf('--url');
const boardpilotUrl =
  (urlIdx >= 0 && args[urlIdx + 1]) || process.env.BOARDPILOT_URL || 'http://127.0.0.1:3456';

function isWsl() {
  try {
    return fs.readFileSync('/proc/version', 'utf8').toLowerCase().includes('microsoft');
  } catch {
    return false;
  }
}

function setupAntigravity() {
  const result = linkAntigravityMcp({
    serverUrl: boardpilotUrl,
    mcpEntry: MCP_ENTRY,
    nodeBin: process.execPath,
    overwrite: true,
  });

  if (result.skillPath) {
    console.log(`[BoardPilot] Installed Antigravity skill -> ${result.skillPath}`);
  }
  console.log(`[BoardPilot] Configured Antigravity MCP -> ${result.filePath}`);
  console.log(`  node  : ${process.execPath}`);
  console.log(`  entry : ${MCP_ENTRY}`);
  console.log(`  url   : ${boardpilotUrl}`);
  if (isWsl()) {
    console.log('\n[WSL Tip] Open your WSL project folder in Antigravity and start a new conversation.');
    console.log('          If BoardPilot runs on Windows instead of WSL, pass --url http://<windows-ip>:3456.');
  }
}

function setupCodex() {
  const result = linkCodexMcp({
    serverUrl: boardpilotUrl,
    mcpEntry: MCP_ENTRY,
    nodeBin: process.execPath,
    overwrite: true,
  });
  console.log(`[BoardPilot] Configured Codex MCP -> ${result.filePath}`);
  console.log(`  url   : ${boardpilotUrl}`);
}

function setupDeepSeekHarness() {
  const useHttp = args.includes('--http') || args.includes('--streamable-http');
  const transport = useHttp ? 'streamable-http' : 'stdio';
  const result = linkDeepSeekHarness({
    serverUrl: boardpilotUrl,
    transport,
    profiles: ['web', 'headless', 'desktop'],
    overwrite: true,
    nodeBin: process.execPath,
  });

  console.log(`[BoardPilot] Configured DeepSeek Harness MCP (${result.transport})`);
  for (const p of result.profiles) {
    console.log(`  ${p.profile.padEnd(8)}: ${p.filePath}`);
  }
  if (result.skillPath) {
    console.log(`  skill   : ${result.skillPath}`);
  }
  console.log(`  url     : ${boardpilotUrl}`);
  if (isWsl()) {
    console.log('\n[WSL Tip] If BoardPilot runs on Windows holding COM ports, run with:');
    console.log('          node scripts/setup-mcp.js dsh --http --url http://<windows-ip>:3456');
  }
  console.log('\n[DSH Tip] Switch your DSH session mode to Standard or Code (Minimal hides MCP tools).');
}

if (target === 'antigravity' || target === 'agy') {
  setupAntigravity();
} else if (target === 'codex') {
  setupCodex();
} else if (target === 'dsh' || target === 'deepseek' || target === 'deepseek-harness') {
  setupDeepSeekHarness();
} else {
  console.error('Usage: node scripts/setup-mcp.js <antigravity|codex|dsh> [--http] [--url http://127.0.0.1:3456]');
  process.exit(1);
}
