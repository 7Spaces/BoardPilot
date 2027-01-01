import { state, hooks } from './state.js';
import { $, $$, escapeHtml, formatBytes, formatTimeMs, api, toast, openModal, copyToClipboard, getActiveProject } from './core.js';

export function renderSettingsMeta() {
  const el = $('#meta-logdir');
  if (el) {
    el.textContent = state.settings.autoSaveLogs
      ? `${state.settings.logDir} (${state.settings.maxBufferLines} lines)`
      : 'Disk auto-save OFF';
  }
}

// ===== Rendering: Projects =====

export function renderControlMode() {
  const mode = state.controlMode || 'collaborative';
  $$('.ctrl-mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.ctrlMode === mode);
  });
}


// ===== Safety Guard Approvals (Red Banner) =====
export function renderGuardApprovals() {
  const pending = state.guardApprovals.filter((a) => a.status === 'pending');
  const banner = $('#global-guard-banner');

  if (pending.length > 0) {
    const g = pending[0];
    banner.classList.remove('hidden');
    banner.innerHTML = `
      <div class="global-alert-info">
        <span class="global-alert-title">HIGH-RISK COMMAND BLOCKED — Approval Required (${escapeHtml(g.channel)})</span>
        <span style="font-size:12px;">
          <code class="guard-cmd-chip">${escapeHtml(g.command)}</code>
          <span class="muted" style="margin-left:6px;">${escapeHtml(g.reason)}</span>
        </span>
      </div>
      <div class="global-alert-actions">
        <label class="guard-always-label" title="勾选后，后续同类烧录/验证指令将自动允许，不再重复弹窗确认">
          <input id="guard-always-allow" type="checkbox" /> 默认允许此类操作
        </label>
        <input id="guard-reply-note" type="text" placeholder="Optional note..." />
        <button id="btn-guard-allow" class="btn btn-sm btn-danger">Allow &amp; Execute</button>
        <button id="btn-guard-reject" class="btn btn-sm btn-secondary">Reject</button>
      </div>
    `;
    $('#btn-guard-allow').addEventListener('click', async () => {
      const note = $('#guard-reply-note').value;
      const alwaysAllow = Boolean($('#guard-always-allow')?.checked);
      await api(`/api/guard/approvals/${g.id}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ approved: true, alwaysAllow, note }),
      });
      toast(alwaysAllow ? '已允许并设为默认允许此类操作' : 'Command approved and executing');
    });
    $('#btn-guard-reject').addEventListener('click', async () => {
      const note = $('#guard-reply-note').value;
      await api(`/api/guard/approvals/${g.id}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ approved: false, note }),
      });
      toast('Dangerous command rejected');
    });
  } else {
    banner.classList.add('hidden');
    banner.innerHTML = '';
  }

  const hist = $('#guard-history-list');
  if (hist) {
    if (state.guardApprovals.length === 0) {
      hist.innerHTML = '';
    } else {
      hist.innerHTML = state.guardApprovals
        .slice(0, 15)
        .map(
          (g) => `
          <div class="activity-item" style="border-left:3px solid ${g.status === 'approved' ? 'var(--warn-color)' : 'var(--err-color)'};">
            <div class="block-head">
              <code style="font-size:11px;color:#ffd5d5;">${escapeHtml(g.command)}</code>
              <span class="badge ${g.status === 'pending' ? 'err' : g.status === 'approved' ? 'warn' : ''}">${escapeHtml(g.status)}</span>
            </div>
            <div class="muted" style="margin-top:3px;">${escapeHtml(g.reason)}</div>
          </div>
        `
        )
        .join('');
    }
  }
}

// ===== Prompts (AI -> User Handoff) =====
export function renderPrompts() {
  const pending = state.prompts.filter((p) => p.status === 'pending');
  const banner = $('#global-prompt-banner');

  if (pending.length > 0) {
    const p = pending[0];
    banner.classList.remove('hidden');
    banner.innerHTML = `
      <div class="global-alert-info">
        <span class="global-alert-title">AI Needs Your Action: ${escapeHtml(p.title)}</span>
        <span style="font-size:12px;">${escapeHtml(p.instruction)}</span>
      </div>
      <div class="global-alert-actions">
        <input id="prompt-reply-note" type="text" placeholder="Optional note for AI (e.g. Pressed RST)" />
        <button id="btn-prompt-continue" class="btn btn-sm btn-warn">Done / Continue Debugging</button>
        <button id="btn-prompt-cancel" class="btn btn-sm btn-ghost">Cancel</button>
      </div>
    `;
    $('#btn-prompt-continue').addEventListener('click', async () => {
      const note = $('#prompt-reply-note').value;
      await api(`/api/prompts/${p.id}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ status: 'completed', note }),
      });
      toast('Sent confirmation to AI');
    });
    $('#btn-prompt-cancel').addEventListener('click', async () => {
      await api(`/api/prompts/${p.id}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ status: 'cancelled' }),
      });
    });
  } else {
    banner.classList.add('hidden');
    banner.innerHTML = '';
  }

  const hist = $('#prompts-history-list');
  if (state.prompts.length === 0) {
    hist.innerHTML = '<div class="muted">No AI handoff prompts yet.</div>';
  } else {
    hist.innerHTML = state.prompts
      .slice(0, 20)
      .map(
        (p) => `
        <div class="activity-item">
          <div class="block-head">
            <strong>${escapeHtml(p.title)}</strong>
            <span class="badge ${p.status === 'pending' ? 'warn' : p.status === 'completed' ? 'ok' : ''}">${escapeHtml(p.status)}</span>
          </div>
          <div class="muted" style="margin-top:3px;">${escapeHtml(p.instruction)}</div>
          ${p.responseNote ? `<div style="margin-top:4px;color:var(--user-color);font-size:11px;">User: ${escapeHtml(p.responseNote)}</div>` : ''}
        </div>
      `
      )
      .join('');
  }
}

// ===== MCP Info & Activity =====
export function renderDshMcpSnippet() {
  const pre = $('#dsh-config-pre');
  if (!pre || !state.mcpInfo) return;
  const mode = $('#dsh-transport-select')?.value || 'stdio';
  pre.textContent = mode === 'streamable-http' ? state.mcpInfo.dshHttpYaml || '' : state.mcpInfo.dshStdioYaml || '';
}

export async function loadMcpInfo() {
  try {
    const info = await api('/api/mcp/info');
    state.mcpInfo = info;
    $('#mcp-http-url').textContent = `${info.serverUrl}/mcp`;
    $('#mcp-stdio-entry').textContent = info.mcpEntry;
    const lanRow = $('#mcp-lan-row');
    const lanEl = $('#mcp-lan-url');
    if (lanRow && lanEl) {
      const net = Array.isArray(info.networkUrls) ? info.networkUrls : [];
      if (net.length > 0) {
        lanRow.classList.remove('hidden');
        lanEl.textContent = info.bindAll
          ? net.map((n) => n.url).join(' , ')
          : `${net[0].url} (start with HOST=0.0.0.0 for WSL/LAN)`;
      } else {
        lanRow.classList.add('hidden');
      }
    }
    $('#codex-config-pre').textContent = info.codexToml;
    $('#antigravity-config-pre').textContent = info.antigravityJson;
    renderDshMcpSnippet();
    state.mcpActivity = info.activity || [];
    renderMcpActivity();
  } catch (err) {
    console.error(err);
  }
}

export function renderMcpActivity() {
  const el = $('#mcp-activity-list');
  if (!state.mcpActivity || state.mcpActivity.length === 0) {
    el.innerHTML = '<div class="muted">Waiting for Codex / Antigravity / DeepSeek Harness MCP calls...</div>';
    return;
  }
  el.innerHTML = state.mcpActivity
    .slice(0, 15)
    .map(
      (a) => `
      <div class="activity-item">
        <div class="block-head">
          <code style="color:var(--ai-color);font-size:11px;">${escapeHtml(a.tool)}</code>
          <span class="badge ${a.status === 'ok' ? 'ok' : 'err'}">${a.durationMs}ms</span>
        </div>
        <div class="muted mono" style="font-size:10px;margin-top:2px;word-break:break-all;">${escapeHtml(a.summary || '')}</div>
      </div>
    `
    )
    .join('');
}

// ===== Build & Flash =====
export function renderJobHistory() {
  if (state.jobs.length > 0 && !$('#job-output').textContent) {
    const latest = state.jobs[0];
    $('#job-output').textContent = latest.output || '';
    $('#job-status-badge').textContent = latest.status === 'success' ? 'Last OK' : 'Last Fail';
    $('#job-status-badge').className = `badge ${latest.status === 'success' ? 'ok' : 'err'}`;
  }
}

export function switchInspectorTab(tabName) {
  $$('.itab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tabName));
  $$('.ipanel').forEach((p) => p.classList.toggle('active', p.id === `panel-${tabName}`));
  $('#inspector-drawer').classList.remove('collapsed');
  $('#resizer-right')?.classList.remove('hidden');
  localStorage.setItem('bp_inspector_collapsed', '0');
}

export async function runBuild() {
  switchInspectorTab('build');
  try {
    await api('/api/build', { method: 'POST', body: JSON.stringify({}) });
  } catch (err) {
    toast(err.message, true);
  }
}

export async function runFlash() {
  switchInspectorTab('build');
  try {
    await api('/api/flash', { method: 'POST', body: JSON.stringify({}) });
  } catch (err) {
    toast(err.message, true);
  }
}

export async function runVerify() {
  switchInspectorTab('build');
  try {
    const res = await api('/api/verify', {
      method: 'POST',
      body: JSON.stringify({ sessionId: state.activeSessionId }),
    });
    if (res.ok) toast('Build + Flash + Verify PASSED');
    else toast(`Verify stopped at ${res.stage}`, true);
    if (res.analysis) renderDiagnostics(res.analysis);
  } catch (err) {
    toast(err.message, true);
  }
}

// ===== Diagnostics & Crash Symbolizer =====
export async function runDiagnostics() {
  if (!state.activeSessionId) return toast('Open a session first', true);
  switchInspectorTab('diag');
  try {
    const res = await api(`/api/sessions/${state.activeSessionId}/analyze`);
    renderDiagnostics(res);
  } catch (err) {
    toast(err.message, true);
  }
}

export function renderDiagnostics(res) {
  state.lastDiag = res;
  const sum = $('#diag-summary');
  const color =
    res.health === 'healthy'
      ? 'var(--user-color)'
      : res.health === 'warning'
        ? 'var(--warn-color)'
        : 'var(--err-color)';
  sum.innerHTML = `<strong style="color:${color};text-transform:uppercase;">${escapeHtml(res.health)}</strong> — ${escapeHtml(res.summary)}`;

  const list = $('#diag-findings');
  if (!res.findings || res.findings.length === 0) {
    list.innerHTML = '<div class="muted">No faults, panics, or error patterns found.</div>';
    return;
  }
  list.innerHTML = res.findings
    .map(
      (f) => `
      <div class="finding-item ${escapeHtml(f.severity)}">
        <div class="finding-title">${escapeHtml(f.title)}</div>
        <div class="finding-line">${escapeHtml(f.line)}</div>
        <div class="finding-hint">${escapeHtml(f.hint)}</div>
      </div>
    `
    )
    .join('');
}

export async function runSymbolize() {
  if (!state.activeSessionId) return toast('Open a session first', true);
  const outEl = $('#sym-results');
  outEl.innerHTML = '<div class="muted">Decoding addresses with addr2line...</div>';
  try {
    const res = await api('/api/symbolize', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: state.activeSessionId,
        elfPath: $('#sym-elf-path').value.trim(),
        addr2linePath: $('#sym-tool-path').value.trim(),
      }),
    });
    state.lastSym = res;
    if (!res.ok) {
      const extra = res.addresses?.length
        ? `<div class="finding-line">Extracted addrs: ${escapeHtml(res.addresses.join(', '))}</div>`
        : '';
      outEl.innerHTML = `<div class="finding-item warning"><div class="finding-title">${escapeHtml(res.reason)}</div>${extra}</div>`;
      return;
    }
    outEl.innerHTML = res.frames
      .map(
        (f) => `
        <div class="finding-item error">
          <div class="finding-title mono">${escapeHtml(f.address)} — ${escapeHtml(f.symbol)}</div>
          <div class="finding-hint mono">${escapeHtml(f.location || f.raw)}</div>
        </div>
      `
      )
      .join('');
  } catch (err) {
    outEl.innerHTML = `<div class="finding-item error">${escapeHtml(err.message)}</div>`;
  }
}


// ===== Files / Editor =====
export async function loadFiles() {
  try {
    const res = await api('/api/files');
    const list = $('#file-list');
    list.innerHTML = (res.files || [])
      .map(
        (f) => `
        <button class="file-btn ${f.path === state.selectedFilePath ? 'active' : ''}" data-fpath="${escapeHtml(f.path)}">
          <span>${escapeHtml(f.path)}</span>
          <span class="muted">${formatBytes(f.size)}</span>
        </button>
      `
      )
      .join('');
    list.querySelectorAll('.file-btn').forEach((btn) => {
      btn.addEventListener('click', () => openFile(btn.dataset.fpath));
    });
  } catch (err) {
    console.error(err);
  }
}

export async function openFile(relPath) {
  try {
    const res = await api(`/api/files/read?path=${encodeURIComponent(relPath)}`);
    state.selectedFilePath = relPath;
    $('#editor-file-label').textContent = relPath;
    $('#file-editor').value = res.content;
    $('#btn-save-file').disabled = false;
    $$('.file-btn').forEach((b) => b.classList.toggle('active', b.dataset.fpath === relPath));
  } catch (err) {
    toast(err.message, true);
  }
}


export function openSettingsModal() {
  $('#set-logdir').value = state.settings.logDir || '';
  $('#set-maxlines').value = String(state.settings.maxBufferLines || 10000);
  $('#set-autosave').checked = Boolean(state.settings.autoSaveLogs);
  $('#set-showts').checked = Boolean(state.settings.showTimestamps);
  $('#set-guard').checked = Boolean(state.settings.guardEnabled);
  $('#set-guard-patterns').value = (state.settings.customGuardPatterns || []).join('\n');
  $('#logdir-browser').classList.add('hidden');
  openModal('modal-settings');
}


// ===== v0.5.0: AI Closed-Loop Debugging State Machine =====
export const LOOP_PHASES = ['OBSERVE', 'DIAGNOSE', 'PATCH', 'BUILD', 'FLASH', 'VERIFY'];

export function renderWorkflow() {
  const stepper = $('#wf-stepper');
  const badge = $('#wf-state-badge');
  const meta = $('#wf-meta');
  const list = $('#wf-transitions');
  if (!stepper || !badge || !meta || !list) return;

  const wf = state.workflow?.current;
  const curState = wf?.state || 'IDLE';
  badge.textContent = curState;
  badge.className = `badge ${
    curState === 'PASSED' ? 'ok' : curState === 'FAILED' || curState === 'ABORTED' ? 'err' : curState === 'IDLE' ? '' : 'warn'
  }`;

  const activeIdx = LOOP_PHASES.indexOf(curState);
  stepper.innerHTML = LOOP_PHASES.map((phase, idx) => {
    let cls = '';
    if (curState === 'PASSED') cls = 'done';
    else if (idx === activeIdx) cls = 'active';
    else if (activeIdx > idx) cls = 'done';
    return `<div class="wf-step ${cls}">${phase}</div>`;
  }).join('');

  if (!wf) {
    meta.textContent = 'No active workflow. Start a tracked loop or run an automated Build→Flash→Verify cycle.';
    list.innerHTML = '<div class="muted">No state transitions yet.</div>';
    return;
  }

  meta.innerHTML = `
    <div><strong>Goal:</strong> ${escapeHtml(wf.goal)}</div>
    <div class="mono" style="font-size:10.5px;margin-top:2px;">Iter ${wf.iteration}/${wf.maxIterations} · Verify: ${escapeHtml(wf.verifyPattern || '(none)')}</div>
    <div style="margin-top:2px;">${escapeHtml(wf.lastNote || '')}</div>
  `;

  const trs = (wf.transitions || []).slice().reverse();
  list.innerHTML = trs
    .map(
      (t) => `
      <div class="activity-item">
        <div class="activity-head">
          <span class="mono">${escapeHtml(t.from)} → <strong>${escapeHtml(t.to)}</strong> (iter ${t.iteration})</span>
          <span class="muted">${formatTimeMs(t.ts)}</span>
        </div>
        <div class="muted">${escapeHtml(t.note || '')}</div>
      </div>`
    )
    .join('');
}

// ===== v0.5.0: Board Profiles & Automated HIL Tests =====
export function renderProfiles() {
  const pSel = $('#profile-select');
  const meta = $('#profile-meta');
  const sSel = $('#test-suite-select');
  const sDesc = $('#test-suite-desc');
  const sessSel = $('#test-session-select');
  if (!pSel) return;

  const list = state.profiles || [];
  if (list.length > 0 && !list.some((p) => p.id === state.selectedProfileId)) {
    state.selectedProfileId = list[0].id;
  }

  pSel.innerHTML = list
    .map(
      (p) =>
        `<option value="${escapeHtml(p.id)}" ${p.id === state.selectedProfileId ? 'selected' : ''}>${escapeHtml(p.name)}</option>`
    )
    .join('');

  const cur = list.find((p) => p.id === state.selectedProfileId);
  if (cur && meta) {
    const regions = (cur.protectedRegions || []).map((r) => `${r.name} (${r.start}-${r.end})`).join(', ') || 'None';
    meta.innerHTML = `
      <div><strong>Chip:</strong> ${escapeHtml(cur.chip)} · <strong>Baud:</strong> ${cur.defaultBaud}</div>
      <div>${escapeHtml(cur.description || '')}</div>
      <div class="mono" style="font-size:10px;margin-top:3px;">Build: ${escapeHtml(cur.buildCmd || '(AI auto)')} | Verify: ${escapeHtml(cur.verifyPattern || '—')}</div>
      <div class="mono" style="font-size:10px;">Locked Flash: ${escapeHtml(regions)}</div>
    `;
  }

  const suites = cur?.testSuites || [];
  if (sSel) {
    sSel.innerHTML =
      suites.length > 0
        ? suites.map((su) => `<option value="${escapeHtml(su.id)}">${escapeHtml(su.name)} (${su.steps.length} steps)</option>`).join('')
        : '<option value="">No suites in profile</option>';
    const activeSuite = suites[0];
    if (sDesc) sDesc.textContent = activeSuite ? activeSuite.description || '' : '';
  }

  if (sessSel) {
    const sessions = Array.from(state.sessions.values());
    sessSel.innerHTML =
      sessions.length > 0
        ? sessions
            .map(
              (s) =>
                `<option value="${escapeHtml(s.id)}" ${s.id === state.activeSessionId ? 'selected' : ''}>${escapeHtml(s.name)}</option>`
            )
            .join('')
        : '<option value="">No open session</option>';
  }
}

export function renderTestRuns() {
  const el = $('#test-run-report');
  if (!el) return;
  const latest = (state.testRuns || [])[0];
  if (!latest) {
    el.innerHTML = '<div class="muted">Select a suite and click "Run Suite" to verify live hardware.</div>';
    return;
  }
  const badgeCls = latest.status === 'running' ? 'warn' : latest.ok ? 'ok' : 'err';
  const head = `
    <div class="finding-item ${latest.ok ? 'info' : 'error'}" style="margin-bottom:6px;">
      <div class="block-head">
        <strong>${escapeHtml(latest.suiteName)}</strong>
        <span class="badge ${badgeCls}">${escapeHtml(latest.status.toUpperCase())} ${latest.passed}/${latest.total}</span>
      </div>
      <div class="muted mono" style="font-size:10px;">Session: ${escapeHtml(latest.sessionName || latest.sessionId)} · ${latest.durationMs || 0}ms</div>
    </div>
  `;
  const stepsHtml = (latest.steps || [])
    .map(
      (st) => `
      <div class="test-step-item ${st.passed ? 'pass' : 'fail'}">
        <div class="block-head">
          <span class="mono" style="font-size:11px;">${st.passed ? '✓' : '✗'} #${st.index} ${escapeHtml(st.name)}</span>
          <span class="muted mono" style="font-size:10px;">${st.durationMs}ms</span>
        </div>
        <div class="muted" style="font-size:10.5px;">${escapeHtml(st.detail || '')}</div>
        ${st.outputSnippet ? `<pre class="code-box" style="margin-top:4px;max-height:70px;">${escapeHtml(st.outputSnippet)}</pre>` : ''}
      </div>`
    )
    .join('');
  el.innerHTML = head + stepsHtml;
}

// ===== v0.5.0: Hardware Security Governance & Audit =====
export function renderSecurityRegions() {
  const box = $('#sec-regions-list');
  if (!box) return;
  if (state.securityDraftRegions.length === 0) {
    box.innerHTML = '<div class="muted">No protected flash regions configured.</div>';
    return;
  }
  box.innerHTML = state.securityDraftRegions
    .map(
      (r, i) => `
      <div class="region-row" data-region-idx="${i}">
        <input type="text" data-rf="name" value="${escapeHtml(r.name || '')}" placeholder="Name" style="flex:1.2;" />
        <input type="text" data-rf="start" value="${escapeHtml(r.start || '')}" placeholder="0x00000000" style="flex:1;" />
        <input type="text" data-rf="end" value="${escapeHtml(r.end || '')}" placeholder="0x00080000" style="flex:1;" />
        <button type="button" class="btn btn-xs btn-ghost" data-rm-region="${i}" title="Remove">&times;</button>
      </div>`
    )
    .join('');
  box.querySelectorAll('[data-rf]').forEach((inp) => {
    inp.addEventListener('input', () => {
      const idx = Number(inp.closest('.region-row').dataset.regionIdx);
      if (state.securityDraftRegions[idx]) {
        state.securityDraftRegions[idx][inp.dataset.rf] = inp.value;
      }
    });
  });
  box.querySelectorAll('[data-rm-region]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.securityDraftRegions.splice(Number(btn.dataset.rmRegion), 1);
      renderSecurityRegions();
    });
  });
}

export function renderSecurity() {
  const sec = state.settings.security || {};
  const mode = sec.mode || 'supervised';
  state.securityDraftMode = mode;
  const pill = $('#btn-sec-mode-pill');
  if (pill) {
    pill.textContent = mode === 'read_only' ? 'READ-ONLY' : mode === 'autonomous' ? 'AUTO' : 'SUPERVISED';
    pill.className = `sec-pill mode-${mode}`;
  }

  $$('.sec-mode-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.secMode === mode);
  });

  const perms = sec.permissions || {};
  ['serialWrite', 'fileWrite', 'shellExec', 'flashFirmware', 'destructiveCmd'].forEach((k) => {
    const el = $(`#perm-${k}`);
    if (el && perms[k]) el.value = perms[k];
  });

  state.securityDraftRegions = (sec.protectedRegions || []).map((r) => ({ ...r }));
  renderSecurityRegions();

  const tokEl = $('#sec-api-token');
  if (tokEl && state.apiToken && !tokEl.value) {
    tokEl.value = state.apiToken;
  }
}

export function renderAuditLog() {
  const el = $('#sec-audit-list');
  if (!el) return;
  const list = state.audit || [];
  if (list.length === 0) {
    el.innerHTML = '<div class="muted">No security audit events recorded yet.</div>';
    return;
  }
  el.innerHTML = list
    .slice(0, 40)
    .map((a) => {
      const ok = a.decision === 'allowed' || a.decision === 'approved';
      return `
        <div class="activity-item">
          <div class="activity-head">
            <span class="mono">${escapeHtml(a.tool || a.category)}</span>
            <span class="badge ${ok ? 'ok' : 'err'}">${escapeHtml(String(a.decision || '').toUpperCase())}</span>
          </div>
          <div class="mono" style="font-size:10.5px;color:var(--text);">${escapeHtml(a.command || '')}</div>
          <div class="muted" style="font-size:10px;">${formatTimeMs(a.ts)} · ${escapeHtml(a.reason || '')}</div>
        </div>`;
    })
    .join('');
}


export function renderHighlightRules() {
  const box = $('#hl-rules-list');
  if (!box) return;
  if (state.highlightDraft.length === 0) {
    box.innerHTML = '<div class="muted">No highlight rules. Click "+ Add Rule" to create one.</div>';
    return;
  }
  const colorOpts = [
    ['red', 'Red'],
    ['yellow', 'Yellow'],
    ['green', 'Green'],
    ['cyan', 'Cyan'],
    ['blue', 'Blue'],
    ['magenta', 'Magenta'],
    ['bg-red', 'Red BG'],
    ['bg-yellow', 'Yellow BG'],
    ['bg-green', 'Green BG'],
    ['bg-cyan', 'Cyan BG'],
  ];
  box.innerHTML = state.highlightDraft
    .map(
      (r, i) => `
      <div class="hl-row" data-hl-idx="${i}">
        <input type="checkbox" data-hl-f="enabled" ${r.enabled !== false ? 'checked' : ''} title="Enable rule" />
        <input type="text" data-hl-f="pattern" value="${escapeHtml(r.pattern || '')}" placeholder="Keyword or regex (e.g. i2c|spi|ble)" />
        <select data-hl-f="color">
          ${colorOpts.map(([v, lbl]) => `<option value="${v}" ${r.color === v ? 'selected' : ''}>${lbl}</option>`).join('')}
        </select>
        <label class="hex-toggle" title="Bold"><input type="checkbox" data-hl-f="bold" ${r.bold ? 'checked' : ''} />B</label>
        <button type="button" class="btn btn-xs btn-ghost" data-hl-rm="${i}" title="Remove rule">&times;</button>
      </div>`
    )
    .join('');

  box.querySelectorAll('[data-hl-f]').forEach((el) => {
    const handler = () => {
      const idx = Number(el.closest('.hl-row').dataset.hlIdx);
      const item = state.highlightDraft[idx];
      if (!item) return;
      const f = el.dataset.hlF;
      item[f] = el.type === 'checkbox' ? el.checked : el.value;
    };
    el.addEventListener('input', handler);
    el.addEventListener('change', handler);
  });

  box.querySelectorAll('[data-hl-rm]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.highlightDraft.splice(Number(btn.dataset.hlRm), 1);
      renderHighlightRules();
    });
  });
}

export function openHighlightsModal() {
  state.highlightDraft = (state.settings.highlights || []).map((r) => ({ ...r }));
  renderHighlightRules();
  openModal('modal-highlights');
}


export function updateTransferProgress(p) {
  if (!p) return;
  const wrap = $('#xfer-progress-wrap');
  if (!wrap) return;
  wrap.classList.remove('hidden');
  const lbl = $('#xfer-progress-label');
  const stats = $('#xfer-progress-stats');
  const fill = $('#xfer-bar-fill');
  const speedKb = ((p.speedBps || 0) / 1024).toFixed(1);
  if (lbl) {
    lbl.textContent = `${p.protocol.toUpperCase()} ${p.direction}: ${p.filename} (${p.status})`;
  }
  if (stats) {
    stats.textContent = `${p.percent || 0}% · ${formatBytes(p.transferredBytes)} / ${formatBytes(p.totalBytes)} · ${speedKb} KB/s${p.retries ? ` · ${p.retries} retries` : ''}`;
  }
  if (fill) {
    fill.style.width = `${Math.min(100, Math.max(0, p.percent || 0))}%`;
  }
  if (p.status === 'completed' || p.status === 'error' || p.status === 'cancelled') {
    $('#btn-xfer-cancel')?.classList.add('hidden');
    if (p.status === 'completed' && p.direction === 'receive') {
      refreshTransferDownloads();
    }
  }
}

export async function refreshTransferDownloads() {
  const box = $('#xfer-downloads-list');
  if (!box) return;
  try {
    const res = await api('/api/transfers');
    const files = res.downloads || [];
    if (files.length === 0) {
      box.innerHTML = '<div class="muted">No files received from board yet.</div>';
      return;
    }
    box.innerHTML = files
      .map(
        (f) => `
        <div class="activity-item">
          <div class="activity-head">
            <span class="mono">${escapeHtml(f.filename)} (${formatBytes(f.size)})</span>
            <a class="btn btn-xs btn-secondary" href="/api/transfers/download/${encodeURIComponent(f.filename)}" download="${escapeHtml(f.filename)}">Download</a>
          </div>
        </div>`
      )
      .join('');
  } catch {
    box.innerHTML = '<div class="muted">Unable to load downloads.</div>';
  }
}

export function openTransferModal(sessionId) {
  const sid = sessionId || state.activeSessionId;
  if (!sid) return toast('Open a serial or Telnet session first', true);
  const s = state.sessions.get(sid);
  $('#xfer-session-id').value = sid;
  $('#modal-xfer-title').textContent = `Serial File Transfer — ${s?.name || sid}`;
  refreshTransferDownloads();
  openModal('modal-transfer');
}
