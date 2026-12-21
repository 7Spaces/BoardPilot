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

    // Test v0.2: dynamic high baud rate switch + disconnect/reconnect + ms saved disk log search
    const baudRes = await mcpCall('boardpilot_set_baudrate', { sessionId: 'demo-uart0', baudRate: 1500000 });
    assert.strictEqual(baudRes.config.baudRate, 1500000);
    await new Promise((r) => setTimeout(r, 350));
    await mcpCall('boardpilot_send', { sessionId: 'demo-uart0', data: 'disconnect' });
    await new Promise((r) => setTimeout(r, 150));
    const afterDisc = (await mcpCall('boardpilot_list_sessions')).sessions.find((s) => s.id === 'demo-uart0');
    assert.strictEqual(afterDisc.status, 'disconnected');
    const recRes = await mcpCall('boardpilot_reconnect_session', { sessionId: 'demo-uart0' });
    assert.strictEqual(recRes.status, 'connected');
    await new Promise((r) => setTimeout(r, 350));
    const savedLog = await mcpCall('boardpilot_search_saved_logs', { sessionId: 'demo-uart0', query: 'SYSTEM_READY' });
    assert.strictEqual(savedLog.exists, true);
    assert.ok(savedLog.matches.length > 0 && /\d{2}:\d{2}:\d{2}\.\d{3}/.test(savedLog.matches[0].text), 'Expected ms timestamp in saved disk log');
    console.log(`[PASS] High baud (1500000), disconnect/reconnect & ms disk log search OK`);

    // Test v0.2: High-Risk Command Guard blocks "sf erase" until user rejects/approves
    const guardPromise = mcpCall('boardpilot_send', {
      sessionId: 'demo-uart0',
      data: 'sf erase 0x0 0x100000',
    });
    await new Promise((r) => setTimeout(r, 200));
    const approvals = (await req('/api/guard/approvals')).approvals.filter((a) => a.status === 'pending');
    assert.ok(approvals.length > 0, 'Expected pending safety guard approval for sf erase');
    await req(`/api/guard/approvals/${approvals[0].id}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ approved: false, note: 'Do not erase bootloader' }),
    });
    const guardOutcome = await guardPromise;
    assert.strictEqual(guardOutcome.blockedByGuard, true);
    assert.strictEqual(guardOutcome.status, 'rejected');
    console.log('[PASS] High-risk command guard intercepted & blocked "sf erase"');

    // Test v0.2: Crash address extraction / symbolizer
    await mcpCall('boardpilot_send', { sessionId: 'demo-uart0', data: 'crash' });
    await new Promise((r) => setTimeout(r, 200));
    const symRes = await mcpCall('boardpilot_symbolize_crash', { sessionId: 'demo-uart0' });
    assert.ok(symRes.addresses.includes('0x400d2a1c'), `Expected extracted crash address 0x400d2a1c, got ${JSON.stringify(symRes)}`);
    console.log(`[PASS] Crash symbolizer extracted addresses: ${symRes.addresses.join(', ')}`);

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

    // Test v0.3: Built-in AI Chat provider detection, multi-thread CRUD & model selection
    const chatOverview = await req('/api/chat');
    assert.ok(chatOverview.providers && chatOverview.providers.agy && chatOverview.providers.codex);
    assert.ok(Array.isArray(chatOverview.threads) && chatOverview.threads.length >= 1);
    const createdThread = await req('/api/chat/threads', {
      method: 'POST',
      body: JSON.stringify({ title: 'U-Boot TFTP Debug', provider: 'codex', model: 'gpt-5.4' }),
    });
    assert.strictEqual(createdThread.provider, 'codex');
    assert.strictEqual(createdThread.model, 'gpt-5.4');
    const updatedThread = await req(`/api/chat/threads/${createdThread.id}`, {
      method: 'PUT',
      body: JSON.stringify({ provider: 'agy', model: 'gemini-4-neon' }),
    });
    assert.strictEqual(updatedThread.provider, 'agy');
    assert.strictEqual(updatedThread.model, 'gemini-4-neon');
    await req(`/api/chat/threads/${createdThread.id}`, { method: 'DELETE' });
    console.log('[PASS] Built-in AI Chat multi-thread, provider & model switching OK');

    // Test v0.4: Antigravity MCP Apps (resources/list, resources/read, aux_pane + global entrypoints, ui_poll)
    const wbTool = toolsResp.result.tools.find((t) => t.name === 'boardpilot_open_workbench');
    assert.ok(wbTool && wbTool._meta?.ui?.resourceUri === 'ui://boardpilot/workbench.html', 'Expected boardpilot_open_workbench resourceUri');
    const eps = wbTool._meta?.['com.google.antigravity/ui']?.entrypoints || [];
    assert.ok(eps.some((e) => e.type === 'aux_pane') && eps.some((e) => e.type === 'global'), 'Expected aux_pane & global entrypoints');
    const resList = await req('/mcp', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'resources/list', params: {} }),
    });
    assert.strictEqual(resList.result.resources[0].uri, 'ui://boardpilot/workbench.html');
    assert.strictEqual(resList.result.resources[0].mimeType, 'text/html;profile=mcp-app');
    const resRead = await req('/mcp', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'resources/read', params: { uri: 'ui://boardpilot/workbench.html' } }),
    });
    assert.strictEqual(resRead.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(resRead.result.contents[0].text.includes('ui/initialize'), 'Expected MCP Apps bridge in workbench HTML');
    const uiPoll = await mcpCall('boardpilot_ui_poll', { sessionId: 'demo-uart0', sinceSeq: 0 });
    assert.ok(Array.isArray(uiPoll.sessions) && uiPoll.entries.length > 0);
    console.log('[PASS] Antigravity MCP App (aux_pane + global + ui:// resource + ui_poll) OK');

    // Test v0.5 (1): Multi-Core Unified Timeline, Clock Offset & Cross-Core Correlation
    const tlRead = await mcpCall('boardpilot_timeline_read', { limit: 100 });
    assert.ok(Array.isArray(tlRead.events) && tlRead.events.length > 0, 'Expected unified timeline events');
    assert.ok(Array.isArray(tlRead.cores) && tlRead.cores.length >= 2, 'Expected 2+ cores in unified timeline');
    const offsetRes = await req('/api/timeline/offset', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'demo-uart0', offsetMs: 120 }),
    });
    assert.strictEqual(offsetRes.offsetMs, 120);
    await req('/api/timeline/offset', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'demo-uart0', offsetMs: 0 }),
    });
    const corrRes = await mcpCall('boardpilot_timeline_correlate', { windowMs: 1000 });
    assert.ok(Array.isArray(corrRes.clusters) && corrRes.clusters.length > 0, 'Expected cross-core error correlation cluster');
    console.log(`[PASS] Multi-core unified timeline (${tlRead.cores.length} cores), clock offset & correlation (${corrRes.clusters.length} cluster) OK`);

    // Test v0.5 (2): AI Debugging Closed-Loop State Machine + maxIterations Guard
    const wfStart = await mcpCall('boardpilot_workflow_start', {
      goal: 'Smoke test closed-loop state machine',
      sessionId: 'demo-uart0',
      verifyPattern: 'SYSTEM_READY',
      maxIterations: 2,
    });
    assert.strictEqual(wfStart.state, 'OBSERVE');
    assert.strictEqual(wfStart.iteration, 1);
    const wfDiag = await mcpCall('boardpilot_workflow_step', { toState: 'DIAGNOSE', note: 'Found root cause' });
    assert.strictEqual(wfDiag.state, 'DIAGNOSE');
    const wfRetry = await mcpCall('boardpilot_workflow_step', { toState: 'PATCH', note: 'Retry attempt 2', nextIteration: true });
    assert.strictEqual(wfRetry.iteration, 2);
    const wfOverflow = await mcpCall('boardpilot_workflow_step', { toState: 'PATCH', note: 'Exceed maxIterations', nextIteration: true });
    assert.strictEqual(wfOverflow.state, 'FAILED', 'Expected FAILED when exceeding maxIterations');
    const wfStatus = await mcpCall('boardpilot_workflow_status', {});
    assert.strictEqual(wfStatus.current.state, 'FAILED');
    console.log('[PASS] AI Closed-Loop State Machine & maxIterations guardrail OK');

    // Test v0.5 (3): Hardware Security Governance (Read-Only, Protected Flash Region, Audit Log)
    await req('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ security: { mode: 'read_only' } }),
    });
    const roSend = await mcpCall('boardpilot_send', { sessionId: 'demo-uart0', data: 'status' });
    assert.strictEqual(roSend.blockedByGuard, true);
    assert.strictEqual(roSend.ruleId, 'read_only_mode');
    const roWrite = await mcpCall('boardpilot_write_file', { path: 'src/config.h', content: '// blocked' });
    assert.strictEqual(roWrite.blockedByGuard, true);
    assert.strictEqual(roWrite.ruleId, 'read_only_mode');

    // Autonomous mode still locks protected Bootloader region 0x00000000-0x00080000
    await req('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        security: {
          mode: 'autonomous',
          protectedRegions: [{ name: 'Bootloader', start: '0x00000000', end: '0x00080000' }],
        },
      }),
    });
    const protPromise = mcpCall('boardpilot_send', {
      sessionId: 'demo-uart0',
      data: 'sf write 0x80000000 0x10000 0x10000',
    });
    await new Promise((r) => setTimeout(r, 200));
    const protApprovals = (await req('/api/guard/approvals')).approvals.filter((a) => a.status === 'pending');
    assert.ok(protApprovals.length > 0 && protApprovals[0].ruleId === 'protected_flash_region', 'Expected protected_flash_region approval');
    await req(`/api/guard/approvals/${protApprovals[0].id}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ approved: false, note: 'Bootloader protected!' }),
    });
    const protOutcome = await protPromise;
    assert.strictEqual(protOutcome.blockedByGuard, true);
    assert.strictEqual(protOutcome.ruleId, 'protected_flash_region');

    // Restore supervised mode & verify security status + audit log
    await req('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ security: { mode: 'supervised' } }),
    });
    const secStatus = await mcpCall('boardpilot_security_status', { auditLimit: 20 });
    assert.strictEqual(secStatus.mode, 'supervised');
    assert.ok(secStatus.recentAudit.length >= 3, 'Expected security audit entries recorded');
    console.log(`[PASS] Hardware security governance (read_only, protected flash lock, ${secStatus.recentAudit.length} audit logs) OK`);

    // Test v0.5 (4): Board Profiles & Automated HIL Test Runner
    const profList = await mcpCall('boardpilot_list_profiles', {});
    const profIds = profList.profiles.map((p) => p.id);
    for (const expected of ['demo-mcu', 'esp32-idf', 'uboot-linux-tftp', 'stm32-openocd', 'zephyr-west']) {
      assert.ok(profIds.includes(expected), `Expected built-in board profile ${expected}`);
    }
    const applied = await mcpCall('boardpilot_apply_profile', { profileId: 'demo-mcu' });
    assert.strictEqual(applied.profile.id, 'demo-mcu');
    const testRun = await mcpCall('boardpilot_run_tests', {
      profileId: 'demo-mcu',
      suiteId: 'smoke-boot',
      sessionId: 'demo-uart0',
    });
    assert.strictEqual(testRun.ok, true, `Expected demo-mcu smoke-boot HIL tests to pass, got ${JSON.stringify(testRun)}`);
    assert.strictEqual(testRun.passed, 3);
    console.log(`[PASS] Board Profiles (${profList.profiles.length} presets) & Automated HIL Tests (${testRun.passed}/${testRun.total} passed) OK`);

    // 18. v0.7.1 Atomic exec (exit_code 0/1, batch stop_on_error, timeout, mcu null)
    const execOk = await mcpCall('boardpilot_exec', { sessionId: tel.id, command: 'status' });
    assert.strictEqual(execOk.completed, true);
    assert.strictEqual(execOk.success, true);
    assert.strictEqual(execOk.exit_code, 0, `Expected exit_code 0 on Linux shell, got ${JSON.stringify(execOk)}`);

    const execFail = await mcpCall('boardpilot_exec', { sessionId: tel.id, command: 'cat /proc/not_exist' });
    assert.strictEqual(execFail.completed, true);
    assert.strictEqual(execFail.success, false, `Expected success=false for failed Linux command, got ${JSON.stringify(execFail)}`);
    assert.strictEqual(execFail.exit_code, 1);

    const execBatchStop = await mcpCall('boardpilot_exec', {
      sessionId: tel.id,
      commands: ['status', 'cat /proc/not_exist', 'version'],
      stop_on_error: true,
    });
    assert.strictEqual(execBatchStop.success, false);
    assert.strictEqual(execBatchStop.count, 2, `Expected stop_on_error to halt at command 2, got count=${execBatchStop.count}`);

    const execMcu = await mcpCall('boardpilot_exec', { sessionId: 'demo-uart0', command: 'version' });
    assert.strictEqual(execMcu.completed, true);
    assert.strictEqual(execMcu.success, true);
    assert.strictEqual(execMcu.exit_code, null);

    const execTimeout = await mcpCall('boardpilot_exec', {
      sessionId: 'demo-uart0',
      command: 'version',
      promptPattern: 'NEVER_MATCH_PROMPT_XYZ',
      timeout_ms: 120,
    });
    assert.strictEqual(execTimeout.timed_out, true);
    assert.strictEqual(execTimeout.completed, false);
    assert.strictEqual(execTimeout.success, false);
    console.log('[PASS] v0.7.1 boardpilot_exec (exit_code 0/1, stop_on_error, mcu null, timeout) OK');

    // 19. v0.7.1 Incremental read pagination, independent cursors, format=text & max_bytes
    const p1 = await mcpCall('boardpilot_read', { sessionId: 'demo-uart0', cursor_id: 'agent-a', limit: 2, format: 'text' });
    assert.strictEqual(p1.mode, 'incremental');
    assert.strictEqual(p1.entries, undefined, 'Expected format=text to omit entries');
    assert.strictEqual(p1.has_more, true, `Expected has_more=true on small limit, got ${JSON.stringify(p1)}`);
    assert.ok(p1.remaining > 0);
    const p2 = await mcpCall('boardpilot_read', { sessionId: 'demo-uart0', cursor_id: 'agent-a', limit: 2, format: 'text' });
    assert.ok(p2.first_seq > p1.last_seq, `Expected page 2 first_seq (${p2.first_seq}) > page 1 last_seq (${p1.last_seq})`);
    const pB = await mcpCall('boardpilot_read', { sessionId: 'demo-uart0', cursor_id: 'agent-b', limit: 2, format: 'text' });
    assert.strictEqual(pB.first_seq, p1.first_seq, 'Independent cursor_id should start from beginning');
    const pCapped = await mcpCall('boardpilot_read', { sessionId: 'demo-uart0', after_seq: 0, limit: 50, max_bytes: 32, format: 'text' });
    assert.ok(Buffer.byteLength(pCapped.text, 'utf8') <= 32, 'Expected max_bytes to cap text length');
    console.log('[PASS] v0.7.1 Incremental read pagination, cursors & max_bytes OK');

    // 20. v0.7.1 Triggers & Control Mode (Manual blocks AI, Collaborative take/release)
    const trig = await mcpCall('boardpilot_trigger', {
      action: 'add',
      name: 'test-echo-trig',
      sessionId: 'demo-uart0',
      pattern: 'TRIG_PING',
      triggerAction: 'snapshot',
      cooldown_ms: 100,
    });
    assert.ok(trig.id);
    await mcpCall('boardpilot_send', { sessionId: 'demo-uart0', data: 'TRIG_PING' });
    await new Promise((r) => setTimeout(r, 150));
    const trigList = await mcpCall('boardpilot_trigger', { action: 'list' });
    const foundTrig = trigList.triggers.find((t) => t.id === trig.id);
    assert.ok(foundTrig && foundTrig.hitCount >= 1, `Expected trigger hitCount >= 1, got ${JSON.stringify(foundTrig)}`);

    await mcpCall('boardpilot_control', { action: 'set_mode', mode: 'manual' });
    let manualBlocked = false;
    try {
      await mcpCall('boardpilot_send', { sessionId: 'demo-uart0', data: 'status' });
    } catch (e) {
      manualBlocked = /Manual/i.test(e.message);
    }
    assert.strictEqual(manualBlocked, true, 'Expected Manual mode to block AI send');
    await mcpCall('boardpilot_control', { action: 'set_mode', mode: 'collaborative' });
    const locked = await mcpCall('boardpilot_control', { action: 'take', sessionId: 'demo-uart0', reason: 'smoke lock' });
    assert.strictEqual(locked.ok, true);
    const unlocked = await mcpCall('boardpilot_control', { action: 'release', sessionId: 'demo-uart0' });
    assert.strictEqual(unlocked.ok, true);
    console.log('[PASS] v0.7.1 Triggers & Control Mode (Manual/Collaborative/Lock) OK');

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
