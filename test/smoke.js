'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 3499;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const SAMPLE_CONFIG = path.resolve(__dirname, '..', 'samples', 'demo-mcu', 'src', 'config.h');
const SAMPLE_STATE = path.resolve(__dirname, '..', 'samples', 'demo-mcu', 'build', 'firmware_state.json');

async function req(p, opts = {}) {
  const res = await fetch(`${BASE_URL}${p}`, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} on ${p}: ${text}`);
  return text ? JSON.parse(text) : null;
}

async function waitForServer(timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const h = await req('/api/health');
      if (h.ok) return h;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  throw new Error('Server did not start in time');
}

async function mcpCall(name, args = {}, id = 1) {
  const res = await req('/mcp', {
    method: 'POST',
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  assert.strictEqual(res.result.isError, false, `MCP tool ${name} failed: ${JSON.stringify(res)}`);
  return JSON.parse(res.result.content[0].text);
}

async function main() {
  const origConfig = fs.readFileSync(SAMPLE_CONFIG, 'utf8');
  if (fs.existsSync(SAMPLE_STATE)) fs.unlinkSync(SAMPLE_STATE);

  const server = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    const health = await waitForServer();
    assert.strictEqual(health.name, 'BoardPilot');
    console.log('[PASS] Server health check OK');

    // Give demo virtual UART a moment to emit boot error log
    await new Promise((r) => setTimeout(r, 500));

    // MCP initialize & tools/list
    const initResp = await req('/mcp', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }),
    });
    assert.strictEqual(initResp.result.serverInfo.name, 'BoardPilot MCP');
    const toolsResp = await req('/mcp', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.ok(toolsResp.result.tools.length >= 15, 'Expected >=15 MCP tools');
    console.log(`[PASS] MCP initialize & tools/list (${toolsResp.result.tools.length} tools)`);

    // Check multi-session: default virtual serial + open a virtual Telnet session
    const tel = await mcpCall('boardpilot_open_telnet', {
      name: 'Smoke Telnet',
      host: '127.0.0.1',
      port: 2323,
      virtual: true,
    });
    assert.ok(tel.id);
    const sessions = await mcpCall('boardpilot_list_sessions');
    assert.ok(sessions.sessions.length >= 2, 'Expected at least 2 concurrent sessions');
    console.log(`[PASS] Multi-session (Serial + Telnet): ${sessions.sessions.length} active`);

    // Analyze logs -> should catch deliberate I2C NACK error
    const diagBefore = await mcpCall('boardpilot_analyze_logs', { sessionId: 'demo-uart0' });
    assert.ok(diagBefore.findings.length > 0, 'Expected diagnostics to detect I2C error');
    console.log(`[PASS] Log analyzer detected bug: ${diagBefore.findings[0].title}`);

    // Send AI command to serial session
    await mcpCall('boardpilot_send', { sessionId: 'demo-uart0', data: 'status' });
    await new Promise((r) => setTimeout(r, 200));

    // Patch firmware source via MCP
    const file = await mcpCall('boardpilot_read_file', { path: 'src/config.h' });
    const patched = file.content.replace('#define I2C_CLOCK_HZ 1000000', '#define I2C_CLOCK_HZ 400000');
    await mcpCall('boardpilot_write_file', { path: 'src/config.h', content: patched });
    console.log('[PASS] MCP patched src/config.h -> I2C_CLOCK_HZ 400000');

    // Run full closed-loop Build + Flash + Verify
    const verifyRes = await mcpCall('boardpilot_build_flash_verify', {
      sessionId: 'demo-uart0',
      verifyPattern: 'SYSTEM_READY',
      timeoutMs: 5000,
    });
    assert.strictEqual(verifyRes.ok, true, `Expected verify ok=true, got ${JSON.stringify(verifyRes)}`);
    console.log('[PASS] Closed-loop Build -> Flash -> Reopen Serial -> Verify SYSTEM_READY');

    // Test folder browser API & generic boardpilot_run_command & pause/resume serial
    const browse = await req('/api/fs/browse');
    assert.ok(browse.currentPath && Array.isArray(browse.directories), 'Expected folder browser response');
    const execRes = await mcpCall('boardpilot_run_command', { cmd: 'echo BOARDPILOT_EXEC_OK' });
    assert.strictEqual(execRes.status, 'success');
    assert.ok(execRes.output.includes('BOARDPILOT_EXEC_OK'));
    const paused = await mcpCall('boardpilot_pause_serial');
    assert.ok(paused.pausedSessions.includes('demo-uart0'));
    const resumed = await mcpCall('boardpilot_resume_serial', { sessionIds: paused.pausedSessions });
    assert.ok(resumed.resumedSessions.includes('demo-uart0'));
    console.log('[PASS] Folder browser, boardpilot_run_command & pause/resume serial OK');

    // Test deterministic <10ms U-Boot autoboot interception
    await new Promise((r) => setTimeout(r, 350));
    const ubootRes = await mcpCall('boardpilot_enter_uboot', {
      sessionId: 'demo-uart0',
      rebootCmd: 'reboot-uboot',
      timeoutMs: 5000,
    });
    assert.strictEqual(ubootRes.entered, true, `Expected entered=true, got ${JSON.stringify(ubootRes)}`);
    assert.strictEqual(ubootRes.triggered, true);
    console.log(`[PASS] boardpilot_enter_uboot intercepted autoboot -> "${ubootRes.promptMatch}"`);

    // Test AI -> User action prompt roundtrip
    const promptRecord = await mcpCall('boardpilot_request_user_action', {
      sessionId: 'demo-uart0',
      title: 'Verify LED blink',
      instruction: 'Confirm green LED is blinking.',
      wait: false,
    });
    assert.strictEqual(promptRecord.status, 'pending');
    const resolved = await req(`/api/prompts/${promptRecord.id}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ status: 'completed', note: 'LED blinking OK' }),
    });
    assert.strictEqual(resolved.status, 'completed');
    console.log('[PASS] AI-to-User collaborative prompt roundtrip OK');

    console.log('\nALL BOARDPILOT SMOKE TESTS PASSED!');
  } finally {
    // Restore original buggy sample config so repo stays ready for first-run demo
    fs.writeFileSync(SAMPLE_CONFIG, origConfig, 'utf8');
    if (fs.existsSync(SAMPLE_STATE)) fs.unlinkSync(SAMPLE_STATE);
    server.kill('SIGTERM');
  }
}

main().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
