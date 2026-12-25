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
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MCP_ENTRY = path.join(ROOT, 'mcp', 'server.js');
const SKILL_SRC = path.join(ROOT, 'skills', 'boardpilot-debug', 'SKILL.md');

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
  const cfgDir = path.join(os.homedir(), '.gemini', 'config');
  const cfgFile = path.join(cfgDir, 'mcp_config.json');
  fs.mkdirSync(cfgDir, { recursive: true });

  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  } catch {
    cfg = {};
  }

  cfg.mcpServers = cfg.mcpServers || {};
  cfg.mcpServers.boardpilot = {
    command: process.execPath,
    args: [MCP_ENTRY],
    env: {
      BOARDPILOT_URL: boardpilotUrl,
    },
  };

  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2) + '\n', 'utf8');

  // Also install the boardpilot-debug skill globally for Antigravity
  if (fs.existsSync(SKILL_SRC)) {
    const skillDestDir = path.join(cfgDir, 'skills', 'boardpilot-debug');
    fs.mkdirSync(skillDestDir, { recursive: true });
    fs.copyFileSync(SKILL_SRC, path.join(skillDestDir, 'SKILL.md'));
    console.log(`[BoardPilot] Installed Antigravity skill -> ${path.join(skillDestDir, 'SKILL.md')}`);
  }

  console.log(`[BoardPilot] Configured Antigravity MCP -> ${cfgFile}`);
  console.log(`  node  : ${process.execPath}`);
  console.log(`  entry : ${MCP_ENTRY}`);
  console.log(`  url   : ${boardpilotUrl}`);
  if (isWsl()) {
    console.log('\n[WSL Tip] Open your WSL project folder in Antigravity and start a new conversation.');
    console.log('          If BoardPilot runs on Windows instead of WSL, pass --url http://<windows-ip>:3456.');
  }
}

function setupCodex() {
  const codexDir = path.join(os.homedir(), '.codex');
  const cfgFile = path.join(codexDir, 'config.toml');
  fs.mkdirSync(codexDir, { recursive: true });

  let content = '';
  if (fs.existsSync(cfgFile)) {
    content = fs.readFileSync(cfgFile, 'utf8');
  }

  const block = [
    '[mcp_servers.boardpilot]',
    `command = ${JSON.stringify(process.execPath)}`,
    `args = [${JSON.stringify(MCP_ENTRY)}]`,
    `env = { BOARDPILOT_URL = ${JSON.stringify(boardpilotUrl)} }`,
  ].join('\n');

  const sectionRe = /\[mcp_servers\.boardpilot\][\s\S]*?(?=\n\[|$)/;
  if (sectionRe.test(content)) {
    content = content.replace(sectionRe, block);
  } else {
    content = (content.trimEnd() ? content.trimEnd() + '\n\n' : '') + block + '\n';
  }

  fs.writeFileSync(cfgFile, content, 'utf8');
  console.log(`[BoardPilot] Configured Codex MCP -> ${cfgFile}`);
  console.log(`  url   : ${boardpilotUrl}`);
}

function setupDeepSeekHarness() {
  const { linkDeepSeekHarness } = require('../server/chat');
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
