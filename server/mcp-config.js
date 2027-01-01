'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const MCP_ENTRY = path.join(ROOT_DIR, 'mcp', 'server.js');
const SKILL_SRC = path.join(ROOT_DIR, 'skills', 'boardpilot-debug', 'SKILL.md');

function getDshHome(customHome) {
  return customHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function yamlSingleQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`;
}

function copySkillIfChanged(skillDir) {
  if (!fs.existsSync(SKILL_SRC)) return null;
  fs.mkdirSync(skillDir, { recursive: true });
  const dest = path.join(skillDir, 'SKILL.md');
  try {
    const srcBuf = fs.readFileSync(SKILL_SRC);
    if (fs.existsSync(dest)) {
      const dstBuf = fs.readFileSync(dest);
      if (srcBuf.equals(dstBuf)) return dest;
    }
    fs.writeFileSync(dest, srcBuf);
    return dest;
  } catch {
    return null;
  }
}

function buildDshPatchYaml({ transport = 'stdio', serverUrl = 'http://127.0.0.1:3456', mcpEntry, nodeBin = 'node' } = {}) {
  const entry = mcpEntry || MCP_ENTRY;
  if (transport === 'http' || transport === 'streamable-http') {
    const cleanBase = String(serverUrl || 'http://127.0.0.1:3456').replace(/\/+$/, '');
    const mcpUrl = cleanBase.endsWith('/mcp') ? cleanBase : `${cleanBase}/mcp`;
    return [
      '- insert:',
      '    id: mcp-boardpilot',
      "    name: '@deepseek-ai/dsh-mcp-client'",
      '    config:',
      '      serverName: boardpilot',
      '      transport: streamable-http',
      `      url: ${yamlSingleQuote(mcpUrl)}`,
      '      toolCallTimeoutMs: 120000',
    ].join('\n');
  }
  return [
    '- insert:',
    '    id: mcp-boardpilot',
    "    name: '@deepseek-ai/dsh-mcp-client'",
    '    config:',
    '      serverName: boardpilot',
    '      transport: stdio',
    `      command: ${yamlSingleQuote(nodeBin || 'node')}`,
    '      args:',
    `        - ${yamlSingleQuote(entry)}`,
    '      env:',
    `        BOARDPILOT_URL: ${yamlSingleQuote(serverUrl)}`,
    '      toolCallTimeoutMs: 120000',
  ].join('\n');
}

function getNetworkMcpUrls(serverUrl) {
  let port = 3456;
  try {
    const parsed = new URL(serverUrl);
    port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  } catch {
    port = 3456;
  }
  const urls = [];
  try {
    const ifaces = os.networkInterfaces();
    for (const [name, addrs] of Object.entries(ifaces || {})) {
      for (const addr of addrs || []) {
        if (addr.family === 'IPv4' && !addr.internal && addr.address) {
          urls.push({
            interface: name,
            address: addr.address,
            url: `http://${addr.address}:${port}/mcp`,
          });
        }
      }
    }
  } catch {
    // ignore
  }
  return urls;
}

function buildMcpConfigs(serverUrl) {
  const codexToml = `[mcp_servers.boardpilot]
command = "node"
args = ["${MCP_ENTRY}"]
env = { BOARDPILOT_URL = "${serverUrl}" }
`;
  const antigravityJson = JSON.stringify(
    {
      mcpServers: {
        boardpilot: {
          command: 'node',
          args: [MCP_ENTRY],
          env: {
            BOARDPILOT_URL: serverUrl,
          },
        },
        'boardpilot-http': {
          url: `${serverUrl}/mcp`,
        },
      },
    },
    null,
    2
  );
  const dshStdioYaml = buildDshPatchYaml({ transport: 'stdio', serverUrl, mcpEntry: MCP_ENTRY, nodeBin: 'node' }) + '\n';
  const dshHttpYaml = buildDshPatchYaml({ transport: 'streamable-http', serverUrl, mcpEntry: MCP_ENTRY }) + '\n';
  const networkUrls = getNetworkMcpUrls(serverUrl);
  const dshSelfInstallPrompt = [
    'Please connect BoardPilot MCP to my DeepSeek Harness environment:',
    '1. Append the following entry to ~/.dsh/profiles/web/cordis.patch.yml (and ~/.dsh/profiles/headless/cordis.patch.yml if it exists), keeping all existing entries:',
    '```yaml',
    dshHttpYaml.trimEnd(),
    '```',
    `2. If running on the same machine as BoardPilot, you may alternatively use transport: stdio with command: node and args: [${yamlSingleQuote(MCP_ENTRY)}], and copy ${SKILL_SRC} to ~/.dsh/skills/boardpilot-debug/SKILL.md.`,
    '3. Verify the config is valid YAML and test calling mcp__boardpilot__boardpilot_status (make sure session mode is Standard or Code).',
  ].join('\n');

  return {
    serverUrl,
    mcpEntry: MCP_ENTRY,
    codexToml,
    antigravityJson,
    dshStdioYaml,
    dshHttpYaml,
    dshSelfInstallPrompt,
    networkUrls,
  };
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

function linkAntigravityMcp({
  serverUrl = 'http://127.0.0.1:3456',
  mcpEntry = MCP_ENTRY,
  nodeBin = process.execPath,
  overwrite = false,
} = {}) {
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
  let updated = false;
  if (overwrite || !cfg.mcpServers.boardpilot) {
    cfg.mcpServers.boardpilot = {
      command: nodeBin,
      args: [mcpEntry],
      env: { BOARDPILOT_URL: serverUrl },
    };
    fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    updated = true;
  }

  const skillPath = copySkillIfChanged(path.join(cfgDir, 'skills', 'boardpilot-debug'));
  return { ok: true, filePath: cfgFile, updated, skillPath };
}

function linkCodexMcp({
  serverUrl = 'http://127.0.0.1:3456',
  mcpEntry = MCP_ENTRY,
  nodeBin = process.execPath,
  overwrite = false,
} = {}) {
  const codexDir = path.join(os.homedir(), '.codex');
  const cfgFile = path.join(codexDir, 'config.toml');
  fs.mkdirSync(codexDir, { recursive: true });

  let content = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : '';
  const block = [
    '[mcp_servers.boardpilot]',
    `command = ${JSON.stringify(nodeBin)}`,
    `args = [${JSON.stringify(mcpEntry)}]`,
    `env = { BOARDPILOT_URL = ${JSON.stringify(serverUrl)} }`,
  ].join('\n');

  const sectionRe = /\[mcp_servers\.boardpilot\][\s\S]*?(?=\n\[|$)/;
  let updated = false;
  if (sectionRe.test(content)) {
    if (overwrite) {
      content = content.replace(sectionRe, block);
      fs.writeFileSync(cfgFile, content, 'utf8');
      updated = true;
    }
  } else {
    content = (content.trimEnd() ? content.trimEnd() + '\n\n' : '') + block + '\n';
    fs.writeFileSync(cfgFile, content, 'utf8');
    updated = true;
  }

  return { ok: true, filePath: cfgFile, updated };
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

  const skillInstalled = copySkillIfChanged(path.join(homeDir, 'skills', 'boardpilot-debug'));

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
    if (providers.agy?.available || fs.existsSync(path.join(os.homedir(), '.gemini'))) {
      linkAntigravityMcp({ serverUrl, overwrite: false });
      linked.agy = true;
    }
  } catch {
    // non-fatal
  }

  // Auto-link Codex MCP if ~/.codex exists or codex is installed
  try {
    if (providers.codex?.available || fs.existsSync(path.join(os.homedir(), '.codex'))) {
      linkCodexMcp({ serverUrl, overwrite: false });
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

module.exports = {
  MCP_ENTRY,
  SKILL_SRC,
  getDshHome,
  buildDshPatchYaml,
  getNetworkMcpUrls,
  buildMcpConfigs,
  upsertDshCordisPatch,
  copySkillIfChanged,
  linkAntigravityMcp,
  linkCodexMcp,
  linkDeepSeekHarness,
  autoLinkMcpConfigs,
};
