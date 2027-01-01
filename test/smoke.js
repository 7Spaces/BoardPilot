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

async function waitForServer(timeoutMs = 8000, getStderr = null) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const h = await req('/api/health');
      if (h.ok) return h;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  const errTail = getStderr ? getStderr() : '';
  throw new Error(`Server did not start in time${errTail ? `\nstderr:\n${errTail}` : ''}`);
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
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DEMO_SESSION: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverStderr = '';
  server.stderr.on('data', (d) => {
    serverStderr = (serverStderr + d.toString('utf8')).slice(-4000);
  });

  try {
    const health = await waitForServer(8000, () => serverStderr);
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

    // 21. v0.7.2 Boundary tests: UTF-8 safe max_bytes, non-skipping incremental byte budget, 1000-line pagination, large-packet multi-trigger
    {
      const { EventEmitter } = require('events');
      const { SessionManager, RingBuffer } = require('../server/sessions');
      const sm = new SessionManager(new EventEmitter(), null, null);
      const sObj = {
        id: 'unit-utf8',
        name: 'unit-utf8',
        type: 'virtual-serial',
        status: 'connected',
        config: {},
        buffer: new RingBuffer(2000),
        seq: 0,
        txBytes: 0,
        rxBytes: 0,
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        lastError: null,
        pausedForFlash: false,
      };
      sm.sessions.set(sObj.id, sObj);

      // 21a. Incremental max_bytes=12 on three 12-byte entries ("0001:正常\n" = 5 + 6 + 1 = 12 bytes)
      sm._pushEntry(sObj, 'device', '0001:正常\n');
      sm._pushEntry(sObj, 'device', '0002:正常\n');
      sm._pushEntry(sObj, 'device', '0003:正常\n');
      const r1 = sm.read('unit-utf8', { cursor_id: 'c1', mode: 'incremental', max_bytes: 12, format: 'text' });
      assert.strictEqual(r1.text, '0001:正常\n');
      assert.strictEqual(r1.last_seq, 1);
      assert.strictEqual(r1.remaining, 2);
      assert.strictEqual(r1.has_more, true);
      const r2 = sm.read('unit-utf8', { cursor_id: 'c1', mode: 'incremental', max_bytes: 12, format: 'text' });
      assert.strictEqual(r2.text, '0002:正常\n');
      assert.strictEqual(r2.last_seq, 2);
      assert.strictEqual(r2.remaining, 1);

      // 21b. UTF-8 boundary truncation max_bytes=5 on "0001:正常\n" -> must not split multi-byte char or exceed 5 bytes
      const rUtf8 = sm.read('unit-utf8', { after_seq: 0, mode: 'incremental', max_bytes: 5, format: 'text' });
      assert.strictEqual(rUtf8.text, '0001:');
      assert.ok(Buffer.byteLength(rUtf8.text, 'utf8') <= 5);
      assert.strictEqual(rUtf8.truncated, true);
      assert.strictEqual(rUtf8.next_offset, 5);
      const rUtf8Next = sm.read('unit-utf8', { after_seq: 0, mode: 'incremental', max_bytes: 7, offset: rUtf8.next_offset, format: 'text' });
      assert.strictEqual(rUtf8Next.text, '正常\n');
      assert.strictEqual(rUtf8Next.truncated, false);

      // 21c. 1000-line incremental pagination without any missing/duplicate seq
      const sBig = { ...sObj, id: 'unit-1k', buffer: new RingBuffer(2000), seq: 0 };
      sm.sessions.set(sBig.id, sBig);
      for (let i = 1; i <= 1000; i++) sm._pushEntry(sBig, 'device', `line-${i}\n`);
      let collected = 0;
      let prevSeq = 0;
      while (true) {
        const page = sm.read('unit-1k', { cursor_id: 'bulk', limit: 137, format: 'entries' });
        for (const e of page.entries) {
          assert.strictEqual(e.seq, prevSeq + 1, 'Expected strictly contiguous seq without gaps');
          prevSeq = e.seq;
          collected += 1;
        }
        if (!page.has_more) break;
      }
      assert.strictEqual(collected, 1000);

      // 21d. Large packet (>1024 chars) with Kernel panic at start + second trigger in same packet
      const t1 = sm.addTrigger({ name: 'panic-trig', sessionId: 'unit-utf8', pattern: 'Kernel panic', action: 'snapshot', cooldown_ms: 0 });
      const t2 = sm.addTrigger({ name: 'tail-trig', sessionId: 'unit-utf8', pattern: 'TAIL_END', action: 'notify', cooldown_ms: 0 });
      assert.strictEqual(t1.action, 'snapshot');
      assert.strictEqual(t2.action, 'notify');
      sm._pushEntry(sObj, 'device', 'Kernel panic\n' + 'X'.repeat(1300) + 'TAIL_END\n');
      assert.strictEqual(t1.hitCount, 1, 'Expected Kernel panic at start of >1024 char packet to match');
      assert.strictEqual(t1.snapshots.length, 1, 'Expected snapshot action to save 1 snapshot');
      assert.ok(t1.snapshots[0].log.includes('Kernel panic'), 'Expected saved snapshot to contain Kernel panic');
      assert.strictEqual(t2.hitCount, 1, 'Expected second trigger in same packet to also match');

      // 21e. v0.7.3 Repeated trigger matches (ERR\nERR and consecutive ERR packets with cooldown_ms=0)
      const tRep = sm.addTrigger({ name: 'rep-err', sessionId: 'unit-utf8', pattern: 'ERR', action: 'notify', cooldown_ms: 0 });
      sm._pushEntry(sObj, 'device', 'ERR\nERR\n');
      sm._pushEntry(sObj, 'device', 'ERR\n');
      assert.strictEqual(tRep.hitCount, 3, `Expected 3 hits for 3 ERR occurrences, got ${tRep.hitCount}`);

      // 21h. v0.8.1 Per-session independent cooldown_scope='session'
      const sB = { ...sObj, id: 'unit-sess-b', buffer: new RingBuffer(100), seq: 0, triggerTail: '', triggerTotalChars: 0 };
      sm.sessions.set(sB.id, sB);
      const tGlobal = sm.addTrigger({ name: 'multi-err', sessionId: '*', pattern: 'MULTI_ERR', action: 'notify', cooldown_ms: 5000, cooldown_scope: 'session' });
      sm._pushEntry(sObj, 'device', 'MULTI_ERR\n');
      sm._pushEntry(sB, 'device', 'MULTI_ERR\n');
      assert.strictEqual(tGlobal.hitCount, 2, `Expected independent per-session cooldown to fire on both sessions, got ${tGlobal.hitCount}`);

      // 21i. v0.8.1 Lock trigger must NOT force-preempt existing user lock
      sm.takeControl(sB.id, { owner: 'user', reason: 'user typing in uboot' });
      const firedEvents = [];
      sm.eventBus.on('trigger_fired', (ev) => firedEvents.push(ev));
      sm.addTrigger({ name: 'lock-trig', sessionId: sB.id, pattern: 'AUTO_LOCK', action: 'lock', cooldown_ms: 0 });
      sm._pushEntry(sB, 'device', 'AUTO_LOCK\n');
      const lockEv = firedEvents.find((e) => e.name === 'lock-trig');
      assert.ok(lockEv && lockEv.matched === true && lockEv.executed === false && lockEv.reason === 'session_locked_by_user', `Expected lock trigger to be skipped when user holds lock, got ${JSON.stringify(lockEv)}`);
      assert.strictEqual(sm.get(sB.id).controlLock.owner, 'user', 'User lock must remain intact');

      // 21f. v0.7.3 UTF-8 max_bytes too small guard (must throw instead of infinite next_offset=0 loop)
      let smallBudgetErr = false;
      try {
        sm.read('unit-utf8', { after_seq: 0, mode: 'incremental', max_bytes: 2, offset: 5, format: 'text' });
      } catch (e) {
        smallBudgetErr = /too small/i.test(e.message);
      }
      assert.strictEqual(smallBudgetErr, true, 'Expected max_bytes=2 on 3-byte UTF-8 char to throw progress error');

      // 21g. v0.7.3 StringDecoder split-byte UTF-8 stream test (no replacement chars)
      const { StringDecoder } = require('string_decoder');
      const dec = new StringDecoder('utf8');
      const rawUtf8 = Buffer.from('中文测试ABC\n', 'utf8');
      let decoded = '';
      for (let i = 0; i < rawUtf8.length; i += 2) {
        decoded += dec.write(rawUtf8.subarray(i, i + 2));
      }
      decoded += dec.end();
      assert.strictEqual(decoded, '中文测试ABC\n');
    }
    console.log('[PASS] v0.7.3 Boundary tests (repeated triggers, UTF-8 min-budget guard, StringDecoder stream) OK');

    // 22. v0.7.3 Real /bin/sh PTY exec tests (explicit promptPattern, true, false, echo false, exit 127, UTF-8)
    {
      const { EventEmitter } = require('events');
      const { spawn } = require('child_process');
      const { SessionManager, RingBuffer } = require('../server/sessions');
      const sm = new SessionManager(new EventEmitter(), null, null);
      const ptyProc = spawn('python3', ['-c', 'import pty; pty.spawn(["/bin/sh", "-i"])'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PS1: 'sh-test# ', TERM: 'dumb' },
      });
      const shSess = {
        id: 'real-sh',
        name: 'real-sh',
        type: 'serial',
        status: 'connected',
        config: {},
        handle: ptyProc,
        buffer: new RingBuffer(2000),
        seq: 0,
        txBytes: 0,
        rxBytes: 0,
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        lastError: null,
        pausedForFlash: false,
        detectedShell: 'linux',
      };
      sm.sessions.set('real-sh', shSess);
      ptyProc.stdout.on('data', (d) => sm._pushEntry(shSess, 'device', d.toString('utf8')));
      await new Promise((r) => setTimeout(r, 200));
      ptyProc.stdin.write('PS1="sh-test# "\n');
      await new Promise((r) => setTimeout(r, 200));
      const ptyOpts = { shell_type: 'linux', promptPattern: 'sh-test#\\s*$', lineEnding: '\n', timeout_ms: 2000 };
      try {
        const rTrue = await sm.exec('real-sh', { command: 'true', ...ptyOpts });
        assert.strictEqual(rTrue.success, true, `rTrue failed: ${JSON.stringify(rTrue)}`);
        assert.strictEqual(rTrue.exit_code, 0);
        assert.strictEqual(rTrue.verified, true);

        const rFalse = await sm.exec('real-sh', { command: 'false', ...ptyOpts });
        assert.strictEqual(rFalse.completed, true);
        assert.strictEqual(rFalse.success, false);
        assert.strictEqual(rFalse.exit_code, 1);

        const rEchoFalse = await sm.exec('real-sh', { command: 'echo false', ...ptyOpts });
        assert.strictEqual(rEchoFalse.success, true);
        assert.strictEqual(rEchoFalse.exit_code, 0);

        const r127 = await sm.exec('real-sh', { command: "sh -c 'exit 127'", ...ptyOpts });
        assert.strictEqual(r127.success, false);
        assert.strictEqual(r127.exit_code, 127);

        const rZh = await sm.exec('real-sh', { command: 'echo "中文测试"', ...ptyOpts });
        assert.strictEqual(rZh.success, true);
        assert.ok(rZh.stdout.includes('中文测试'), `Expected 中文测试 in stdout, got: ${rZh.stdout}`);
      } finally {
        ptyProc.kill('SIGKILL');
      }
    }
    console.log('[PASS] v0.7.3 Real /bin/sh PTY exec (true/false/echo false/exit 127/UTF-8) OK');

    // 23. v0.8.0 boardpilot_snapshot & RingBuffer wraparound
    const snap = await mcpCall('boardpilot_snapshot', { sessionId: 'demo-uart0', logLines: 30 });
    assert.strictEqual(snap.ok, true);
    assert.ok(snap.activeProject, 'Expected activeProject in snapshot');
    assert.ok(Array.isArray(snap.sessions) && snap.sessions.length >= 1);
    assert.ok(snap.diagnostics && snap.diagnostics.health, 'Expected diagnostics in snapshot');
    assert.ok(typeof snap.recentLogs === 'string');

    const { RingBuffer } = require('../server/sessions');
    const rb = new RingBuffer(100);
    for (let i = 1; i <= 500; i++) rb.push({ seq: i, text: `msg-${i}\n` });
    assert.strictEqual(rb.length, 100);
    assert.strictEqual(rb.first().seq, 401);
    assert.strictEqual(rb.last().seq, 500);
    const sliced = rb.sliceAfterSeq(495);
    assert.strictEqual(sliced.length, 5);
    assert.strictEqual(sliced[0].seq, 496);
    console.log('[PASS] v0.8.0 boardpilot_snapshot & RingBuffer O(1) wraparound/sliceAfterSeq OK');

    // Test Quick Macros add/edit/delete persistence
    const origProj = (await req('/api/projects')).projects.find((p) => p.id === 'demo-mcu');
    const origMacros = origProj.macros || [];
    const customMacro = { label: 'Check Ver', cmd: 'version\nstatus', lineEnding: '\r\n', hex: false, delayMs: 100 };
    const updatedProj = await req('/api/projects/demo-mcu', {
      method: 'PUT',
      body: JSON.stringify({ macros: [...origMacros, customMacro] }),
    });
    assert.ok(updatedProj.macros.some((m) => m.label === 'Check Ver' && m.cmd === 'version\nstatus'));
    await req('/api/projects/demo-mcu', {
      method: 'PUT',
      body: JSON.stringify({ macros: origMacros }),
    });
    console.log('[PASS] Quick Macros add/edit/delete persistence OK');

    // Test temporary Disconnect (release port while keeping tab & logs) -> Reconnect
    const discRes = await req('/api/sessions/demo-uart0/disconnect', { method: 'POST', body: JSON.stringify({ reason: 'flash tool' }) });
    assert.strictEqual(discRes.status, 'disconnected');
    const baudWhileDown = await req('/api/sessions/demo-uart0/baudrate', { method: 'POST', body: JSON.stringify({ baudRate: 921600 }) });
    assert.strictEqual(baudWhileDown.status, 'disconnected', 'Changing baud while disconnected should keep port released');
    assert.strictEqual(baudWhileDown.config.baudRate, 921600);
    const logsWhileDown = await req('/api/sessions/demo-uart0/read?maxEntries=50');
    assert.ok(logsWhileDown.entries.length > 0, 'Logs must be preserved while disconnected');
    const reconnRes = await mcpCall('boardpilot_disconnect', { sessionId: 'demo-uart0', action: 'reconnect' });
    assert.strictEqual(reconnRes.status, 'connected');
    const mcpDisc = await mcpCall('boardpilot_disconnect', { sessionId: 'demo-uart0', action: 'disconnect' });
    assert.strictEqual(mcpDisc.status, 'disconnected');
    await mcpCall('boardpilot_disconnect', { sessionId: 'demo-uart0', action: 'reconnect' });
    console.log('[PASS] Temporary Disconnect (port release + keep logs) & Reconnect OK');

    // Test Feature 1: Raw binary HEX capture (hexframe -> aa550104123456780d0a)
    const preHexSeq = (await req('/api/sessions/demo-uart0/read?maxEntries=1')).lastSeq;
    await req('/api/sessions/demo-uart0/send', {
      method: 'POST',
      body: JSON.stringify({ data: 'hexframe', lineEnding: '\r\n' }),
    });
    await new Promise((r) => setTimeout(r, 150));
    const hexEntries = (await req(`/api/sessions/demo-uart0/read?sinceSeq=${preHexSeq}`)).entries;
    assert.ok(
      hexEntries.some((e) => e.source === 'device' && e.hex === 'aa550104123456780d0a'),
      `Expected raw hex entry aa550104123456780d0a, got ${JSON.stringify(hexEntries)}`
    );
    console.log('[PASS] Feature #1: Raw binary HEX receive capture OK');

    // Test Feature 2: Custom Keyword Regex Highlighting persistence
    const origSet = await req('/api/settings');
    const origHighlights = origSet.highlights || [];
    const customHl = [...origHighlights, { id: 'hl-custom-test', pattern: 'BME280|i2c0', color: 'cyan', bold: true, enabled: true }];
    const savedHl = await req('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ highlights: customHl }),
    });
    assert.ok(savedHl.highlights.some((h) => h.id === 'hl-custom-test' && h.color === 'cyan'));
    await req('/api/settings', { method: 'PUT', body: JSON.stringify({ highlights: origHighlights }) });
    console.log(`[PASS] Feature #2: Custom Keyword Regex Highlighting (${savedHl.highlights.length} rules) OK`);

    // Test Feature 5: Periodic Auto-Repeat Send (maxCount=3 auto-stops)
    const prePerSeq = (await req('/api/sessions/demo-uart0/read?maxEntries=1')).lastSeq;
    const perStart = await req('/api/sessions/demo-uart0/periodic/start', {
      method: 'POST',
      body: JSON.stringify({ data: 'status', intervalMs: 100, maxCount: 3, lineEnding: '\r\n' }),
    });
    assert.strictEqual(perStart.periodic.active, true);
    await new Promise((r) => setTimeout(r, 480));
    const sessionsAfterPer = (await req('/api/sessions')).sessions.find((s) => s.id === 'demo-uart0');
    assert.strictEqual(sessionsAfterPer.periodic.active, false, 'Periodic send should auto-stop after maxCount=3');
    const perEntries = (await req(`/api/sessions/demo-uart0/read?sinceSeq=${prePerSeq}`)).entries;
    const statusReplies = perEntries.filter((e) => e.source === 'device' && e.text.includes('[STATUS]'));
    assert.ok(statusReplies.length >= 3, `Expected >=3 periodic status replies, got ${statusReplies.length}`);
    console.log(`[PASS] Feature #5: Periodic Auto-Repeat Send (3/3 sent & auto-stopped) OK`);

    // Test Feature 9: XMODEM-1K, YMODEM & ZMODEM binary file transfers
    const binPayload = Buffer.alloc(2500);
    for (let i = 0; i < binPayload.length; i++) binPayload[i] = i & 0xff;
    const yRes = await req('/api/sessions/demo-uart0/transfer/send', {
      method: 'POST',
      body: JSON.stringify({
        protocol: 'ymodem',
        filename: 'test_fw.bin',
        contentBase64: binPayload.toString('base64'),
        preCmd: 'loady 0x80000000',
      }),
    });
    assert.strictEqual(yRes.status, 'completed');
    assert.strictEqual(yRes.transferredBytes, 2500);

    const xRes = await req('/api/sessions/demo-uart0/transfer/send', {
      method: 'POST',
      body: JSON.stringify({
        protocol: 'xmodem-1k',
        filename: 'small.bin',
        contentBase64: binPayload.subarray(0, 300).toString('base64'),
        preCmd: 'loadx',
      }),
    });
    assert.strictEqual(xRes.status, 'completed');

    const zRes = await req('/api/sessions/demo-uart0/transfer/send', {
      method: 'POST',
      body: JSON.stringify({
        protocol: 'zmodem',
        filename: 'linux_app.bin',
        contentBase64: binPayload.subarray(0, 1500).toString('base64'),
        preCmd: 'rz',
      }),
    });
    assert.strictEqual(zRes.status, 'completed');

    const mcpXfer = await mcpCall('boardpilot_transfer_file', {
      sessionId: 'demo-uart0',
      direction: 'send',
      protocol: 'ymodem',
      filePath: 'src/config.h',
      preCmd: 'loady',
    });
    assert.strictEqual(mcpXfer.status, 'completed');
    console.log('[PASS] Feature #9: YMODEM (2500B), XMODEM-1K (300B), ZMODEM (1500B) & MCP boardpilot_transfer_file OK');

    // Test Windows CLI shim resolution (prevents spawn ...\npm\codex ENOENT -4058)
    const { pickBestBinaryCandidate, resolveSpawnCommand } = require('../server/chat');
    const winChosen = pickBestBinaryCandidate(
      ['C:\\Users\\demo\\AppData\\Roaming\\npm\\codex', 'C:\\Users\\demo\\AppData\\Roaming\\npm\\codex.cmd'],
      'win32'
    );
    assert.strictEqual(winChosen, 'C:\\Users\\demo\\AppData\\Roaming\\npm\\codex.cmd');
    const os = require('os');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-shim-'));
    try {
      const jsFile = path.join(tmpDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      fs.mkdirSync(path.dirname(jsFile), { recursive: true });
      fs.writeFileSync(jsFile, '// stub\n', 'utf8');
      const cmdFile = path.join(tmpDir, 'codex.cmd');
      fs.writeFileSync(
        cmdFile,
        '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
        'utf8'
      );
      const spec = resolveSpawnCommand(path.join(tmpDir, 'codex'), ['exec', '--json', 'hello'], {}, 'win32');
      assert.strictEqual(spec.shell, false);
      assert.strictEqual(spec.args[0], jsFile);
      assert.strictEqual(spec.args[1], 'exec');

      // Also verify %~dp0 without closing % and extensionless $basedir sh shim fallback
      fs.unlinkSync(cmdFile);
      const shFile = path.join(tmpDir, 'codex');
      fs.writeFileSync(shFile, '#!/bin/sh\nexec node "$basedir/node_modules/@openai/codex/bin/codex.js" "$@"\n', 'utf8');
      const specSh = resolveSpawnCommand(shFile, ['exec', 'hi'], {}, 'win32');
      assert.strictEqual(specSh.shell, false);
      assert.strictEqual(specSh.args[0], jsFile);

      fs.writeFileSync(cmdFile, '@ECHO off\r\nnode "%~dp0node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n', 'utf8');
      const specDp0 = resolveSpawnCommand(cmdFile, ['exec', 'hi'], {}, 'win32');
      assert.strictEqual(specDp0.shell, false);
      assert.strictEqual(specDp0.args[0], jsFile);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    console.log('[PASS] Windows npm .cmd shim resolution (prevents ENOENT -4058) OK');

    // 32. Standard MCP Streamable HTTP compliance (initialize, 202 notification, 405 GET, batch, 204 DELETE)
    const initHttpRes = await fetch(`${BASE_URL}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3201,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'dsh-test-client', version: '0.1.0' },
        },
      }),
    });
    assert.strictEqual(initHttpRes.status, 200);
    const mcpSid = initHttpRes.headers.get('mcp-session-id');
    assert.ok(mcpSid && mcpSid.length > 8, 'initialize must return Mcp-Session-Id header');
    const initHttpBody = await initHttpRes.json();
    assert.strictEqual(initHttpBody.result.protocolVersion, '2025-03-26');

    const notifRes = await fetch(`${BASE_URL}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': mcpSid,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.strictEqual(notifRes.status, 202, 'Streamable HTTP notifications must return 202 Accepted');

    const getMcpRes = await fetch(`${BASE_URL}/mcp`, { method: 'GET' });
    assert.strictEqual(getMcpRes.status, 405, 'GET /mcp without SSE must return 405 Method Not Allowed');
    assert.ok((getMcpRes.headers.get('allow') || '').includes('POST'));

    const batchRes = await fetch(`${BASE_URL}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': mcpSid },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 3202, method: 'ping' },
        { jsonrpc: '2.0', id: 3203, method: 'tools/list' },
      ]),
    });
    assert.strictEqual(batchRes.status, 200);
    const batchBody = await batchRes.json();
    assert.ok(Array.isArray(batchBody) && batchBody.length === 2);
    const defaultToolCount = batchBody[1].result.tools.length;
    assert.ok(
      defaultToolCount >= 18 && defaultToolCount <= 28,
      `Expected slim default tools/list (18-28), got ${defaultToolCount}`
    );
    assert.ok(
      batchBody[1].result.tools.some((t) => t.name === 'boardpilot_open_workbench'),
      'Expected boardpilot_open_workbench in slim default tools/list'
    );
    const legacyAliasRes = await fetch(`${BASE_URL}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': mcpSid },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3204, method: 'tools/call', params: { name: 'boardpilot_list_sessions', arguments: {} } }),
    });
    const legacyAliasBody = await legacyAliasRes.json();
    assert.strictEqual(legacyAliasBody.result?.isError, false, 'Legacy alias boardpilot_list_sessions must stay callable');

    const prevFullEnv = process.env.BOARDPILOT_MCP_FULL_TOOLS;
    try {
      const { EventEmitter } = require('events');
      const { McpDispatcher } = require('../server/mcp-handler');
      const disp = new McpDispatcher({ eventBus: new EventEmitter() });
      process.env.BOARDPILOT_MCP_FULL_TOOLS = '1';
      const fullBody = await disp.handleJsonRpc({ jsonrpc: '2.0', id: 3205, method: 'tools/list' });
      assert.ok(fullBody.result.tools.length >= 60, `Expected >=60 tools with BOARDPILOT_MCP_FULL_TOOLS=1, got ${fullBody.result.tools.length}`);
    } finally {
      if (prevFullEnv === undefined) delete process.env.BOARDPILOT_MCP_FULL_TOOLS;
      else process.env.BOARDPILOT_MCP_FULL_TOOLS = prevFullEnv;
    }

    const delMcpRes = await fetch(`${BASE_URL}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': mcpSid },
    });
    assert.strictEqual(delMcpRes.status, 204);
    console.log('[PASS] Standard MCP Streamable HTTP compliance OK');

    // 33. DeepSeek Harness (dsh) MCP config, /api/mcp/link-dsh, and YAML patch preservation
    const mcpInfo = await req('/api/mcp/info');
    assert.ok(mcpInfo.dshStdioYaml.includes("'@deepseek-ai/dsh-mcp-client'"));
    assert.ok(mcpInfo.dshStdioYaml.includes('transport: stdio'));
    assert.ok(mcpInfo.dshHttpYaml.includes('transport: streamable-http'));
    assert.ok(mcpInfo.dshHttpYaml.includes('/mcp'));
    assert.ok(mcpInfo.dshSelfInstallPrompt.includes('cordis.patch.yml'));
    assert.ok(Array.isArray(mcpInfo.networkUrls));

    const tmpDshHome = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bp-dsh-test-'));
    try {
      // Seed an existing unrelated plugin entry in web/cordis.patch.yml to verify preservation
      const webPatch = path.join(tmpDshHome, 'profiles', 'web', 'cordis.patch.yml');
      fs.mkdirSync(path.dirname(webPatch), { recursive: true });
      fs.writeFileSync(
        webPatch,
        "- insert:\n    id: mcp-existing\n    name: '@deepseek-ai/dsh-mcp-client'\n    config:\n      serverName: existing\n      transport: stdio\n      command: echo\n",
        'utf8'
      );

      const linkStdio = await req('/api/mcp/link-dsh', {
        method: 'POST',
        body: JSON.stringify({
          transport: 'stdio',
          dshHome: tmpDshHome,
        }),
      });
      assert.strictEqual(linkStdio.ok, true);
      assert.strictEqual(linkStdio.transport, 'stdio');
      assert.ok(fs.existsSync(path.join(tmpDshHome, 'skills', 'boardpilot-debug', 'SKILL.md')));

      const webAfterStdio = fs.readFileSync(webPatch, 'utf8');
      assert.ok(webAfterStdio.includes('id: mcp-existing'), 'existing DSH plugin entry must be preserved');
      assert.ok(webAfterStdio.includes('id: mcp-boardpilot'));
      assert.ok(webAfterStdio.includes('transport: stdio'));

      // Switch to streamable-http and ensure mcp-boardpilot is replaced cleanly without duplicating
      const linkHttp = await req('/api/mcp/link-dsh', {
        method: 'POST',
        body: JSON.stringify({
          transport: 'streamable-http',
          dshHome: tmpDshHome,
          serverUrl: 'http://192.168.1.50:3456',
        }),
      });
      assert.strictEqual(linkHttp.transport, 'streamable-http');
      const webAfterHttp = fs.readFileSync(webPatch, 'utf8');
      assert.ok(webAfterHttp.includes('id: mcp-existing'), 'existing DSH plugin entry still preserved');
      assert.strictEqual((webAfterHttp.match(/id: mcp-boardpilot/g) || []).length, 1, 'no duplicate mcp-boardpilot blocks');
      assert.ok(webAfterHttp.includes("url: 'http://192.168.1.50:3456/mcp'"));
      assert.ok(fs.existsSync(path.join(tmpDshHome, 'profiles', 'headless', 'cordis.patch.yml')));
    } finally {
      fs.rmSync(tmpDshHome, { recursive: true, force: true });
    }
    console.log('[PASS] DeepSeek Harness (dsh) MCP auto-link & YAML preservation OK');

    // 34. DeepSeek Harness (dsh) built-in AI Chat provider & NDJSON stream parser
    const dshChatOverview = await req('/api/chat');
    assert.ok(dshChatOverview.providers.dsh, 'dsh provider must be listed');
    assert.ok(Array.isArray(dshChatOverview.providers.dsh.models) && dshChatOverview.providers.dsh.models.length >= 2);
    const dshThread = await req('/api/chat/threads', {
      method: 'POST',
      body: JSON.stringify({
        title: 'DSH Smoke Thread',
        provider: 'dsh',
        model: 'deepseek-chat',
      }),
    });
    assert.strictEqual(dshThread.provider, 'dsh');
    assert.strictEqual(dshThread.model, 'deepseek-chat');
    await req(`/api/chat/threads/${dshThread.id}`, { method: 'DELETE' });

    const { parseProviderJsonLine } = require('../server/chat');
    assert.strictEqual(
      parseProviderJsonLine('dsh', JSON.stringify({ type: 'session', sessionId: 'session-abc123' })).threadId,
      'session-abc123'
    );
    assert.strictEqual(
      parseProviderJsonLine('dsh', JSON.stringify({ type: 'tool_call', name: 'mcp__boardpilot__boardpilot_read' })).toolEvent,
      'tool: mcp__boardpilot__boardpilot_read'
    );
    assert.strictEqual(
      parseProviderJsonLine('dsh', JSON.stringify({ type: 'text_delta', delta: 'Board booted.' })).text,
      'Board booted.'
    );
    assert.strictEqual(
      parseProviderJsonLine('dsh', JSON.stringify({ type: 'result', text: 'SYSTEM_READY verified' })).finalText,
      'SYSTEM_READY verified'
    );
    console.log('[PASS] DeepSeek Harness (dsh) AI Chat provider & NDJSON parser OK');

    // 35. Codex model_cache.json probing, non-interactive exec/resume flags & Windows agy.exe path discovery
    const {
      probeModelsForCodex,
      buildCodexExecArgs,
      getExtraBinaryPaths,
      DEFAULT_MODELS,
    } = require('../server/chat');
    assert.ok(
      !DEFAULT_MODELS.codex.some((m) => m.id === 'gpt-5.3-codex' || m.id === 'gpt-5.4'),
      'retired GPT-5.x Codex models must not remain in defaults'
    );
    assert.ok(DEFAULT_MODELS.codex.some((m) => m.id === 'gpt-6.2-sol'));

    const tmpCodexHome = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bp-codex-test-'));
    try {
      fs.writeFileSync(path.join(tmpCodexHome, 'config.toml'), 'model = "gpt-6.2-sol"\n\n[mcp_servers.boardpilot]\n', 'utf8');
      fs.writeFileSync(
        path.join(tmpCodexHome, 'models_cache.json'),
        JSON.stringify({
          models: [
            { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra', priority: 1 },
            { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', priority: 2 },
            { slug: 'legacy-hidden', display_name: 'Hidden', visibility: 'hide', priority: 3 },
          ],
        }),
        'utf8'
      );
      const probed = probeModelsForCodex(null, tmpCodexHome);
      assert.strictEqual(probed[0].id, '');
      assert.ok(probed[0].label.includes('gpt-6.2-sol'));
      assert.strictEqual(probed[1].id, 'gpt-6.3-astra');
      assert.strictEqual(probed[2].id, 'gpt-6.2-sol');
      assert.ok(!probed.some((m) => m.id === 'legacy-hidden'));
    } finally {
      fs.rmSync(tmpCodexHome, { recursive: true, force: true });
    }

    const freshCodexArgs = buildCodexExecArgs({ model: 'gpt-6.2-sol' });
    assert.ok(freshCodexArgs.includes('approval_policy="never"'));
    assert.strictEqual(freshCodexArgs[freshCodexArgs.length - 1], '-');
    const resumeCodexArgs = buildCodexExecArgs({ model: 'gpt-6.2-sol', externalThreadId: 'thr_123' });
    assert.ok(resumeCodexArgs.indexOf('--sandbox') < resumeCodexArgs.indexOf('resume'));
    assert.ok(resumeCodexArgs.includes('approval_policy="never"'));
    assert.strictEqual(resumeCodexArgs[resumeCodexArgs.length - 2], 'thr_123');
    assert.strictEqual(resumeCodexArgs[resumeCodexArgs.length - 1], '-');

    const winAgyPaths = getExtraBinaryPaths('agy', 'win32', 'C:\\Users\\demo', {
      LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
      APPDATA: 'C:\\Users\\demo\\AppData\\Roaming',
    });
    assert.ok(
      winAgyPaths.some((p) => p.replace(/\\/g, '/').endsWith('/AppData/Local/agy/bin/agy.exe')),
      'must search %LOCALAPPDATA%\\agy\\bin\\agy.exe on Windows'
    );

    assert.strictEqual(
      parseProviderJsonLine('codex', JSON.stringify({ type: 'turn.failed', error: { message: 'Model unsupported' } })).error,
      'Model unsupported'
    );
    assert.strictEqual(
      parseProviderJsonLine('agy', JSON.stringify({ step_type: 'tool', tool_name: 'boardpilot_read' })).toolEvent,
      'tool: boardpilot_read'
    );
    assert.strictEqual(
      parseProviderJsonLine('agy', JSON.stringify({ step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Hello' })).text,
      'Hello'
    );
    console.log('[PASS] Codex model probing, non-interactive exec/resume flags & Windows agy.exe path OK');

    // 36. agy/dsh model probing, stream-json/patch CLI args, nested parser & ChatManager queue/interrupt
    {
      const { EventEmitter } = require('events');
      const {
        ChatManager,
        parseAgyModelsOutput,
        probeModelsForDsh,
        buildAgyExecArgs,
        buildDshExecArgs,
        DEFAULT_MODELS: DM,
      } = require('../server/chat');

      assert.ok(DM.agy.some((m) => m.id === 'gemini-pro-orchestrator'));
      assert.ok(DM.agy.some((m) => m.id === 'claude-opus-5-5'));
      assert.ok(DM.dsh.some((m) => m.id === 'deepseek-flash'));

      // agy models JSON & plain-text table parsing
      const agyJsonParsed = parseAgyModelsOutput(JSON.stringify({
        models: [
          { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
          { slug: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' },
        ],
      }));
      assert.strictEqual(agyJsonParsed.length, 2);
      assert.strictEqual(agyJsonParsed[0].id, 'gemini-4-neon');
      assert.strictEqual(agyJsonParsed[1].id, 'claude-opus-5-5');

      const agyTextParsed = parseAgyModelsOutput([
        'MODEL                  NAME',
        '---------------------  ----------------------',
        'gemini-4-neon-high     Gemini 4 Neon (High)',
        'claude-opus-5-5        Claude Opus 5.5',
        '- gemini-helium-xhigh  Gemini Helium (Extra)',
      ].join('\n'));
      assert.strictEqual(agyTextParsed.length, 3, `Unexpected agy text parse: ${JSON.stringify(agyTextParsed)}`);
      assert.strictEqual(agyTextParsed[0].id, 'gemini-4-neon-high');
      assert.strictEqual(agyTextParsed[0].label, 'Gemini 4 Neon (High)');
      assert.strictEqual(agyTextParsed[1].id, 'claude-opus-5-5');
      assert.strictEqual(agyTextParsed[2].id, 'gemini-helium-xhigh');

      // dsh Cordis YAML model probing
      const tmpDshProbe = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bp-dsh-probe-'));
      try {
        const patchFile = path.join(tmpDshProbe, 'profiles', 'web', 'cordis.patch.yml');
        fs.mkdirSync(path.dirname(patchFile), { recursive: true });
        fs.writeFileSync(
          patchFile,
          [
            "- id: agent-default-model",
            "  name: '@deepseek-ai/dsh-agent-default-model'",
            "  config:",
            "    provider: deepseek-official",
            "    model: deepseek-v4-pro",
            "- id: custom-provider",
            "  config:",
            "    models:",
            "      - id: my-custom-r1",
            "        name: My Custom R1",
          ].join('\n'),
          'utf8'
        );
        const dshModels = probeModelsForDsh(tmpDshProbe);
        assert.ok(dshModels[0].label.includes('deepseek-v4-pro'), `Expected auto label to show configured default, got ${dshModels[0].label}`);
        assert.ok(dshModels.some((m) => m.id === 'deepseek-flash'));
        assert.ok(dshModels.some((m) => m.id === 'deepseek-v4-pro'));
        assert.ok(dshModels.some((m) => m.id === 'deepseek-v4-flash'));
        assert.ok(dshModels.some((m) => m.id === 'my-custom-r1'));
      } finally {
        fs.rmSync(tmpDshProbe, { recursive: true, force: true });
      }

      // buildAgyExecArgs & buildDshExecArgs (no --model flag on dsh!)
      const agyArgs = buildAgyExecArgs({ model: 'gemini-4-neon', externalThreadId: 'conv-42' });
      assert.deepStrictEqual(agyArgs, [
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--dangerously-skip-permissions',
        '--model', 'gemini-4-neon',
        '--conversation', 'conv-42',
      ]);
      assert.deepStrictEqual(buildAgyExecArgs({ skipPermissions: false }), [
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
      ]);
      const dshArgs = buildDshExecArgs({ externalThreadId: 'session-99', patchPath: '/tmp/override.yml' });
      assert.deepStrictEqual(dshArgs, [
        '--profile', 'headless',
        '--patch', '/tmp/override.yml',
        '--json',
        '--approval-policy', 'never',
        '--session-id', 'session-99',
        '-',
      ]);
      assert.ok(!dshArgs.includes('--model'), 'dsh headless must never receive --model');

      // Nested agy stream-json & dsh final.reason parsing
      assert.strictEqual(
        parseProviderJsonLine('agy', JSON.stringify({ event: 'init', conversation_id: 'conv-init-1' })).threadId,
        'conv-init-1'
      );
      const toolActive = parseProviderJsonLine('agy', JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: 'conv-init-1', state: 'ACTIVE', step_type: 'tool', tool_name: 'boardpilot_read' },
      }));
      assert.strictEqual(toolActive.toolEvent, undefined, 'ACTIVE tool step_update should not emit duplicate chip');
      const toolDone = parseProviderJsonLine('agy', JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: 'conv-init-1', state: 'DONE', step_type: 'tool', tool_name: 'boardpilot_read' },
      }));
      assert.strictEqual(toolDone.toolEvent, 'tool: boardpilot_read');
      const deltaNested = parseProviderJsonLine('agy', JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: 'conv-init-1', state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Hi!' },
      }));
      assert.strictEqual(deltaNested.text, 'Hi!');
      const resOk = parseProviderJsonLine('agy', JSON.stringify({
        event: 'result',
        result: { conversation_id: 'conv-init-1', status: 'SUCCESS', response: 'Done.' },
      }));
      assert.strictEqual(resOk.finalText, 'Done.');
      assert.strictEqual(resOk.error, null);
      const resErr = parseProviderJsonLine('agy', JSON.stringify({
        event: 'result',
        result: { conversation_id: 'conv-init-1', status: 'ERROR', error: 'Quota exceeded' },
      }));
      assert.strictEqual(resErr.error, 'Quota exceeded');
      const dshReasonErr = parseProviderJsonLine('dsh', JSON.stringify({
        type: 'final',
        sessionId: 'session-err',
        reason: { kind: 'aborted', message: 'User aborted' },
      }));
      assert.strictEqual(dshReasonErr.error, 'User aborted');

      // Live ChatManager Queue + Remove + Auto-Drain + Interrupt test
      const chatsFilePath = path.join(__dirname, '..', 'data', 'chats.json');
      const hadChatsFile = fs.existsSync(chatsFilePath);
      const origChatsContent = hadChatsFile ? fs.readFileSync(chatsFilePath, 'utf8') : null;
      const fakeDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bp-fake-cli-'));
      const fakeBin = path.join(fakeDir, 'fake-agy');
      fs.writeFileSync(
        fakeBin,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
const convIdx = args.indexOf('--conversation');
const convId = convIdx >= 0 ? args[convIdx + 1] : 'conv-smoke-1';
let buf = '';
process.stdin.on('data', (c) => buf += c.toString('utf8'));
process.stdin.on('end', () => {
  const line = JSON.parse(buf.trim());
  const text = line.message.content || '';
  console.log(JSON.stringify({ event: 'init', conversation_id: convId }));
  const emitAndExit = (label) => {
    console.log(JSON.stringify({
      event: 'step_update',
      step_update: { conversation_id: convId, state: 'DONE', step_type: 'agent_response', text_delta: label }
    }));
    console.log(JSON.stringify({
      event: 'result',
      result: { conversation_id: convId, status: 'SUCCESS', response: label }
    }));
    process.exit(0);
  };
  if (text.includes('SLOW_TURN')) {
    const t = setTimeout(() => emitAndExit('SLOW_DONE:' + convId), 1200);
    process.on('SIGTERM', () => { clearTimeout(t); process.exit(143); });
  } else if (text.includes('QUEUE_KEEP')) {
    setTimeout(() => emitAndExit('KEEP_DONE:' + convId), 60);
  } else if (text.includes('INTERRUPT_NOW')) {
    setTimeout(() => emitAndExit('INT_DONE:' + convId), 60);
  } else {
    emitAndExit('ECHO:' + convId);
  }
});
`,
        { mode: 0o755 }
      );

      try {
        const eb = new EventEmitter();
        const doneMsgs = [];
        eb.on('chat_done', ({ assistantMsg }) => doneMsgs.push(assistantMsg));
        const cm = new ChatManager({
          eventBus: eb,
          projectManager: { getActive: () => null },
          sessionManager: { list: () => [] },
          serverUrl: BASE_URL,
        });
        cm.providers.agy = { id: 'agy', name: 'Fake AGY', available: true, binary: fakeBin, models: DM.agy };
        const thr = cm.createThread({ title: 'Queue Test', provider: 'agy' });

        // 1. Start slow turn, queue two items, remove first, verify second auto-drains with resumed convId
        const r1 = await cm.sendMessage(thr.id, { text: 'SLOW_TURN' });
        assert.strictEqual(r1.queued, false);
        const rDrop = await cm.sendMessage(thr.id, { text: 'QUEUE_DROP' });
        assert.strictEqual(rDrop.queued, true);
        const rKeep = await cm.sendMessage(thr.id, { text: 'QUEUE_KEEP' });
        assert.strictEqual(rKeep.queued, true);
        cm.removeQueuedMessage(thr.id, rDrop.item.id);
        assert.strictEqual(cm.getOverview().threads.find((x) => x.id === thr.id).queue.length, 1);

        const waitUntil = async (fn, ms = 4000) => {
          const end = Date.now() + ms;
          while (Date.now() < end) {
            if (fn()) return true;
            await new Promise((r) => setTimeout(r, 30));
          }
          return false;
        };

        assert.ok(await waitUntil(() => doneMsgs.length >= 2), `Expected 2 completed turns after auto-drain, got ${doneMsgs.length}`);
        assert.strictEqual(doneMsgs[0].status, 'done');
        assert.strictEqual(doneMsgs[0].text, 'SLOW_DONE:conv-smoke-1');
        assert.strictEqual(doneMsgs[1].status, 'done');
        assert.strictEqual(doneMsgs[1].text, 'KEEP_DONE:conv-smoke-1');
        assert.strictEqual(thr.externalThreadId, 'conv-smoke-1');

        // 2. Start another slow turn and interrupt immediately with INTERRUPT_NOW
        doneMsgs.length = 0;
        await cm.sendMessage(thr.id, { text: 'SLOW_TURN' });
        await new Promise((r) => setTimeout(r, 80));
        const rInt = await cm.sendMessage(thr.id, { text: 'INTERRUPT_NOW', mode: 'interrupt' });
        assert.strictEqual(rInt.queued, true);
        assert.strictEqual(rInt.interrupting, true);
        assert.ok(await waitUntil(() => doneMsgs.length >= 2), `Expected stopped turn + interrupted turn, got ${doneMsgs.length}`);
        assert.strictEqual(doneMsgs[0].status, 'stopped', `Expected first turn to be stopped, got ${doneMsgs[0].status}`);
        assert.strictEqual(doneMsgs[1].status, 'done');
        assert.strictEqual(doneMsgs[1].text, 'INT_DONE:conv-smoke-1');
      } finally {
        fs.rmSync(fakeDir, { recursive: true, force: true });
        if (hadChatsFile) {
          fs.writeFileSync(chatsFilePath, origChatsContent, 'utf8');
        } else if (fs.existsSync(chatsFilePath)) {
          fs.unlinkSync(chatsFilePath);
        }
      }
      console.log('[PASS] agy/dsh model probing, CLI args, nested parser & ChatManager queue/interrupt/auto-drain OK');
    }

    // 37. Regression tests: agy IDE launcher detection, agy exit-0 error/empty output, Codex multi-message & tool dedup, user copy button
    {
      const { EventEmitter } = require('events');
      const {
        ChatManager,
        isAntigravityIdeLauncher,
        parseProviderJsonLine: parseLine37,
        DEFAULT_MODELS: DM37,
      } = require('../server/chat');

      assert.strictEqual(
        isAntigravityIdeLauncher('C:\\Users\\24641\\AppData\\Local\\Programs\\Antigravity\\bin\\agy.cmd', 'win32'),
        true
      );
      assert.strictEqual(
        isAntigravityIdeLauncher('C:\\Users\\24641\\AppData\\Local\\Programs\\Antigravity\\bin\\agy.exe', 'win32'),
        true
      );
      assert.strictEqual(
        isAntigravityIdeLauncher('C:\\Program Files\\Antigravity\\bin\\agy.exe', 'win32'),
        true
      );
      assert.strictEqual(
        isAntigravityIdeLauncher('/Applications/Antigravity.app/Contents/Resources/app/bin/agy', 'darwin'),
        true
      );
      assert.strictEqual(
        isAntigravityIdeLauncher('C:\\Users\\24641\\AppData\\Local\\agy\\bin\\agy.exe', 'win32'),
        false
      );

      const tmpIdeDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bp-ide-check-'));
      try {
        const fakeIdeCmd = path.join(tmpIdeDir, 'agy.cmd');
        fs.writeFileSync(fakeIdeCmd, '@echo off\r\n"%~dp0..\\Antigravity.exe" %*\r\n', 'utf8');
        assert.strictEqual(isAntigravityIdeLauncher(fakeIdeCmd, 'win32'), true);

        const customBinDir = path.join(tmpIdeDir, 'bin');
        fs.mkdirSync(customBinDir, { recursive: true });
        fs.writeFileSync(path.join(tmpIdeDir, 'Antigravity.exe'), '', 'utf8');
        const customAgyExe = path.join(customBinDir, 'agy.exe');
        fs.writeFileSync(customAgyExe, '', 'utf8');
        assert.strictEqual(isAntigravityIdeLauncher(customAgyExe, 'win32'), true);
      } finally {
        fs.rmSync(tmpIdeDir, { recursive: true, force: true });
      }

      const agyCanceled = parseLine37(
        'agy',
        JSON.stringify({ event: 'result', result: { status: 'CANCELED', response: '' } })
      );
      assert.ok(agyCanceled.error && /CANCELED/i.test(agyCanceled.error), `Expected CANCELED error, got ${JSON.stringify(agyCanceled)}`);

      const agyDenied = parseLine37(
        'agy',
        JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', denied_actions: ['run_command'] } })
      );
      assert.ok(agyDenied.error && /run_command/.test(agyDenied.error), `Expected denied_actions error, got ${JSON.stringify(agyDenied)}`);

      const agyTopDenied = parseLine37(
        'agy',
        JSON.stringify({ event: 'result', status: 'SUCCESS', response: '', denied_actions: ['boardpilot_read'] })
      );
      assert.ok(agyTopDenied.error && /boardpilot_read/.test(agyTopDenied.error), `Expected top-level denied_actions error, got ${JSON.stringify(agyTopDenied)}`);

      const agyArrayResp = parseLine37(
        'agy',
        JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: [{ type: 'text', text: 'hello' }, { type: 'text', text: ' world' }] } })
      );
      assert.strictEqual(agyArrayResp.finalText, 'hello world');
      assert.strictEqual(agyArrayResp.error, null);

      // Live ChatManager checks: Codex multi-message + tool dedup, AGY exit-0 error, AGY exit-0 empty output
      const chatsFilePath = path.join(__dirname, '..', 'data', 'chats.json');
      const hadChatsFile = fs.existsSync(chatsFilePath);
      const origChatsContent = hadChatsFile ? fs.readFileSync(chatsFilePath, 'utf8') : null;
      const fakeDir37 = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bp-reg37-'));
      const fakeCodex = path.join(fakeDir37, 'fake-codex');
      const fakeAgyErr = path.join(fakeDir37, 'fake-agy-err');
      const fakeAgyEmpty = path.join(fakeDir37, 'fake-agy-empty');
      const fakeAgyJsonEmpty = path.join(fakeDir37, 'fake-agy-json-empty');

      fs.writeFileSync(
        fakeCodex,
        `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-codex-multi' }));
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: '我会先读取串口日志。' } }));
  console.log(JSON.stringify({ type: 'item.started', item: { id: 'item_cmd_1', type: 'command_execution', command: 'Get-Content logs/app.log' } }));
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'item_cmd_1', type: 'command_execution', command: 'Get-Content logs/app.log' } }));
  console.log(JSON.stringify({ type: 'item.started', item: { id: 'item_mcp_1', type: 'mcp_tool_call', tool: 'boardpilot_read' } }));
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'item_mcp_1', type: 'mcp_tool_call', tool: 'boardpilot_read' } }));
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: '发现 I2C NACK 错误，建议降频到 400kHz。' } }));
  console.log(JSON.stringify({ type: 'turn.completed' }));
  process.exit(0);
});
`,
        { mode: 0o755 }
      );
      fs.writeFileSync(
        fakeAgyErr,
        `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ event: 'result', result: { status: 'ERROR', response: '', error: 'Auth expired' } }));
  process.exit(0);
});
`,
        { mode: 0o755 }
      );
      fs.writeFileSync(
        fakeAgyEmpty,
        `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => {
  process.exit(0);
});
`,
        { mode: 0o755 }
      );
      fs.writeFileSync(
        fakeAgyJsonEmpty,
        `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-stale-99' }));
  console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '' } }));
  process.exit(0);
});
`,
        { mode: 0o755 }
      );

      try {
        const eb = new EventEmitter();
        const doneMsgs = [];
        eb.on('chat_done', ({ assistantMsg }) => doneMsgs.push(assistantMsg));
        const cm = new ChatManager({
          eventBus: eb,
          projectManager: { getActive: () => null },
          sessionManager: { list: () => [] },
          serverUrl: BASE_URL,
        });
        const waitUntil = async (fn, ms = 4000) => {
          const end = Date.now() + ms;
          while (Date.now() < end) {
            if (fn()) return true;
            await new Promise((r) => setTimeout(r, 30));
          }
          return false;
        };

        cm.providers.codex = { id: 'codex', name: 'Fake Codex', available: true, binary: fakeCodex, models: DM37.codex };
        const codexThr = cm.createThread({ title: 'Codex Multi Test', provider: 'codex' });
        await cm.sendMessage(codexThr.id, { text: 'check serial' });
        assert.ok(await waitUntil(() => doneMsgs.length === 1), 'Expected fake codex turn to finish');
        assert.strictEqual(doneMsgs[0].status, 'done');
        assert.ok(doneMsgs[0].text.includes('我会先读取串口日志。'), `Missing preamble in: ${doneMsgs[0].text}`);
        assert.ok(doneMsgs[0].text.includes('发现 I2C NACK 错误，建议降频到 400kHz。'), `Missing final answer in: ${doneMsgs[0].text}`);
        assert.deepStrictEqual(doneMsgs[0].tools, ['cmd: Get-Content logs/app.log', 'mcp: boardpilot_read']);

        doneMsgs.length = 0;
        cm.providers.agy = { id: 'agy', name: 'Fake AGY Err', available: true, binary: fakeAgyErr, models: DM37.agy };
        const agyErrThr = cm.createThread({ title: 'AGY Err Test', provider: 'agy' });
        await cm.sendMessage(agyErrThr.id, { text: 'hi' });
        assert.ok(await waitUntil(() => doneMsgs.length === 1), 'Expected fake agy error turn to finish');
        assert.strictEqual(doneMsgs[0].status, 'error');
        assert.ok(doneMsgs[0].text.includes('Auth expired'), `Expected Auth expired error text, got: ${doneMsgs[0].text}`);

        doneMsgs.length = 0;
        cm.providers.agy = { id: 'agy', name: 'Fake AGY Empty', available: true, binary: fakeAgyEmpty, models: DM37.agy };
        const agyEmptyThr = cm.createThread({ title: 'AGY Empty Test', provider: 'agy' });
        await cm.sendMessage(agyEmptyThr.id, { text: 'hi' });
        assert.ok(await waitUntil(() => doneMsgs.length === 1), 'Expected fake agy empty turn to finish');
        assert.strictEqual(doneMsgs[0].status, 'error');
        assert.ok(/no output/i.test(doneMsgs[0].text), `Expected no output error text, got: ${doneMsgs[0].text}`);

        doneMsgs.length = 0;
        cm.providers.agy = { id: 'agy', name: 'Fake AGY JSON Empty', available: true, binary: fakeAgyJsonEmpty, models: DM37.agy, version: 'agy 9.9.9' };
        const agyJsonEmptyThr = cm.createThread({ title: 'AGY JSON Empty Test', provider: 'agy' });
        await cm.sendMessage(agyJsonEmptyThr.id, { text: 'hi' });
        assert.ok(await waitUntil(() => doneMsgs.length === 1), 'Expected fake agy json-empty turn to finish');
        assert.strictEqual(doneMsgs[0].status, 'error');
        assert.strictEqual(agyJsonEmptyThr.externalThreadId, null, 'Expected externalThreadId reset on empty JSON response');
        assert.notStrictEqual(doneMsgs[0].text, '(Completed with no text output.)');
        assert.ok(doneMsgs[0].text.includes('Raw stdout'), `Expected Raw stdout snippet, got: ${doneMsgs[0].text}`);
        assert.ok(doneMsgs[0].text.includes('conv-stale-99'), `Expected conv-stale-99 in raw stdout, got: ${doneMsgs[0].text}`);
        assert.ok(doneMsgs[0].text.includes('Binary:'), `Expected Binary: line in diagnostics, got: ${doneMsgs[0].text}`);
      } finally {
        fs.rmSync(fakeDir37, { recursive: true, force: true });
        if (hadChatsFile) {
          fs.writeFileSync(chatsFilePath, origChatsContent, 'utf8');
        } else if (fs.existsSync(chatsFilePath)) {
          fs.unlinkSync(chatsFilePath);
        }
      }

      const appJsSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
      const userBranchMatch = appJsSrc.match(/if\s*\(isUser\)\s*\{([\s\S]*?)\n\s*\}/);
      assert.ok(userBranchMatch, 'Could not locate user message rendering branch in public/app.js');
      assert.ok(userBranchMatch[1].includes('chat-user-meta'), 'User message bubble must include chat-user-meta');
      assert.ok(userBranchMatch[1].includes('data-copy-msg='), 'User message bubble must include data-copy-msg button');

      console.log('[PASS] Regression tests (agy IDE detector, exit-0 error/empty, Codex multi-message & dedup, user copy button) OK');
    }

    // 38. End-to-end Custom API relay provider (URL helpers, secret redaction, model fetch, OpenAI & Anthropic SSE + MCP tool loop)
    {
      const http = require('http');
      const { buildCustomEndpointUrl, buildCustomModelsUrl } = require('../server/chat');

      // URL helper checks
      assert.strictEqual(buildCustomEndpointUrl('https://relay.corp.com', 'openai'), 'https://relay.corp.com/v1/chat/completions');
      assert.strictEqual(buildCustomEndpointUrl('https://relay.corp.com/v1/', 'openai'), 'https://relay.corp.com/v1/chat/completions');
      assert.strictEqual(buildCustomEndpointUrl('https://relay.corp.com/v4', 'openai'), 'https://relay.corp.com/v4/chat/completions');
      assert.strictEqual(buildCustomEndpointUrl('https://relay.corp.com/v1/chat/completions', 'openai'), 'https://relay.corp.com/v1/chat/completions');
      assert.strictEqual(buildCustomEndpointUrl('https://relay.corp.com', 'anthropic'), 'https://relay.corp.com/v1/messages');
      assert.strictEqual(buildCustomEndpointUrl('https://relay.corp.com/v1/', 'anthropic'), 'https://relay.corp.com/v1/messages');
      assert.strictEqual(buildCustomEndpointUrl('https://relay.corp.com/v1/messages', 'anthropic'), 'https://relay.corp.com/v1/messages');
      assert.strictEqual(buildCustomModelsUrl('https://relay.corp.com'), 'https://relay.corp.com/v1/models');
      assert.strictEqual(buildCustomModelsUrl('https://relay.corp.com/v1/'), 'https://relay.corp.com/v1/models');
      assert.strictEqual(buildCustomModelsUrl('https://relay.corp.com/v1/chat/completions'), 'https://relay.corp.com/v1/models');
      assert.strictEqual(buildCustomModelsUrl('https://relay.corp.com/v1/messages'), 'https://relay.corp.com/v1/models');

      const TEST_KEY = 'sk-test-relay-123';
      let openaiRound = 0;
      let anthropicRound = 0;

      const mockRelay = http.createServer((mreq, mres) => {
        let rawBody = '';
        mreq.on('data', (chunk) => { rawBody += chunk.toString('utf8'); });
        mreq.on('end', () => {
          if (mreq.method === 'GET' && mreq.url === '/v1/models') {
            if (mreq.headers.authorization !== `Bearer ${TEST_KEY}`) {
              mres.writeHead(401, { 'Content-Type': 'application/json' });
              mres.end(JSON.stringify({ error: { message: 'Invalid key' } }));
              return;
            }
            mres.writeHead(200, { 'Content-Type': 'application/json' });
            mres.end(JSON.stringify({ data: [{ id: 'corp-gpt-4o' }, { id: 'corp-claude-4' }] }));
            return;
          }

          if (mreq.method === 'POST' && mreq.url === '/v1/chat/completions') {
            assert.strictEqual(mreq.headers.authorization, `Bearer ${TEST_KEY}`);
            const body = JSON.parse(rawBody || '{}');
            openaiRound += 1;
            mres.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
            if (openaiRound === 1) {
              mres.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '正在查询会话列表…' } }] })}\n\n`);
              mres.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_oa_1', type: 'function', function: { name: 'boardpilot_list_', arguments: '{' } }] } }] })}\n\n`);
              mres.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'sessions', arguments: '}' } }] } }] })}\n\n`);
              mres.write('data: [DONE]\n\n');
              mres.end();
              return;
            }
            const toolMsg = (body.messages || []).find((m) => m.role === 'tool' && m.tool_call_id === 'call_oa_1');
            assert.ok(toolMsg && toolMsg.content.includes('demo-uart0'), `Expected demo-uart0 in OpenAI tool result, got ${JSON.stringify(toolMsg)}`);
            mres.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'OpenAI 中转已确认 demo-uart0 在线。' } }] })}\n\n`);
            mres.write('data: [DONE]\n\n');
            mres.end();
            return;
          }

          if (mreq.method === 'POST' && mreq.url === '/v1/messages') {
            assert.strictEqual(mreq.headers['x-api-key'], TEST_KEY);
            assert.strictEqual(mreq.headers['anthropic-version'], '2023-06-01');
            const body = JSON.parse(rawBody || '{}');
            anthropicRound += 1;
            mres.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
            if (anthropicRound === 1) {
              mres.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_anth_1', name: 'boardpilot_list_sessions' } })}\n\n`);
              mres.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } })}\n\n`);
              mres.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
              mres.end();
              return;
            }
            const userToolMsg = (body.messages || []).find(
              (m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((c) => c.type === 'tool_result' && c.tool_use_id === 'toolu_anth_1')
            );
            const resultBlock = userToolMsg?.content?.find((c) => c.type === 'tool_result');
            assert.ok(resultBlock && String(resultBlock.content).includes('demo-uart0'), `Expected demo-uart0 in Anthropic tool_result, got ${JSON.stringify(resultBlock)}`);
            mres.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
            mres.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Anthropic 中转已确认 demo-uart0 在线。' } })}\n\n`);
            mres.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
            mres.end();
            return;
          }

          mres.writeHead(404);
          mres.end('Not found');
        });
      });

      await new Promise((resolve) => mockRelay.listen(0, '127.0.0.1', resolve));
      const relayPort = mockRelay.address().port;
      const relayBaseUrl = `http://127.0.0.1:${relayPort}/v1`;

      const settingsPath = path.join(__dirname, '..', 'data', 'settings.json');
      const chatsPath = path.join(__dirname, '..', 'data', 'chats.json');
      const hadSettings = fs.existsSync(settingsPath);
      const origSettingsContent = hadSettings ? fs.readFileSync(settingsPath, 'utf8') : null;
      const hadChats = fs.existsSync(chatsPath);
      const origChatsContent = hadChats ? fs.readFileSync(chatsPath, 'utf8') : null;
      let customThrId = null;

      try {
        const savedResp = await req('/api/chat/custom-api', {
          method: 'PUT',
          body: JSON.stringify({
            protocol: 'openai',
            baseUrl: relayBaseUrl,
            apiKey: TEST_KEY,
            model: 'corp-gpt-4o',
            enableTools: true,
          }),
        });
        assert.strictEqual(savedResp.ok, true);
        assert.strictEqual(savedResp.custom.available, true);
        assert.strictEqual(savedResp.custom.hasApiKey, true);
        assert.ok(!JSON.stringify(savedResp).includes(TEST_KEY), 'API response must never leak raw apiKey');

        const settingsCheck = await req('/api/settings');
        const healthCheck = await req('/api/health');
        assert.ok(!JSON.stringify(settingsCheck).includes(TEST_KEY), '/api/settings must not leak raw apiKey');
        assert.ok(!JSON.stringify(healthCheck).includes(TEST_KEY), '/api/health must not leak raw apiKey');
        assert.strictEqual(settingsCheck.customApi.hasApiKey, true);
        assert.strictEqual(healthCheck.version, require('../package.json').version);
        assert.strictEqual(healthCheck.capabilities?.agyDiagnostics, 2);

        // Sending apiKey: '' without clearApiKey must preserve the stored key
        const keepKeyResp = await req('/api/chat/custom-api', {
          method: 'PUT',
          body: JSON.stringify({
            protocol: 'openai',
            baseUrl: relayBaseUrl,
            apiKey: '',
            model: 'corp-gpt-4o',
          }),
        });
        assert.strictEqual(keepKeyResp.custom.hasApiKey, true);
        assert.strictEqual(keepKeyResp.custom.available, true);

        const modelsResp = await req('/api/chat/custom-api/models', {
          method: 'POST',
          body: JSON.stringify({ protocol: 'openai', baseUrl: relayBaseUrl, apiKey: '' }),
        });
        assert.ok(modelsResp.models.includes('corp-gpt-4o') && modelsResp.models.includes('corp-claude-4'));

        // OpenAI SSE + tool loop test
        const customThr = await req('/api/chat/threads', {
          method: 'POST',
          body: JSON.stringify({ title: 'Custom Relay Smoke', provider: 'custom', model: 'corp-gpt-4o' }),
        });
        customThrId = customThr.id;

        const waitChatDone = async (threadId, expectedAssistantCount, timeoutMs = 6000) => {
          const end = Date.now() + timeoutMs;
          while (Date.now() < end) {
            const ov = await req('/api/chat');
            const t = ov.threads.find((x) => x.id === threadId);
            const assistants = (t?.messages || []).filter((m) => m.role === 'assistant');
            if (t && !t.running && assistants.length >= expectedAssistantCount && assistants[expectedAssistantCount - 1].status !== 'streaming') {
              return assistants[expectedAssistantCount - 1];
            }
            await new Promise((r) => setTimeout(r, 40));
          }
          throw new Error('Timed out waiting for Custom API chat response');
        };

        await req(`/api/chat/threads/${customThrId}/messages`, {
          method: 'POST',
          body: JSON.stringify({ text: '看看有哪些串口会话' }),
        });
        const oaMsg = await waitChatDone(customThrId, 1);
        assert.strictEqual(oaMsg.status, 'done', `Expected OpenAI turn done, got ${JSON.stringify(oaMsg)}`);
        assert.ok(oaMsg.tools.includes('mcp: boardpilot_list_sessions'), `Expected tool call chip, got ${JSON.stringify(oaMsg.tools)}`);
        assert.ok(oaMsg.text.includes('正在查询会话列表…'), `Expected OpenAI round 1 commentary in ${oaMsg.text}`);
        assert.ok(oaMsg.text.includes('OpenAI 中转已确认 demo-uart0 在线。'), `Expected OpenAI final answer in ${oaMsg.text}`);

        // Anthropic SSE + tool loop test
        await req('/api/chat/custom-api', {
          method: 'PUT',
          body: JSON.stringify({
            protocol: 'anthropic',
            baseUrl: relayBaseUrl,
            apiKey: '',
            model: 'corp-claude-4',
          }),
        });
        await req(`/api/chat/threads/${customThrId}/messages`, {
          method: 'POST',
          body: JSON.stringify({ text: '再用 Anthropic 确认一次', model: 'corp-claude-4' }),
        });
        const anthMsg = await waitChatDone(customThrId, 2);
        assert.strictEqual(anthMsg.status, 'done', `Expected Anthropic turn done, got ${JSON.stringify(anthMsg)}`);
        assert.ok(anthMsg.tools.includes('mcp: boardpilot_list_sessions'), `Expected Anthropic tool call chip, got ${JSON.stringify(anthMsg.tools)}`);
        assert.ok(anthMsg.text.includes('Anthropic 中转已确认 demo-uart0 在线。'), `Expected Anthropic final answer in ${anthMsg.text}`);
      } finally {
        if (customThrId) {
          await req(`/api/chat/threads/${customThrId}`, { method: 'DELETE' }).catch(() => {});
        }
        await req('/api/chat/custom-api', {
          method: 'PUT',
          body: JSON.stringify({ protocol: 'openai', baseUrl: '', clearApiKey: true, model: '', models: [] }),
        }).catch(() => {});
        await new Promise((resolve) => mockRelay.close(resolve));
        if (hadSettings) {
          fs.writeFileSync(settingsPath, origSettingsContent, 'utf8');
        } else if (fs.existsSync(settingsPath)) {
          fs.unlinkSync(settingsPath);
        }
        if (hadChats) {
          fs.writeFileSync(chatsPath, origChatsContent, 'utf8');
        } else if (fs.existsSync(chatsPath)) {
          fs.unlinkSync(chatsPath);
        }
      }

      console.log('[PASS] Custom API relay provider (URL helpers, redaction, /models, OpenAI & Anthropic SSE + MCP tool loop) OK');
    }

    // 39. Collapsible tool-call formatter & upgraded AI Chat Markdown renderer
    {
      const vm = require('vm');
      const appJsSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
      const stylesCssSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');

      for (const token of ['.chat-tools-collapse', '.chat-table', '.chat-code-header', '.chat-ol-item']) {
        assert.ok(stylesCssSrc.includes(token), `Missing ${token} in public/styles.css`);
      }
      assert.ok(appJsSrc.includes('expandedTools'), 'Missing expandedTools state in public/app.js');

      const extractFn = (src, name) => {
        const marker = `function ${name}(`;
        const start = src.indexOf(marker);
        assert.ok(start >= 0, `Could not find ${marker} in public/app.js`);
        const openBrace = src.indexOf('{', src.indexOf(')', start));
        assert.ok(openBrace >= 0, `Could not find opening brace for ${name}`);
        let depth = 0;
        let lastNonWs = '{';
        for (let i = openBrace; i < src.length; i++) {
          const ch = src[i];
          if (ch === "'" || ch === '"' || ch === '`') {
            const q = ch;
            i++;
            while (i < src.length) {
              if (src[i] === '\\') { i += 2; continue; }
              if (src[i] === q) break;
              i++;
            }
            lastNonWs = q;
            continue;
          }
          if (ch === '/' && src[i + 1] === '/') {
            while (i < src.length && src[i] !== '\n') i++;
            lastNonWs = '\n';
            continue;
          }
          if (ch === '/' && src[i + 1] === '*') {
            i += 2;
            while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
            i++;
            continue;
          }
          if (ch === '/' && /[(,=:[!&|?{};\n]/.test(lastNonWs)) {
            let inClass = false;
            i++;
            while (i < src.length) {
              if (src[i] === '\\') { i += 2; continue; }
              if (src[i] === '[') { inClass = true; i++; continue; }
              if (src[i] === ']') { inClass = false; i++; continue; }
              if (src[i] === '/' && !inClass) break;
              i++;
            }
            lastNonWs = '/';
            continue;
          }
          if (ch === '{') {
            depth++;
          } else if (ch === '}') {
            depth--;
            if (depth === 0) return src.slice(start, i + 1);
          }
          if (!/\s/.test(ch)) lastNonWs = ch;
        }
        throw new Error(`Unbalanced braces while extracting ${name}`);
      };

      const snippet = [
        extractFn(appJsSrc, 'escapeHtml'),
        extractFn(appJsSrc, 'formatToolCallEntry'),
        extractFn(appJsSrc, 'renderChatMarkdown'),
        'module.exports = { formatToolCallEntry, renderChatMarkdown };',
      ].join('\n');
      const sandbox = { module: { exports: {} } };
      vm.runInNewContext(snippet, sandbox);
      const { formatToolCallEntry, renderChatMarkdown } = sandbox.module.exports;

      // PowerShell wrapper stripping + MCP formatting
      const rawPs = 'cmd: "C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -Command \'Get-ChildItem -Name\'';
      const cmdEntry = formatToolCallEntry(rawPs);
      assert.strictEqual(cmdEntry.kind, 'cmd');
      assert.strictEqual(cmdEntry.badge, 'CMD');
      assert.strictEqual(cmdEntry.display, 'Get-ChildItem -Name');
      assert.ok(cmdEntry.full.includes('powershell.exe'), 'Expected full original command preserved for tooltip');

      const mcpEntry = formatToolCallEntry('mcp: boardpilot_read');
      assert.strictEqual(mcpEntry.kind, 'mcp');
      assert.strictEqual(mcpEntry.badge, 'MCP');
      assert.strictEqual(mcpEntry.display, 'boardpilot_read');

      // GFM pipe table
      const tableHtml = renderChatMarkdown('| 参数 | 数值 |\n|---|---|\n| 传感器地址 | 0x76 |');
      assert.ok(tableHtml.includes('<table class="chat-table">'), `Expected chat-table in ${tableHtml}`);
      assert.ok(tableHtml.includes('<thead>') && tableHtml.includes('<tbody>'), `Expected thead/tbody in ${tableHtml}`);
      assert.ok(tableHtml.includes('<td>0x76</td>'), `Expected 0x76 cell in ${tableHtml}`);
      assert.ok(!tableHtml.includes('|---|'), `Expected table separator consumed in ${tableHtml}`);

      // Heading + ordered list + fenced code block (no stray <br> after block elements)
      const docHtml = renderChatMarkdown('### 解决方法\n\n1. 修改 `src/config.h`\n2. 重新编译烧录\n\n```c\n#define I2C_CLOCK_HZ 400000\n```\n\n完成。');
      assert.ok(docHtml.includes('chat-heading h3'), `Expected h3 heading in ${docHtml}`);
      assert.ok(docHtml.includes('chat-ol-item'), `Expected ordered list item in ${docHtml}`);
      assert.ok(docHtml.includes('chat-code-wrap') && docHtml.includes('chat-code-copy'), `Expected code block with copy button in ${docHtml}`);
      assert.ok(!docHtml.includes('</div><br>') && !docHtml.includes('</table><br>'), `Unexpected block <br> artifacts in ${docHtml}`);

      // Inline code protects ** from becoming <strong>
      const inlineHtml = renderChatMarkdown('指针 `int **p` 声明');
      assert.ok(inlineHtml.includes('<code class="chat-inline-code">int **p</code>'), `Expected protected inline code in ${inlineHtml}`);
      assert.ok(!inlineHtml.includes('<strong>'), `Inline code must not be bolded in ${inlineHtml}`);

      // Unclosed streaming code fence renders inside .chat-code-wrap
      const streamHtml = renderChatMarkdown('输出中：\n```c\nint x = 1;');
      assert.ok(streamHtml.includes('chat-code-wrap') && streamHtml.includes('int x = 1;'), `Expected streaming code block in ${streamHtml}`);

      // XSS escaping & unsafe link rejection
      const xssHtml = renderChatMarkdown('<script>alert(1)</script> [bad](javascript:alert(1))');
      assert.ok(!xssHtml.includes('<script>') && xssHtml.includes('&lt;script&gt;'), `Expected escaped script tag in ${xssHtml}`);
      assert.ok(!/<a\b[^>]*href\s*=\s*["']?javascript:/i.test(xssHtml), `Unsafe javascript: link must be rejected in ${xssHtml}`);

      console.log('[PASS] Collapsible tool-call formatter & AI Chat Markdown renderer (tables, blocks, streaming fences, XSS) OK');
    }

    // 40. WSL UNC parsing, instant agy OAuth prompt interception & interactive login --no-browser flow
    {
      const { EventEmitter } = require('events');
      const {
        ChatManager,
        DEFAULT_MODELS: DM40,
        parseWslUncPath,
        isAgyAuthPromptText,
        isAgyAuthErrorText,
        extractAuthUrl,
      } = require('../server/chat');

      // Pure helper checks
      assert.deepStrictEqual(
        parseWslUncPath('\\\\wsl.localhost\\Ubuntu-22.04\\home\\dev\\firmware'),
        { distro: 'Ubuntu-22.04', linuxPath: '/home/dev/firmware' }
      );
      assert.deepStrictEqual(
        parseWslUncPath('\\\\wsl$\\Debian\\root\\proj'),
        { distro: 'Debian', linuxPath: '/root/proj' }
      );
      assert.strictEqual(parseWslUncPath('C:\\Users\\dev\\proj'), null);

      const sampleOauthOut =
        'https://accounts.google.com/o/oauth2/v2/auth?client_id=123&code_challenge=abc&state=t0HW\n\n' +
        'Waiting for authentication (timeout 60s)...\n' +
        'Or, paste the authorization code here and press Enter:';
      assert.strictEqual(isAgyAuthPromptText(sampleOauthOut), true);
      assert.strictEqual(isAgyAuthPromptText('{"event":"result","result":{"status":"SUCCESS","response":"ok"}}'), false);
      assert.strictEqual(
        isAgyAuthPromptText('You are not logged into Antigravity.'),
        false,
        'Harmless background stderr line must not trigger live OAuth kill'
      );
      assert.strictEqual(
        isAgyAuthErrorText('You are not logged into Antigravity.'),
        true,
        'Post-failure auth detector should still recognize not logged into Antigravity'
      );
      assert.strictEqual(
        extractAuthUrl(sampleOauthOut),
        'https://accounts.google.com/o/oauth2/v2/auth?client_id=123&code_challenge=abc&state=t0HW'
      );

      // REST endpoint idle check
      const authStatusResp = await req('/api/chat/agy-auth');
      assert.strictEqual(authStatusResp.active, false);
      assert.strictEqual(authStatusResp.status, 'idle');

      // Live ChatManager checks: instant OAuth interception, noisy stderr false-positive guard & interactive login --no-browser
      const chatsFilePath = path.join(__dirname, '..', 'data', 'chats.json');
      const hadChatsFile = fs.existsSync(chatsFilePath);
      const origChatsContent = hadChatsFile ? fs.readFileSync(chatsFilePath, 'utf8') : null;
      const fakeDir40 = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bp-agy-auth40-'));
      const fakeUnauthed = path.join(fakeDir40, 'fake-agy-unauthed');
      const fakeNoisyStderr = path.join(fakeDir40, 'fake-agy-noisy-stderr');
      const fakeLogin = path.join(fakeDir40, 'fake-agy-login');

      fs.writeFileSync(
        fakeUnauthed,
        `#!/usr/bin/env node
process.stdin.resume();
console.log('https://accounts.google.com/o/oauth2/v2/auth?client_id=999&code_challenge=xyz&state=s1');
console.log('Waiting for authentication (timeout 60s)...');
console.log('Or, paste the authorization code here and press Enter:');
const t = setTimeout(() => process.exit(1), 30000);
process.on('SIGTERM', () => { clearTimeout(t); process.exit(143); });
`,
        { mode: 0o755 }
      );
      fs.writeFileSync(
        fakeNoisyStderr,
        `#!/usr/bin/env node
process.stdin.resume();
process.stderr.write('You are not logged into Antigravity.\\n');
setTimeout(() => {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-noisy-ok' }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-noisy-ok', state: 'DONE', step_type: 'agent_response', text_delta: '你好！已正常连接。' } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-noisy-ok', status: 'SUCCESS', response: '你好！已正常连接。' } }));
  process.exit(0);
}, 50);
`,
        { mode: 0o755 }
      );
      fs.writeFileSync(
        fakeLogin,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] !== 'login' || args[1] !== '--no-browser') {
  console.error('Unexpected args: ' + JSON.stringify(args));
  process.exit(2);
}
process.stdout.write('https://accounts.google.com/o/oauth2/v2/auth?state=test123\\nOr, paste the authorization code here and press Enter: ');
let buf = '';
process.stdin.on('data', (c) => {
  buf += c.toString('utf8');
  if (buf.includes('\\n')) {
    const code = buf.trim();
    if (code === '4/0Abco6TESTCODE') {
      console.log('Signed in!');
      process.exit(0);
    }
    console.error('Bad code: ' + code);
    process.exit(3);
  }
});
`,
        { mode: 0o755 }
      );

      let cm40 = null;
      try {
        const eb = new EventEmitter();
        const doneMsgs = [];
        eb.on('chat_done', ({ assistantMsg }) => doneMsgs.push(assistantMsg));
        cm40 = new ChatManager({
          eventBus: eb,
          projectManager: { getActive: () => null },
          sessionManager: { list: () => [] },
          serverUrl: BASE_URL,
        });
        const waitUntil = async (fn, ms = 4000) => {
          const end = Date.now() + ms;
          while (Date.now() < end) {
            if (fn()) return true;
            await new Promise((r) => setTimeout(r, 30));
          }
          return false;
        };

        // 1. Instant OAuth prompt interception
        cm40.providers.agy = { id: 'agy', name: 'Fake AGY Unauthed', available: true, binary: fakeUnauthed, models: DM40.agy };
        const thr = cm40.createThread({ title: 'AGY Auth Intercept', provider: 'agy' });
        const t0 = Date.now();
        await cm40.sendMessage(thr.id, { text: 'hello' });
        assert.ok(await waitUntil(() => doneMsgs.length === 1, 4000), 'Expected OAuth prompt turn to fail fast');
        const elapsed = Date.now() - t0;
        assert.ok(elapsed < 4000, `Expected fast interception (<4s), took ${elapsed}ms`);
        assert.strictEqual(doneMsgs[0].status, 'error');
        assert.strictEqual(doneMsgs[0].authRequired?.provider, 'agy');
        assert.strictEqual(thr.externalThreadId, null);
        assert.ok(!doneMsgs[0].text.includes('code_challenge='), `Raw OAuth URL should not be dumped into reply: ${doneMsgs[0].text}`);

        // 2. Harmless stderr "You are not logged into Antigravity." must NOT kill a healthy turn
        doneMsgs.length = 0;
        cm40.providers.agy = { id: 'agy', name: 'Fake AGY Noisy', available: true, binary: fakeNoisyStderr, models: DM40.agy };
        const thrNoisy = cm40.createThread({ title: 'AGY Noisy Stderr', provider: 'agy' });
        await cm40.sendMessage(thrNoisy.id, { text: '你好' });
        assert.ok(await waitUntil(() => doneMsgs.length === 1, 4000), 'Expected noisy stderr turn to complete');
        assert.strictEqual(doneMsgs[0].status, 'done', `Noisy stderr turn should succeed, got ${JSON.stringify(doneMsgs[0])}`);
        assert.strictEqual(doneMsgs[0].authRequired, undefined);
        assert.ok(doneMsgs[0].text.includes('你好！已正常连接。'), `Expected normal reply, got ${doneMsgs[0].text}`);

        // 3. Interactive login --no-browser + code submission
        cm40.startAgyAuth({ binaryOverride: fakeLogin });
        assert.ok(
          await waitUntil(() => cm40.getAgyAuthStatus().status === 'awaiting_code', 3000),
          `Expected awaiting_code, got ${JSON.stringify(cm40.getAgyAuthStatus())}`
        );
        assert.strictEqual(
          cm40.getAgyAuthStatus().authUrl,
          'https://accounts.google.com/o/oauth2/v2/auth?state=test123'
        );
        cm40.submitAgyAuthCode('4/0Abco6TESTCODE');
        assert.ok(
          await waitUntil(() => cm40.getAgyAuthStatus().status === 'success', 3000),
          `Expected success after submitting code, got ${JSON.stringify(cm40.getAgyAuthStatus())}`
        );
      } finally {
        cm40?.cancelAgyAuth();
        fs.rmSync(fakeDir40, { recursive: true, force: true });
        if (hadChatsFile) {
          fs.writeFileSync(chatsFilePath, origChatsContent, 'utf8');
        } else if (fs.existsSync(chatsFilePath)) {
          fs.unlinkSync(chatsFilePath);
        }
      }

      console.log('[PASS] WSL UNC parsing, instant agy OAuth interception & interactive login --no-browser flow OK');
    }

    // 41. Commit 1 regression tests: boardpilot_wait/watch_log, alwaysAllow trustedRules, apiToken masking, chained flash guard, XMODEM dup seq
    {
      // 41a. boardpilot_wait live match (must NOT instantly time out in 1ms)
      const waitLivePromise = mcpCall('boardpilot_wait', {
        sessionId: 'demo-uart0',
        pattern: '\\[STATUS\\]',
        timeoutMs: 3000,
      });
      await new Promise((r) => setTimeout(r, 80));
      await mcpCall('boardpilot_send', { sessionId: 'demo-uart0', data: 'status' });
      const waitLive = await waitLivePromise;
      assert.strictEqual(waitLive.matched, true, `Expected boardpilot_wait to match live output, got ${JSON.stringify(waitLive)}`);

      // 41b. boardpilot_watch_log sinceSeq matches already-buffered output
      const waitBuffered = await mcpCall('boardpilot_watch_log', {
        sessionId: 'demo-uart0',
        pattern: 'SYSTEM_READY|\\[STATUS\\]',
        sinceSeq: 0,
        timeoutMs: 2000,
      });
      assert.strictEqual(waitBuffered.matched, true, `Expected sinceSeq buffered match, got ${JSON.stringify(waitBuffered)}`);

      // 41c. Chained protected flash command bypass check
      const { checkProtectedFlashRegions } = require('../server/guard');
      const regions = [{ name: 'Bootloader', start: '0x00000000', end: '0x00080000' }];
      const chainedHit = checkProtectedFlashRegions('sf write 0x80000000 0x100000 0x1000 && sf erase 0x0 0x80000', regions);
      assert.ok(chainedHit && chainedHit.region.name === 'Bootloader', 'Chained command hitting Bootloader must be detected');

      // 41d. alwaysAllow persists trustedRules while protected_flash_region remains blocked; apiToken masked in getSafe()
      const settingsPath41 = path.join(__dirname, '..', 'data', 'settings.json');
      const hadSettings41 = fs.existsSync(settingsPath41);
      const origSettings41 = hadSettings41 ? fs.readFileSync(settingsPath41, 'utf8') : null;
      try {
        const { SettingsManager } = require('../server/settings');
        const smCfg = new SettingsManager();
        smCfg.update({ security: { apiToken: 'secret-token-xyz-999', trustedRules: ['uboot_sf_erase', 'protected_flash_region'] } });
        const safeCfg = smCfg.getSafe();
        assert.strictEqual(safeCfg.security.apiToken, '', 'getSafe() must redact security.apiToken');
        assert.strictEqual(safeCfg.security.hasApiToken, true);
        assert.ok(safeCfg.security.trustedRules.includes('uboot_sf_erase'), 'trustedRules must persist');
        assert.ok(!safeCfg.security.trustedRules.includes('protected_flash_region'), 'protected_flash_region must never be trusted');

        // Verify live /api/settings redaction too
        await req('/api/settings', { method: 'PUT', body: JSON.stringify({ security: { apiToken: '' } }) });
        const liveSec = await req('/api/settings');
        assert.strictEqual(liveSec.security.apiToken, '');
        assert.ok('hasApiToken' in liveSec.security);
      } finally {
        if (hadSettings41) fs.writeFileSync(settingsPath41, origSettings41, 'utf8');
        else if (fs.existsSync(settingsPath41)) fs.unlinkSync(settingsPath41);
      }

      // 41e. FileTransferManager receiveFile handles duplicate retransmitted XMODEM block without corrupting payload
      const { EventEmitter } = require('events');
      const { FileTransferManager, crc16Xmodem } = require('../server/transfer');
      const sentBytes = [];
      let rxHook = null;
      const fakeSm = {
        appendSystem: () => {},
        attachRawTransfer: (_id, cb) => { rxHook = cb; },
        detachRawTransfer: () => { rxHook = null; },
        writeRawBytes: (_id, buf) => {
          sentBytes.push(Buffer.from(buf));
          // Reply to initial 'C' with block 1, then duplicate block 1, then EOT
          if (buf.length === 1 && buf[0] === 0x43 && sentBytes.length === 1) {
            setImmediate(() => {
              const makePkt = (seq, fill) => {
                const payload = Buffer.alloc(128, fill);
                const crc = crc16Xmodem(payload);
                return Buffer.concat([Buffer.from([0x01, seq, 0xff - seq]), payload, Buffer.from([(crc >> 8) & 0xff, crc & 0xff])]);
              };
              rxHook?.(makePkt(1, 0x41));
              setImmediate(() => {
                rxHook?.(makePkt(1, 0x42)); // duplicate seq=1 -> must be ACKed and discarded
                setImmediate(() => rxHook?.(Buffer.from([0x04]))); // EOT
              });
            });
          }
        },
      };
      const fm = new FileTransferManager({ eventBus: new EventEmitter(), sessionManager: fakeSm, projectManager: null });
      const rxRes = await fm.receiveFile('mock-rx', { protocol: 'xmodem', filename: 'dup_test.bin' });
      assert.strictEqual(rxRes.totalBytes, 128, `Duplicate XMODEM block must not be appended (got ${rxRes.totalBytes}B)`);
      const dlPath = fm.getDownloadPath('dup_test.bin').full;
      const dlBuf = fs.readFileSync(dlPath);
      assert.strictEqual(dlBuf[0], 0x41, 'Original block 1 data must be preserved');
      fs.unlinkSync(dlPath);

      console.log('[PASS] Commit 1 regressions (waitFor/watch_log, trustedRules, apiToken masking, chained flash guard, XMODEM dup seq) OK');
    }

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
