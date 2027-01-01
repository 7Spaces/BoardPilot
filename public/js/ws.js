import { state, runtime, JOB_OUTPUT_MAX_CHARS } from './state.js';
import { $, toast, api, playAlertTone } from './core.js';
import { invalidateHighlightsCache } from './terminal-format.js';
import { disposeXterm, renderWorkspace, updatePaneHeaderStatus, renderPaneLog, appendEntryToPane } from './terminal.js';
import { scheduleRxFlush, renderProjects, recordConnHistory, renderSessions } from './sidebar.js';
import { queueChatDelta, patchChatMessageTools, patchChatMessageDone, renderChatAll, renderChatMessages, renderChatSendState, renderChatQueue, renderAgyAuthCard } from './chat.js';
import { appendTimelineEventRow } from './timeline.js';
import { renderSettingsMeta, renderControlMode, renderGuardApprovals, renderPrompts, loadMcpInfo, renderMcpActivity, renderJobHistory, switchInspectorTab, loadFiles, openFile, renderWorkflow, renderProfiles, renderTestRuns, renderSecurity, renderAuditLog, updateTransferProgress } from './inspector.js';

export function wsSend(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(obj));
  }
}

export function syncTimelineSubscription(force = false) {
  const active = state.layout === 'timeline';
  if (!force && runtime.lastTimelineSubscribed === active) return;
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  runtime.lastTimelineSubscribed = active;
  wsSend({ type: 'timeline_subscribe', active });
}

// ===== WebSocket =====
export function connectWs() {
  if (runtime.wsReconnectTimer) {
    clearTimeout(runtime.wsReconnectTimer);
    runtime.wsReconnectTimer = null;
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const tokenQuery = state.apiToken ? `?token=${encodeURIComponent(state.apiToken)}` : '';
  const ws = new WebSocket(`${proto}//${location.host}/ws${tokenQuery}`);
  state.ws = ws;

  ws.onopen = () => {
    runtime.wsReconnectDelay = 1000;
    $('#ws-indicator').classList.add('connected');
    $('#ws-label').textContent = 'Live';
    syncTimelineSubscription(true);
    api('/api/health')
      .then((health) => {
        const verEl = $('#brand-ver');
        if (verEl && health?.version) verEl.textContent = `v${health.version}`;
      })
      .catch(() => {});
  };

  ws.onclose = () => {
    if (state.ws !== ws) return;
    $('#ws-indicator').classList.remove('connected');
    $('#ws-label').textContent = 'Reconnecting';
    if (runtime.wsReconnectTimer) clearTimeout(runtime.wsReconnectTimer);
    const delay = runtime.wsReconnectDelay;
    runtime.wsReconnectDelay = Math.min(8000, runtime.wsReconnectDelay * 2);
    runtime.wsReconnectTimer = setTimeout(() => {
      runtime.wsReconnectTimer = null;
      connectWs();
    }, delay);
  };

  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleWsEvent(msg.type, msg.payload);
  };
}

export async function handleWsEvent(type, payload) {
  if (type === 'snapshot') {
    state.projects = payload.projects.projects || [];
    state.activeProjectId = payload.projects.activeProjectId;
    if (payload.settings) {
      state.settings = { ...state.settings, ...payload.settings };
      invalidateHighlightsCache();
    }
    state.prompts = payload.prompts || [];
    state.guardApprovals = payload.guardApprovals || [];
    state.jobs = payload.jobs || [];
    state.mcpActivity = payload.mcpActivity || [];
    if (payload.chat) {
      state.chat.providers = payload.chat.providers;
      state.chat.activeThreadId = payload.chat.activeThreadId;
      state.chat.threads = payload.chat.threads || [];
      state.chat.agyAuth = payload.chat.agyAuth || null;
    }
    if (payload.workflow) state.workflow = payload.workflow;
    if (payload.profiles) state.profiles = payload.profiles;
    if (payload.testRuns) state.testRuns = payload.testRuns;
    if (payload.audit) state.audit = payload.audit;
    if (payload.controlMode) state.controlMode = payload.controlMode;
    const urlMode = new URLSearchParams(window.location.search).get('mode');
    const isPluginMode = (urlMode || payload.mode || 'standalone') === 'plugin';
    document.body.classList.toggle('mode-plugin', isPluginMode);
    if (isPluginMode && $('.itab.active')?.dataset?.tab === 'chat') {
      switchInspectorTab('diag');
    }
    const savedLeftW = localStorage.getItem('bp_sidebar_width');
    if (savedLeftW && $('#left-sidebar')) $('#left-sidebar').style.width = `${savedLeftW}px`;
    const savedRightW = localStorage.getItem('bp_inspector_width_v2');
    if (savedRightW && $('#inspector-drawer')) {
      const clampedW = Math.min(560, Math.max(260, Number(savedRightW) || 316));
      $('#inspector-drawer').style.width = `${Math.round(clampedW)}px`;
    }
    const savedLeftRaw = localStorage.getItem('bp_sidebar_collapsed');
    const savedLeftCol = savedLeftRaw !== null ? savedLeftRaw === '1' : window.innerWidth <= 900;
    if ($('#left-sidebar')) {
      $('#left-sidebar').classList.toggle('collapsed', savedLeftCol);
      $('#resizer-left')?.classList.toggle('hidden', savedLeftCol);
    }
    const savedRightCol = localStorage.getItem('bp_inspector_collapsed');
    const collapseRight = savedRightCol !== null ? savedRightCol === '1' : isPluginMode;
    if ($('#inspector-drawer')) {
      $('#inspector-drawer').classList.toggle('collapsed', collapseRight);
      $('#resizer-right')?.classList.toggle('hidden', collapseRight);
    }

    state.sessions.clear();
    for (const s of payload.sessions || []) {
      state.sessions.set(s.id, s);
      if (!state.buffers.has(s.id)) state.buffers.set(s.id, []);
      recordConnHistory(s);
    }
    if (!state.activeSessionId && state.sessions.size > 0) {
      state.activeSessionId = Array.from(state.sessions.keys())[0];
    }

    renderControlMode();
    renderSettingsMeta();
    renderProjects();
    renderSessions();
    renderGuardApprovals();
    renderPrompts();
    renderMcpActivity();
    renderJobHistory();
    renderChatAll();
    renderWorkflow();
    renderProfiles();
    renderTestRuns();
    renderSecurity();
    renderAuditLog();
    renderWorkspace();

    // Hydrate existing buffers
    for (const s of state.sessions.values()) {
      api(`/api/sessions/${s.id}/read?maxEntries=${Math.min(state.settings.maxBufferLines || 2000, 2000)}`)
        .then((res) => {
          state.buffers.set(s.id, res.entries || []);
          renderPaneLog(s.id);
        })
        .catch(() => {});
    }

    loadFiles();
    loadMcpInfo();
    return;
  }

  if (type === 'control_mode_changed') {
    state.controlMode = payload.mode || 'collaborative';
    renderControlMode();
    return;
  }

  if (type === 'settings_updated') {
    const prevHl = JSON.stringify(state.settings.highlights || []);
    const prevShowTs = Boolean(state.settings.showTimestamps);
    const prevTsFmt = state.settings.timestampFormat || '';
    state.settings = { ...state.settings, ...payload };
    const nextHl = JSON.stringify(state.settings.highlights || []);
    const nextShowTs = Boolean(state.settings.showTimestamps);
    const nextTsFmt = state.settings.timestampFormat || '';
    if (prevHl !== nextHl) invalidateHighlightsCache();
    renderSettingsMeta();
    renderSecurity();
    if (prevHl !== nextHl || prevShowTs !== nextShowTs || prevTsFmt !== nextTsFmt) {
      for (const id of state.xtermMap.keys()) {
        renderPaneLog(id);
      }
    }
    return;
  }

  if (type === 'session_updated') {
    const prev = state.sessions.get(payload.id);
    const existed = Boolean(prev);
    state.sessions.set(payload.id, payload);
    if (!state.buffers.has(payload.id)) state.buffers.set(payload.id, []);
    if (!state.activeSessionId) state.activeSessionId = payload.id;
    recordConnHistory(payload);
    renderSessions();
    if (!existed) {
      renderWorkspace();
    } else {
      updatePaneHeaderStatus(payload.id);
    }
    return;
  }

  if (type === 'session_closed') {
    const sid = payload.sessionId;
    disposeXterm(sid);
    runtime.dirtyRxSessions.delete(sid);
    runtime.pendingTermWrites.delete(sid);
    state.sessions.delete(sid);
    state.buffers.delete(sid);
    state.cmdHistory.delete(sid);
    state.cmdHistIdx.delete(sid);
    state.paneFilters.delete(sid);
    state.paneTimestamps.delete(sid);
    state.paneDrafts.delete(sid);
    state.paneRawMode.delete(sid);
    state.paneRxMode.delete(sid);
    state.paneRepeatOpen.delete(sid);
    if (state.activeSessionId === sid) {
      state.activeSessionId = state.sessions.size > 0 ? Array.from(state.sessions.keys())[0] : null;
    }
    renderSessions();
    renderWorkspace();
    return;
  }

  if (type === 'session_cleared') {
    state.buffers.set(payload.sessionId, []);
    runtime.pendingTermWrites.delete(payload.sessionId);
    renderPaneLog(payload.sessionId);
    return;
  }

  if (type === 'session_data') {
    const { sessionId, entry } = payload;
    if (!state.buffers.has(sessionId)) state.buffers.set(sessionId, []);
    const buf = state.buffers.get(sessionId);
    buf.push(entry);
    const limit = state.settings.maxBufferLines || 10000;
    if (buf.length > limit) buf.splice(0, buf.length - limit);
    appendEntryToPane(sessionId, entry);
    const s = state.sessions.get(sessionId);
    if (s) {
      if (entry.source === 'device') s.rxBytes += entry.text.length;
      else if (entry.source === 'user' || entry.source === 'ai') s.txBytes += entry.text.length;
      scheduleRxFlush(sessionId);
    }
    return;
  }

  if (type === 'project_changed') {
    const list = await api('/api/projects');
    state.projects = list.projects;
    state.activeProjectId = list.activeProjectId;
    renderProjects();
    loadFiles();
    return;
  }

  if (type === 'file_changed') {
    loadFiles();
    if (payload.path && payload.path === state.selectedFilePath && payload.source === 'ai') {
      openFile(payload.path);
      toast(`AI modified ${payload.path}`);
    }
    return;
  }

  if (type === 'job_started') {
    $('#job-status-badge').textContent = `${payload.kind.toUpperCase()} Running...`;
    $('#job-status-badge').className = 'badge warn';
    $('#job-output').textContent = `$ ${payload.cmd}\n`;
    return;
  }

  if (type === 'job_output') {
    const box = $('#job-output');
    const next = box.textContent + payload.text;
    box.textContent = next.length > JOB_OUTPUT_MAX_CHARS ? next.slice(-JOB_OUTPUT_MAX_CHARS) : next;
    box.scrollTop = box.scrollHeight;
    return;
  }

  if (type === 'job_finished') {
    const ok = payload.status === 'success';
    $('#job-status-badge').textContent = ok ? `${payload.kind.toUpperCase()} OK` : `${payload.kind.toUpperCase()} FAIL (${payload.exitCode})`;
    $('#job-status-badge').className = `badge ${ok ? 'ok' : 'err'}`;
    state.jobs.unshift(payload);
    if (state.jobs.length > 100) state.jobs.length = 100;
    toast(ok ? `${payload.kind} completed` : `${payload.kind} failed (exit ${payload.exitCode})`, !ok);
    return;
  }

  if (type === 'guard_approval') {
    state.guardApprovals.unshift(payload);
    if (state.guardApprovals.length > 100) state.guardApprovals.length = 100;
    renderGuardApprovals();
    playAlertTone(true);
    toast(`GUARD BLOCKED: ${payload.command}`, true);
    return;
  }

  if (type === 'guard_approval_updated') {
    const idx = state.guardApprovals.findIndex((a) => a.id === payload.id);
    if (idx >= 0) state.guardApprovals[idx] = payload;
    else state.guardApprovals.unshift(payload);
    renderGuardApprovals();
    return;
  }

  if (type === 'user_prompt') {
    state.prompts.unshift(payload);
    if (state.prompts.length > 100) state.prompts.length = 100;
    renderPrompts();
    playAlertTone(false);
    toast(`AI needs your action: ${payload.title}`);
    return;
  }

  if (type === 'user_prompt_updated') {
    const idx = state.prompts.findIndex((p) => p.id === payload.id);
    if (idx >= 0) state.prompts[idx] = payload;
    else state.prompts.unshift(payload);
    renderPrompts();
    return;
  }

  if (type === 'mcp_activity') {
    state.mcpActivity.unshift(payload);
    if (state.mcpActivity.length > 40) state.mcpActivity.pop();
    renderMcpActivity();
    return;
  }

  if (type === 'timeline_event') {
    state.timeline.events.push(payload);
    if (state.timeline.events.length > 2000) {
      state.timeline.events.splice(0, state.timeline.events.length - 2000);
    }
    if (state.layout === 'timeline') {
      appendTimelineEventRow(payload);
    }
    return;
  }

  if (type === 'workflow_updated') {
    state.workflow.current = payload;
    renderWorkflow();
    return;
  }

  if (type === 'audit_entry') {
    state.audit.unshift(payload);
    if (state.audit.length > 100) state.audit.pop();
    renderAuditLog();
    return;
  }

  if (type === 'transfer_progress') {
    updateTransferProgress(payload);
    return;
  }

  if (type === 'test_run_started') {
    state.testRuns.unshift(payload);
    if (state.testRuns.length > 100) state.testRuns.length = 100;
    renderTestRuns();
    return;
  }

  if (type === 'test_step_done') {
    const run = state.testRuns.find((r) => r.id === payload.runId);
    if (run) {
      run.steps = run.steps || [];
      run.steps.push(payload.step);
      if (payload.step.passed) run.passed = (run.passed || 0) + 1;
      else run.failed = (run.failed || 0) + 1;
      renderTestRuns();
    }
    return;
  }

  if (type === 'test_run_finished') {
    const idx = state.testRuns.findIndex((r) => r.id === payload.id);
    if (idx >= 0) state.testRuns[idx] = payload;
    else state.testRuns.unshift(payload);
    renderTestRuns();
    toast(
      payload.ok
        ? `HIL Tests PASSED (${payload.passed}/${payload.total})`
        : `HIL Tests FAILED (${payload.failed}/${payload.total} failed)`,
      !payload.ok
    );
    return;
  }

  if (type === 'chat_threads_updated') {
    state.chat.providers = payload.providers || state.chat.providers;
    state.chat.activeThreadId = payload.activeThreadId;
    state.chat.threads = payload.threads || [];
    if (payload.agyAuth !== undefined) state.chat.agyAuth = payload.agyAuth;
    renderChatAll();
    return;
  }

  if (type === 'chat_message_added') {
    const t = state.chat.threads.find((x) => x.id === payload.threadId);
    if (t) {
      t.running = true;
      t.messages.push(payload.userMsg, payload.assistantMsg);
      if (t.id === state.chat.activeThreadId) renderChatMessages();
      renderChatSendState();
    }
    return;
  }

  if (type === 'chat_delta') {
    const t = state.chat.threads.find((x) => x.id === payload.threadId);
    const msg = t?.messages.find((m) => m.id === payload.messageId);
    if (msg) {
      msg.text += payload.delta;
      if (t.id === state.chat.activeThreadId) {
        queueChatDelta(msg.id);
      }
    }
    return;
  }

  if (type === 'chat_tool') {
    const t = state.chat.threads.find((x) => x.id === payload.threadId);
    const msg = t?.messages.find((m) => m.id === payload.messageId);
    if (msg) {
      msg.tools = msg.tools || [];
      msg.tools.push(payload.toolEvent);
      if (t.id === state.chat.activeThreadId) {
        if (!patchChatMessageTools(msg)) renderChatMessages();
      }
    }
    return;
  }

  if (type === 'chat_done') {
    const t = state.chat.threads.find((x) => x.id === payload.threadId);
    if (t) {
      t.running = false;
      const idx = t.messages.findIndex((m) => m.id === payload.assistantMsg.id);
      if (idx >= 0) t.messages[idx] = payload.assistantMsg;
      if (t.id === state.chat.activeThreadId) {
        if (runtime.chatDeltaMsgId === payload.assistantMsg.id && runtime.chatDeltaRaf) {
          cancelAnimationFrame(runtime.chatDeltaRaf);
          runtime.chatDeltaRaf = 0;
          runtime.chatDeltaMsgId = null;
        }
        if (!patchChatMessageDone(payload.assistantMsg)) renderChatMessages();
        renderChatSendState();
      }
    }
    return;
  }

  if (type === 'chat_stopped') {
    const t = state.chat.threads.find((x) => x.id === payload.threadId);
    if (t) {
      t.running = false;
      if (t.id === state.chat.activeThreadId) renderChatSendState();
    }
    return;
  }

  if (type === 'chat_queue_updated') {
    const t = state.chat.threads.find((x) => x.id === payload.threadId);
    if (t) {
      t.queue = payload.queue || [];
      if (t.id === state.chat.activeThreadId) renderChatQueue();
    }
    return;
  }

  if (type === 'chat_agy_auth') {
    state.chat.agyAuth = payload || null;
    renderAgyAuthCard();
  }
}

