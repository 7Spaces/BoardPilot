'use strict';

(() => {
  const BAUD_OPTIONS = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600, 1000000, 1500000, 2000000, 3000000];

  const state = {
    projects: [],
    activeProjectId: null,
    settings: {
      logDir: '',
      autoSaveLogs: true,
      maxBufferLines: 10000,
      showTimestamps: true,
      guardEnabled: true,
      customGuardPatterns: [],
      highlights: [],
    },
    sessions: new Map(), // id -> session object
    buffers: new Map(), // id -> array of entries
    cmdHistory: new Map(), // id -> string[]
    cmdHistIdx: new Map(), // id -> number
    paneFilters: new Map(), // id -> string
    paneTimestamps: new Map(), // id -> boolean
    paneDrafts: new Map(), // id -> string
    paneRawMode: new Map(), // id -> boolean
    paneRxMode: new Map(), // id -> 'text' | 'hex' | 'dump'
    paneRepeatOpen: new Map(), // id -> boolean
    highlightDraft: [],
    xtermMap: new Map(), // id -> { term, fitAddon, resizeObs, atLineStart, hexOffset }
    activeSessionId: null,
    sessionOrder: [],
    layout: 'tabs', // 'tabs' | 'split' | 'grid'
    splitDir: localStorage.getItem('bp_split_dir') === 'vertical' ? 'vertical' : 'horizontal',
    splitRatio: Math.min(85, Math.max(15, Number(localStorage.getItem('bp_split_ratio')) || 50)),
    gridColRatio: Math.min(85, Math.max(15, Number(localStorage.getItem('bp_grid_col_ratio')) || 50)),
    gridRowRatio: Math.min(85, Math.max(15, Number(localStorage.getItem('bp_grid_row_ratio')) || 50)),
    prompts: [],
    guardApprovals: [],
    jobs: [],
    mcpActivity: [],
    mcpInfo: null,
    selectedFilePath: null,
    chat: {
      providers: null,
      activeThreadId: null,
      threads: [],
      pendingQuotes: [],
      expandedTools: new Set(),
      agyAuth: null,
    },
    lastDiag: null,
    lastSym: null,
    apiToken: localStorage.getItem('boardpilot_api_token') || '',
    timeline: {
      events: [],
      cores: [],
      level: 'all',
      q: '',
      correlation: null,
    },
    workflow: {
      current: null,
    },
    profiles: [],
    selectedProfileId: 'demo-mcu',
    testRuns: [],
    audit: [],
    securityDraftMode: 'supervised',
    securityDraftRegions: [],
    ws: null,
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function toast(msg, isErr = false) {
    const el = $('#toast');
    el.textContent = msg;
    el.style.borderColor = isErr ? 'var(--err-color)' : 'var(--accent)';
    el.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), 2800);
  }

  let sharedAudioCtx = null;
  function playAlertTone(urgent = false) {
    try {
      const AudioCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtor) return;
      if (!sharedAudioCtx) sharedAudioCtx = new AudioCtor();
      if (sharedAudioCtx.state === 'suspended') sharedAudioCtx.resume().catch(() => {});
      const ctx = sharedAudioCtx;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = urgent ? 'triangle' : 'sine';
      osc.frequency.setValueAtTime(urgent ? 520 : 660, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(urgent ? 780 : 880, ctx.currentTime + 0.16);
      gain.gain.setValueAtTime(0.09, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.3);
    } catch {
      // autoplay blocked or unavailable
    }
  }

  async function api(path, options = {}) {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (state.apiToken) headers.Authorization = `Bearer ${state.apiToken}`;
    const res = await fetch(path, {
      ...options,
      headers,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function copyToClipboard(text) {
    const value = String(text ?? '');
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(value);
        return true;
      } catch {
        // Fallback below for non-secure origins or denied permissions
      }
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = value;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }

  function stripAnsi(str) {
    // eslint-disable-next-line no-control-regex
    return String(str).replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function pad3(n) {
    return String(n).padStart(3, '0');
  }

  function formatTimeMs(ts, fallback) {
    if (fallback) return fallback;
    if (!ts) return '';
    const d = new Date(ts);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
  }

  function formatBytes(n) {
    if (!n) return '0 B';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function getActiveProject() {
    return state.projects.find((p) => p.id === state.activeProjectId) || state.projects[0] || null;
  }

  function isShowTs(sessionId) {
    if (state.paneTimestamps.has(sessionId)) return Boolean(state.paneTimestamps.get(sessionId));
    return Boolean(state.settings.showTimestamps);
  }

  // ===== Shared Hot-Path State (Commit 4) =====
  const utf8Encoder = new TextEncoder();
  const JOB_OUTPUT_MAX_CHARS = 200 * 1024;
  let wsReconnectTimer = null;
  let wsReconnectDelay = 1000;
  const dirtyRxSessions = new Set();
  let rxFlushTimer = null;
  const pendingTermWrites = new Map();
  let termWriteRaf = 0;
  let pendingTimelineRows = [];
  let timelineFlushRaf = 0;
  let chatDeltaRaf = 0;
  let chatDeltaAtBottom = true;
  let chatDeltaMsgId = null;
  let fitAllRaf = 0;
  let mountedLayoutMode = null;
  let compiledHighlightsCache = [];
  let compiledHighlightsKey = null;
  let compiledTimelineQ = '';
  let compiledTimelineRe = null;
  let lastTimelineSubscribed = null;

  function wsSend(obj) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(obj));
    }
  }

  function syncTimelineSubscription(force = false) {
    const active = state.layout === 'timeline';
    if (!force && lastTimelineSubscribed === active) return;
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
    lastTimelineSubscribed = active;
    wsSend({ type: 'timeline_subscribe', active });
  }

  function scheduleRxFlush(sessionId) {
    dirtyRxSessions.add(sessionId);
    if (rxFlushTimer) return;
    rxFlushTimer = setTimeout(() => {
      rxFlushTimer = null;
      for (const sid of dirtyRxSessions) {
        const s = state.sessions.get(sid);
        if (!s || s.status === 'disconnected' || s.status === 'paused' || s.status === 'error') continue;
        const el = document.querySelector(`[data-sid-rx="${CSS.escape ? CSS.escape(sid) : sid}"]`);
        if (el) el.textContent = ` · RX ${formatBytes(s.rxBytes)}`;
      }
      dirtyRxSessions.clear();
    }, 250);
  }

  function invalidateHighlightsCache() {
    compiledHighlightsKey = null;
  }

  function scheduleFitAllTerminals() {
    if (fitAllRaf) return;
    fitAllRaf = requestAnimationFrame(() => {
      fitAllRaf = 0;
      fitAllTerminals();
    });
  }

  function flushChatDelta() {
    chatDeltaRaf = 0;
    const t = getActiveChatThread();
    if (!t || !chatDeltaMsgId) return;
    const msg = t.messages.find((m) => m.id === chatDeltaMsgId);
    if (!msg) return;
    const bodyEl = document.querySelector(`[data-chat-body="${msg.id}"]`);
    if (bodyEl) {
      bodyEl.innerHTML = renderChatMarkdown(msg.text);
      const box = $('#chat-messages');
      if (box && chatDeltaAtBottom) box.scrollTop = box.scrollHeight;
    } else {
      renderChatMessages();
    }
  }

  function queueChatDelta(msgId) {
    const box = $('#chat-messages');
    if (box) {
      chatDeltaAtBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
    }
    chatDeltaMsgId = msgId;
    if (!chatDeltaRaf) {
      chatDeltaRaf = requestAnimationFrame(flushChatDelta);
    }
  }

  // ===== WebSocket =====
  function connectWs() {
    if (wsReconnectTimer) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const tokenQuery = state.apiToken ? `?token=${encodeURIComponent(state.apiToken)}` : '';
    const ws = new WebSocket(`${proto}//${location.host}/ws${tokenQuery}`);
    state.ws = ws;

    ws.onopen = () => {
      wsReconnectDelay = 1000;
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
      if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
      const delay = wsReconnectDelay;
      wsReconnectDelay = Math.min(8000, wsReconnectDelay * 2);
      wsReconnectTimer = setTimeout(() => {
        wsReconnectTimer = null;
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

  async function handleWsEvent(type, payload) {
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
      dirtyRxSessions.delete(sid);
      pendingTermWrites.delete(sid);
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
      pendingTermWrites.delete(payload.sessionId);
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
          if (chatDeltaMsgId === payload.assistantMsg.id && chatDeltaRaf) {
            cancelAnimationFrame(chatDeltaRaf);
            chatDeltaRaf = 0;
            chatDeltaMsgId = null;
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

  function renderSettingsMeta() {
    const el = $('#meta-logdir');
    if (el) {
      el.textContent = state.settings.autoSaveLogs
        ? `${state.settings.logDir} (${state.settings.maxBufferLines} lines)`
        : 'Disk auto-save OFF';
    }
  }

  // ===== Rendering: Projects =====
  function renderProjects() {
    const sel = $('#project-select');
    sel.innerHTML = state.projects
      .map(
        (p) =>
          `<option value="${escapeHtml(p.id)}" ${p.id === state.activeProjectId ? 'selected' : ''}>${escapeHtml(p.name)}</option>`
      )
      .join('');

    const proj = getActiveProject();
    if (!proj) return;
    $('#meta-board').textContent = proj.board || 'Auto (AI discovers from codebase)';
    $('#meta-path').textContent = proj.rootPath || '—';
    $('#build-cmd-hint').textContent =
      proj.buildCmd || proj.flashCmd
        ? `build: ${proj.buildCmd || '(AI auto)'}\nflash: ${proj.flashCmd || '(AI auto)'}`
        : 'AI Auto-Discovery Mode: AI inspects your project files and runs board-specific build/flash commands via boardpilot_run_command.';

    migrateLegacyLocalMacros(proj);
    renderMacros(proj);
  }

  function migrateLegacyLocalMacros(proj) {
    if (!proj || !proj.id) return;
    const customKey = 'bp_custom_macros_v1';
    let map;
    try {
      map = JSON.parse(localStorage.getItem(customKey) || '{}') || {};
    } catch {
      return;
    }
    const legacy = Array.isArray(map[proj.id]) ? map[proj.id] : [];
    if (legacy.length === 0) return;
    const existing = proj.macros || [];
    const merged = [...existing];
    for (const item of legacy) {
      if (!item || !item.cmd) continue;
      if (!merged.some((m) => m.label === item.label && m.cmd === item.cmd)) {
        merged.push({ label: item.label || item.cmd, cmd: item.cmd });
      }
    }
    delete map[proj.id];
    try {
      localStorage.setItem(customKey, JSON.stringify(map));
    } catch {
      // ignore
    }
    if (merged.length !== existing.length) {
      proj.macros = merged;
      saveProjectMacros(merged).catch(() => {});
    }
  }

  function decodeMacroEol(code, sessionId) {
    if (code === undefined || code === null) {
      const isRaw = sessionId && state.paneRawMode.has(sessionId) ? state.paneRawMode.get(sessionId) : true;
      return isRaw ? '\r' : '\r\n';
    }
    if (code === 'LF' || code === '\n') return '\n';
    if (code === 'CR' || code === '\r') return '\r';
    if (code === 'NONE' || code === '') return '';
    return '\r\n';
  }

  function encodeMacroEol(eol) {
    if (eol === '\n' || eol === 'LF') return 'LF';
    if (eol === '\r' || eol === 'CR') return 'CR';
    if (eol === '' || eol === 'NONE') return 'NONE';
    return 'CRLF';
  }

  async function saveProjectMacros(macros) {
    const proj = getActiveProject();
    if (!proj) throw new Error('No active project');
    const updated = await api(`/api/projects/${proj.id}`, {
      method: 'PUT',
      body: JSON.stringify({ macros }),
    });
    const idx = state.projects.findIndex((p) => p.id === updated.id);
    if (idx >= 0) state.projects[idx] = updated;
    renderMacros(updated);
    return updated;
  }

  async function runQuickMacro(m) {
    if (!state.activeSessionId) return toast('Open a session first', true);
    const sid = state.activeSessionId;
    const eol = decodeMacroEol(m.lineEnding, sid);
    const hex = Boolean(m.hex);
    const delayMs = Math.max(0, Math.min(Number(m.delayMs ?? 150), 10000));
    const lines = String(m.cmd || '')
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l, i, arr) => l.length > 0 || arr.length === 1);

    if (lines.length <= 1) {
      sendToSession(sid, lines[0] || '', { lineEnding: eol, hex });
      return;
    }

    toast(`Running macro "${m.label}" (${lines.length} lines)…`);
    for (let i = 0; i < lines.length; i++) {
      sendToSession(sid, lines[i], { lineEnding: eol, hex });
      if (i < lines.length - 1 && delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }

  function openMacroModal(editIdx = -1, prefill = null) {
    const proj = getActiveProject();
    if (!proj) return toast('No active project', true);
    const macros = proj.macros || [];
    const existing = editIdx >= 0 ? macros[editIdx] : null;
    const src = existing || prefill || {};

    $('#macro-edit-idx').value = String(existing ? editIdx : -1);
    $('#modal-macro-title').textContent = existing ? 'Edit Quick Macro' : 'Add Quick Macro';
    $('#macro-label').value = src.label || '';
    $('#macro-cmd').value = src.cmd || '';
    $('#macro-eol').value = encodeMacroEol(src.lineEnding !== undefined ? src.lineEnding : '\r\n');
    $('#macro-delay').value = String(src.delayMs !== undefined ? src.delayMs : 150);
    $('#macro-hex').checked = Boolean(src.hex);
    $('#btn-macro-delete').classList.toggle('hidden', !existing);

    openModal('modal-macro');
    setTimeout(() => {
      if (src.cmd && !src.label) $('#macro-label')?.focus();
      else $('#macro-cmd')?.focus();
    }, 30);
  }

  function renderMacros(proj) {
    const macroList = $('#macro-list');
    if (!macroList) return;
    const macros = proj?.macros || [];
    if (macros.length === 0) {
      macroList.innerHTML = '<div class="muted" style="font-size:11px;">No quick macros yet. Click <strong>+ Macro</strong> or ★ in terminal.</div>';
      return;
    }
    macroList.innerHTML = macros
      .map((m, i) => {
        const lineCount = String(m.cmd || '').split(/\r?\n/).filter((l) => l.trim()).length;
        const tagHtml = m.hex
          ? '<span class="macro-tag">HEX</span>'
          : lineCount > 1
            ? `<span class="macro-tag">${lineCount}L</span>`
            : '';
        const eolLabel = m.lineEnding !== undefined ? encodeMacroEol(m.lineEnding) : 'AUTO';
        const tip = `${m.cmd}\n[${m.hex ? 'HEX' : eolLabel}${lineCount > 1 ? ` · ${m.delayMs ?? 150}ms/line` : ''}] (right-click to edit)`;
        return `
          <div class="macro-chip">
            <button class="macro-btn" data-macro-idx="${i}" title="${escapeHtml(tip)}">
              <span>${escapeHtml(m.label || m.cmd)}</span>${tagHtml}
            </button>
            <span class="macro-chip-actions">
              <button class="macro-icon-btn" data-macro-edit="${i}" title="Edit macro">✎</button>
              <button class="macro-icon-btn del" data-macro-del="${i}" title="Delete macro">&times;</button>
            </span>
          </div>
        `;
      })
      .join('');

    macroList.querySelectorAll('[data-macro-idx]').forEach((btn) => {
      const idx = Number(btn.dataset.macroIdx);
      btn.addEventListener('click', () => {
        const m = (getActiveProject()?.macros || [])[idx];
        if (m) runQuickMacro(m);
      });
      btn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openMacroModal(idx);
      });
    });

    macroList.querySelectorAll('[data-macro-edit]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openMacroModal(Number(btn.dataset.macroEdit));
      });
    });

    macroList.querySelectorAll('[data-macro-del]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const idx = Number(btn.dataset.macroDel);
        const cur = [...(getActiveProject()?.macros || [])];
        const removed = cur.splice(idx, 1)[0];
        try {
          await saveProjectMacros(cur);
          toast(`Deleted macro "${removed?.label || ''}"`);
        } catch (err) {
          toast(err.message, true);
        }
      });
    });
  }

  // ===== Connection History (persisted in localStorage) =====
  const CONN_HISTORY_KEY = 'bp_conn_history_v1';

  function loadConnHistory() {
    try {
      const list = JSON.parse(localStorage.getItem(CONN_HISTORY_KEY) || '[]');
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  function saveConnHistory(list) {
    localStorage.setItem(CONN_HISTORY_KEY, JSON.stringify(list.slice(0, 12)));
  }

  function connHistoryKeyForSession(s) {
    if (!s || !s.config) return '';
    if (s.type.includes('serial')) return `serial:${s.config.port}`;
    return `telnet:${s.config.host}:${s.config.port}`;
  }

  function recordConnHistory(s) {
    if (!s || !s.config) return;
    if (s.id === 'demo-uart0' || String(s.config.port || '').toUpperCase().startsWith('VIRTUAL://')) return;
    const isSerial = s.type.includes('serial');
    const key = connHistoryKeyForSession(s);
    if (!key) return;
    const item = {
      key,
      kind: isSerial ? 'serial' : 'telnet',
      name: s.name || (isSerial ? s.config.port : `${s.config.host}:${s.config.port}`),
      port: s.config.port,
      baudRate: Number(s.config.baudRate || 115200),
      dataBits: Number(s.config.dataBits || 8),
      parity: s.config.parity || 'N',
      stopBits: Number(s.config.stopBits || 1),
      host: s.config.host || '',
      virtual: s.type === 'virtual-telnet',
      lastUsedAt: Date.now(),
    };
    const next = [item, ...loadConnHistory().filter((x) => x.key !== key)];
    saveConnHistory(next);
  }

  async function connectFromHistory(item) {
    if (!item) return;
    try {
      const existing = Array.from(state.sessions.values()).find((s) => connHistoryKeyForSession(s) === item.key);
      if (existing) {
        state.activeSessionId = existing.id;
        renderSessions();
        renderWorkspace();
        return;
      }
      if (item.kind === 'serial') {
        const s = await api('/api/sessions/serial', {
          method: 'POST',
          body: JSON.stringify({
            name: item.name,
            port: item.port,
            baudRate: Number(item.baudRate || 115200),
            dataBits: Number(item.dataBits || 8),
            parity: item.parity || 'N',
            stopBits: Number(item.stopBits || 1),
          }),
        });
        state.activeSessionId = s.id;
        toast(`Connected ${s.name} @ ${item.baudRate}`);
      } else {
        const s = await api('/api/sessions/telnet', {
          method: 'POST',
          body: JSON.stringify({
            name: item.name,
            host: item.host,
            port: Number(item.port),
            virtual: Boolean(item.virtual),
          }),
        });
        state.activeSessionId = s.id;
        toast(`Connected ${s.name}`);
      }
    } catch (err) {
      toast(err.message, true);
    }
  }

  function renderConnHistory() {
    const wrap = $('#conn-history-wrap');
    const listEl = $('#conn-history-list');
    if (!wrap || !listEl) return;
    const history = loadConnHistory();
    if (history.length === 0) {
      wrap.classList.add('hidden');
      listEl.innerHTML = '';
      return;
    }
    wrap.classList.remove('hidden');
    const activeKeys = new Set(Array.from(state.sessions.values()).map(connHistoryKeyForSession));
    listEl.innerHTML = history
      .map((item) => {
        const isOpen = activeKeys.has(item.key);
        const sub = item.kind === 'serial'
          ? `${item.port} · ${item.baudRate}`
          : `${item.host}:${item.port}`;
        return `
          <div class="conn-history-item">
            <div class="conn-hist-meta" data-hist-connect="${escapeHtml(item.key)}" title="Click to connect ${escapeHtml(sub)}">
              <div class="conn-hist-name">${escapeHtml(item.name)}</div>
              <div class="conn-hist-sub">${escapeHtml(sub)}</div>
            </div>
            <button class="btn btn-xs ${isOpen ? 'btn-ghost' : 'btn-secondary'}" data-hist-connect="${escapeHtml(item.key)}">${isOpen ? 'Open' : 'Connect'}</button>
            <button class="s-close" data-hist-del="${escapeHtml(item.key)}" title="Remove from history">&times;</button>
          </div>
        `;
      })
      .join('');

    listEl.querySelectorAll('[data-hist-connect]').forEach((el) => {
      el.addEventListener('click', () => {
        const item = loadConnHistory().find((x) => x.key === el.dataset.histConnect);
        if (item) connectFromHistory(item);
      });
    });
    listEl.querySelectorAll('[data-hist-del]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const next = loadConnHistory().filter((x) => x.key !== btn.dataset.histDel);
        saveConnHistory(next);
        renderConnHistory();
      });
    });
  }

  // ===== Rendering: Sessions Sidebar & Tabbar =====
  function renderSessions() {
    const list = $('#session-list');
    const sessions = Array.from(state.sessions.values());

    if (sessions.length === 0) {
      list.innerHTML = '<div class="muted" style="padding:6px 2px;">No active sessions.</div>';
    } else {
      list.innerHTML = sessions
        .map((s) => {
          const isActive = s.id === state.activeSessionId;
          const isDown = s.status === 'disconnected' || s.status === 'paused' || s.status === 'error';
          const endpoint =
            s.type.includes('serial')
              ? `${s.config.port} · ${s.config.baudRate}`
              : `${s.config.host}:${s.config.port}`;
          const statusSuffix =
            s.status === 'disconnected'
              ? ' · Disconnected'
              : s.status === 'paused'
                ? ' · Paused'
                : s.status === 'error'
                  ? ' · Error'
                  : ` · RX ${formatBytes(s.rxBytes)}`;
          return `
            <div class="session-item ${isActive ? 'active' : ''} ${isDown ? 'is-down' : ''}" data-sid="${escapeHtml(s.id)}">
              <span class="s-dot ${escapeHtml(s.status)}"></span>
              <div class="s-meta">
                <div class="s-name">${escapeHtml(s.name)}</div>
                <div class="s-sub">${escapeHtml(endpoint)}<span data-sid-rx="${escapeHtml(s.id)}">${escapeHtml(statusSuffix)}</span></div>
              </div>
              <button class="s-action ${isDown ? 'is-connect' : ''}" data-toggle-sid="${escapeHtml(s.id)}" title="${isDown ? 'Reconnect port' : 'Disconnect (release port & keep tab)'}">${isDown ? '▶' : '⏸'}</button>
              <button class="s-close" data-close-sid="${escapeHtml(s.id)}" title="Close session tab">&times;</button>
            </div>
          `;
        })
        .join('');

      list.querySelectorAll('.session-item').forEach((el) => {
        el.addEventListener('click', (e) => {
          if (e.target.dataset.closeSid || e.target.dataset.toggleSid) return;
          state.activeSessionId = el.dataset.sid;
          renderSessions();
          renderWorkspace();
        });
      });

      list.querySelectorAll('[data-toggle-sid]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          toggleSessionConnection(btn.dataset.toggleSid);
        });
      });

      list.querySelectorAll('.s-close').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          await closeSessionTab(btn.dataset.closeSid);
        });
      });
    }

    renderConnHistory();

    // Tabbar
    const tabbar = $('#terminal-tabbar');
    tabbar.innerHTML =
      sessions
        .map(
          (s) => `
        <button class="term-tab ${s.id === state.activeSessionId ? 'active' : ''}" data-sid="${escapeHtml(s.id)}">
          <span class="s-dot ${escapeHtml(s.status)}"></span>
          <span>${escapeHtml(s.name)}</span>
          <span class="term-tab-close" data-tab-close="${escapeHtml(s.id)}" title="Close session tab">&times;</span>
        </button>
      `
        )
        .join('') +
      `<button id="tabbar-add-serial" class="term-tab-add" title="再开一个串口 (+ Serial)">+</button>` +
      `<button id="tabbar-add-telnet" class="term-tab-add term-tab-add-sub" title="打开 Telnet (+ Telnet)">+ Telnet</button>`;
    tabbar.querySelectorAll('.term-tab').forEach((tab) => {
      tab.addEventListener('click', (e) => {
        if (e.target.dataset.tabClose) return;
        state.activeSessionId = tab.dataset.sid;
        renderSessions();
        renderWorkspace();
      });
    });
    tabbar.querySelectorAll('[data-tab-close]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await closeSessionTab(btn.dataset.tabClose);
      });
    });
    tabbar.querySelector('#tabbar-add-serial')?.addEventListener('click', openSerialModal);
    tabbar.querySelector('#tabbar-add-telnet')?.addEventListener('click', () => openModal('modal-telnet'));

    const testSessSel = $('#test-session-select');
    if (testSessSel) {
      const prevVal = testSessSel.value;
      testSessSel.innerHTML =
        sessions.length > 0
          ? sessions
              .map(
                (s) =>
                  `<option value="${escapeHtml(s.id)}" ${s.id === (prevVal || state.activeSessionId) ? 'selected' : ''}>${escapeHtml(s.name)}</option>`
              )
              .join('')
          : '<option value="">No open session</option>';
    }
  }

  // ===== xterm.js Lifecycle =====
  function disposeXterm(sessionId) {
    const inst = state.xtermMap.get(sessionId);
    if (!inst) return;
    try {
      inst.cleanup?.();
      inst.resizeObs?.disconnect();
      inst.term?.dispose();
    } catch {
      // ignore
    }
    state.xtermMap.delete(sessionId);
  }

  function disposeAllXterms() {
    for (const id of Array.from(state.xtermMap.keys())) {
      disposeXterm(id);
    }
  }

  const HL_ANSI_MAP = {
    red: '\x1b[91m',
    yellow: '\x1b[93m',
    green: '\x1b[92m',
    cyan: '\x1b[96m',
    blue: '\x1b[94m',
    magenta: '\x1b[95m',
    'bg-red': '\x1b[41;97m',
    'bg-yellow': '\x1b[43;30m',
    'bg-green': '\x1b[42;30m',
    'bg-cyan': '\x1b[46;30m',
  };

  function getCompiledHighlights() {
    const rules = state.settings.highlights || [];
    const key = JSON.stringify(rules);
    if (key === compiledHighlightsKey) return compiledHighlightsCache;
    const out = [];
    for (const r of rules) {
      if (!r || r.enabled === false || !r.pattern) continue;
      try {
        const re = new RegExp(r.pattern, 'gi');
        const color = HL_ANSI_MAP[r.color] || '\x1b[93m';
        const open = r.bold ? `\x1b[1m${color}` : color;
        out.push({ re, open });
      } catch {
        // skip invalid user regex gracefully
      }
    }
    compiledHighlightsKey = key;
    compiledHighlightsCache = out;
    return out;
  }

  function applyKeywordHighlights(str) {
    const rules = getCompiledHighlights();
    if (rules.length === 0 || !str) return str;
    // Split on ANSI sequences so existing device color codes are never broken
    // eslint-disable-next-line no-control-regex
    const tokens = str.split(/(\x1b\[[0-9;]*[a-zA-Z])/);
    for (let i = 0; i < tokens.length; i += 2) {
      let chunk = tokens[i];
      if (!chunk) continue;
      for (const rule of rules) {
        rule.re.lastIndex = 0;
        chunk = chunk.replace(rule.re, (m) => `${rule.open}${m}\x1b[0m`);
      }
      tokens[i] = chunk;
    }
    return tokens.join('');
  }

  function entryToBytes(entry) {
    if (entry.hex && /^[0-9a-fA-F]+$/.test(entry.hex) && entry.hex.length % 2 === 0) {
      const len = entry.hex.length / 2;
      const arr = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        arr[i] = parseInt(entry.hex.slice(i * 2, i * 2 + 2), 16);
      }
      return arr;
    }
    return utf8Encoder.encode(String(entry.text || ''));
  }

  function formatEntryHex(entry, mode, showTs, inst) {
    const tsPrefix = showTs ? `\x1b[90m[${formatTimeMs(entry.ts, entry.tsStr)}]\x1b[0m ` : '';
    if (entry.source === 'system') {
      const raw = String(entry.text || '').replace(/\r?\n/g, '\r\n');
      const prefix = inst.atLineStart ? tsPrefix : '\r\n' + tsPrefix;
      const color = /(ERR|BLOCKED|REJECTED)/i.test(raw) ? '\x1b[91m' : '\x1b[90m';
      inst.atLineStart = raw.endsWith('\n');
      return `${prefix}${color}${raw}\x1b[0m`;
    }
    const bytes = entryToBytes(entry);
    if (bytes.length === 0) return '';
    const dirTag =
      entry.source === 'ai'
        ? '\x1b[44;97m AI \x1b[0m'
        : entry.source === 'user'
          ? '\x1b[32mTX\x1b[0m'
          : '\x1b[36mRX\x1b[0m';

    const nlPrefix = inst.atLineStart ? '' : '\r\n';
    inst.atLineStart = true;

    if (mode === 'hex') {
      const hexStr = Array.from(bytes, (b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
      const color = entry.source === 'user' ? '\x1b[32m' : entry.source === 'ai' ? '\x1b[96m' : '\x1b[97m';
      return `${nlPrefix}${tsPrefix}${dirTag} ${color}${hexStr}\x1b[0m\r\n`;
    }

    // mode === 'dump' (Wireshark-style 16-byte HEX + ASCII)
    if (typeof inst.hexOffset !== 'number') inst.hexOffset = 0;
    const lines = [];
    for (let off = 0; off < bytes.length; off += 16) {
      const slice = bytes.subarray(off, Math.min(off + 16, bytes.length));
      const addr = (inst.hexOffset + off).toString(16).toUpperCase().padStart(8, '0');
      let hexLeft = '';
      let hexRight = '';
      let ascii = '';
      for (let j = 0; j < 16; j++) {
        if (j < slice.length) {
          const b = slice[j];
          const hx = b.toString(16).toUpperCase().padStart(2, '0') + ' ';
          if (j < 8) hexLeft += hx;
          else hexRight += hx;
          ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.';
        } else {
          if (j < 8) hexLeft += '   ';
          else hexRight += '   ';
          ascii += ' ';
        }
      }
      const hexColor = entry.source === 'user' ? '\x1b[32m' : entry.source === 'ai' ? '\x1b[96m' : '\x1b[36m';
      lines.push(
        `${off === 0 ? tsPrefix : showTs ? '               ' : ''}${dirTag} \x1b[90m${addr}\x1b[0m  ${hexColor}${hexLeft} ${hexRight}\x1b[0m \x1b[90m|\x1b[97m${ascii}\x1b[90m|\x1b[0m`
      );
    }
    inst.hexOffset += bytes.length;
    return `${nlPrefix}${lines.join('\r\n')}\r\n`;
  }

  function formatEntryForXterm(entry, showTs, inst, sessionId) {
    const rxMode = sessionId ? state.paneRxMode.get(sessionId) || 'text' : 'text';
    if (rxMode === 'hex' || rxMode === 'dump') {
      return formatEntryHex(entry, rxMode, showTs, inst);
    }

    const tsPrefix = showTs ? `\x1b[90m[${formatTimeMs(entry.ts, entry.tsStr)}]\x1b[0m ` : '';
    let raw = String(entry.text || '');

    // Normalize bare LF to CRLF for xterm.js while keeping lone CR for progress bar overwrite
    raw = raw.replace(/\r?\n/g, '\r\n');

    if (entry.source === 'ai') {
      const prefix = inst.atLineStart ? tsPrefix : '\r\n' + tsPrefix;
      const out = `${prefix}\x1b[44;97m AI \x1b[0m \x1b[96m${raw}\x1b[0m`;
      inst.atLineStart = raw.endsWith('\n');
      return out;
    }

    if (entry.source === 'user') {
      const prefix = inst.atLineStart ? tsPrefix : '';
      const out = `${prefix}\x1b[32m${raw}\x1b[0m`;
      inst.atLineStart = raw.endsWith('\n');
      return out;
    }

    if (entry.source === 'system') {
      const prefix = inst.atLineStart ? tsPrefix : '\r\n' + tsPrefix;
      const isErr = /(ERR|BLOCKED|REJECTED)/i.test(raw);
      const color = isErr ? '\x1b[91m' : '\x1b[90m';
      const out = `${prefix}${color}${raw}\x1b[0m`;
      inst.atLineStart = raw.endsWith('\n');
      return out;
    }

    // Device stream: apply user keyword regex highlights (ANSI-safe)
    const highlighted = applyKeywordHighlights(raw);

    if (!showTs) {
      inst.atLineStart = raw.endsWith('\n');
      return highlighted;
    }

    // Preserve [HH:mm:ss.SSS] prefix when device uses lone \r to redraw the current line
    const withCr = highlighted.replace(/\r(?!\n)/g, `\r${tsPrefix}`);

    const parts = withCr.split('\r\n');
    let out = '';
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      const isLast = i === parts.length - 1;
      if (i === 0 && !isLast && seg.length === 0 && inst.atLineStart) {
        continue;
      }
      if (seg.length > 0) {
        if (inst.atLineStart) {
          out += tsPrefix;
          inst.atLineStart = false;
        }
        out += seg;
      }
      if (!isLast) {
        out += '\r\n';
        inst.atLineStart = true;
      }
    }
    return out;
  }

  function mountXterm(sessionId, container) {
    disposeXterm(sessionId);
    const TerminalCtor = window.Terminal;
    const FitAddonCtor = window.FitAddon?.FitAddon || window.FitAddon;
    if (!TerminalCtor) {
      container.innerHTML = '<div class="muted" style="padding:12px;">xterm.js failed to load.</div>';
      return null;
    }

    const term = new TerminalCtor({
      cursorBlink: true,
      cursorStyle: 'block',
      fontFamily: "'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
      fontSize: 12,
      lineHeight: 1.38,
      scrollback: Math.max(2000, Math.min(state.settings.maxBufferLines || 10000, 100000)),
      convertEol: false,
      theme: {
        background: '#0a0d12',
        foreground: '#e6ebf2',
        cursor: '#2ea8a0',
        cursorAccent: '#0a0d12',
        selectionBackground: 'rgba(46, 168, 160, 0.3)',
        black: '#171c25',
        red: '#f26d6d',
        green: '#34d399',
        yellow: '#f5b942',
        blue: '#4aa3f0',
        magenta: '#d18ce0',
        cyan: '#2ea8a0',
        white: '#e6ebf2',
        brightBlack: '#647084',
      },
    });

    const fitAddon = FitAddonCtor ? new FitAddonCtor() : null;
    if (fitAddon) term.loadAddon(fitAddon);
    term.open(container);
    try {
      fitAddon?.fit();
    } catch {
      // ignore initial fit race
    }

    const resizeObs = new ResizeObserver(() => {
      try {
        fitAddon?.fit();
      } catch {
        // ignore
      }
    });
    resizeObs.observe(container);

    const inst = { term, fitAddon, resizeObs, atLineStart: true };
    state.xtermMap.set(sessionId, inst);

    // Cursor-following "Quote to AI | Copy" popover when user selects text in terminal
    const floatBar = document.createElement('div');
    floatBar.className = 'xterm-quote-float hidden';
    floatBar.innerHTML = `
      <button type="button" class="xq-btn xq-btn-primary" data-xq-quote title="Quote selected logs into AI Chat">Quote to AI</button>
      <span class="xq-sep" aria-hidden="true"></span>
      <button type="button" class="xq-btn" data-xq-copy title="Copy selection">Copy</button>
    `;
    const quoteBtn = floatBar.querySelector('[data-xq-quote]');
    const copyBtn = floatBar.querySelector('[data-xq-copy]');

    quoteBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const sel = term.getSelection().trim();
      if (sel) {
        const s = state.sessions.get(sessionId);
        const lineCount = sel.split(/\r?\n/).length;
        addQuoteToChat({
          label: `${s?.name || sessionId} · ${lineCount}L`,
          content: sel,
        });
        term.clearSelection();
        floatBar.classList.add('hidden');
      }
    });

    copyBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const sel = term.getSelection();
      if (sel) {
        copyToClipboard(sel);
        toast('Copied selection');
        term.clearSelection();
        floatBar.classList.add('hidden');
      }
    });

    container.appendChild(floatBar);

    let isSelecting = false;
    let lastPointer = null;

    const positionFloatAt = (clientX, clientY, dragging) => {
      const sel = term.getSelection().trim();
      if (!sel) {
        floatBar.classList.add('hidden');
        return;
      }
      const lineCount = sel.split(/\r?\n/).length;
      quoteBtn.textContent = lineCount > 1 ? `Quote · ${lineCount}L` : 'Quote to AI';
      floatBar.classList.remove('hidden');
      floatBar.classList.toggle('dragging-preview', Boolean(dragging));

      const rect = container.getBoundingClientRect();
      const w = floatBar.offsetWidth || 152;
      const h = floatBar.offsetHeight || 28;
      const px = clientX - rect.left;
      const py = clientY - rect.top;

      let left;
      let top;
      if (dragging) {
        left = px + 14;
        top = py - h - 10;
        if (top < 6) top = py + 16;
        if (left + w > rect.width - 8) left = px - w - 12;
      } else {
        left = px - w / 2;
        top = py - h - 10;
        if (top < 6) top = py + 14;
      }

      left = Math.max(8, Math.min(rect.width - w - 8, left));
      top = Math.max(6, Math.min(rect.height - h - 6, top));
      floatBar.style.left = `${Math.round(left)}px`;
      floatBar.style.top = `${Math.round(top)}px`;
    };

    const positionFloatFromFallback = () => {
      if (lastPointer) {
        positionFloatAt(lastPointer.x, lastPointer.y, false);
        return;
      }
      const rect = container.getBoundingClientRect();
      try {
        const pos = term.getSelectionPosition?.();
        const screenEl = container.querySelector('.xterm-screen');
        if (pos && screenEl && term.cols > 0 && term.rows > 0) {
          const sRect = screenEl.getBoundingClientRect();
          const cellW = sRect.width / term.cols;
          const cellH = sRect.height / term.rows;
          const anchorX = sRect.left + pos.end.x * cellW;
          const anchorY = sRect.top + pos.end.y * cellH;
          positionFloatAt(anchorX, anchorY, false);
          return;
        }
      } catch {
        // fallback below
      }
      positionFloatAt(rect.right - 80, rect.top + 42, false);
    };

    const onContainerMouseDown = (e) => {
      if (e.button !== 0 || floatBar.contains(e.target)) return;
      isSelecting = true;
      lastPointer = { x: e.clientX, y: e.clientY };
      floatBar.classList.add('hidden');
    };

    const onWinMouseMove = (e) => {
      if (!isSelecting) return;
      lastPointer = { x: e.clientX, y: e.clientY };
      if (term.hasSelection() && term.getSelection().trim()) {
        positionFloatAt(e.clientX, e.clientY, true);
      } else {
        floatBar.classList.add('hidden');
      }
    };

    const onWinMouseUp = (e) => {
      if (!isSelecting) return;
      isSelecting = false;
      lastPointer = { x: e.clientX, y: e.clientY };
      requestAnimationFrame(() => {
        if (term.hasSelection() && term.getSelection().trim()) {
          positionFloatAt(lastPointer.x, lastPointer.y, false);
        } else {
          floatBar.classList.add('hidden');
        }
      });
    };

    const onContainerDblClick = (e) => {
      lastPointer = { x: e.clientX, y: e.clientY };
      requestAnimationFrame(() => {
        if (term.hasSelection() && term.getSelection().trim()) {
          positionFloatAt(e.clientX, e.clientY, false);
        }
      });
    };

    container.addEventListener('mousedown', onContainerMouseDown);
    container.addEventListener('dblclick', onContainerDblClick);
    window.addEventListener('mousemove', onWinMouseMove);
    window.addEventListener('mouseup', onWinMouseUp);

    inst.cleanup = () => {
      container.removeEventListener('mousedown', onContainerMouseDown);
      container.removeEventListener('dblclick', onContainerDblClick);
      window.removeEventListener('mousemove', onWinMouseMove);
      window.removeEventListener('mouseup', onWinMouseUp);
    };

    term.onSelectionChange(() => {
      const hasSel = term.hasSelection() && term.getSelection().trim().length > 0;
      if (!hasSel) {
        floatBar.classList.add('hidden');
        return;
      }
      if (isSelecting && lastPointer) {
        positionFloatAt(lastPointer.x, lastPointer.y, true);
      } else {
        positionFloatFromFallback();
      }
    });

    // Copy on Cmd+C / Ctrl+C when selection exists; otherwise let Ctrl+C go to device
    term.attachCustomKeyEventHandler((ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'c' && term.hasSelection()) {
        copyToClipboard(term.getSelection());
        return false;
      }
      if (ev.metaKey && ev.key.toLowerCase() === 'v') {
        return true;
      }
      return true;
    });

    // Direct interactive input inside the center xterm.js box
    term.onData((data) => {
      const s = state.sessions.get(sessionId);
      const pane = document.querySelector(`[data-pane-id="${sessionId}"]`);
      const eol = pane?.querySelector(`[data-eol="${sessionId}"]`)?.value ?? '\r\n';

      // Press Enter to Reconnect when disconnected, paused, or errored!
      if (s && (s.status === 'disconnected' || s.status === 'paused' || s.status === 'error')) {
        if (data === '\r' || data === '\n') {
          reconnectSession(sessionId);
        }
        return;
      }

      const isRaw = state.paneRawMode.has(sessionId) ? state.paneRawMode.get(sessionId) : true;
      if (isRaw) {
        if (data === '\x03') {
          sendToSession(sessionId, '', { control: 'ctrl-c', raw: true });
        } else if (data === '\x04') {
          sendToSession(sessionId, '', { control: 'ctrl-d', raw: true });
        } else if (data === '\r') {
          sendToSession(sessionId, '\r', { lineEnding: '', raw: true });
        } else {
          sendToSession(sessionId, data, { lineEnding: '', raw: true });
        }
        return;
      }

      // Line mode (default): local editable line + Enter to send + Up/Down history
      let draft = state.paneDrafts.get(sessionId) || '';
      const hist = state.cmdHistory.get(sessionId) || [];

      if (data === '\x03') {
        if (draft.length > 0) {
          term.write('\b \b'.repeat(draft.length));
          state.paneDrafts.set(sessionId, '');
        }
        sendToSession(sessionId, '', { control: 'ctrl-c' });
        return;
      }

      if (data === '\x04') {
        sendToSession(sessionId, '', { control: 'ctrl-d' });
        return;
      }

      if (data === '\r' || data === '\n') {
        // Erase local draft preview because server echo will render cleanly with USER color
        if (draft.length > 0) {
          term.write('\b \b'.repeat(draft.length));
        }
        sendToSession(sessionId, draft, { lineEnding: eol });
        if (draft) {
          if (hist[hist.length - 1] !== draft) { hist.push(draft); if (hist.length > 200) hist.shift(); }
          state.cmdHistory.set(sessionId, hist);
          state.cmdHistIdx.set(sessionId, hist.length);
        }
        state.paneDrafts.set(sessionId, '');
        return;
      }

      if (data === '\x7f' || data === '\b') {
        if (draft.length > 0) {
          draft = draft.slice(0, -1);
          state.paneDrafts.set(sessionId, draft);
          term.write('\b \b');
        }
        return;
      }

      if (data === '\x1b[A') {
        // ArrowUp history
        if (hist.length > 0) {
          let idx = state.cmdHistIdx.has(sessionId) ? state.cmdHistIdx.get(sessionId) : hist.length;
          idx = Math.max(0, idx - 1);
          state.cmdHistIdx.set(sessionId, idx);
          const next = hist[idx] || '';
          if (draft.length > 0) term.write('\b \b'.repeat(draft.length));
          state.paneDrafts.set(sessionId, next);
          term.write(`\x1b[32m${next}\x1b[0m`);
        }
        return;
      }

      if (data === '\x1b[B') {
        // ArrowDown history
        if (hist.length > 0) {
          let idx = state.cmdHistIdx.has(sessionId) ? state.cmdHistIdx.get(sessionId) : hist.length;
          idx = Math.min(hist.length, idx + 1);
          state.cmdHistIdx.set(sessionId, idx);
          const next = hist[idx] || '';
          if (draft.length > 0) term.write('\b \b'.repeat(draft.length));
          state.paneDrafts.set(sessionId, next);
          if (next) term.write(`\x1b[32m${next}\x1b[0m`);
        }
        return;
      }

      // Multi-line paste
      if (/[\r\n]/.test(data)) {
        if (draft.length > 0) term.write('\b \b'.repeat(draft.length));
        const lines = data.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
        lines[0] = draft + lines[0];
        const last = lines.pop() || '';
        for (const line of lines) {
          sendToSession(sessionId, line, { lineEnding: eol });
        }
        state.paneDrafts.set(sessionId, last);
        if (last) term.write(`\x1b[32m${last}\x1b[0m`);
        return;
      }

      if (data === '\t') {
        return;
      }

      // Printable text
      if (!data.startsWith('\x1b')) {
        draft += data;
        state.paneDrafts.set(sessionId, draft);
        term.write(`\x1b[32m${data}\x1b[0m`);
      }
    });

    return inst;
  }

  // ===== Rendering: Multi-Terminal Workspace =====
  function getOrderedSessions() {
    const ids = Array.from(state.sessions.keys());
    const validOrder = state.sessionOrder.filter((id) => state.sessions.has(id));
    for (const id of ids) {
      if (!validOrder.includes(id)) validOrder.push(id);
    }
    state.sessionOrder = validOrder;
    return validOrder.map((id) => state.sessions.get(id)).filter(Boolean);
  }

  function getVisibleSessions() {
    const all = getOrderedSessions();
    if (all.length === 0) return [];
    if (state.layout === 'tabs') {
      const active = state.sessions.get(state.activeSessionId) || all[0];
      return [active];
    }
    if (state.layout === 'split') {
      return all.slice(0, 2);
    }
    return all.slice(0, 4);
  }

  function fitAllTerminals() {
    for (const inst of state.xtermMap.values()) {
      try {
        inst.fitAddon?.fit();
      } catch {
        // ignore
      }
    }
  }

  function syncSplitControls() {
    const isSplit = state.layout === 'split';
    const isGrid = state.layout === 'grid';
    const isMulti = isSplit || isGrid;
    const dirBtn = $('#btn-split-dir');
    if (dirBtn) {
      dirBtn.classList.toggle('hidden', !isSplit);
      dirBtn.textContent = state.splitDir === 'vertical' ? '⬍ 上下' : '⬌ 左右';
    }
    const swapBtn = $('#btn-split-swap');
    if (swapBtn) {
      swapBtn.classList.toggle('hidden', !isMulti || state.sessions.size < 2);
      swapBtn.textContent = isGrid && state.sessions.size > 2 ? '⇄ 轮换' : '⇄ 互换';
    }
    const presets = $('#split-ratio-presets');
    if (presets) {
      presets.classList.toggle('hidden', !isMulti);
      const curColRatio = isGrid ? state.gridColRatio : state.splitRatio;
      presets.querySelectorAll('.split-preset-btn').forEach((b) => {
        b.classList.toggle('active', Math.abs(Number(b.dataset.splitRatio) - curColRatio) < 1);
      });
    }
    const rowBtn = $('#btn-grid-row-preset');
    if (rowBtn) {
      rowBtn.classList.toggle('hidden', !isGrid || state.sessions.size <= 2);
      const r = Math.round(state.gridRowRatio);
      const label = r === 50 ? '1:1' : r >= 65 ? '7:3' : r <= 35 ? '3:7' : `${r}:${100 - r}`;
      rowBtn.textContent = `行 ${label}`;
    }
  }

  function attachWorkspaceResizer(handle, axis, onRatioChange, onReset) {
    if (!handle) return;
    handle.addEventListener('dblclick', () => {
      onReset();
      syncSplitControls();
      fitAllTerminals();
    });
    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const ws = $('#terminal-workspace');
      if (!ws) return;
      const rect = ws.getBoundingClientRect();
      handle.classList.add('dragging');
      document.body.style.cursor = axis === 'x' ? 'col-resize' : 'row-resize';
      document.body.style.userSelect = 'none';

      const onMove = (mv) => {
        const rawPct = axis === 'x'
          ? ((mv.clientX - rect.left) / Math.max(1, rect.width)) * 100
          : ((mv.clientY - rect.top) / Math.max(1, rect.height)) * 100;
        const pct = Math.min(85, Math.max(15, Math.round(rawPct * 10) / 10));
        onRatioChange(pct);
        syncSplitControls();
        scheduleFitAllTerminals();
      };

      const onUp = () => {
        handle.classList.remove('dragging');
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        fitAllTerminals();
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
  }

  function renderWorkspace() {
    const ws = $('#terminal-workspace');
    ws.className = `terminal-workspace layout-${state.layout}`;
    ws.style.gridTemplateColumns = '';
    ws.style.gridTemplateRows = '';
    syncSplitControls();
    syncTimelineSubscription();

    if (state.layout === 'timeline') {
      if (mountedLayoutMode !== 'timeline') {
        pendingTermWrites.clear();
        disposeAllXterms();
        mountedLayoutMode = 'timeline';
      }
      renderTimelineView();
      return;
    }

    if (timelineFlushRaf) {
      cancelAnimationFrame(timelineFlushRaf);
      timelineFlushRaf = 0;
    }
    pendingTimelineRows = [];

    const visible = getVisibleSessions();

    if (visible.length === 0) {
      pendingTermWrites.clear();
      disposeAllXterms();
      mountedLayoutMode = 'empty';
      ws.innerHTML = `
        <div class="empty-state">
          <div style="font-size:14px;color:var(--text);">No terminal session open</div>
          <div class="muted">Connect a real Serial port, Telnet host, or launch the built-in Virtual Demo MCU.</div>
          <div class="btn-row">
            <button id="empty-open-serial" class="btn btn-primary">+ Open Serial</button>
            <button id="empty-open-telnet" class="btn btn-secondary">+ Open Telnet</button>
          </div>
        </div>
      `;
      $('#empty-open-serial')?.addEventListener('click', openSerialModal);
      $('#empty-open-telnet')?.addEventListener('click', () => openModal('modal-telnet'));
      return;
    }

    if (state.layout === 'tabs') {
      const active = visible[0];
      if (mountedLayoutMode !== 'tabs') {
        pendingTermWrites.clear();
        disposeAllXterms();
        ws.innerHTML = '';
        mountedLayoutMode = 'tabs';
      }
      // Remove DOM panes for closed sessions
      ws.querySelectorAll('.term-pane[data-pane-id]').forEach((paneEl) => {
        const pid = paneEl.dataset.paneId;
        if (!state.sessions.has(pid)) {
          disposeXterm(pid);
          paneEl.remove();
        }
      });
      // Mount active tab if not yet mounted
      let activePane = ws.querySelector(`.term-pane[data-pane-id="${active.id}"]`);
      if (!activePane || !state.xtermMap.has(active.id)) {
        activePane?.remove();
        ws.insertAdjacentHTML('beforeend', buildPaneHtml(active));
        activePane = ws.querySelector(`.term-pane[data-pane-id="${active.id}"]`);
        const host = activePane?.querySelector(`[data-xterm="${active.id}"]`);
        if (host) mountXterm(active.id, host);
        bindPaneEvents(active.id);
        renderPaneLog(active.id);
      } else {
        updatePaneHeaderStatus(active.id);
      }
      // Show only the active tab; keep inactive xterm instances alive
      ws.querySelectorAll('.term-pane[data-pane-id]').forEach((paneEl) => {
        const isActive = paneEl.dataset.paneId === active.id;
        paneEl.classList.toggle('hidden', !isActive);
        paneEl.classList.toggle('focused', isActive);
      });
      requestAnimationFrame(() => {
        try {
          state.xtermMap.get(active.id)?.fitAddon?.fit();
        } catch {
          // ignore
        }
      });
      return;
    }

    pendingTermWrites.clear();
    disposeAllXterms();
    mountedLayoutMode = state.layout;

    if (state.layout === 'split' && visible.length === 2) {
      const isVert = state.splitDir === 'vertical';
      const applySplitTracks = () => {
        const track = `calc(${state.splitRatio}% - 4px) 8px minmax(0, 1fr)`;
        if (isVert) {
          ws.style.gridTemplateColumns = '1fr';
          ws.style.gridTemplateRows = track;
        } else {
          ws.style.gridTemplateColumns = track;
          ws.style.gridTemplateRows = '1fr';
        }
      };
      applySplitTracks();
      ws.innerHTML = [
        buildPaneHtml(visible[0]),
        `<div class="pane-resizer ${isVert ? 'pane-resizer-h' : 'pane-resizer-v'}" data-pane-resizer="split" title="Drag to resize split (double-click to reset 50%)"></div>`,
        buildPaneHtml(visible[1]),
      ].join('');
      attachWorkspaceResizer(
        ws.querySelector('[data-pane-resizer="split"]'),
        isVert ? 'y' : 'x',
        (pct) => {
          state.splitRatio = pct;
          localStorage.setItem('bp_split_ratio', String(pct));
          applySplitTracks();
        },
        () => {
          state.splitRatio = 50;
          localStorage.setItem('bp_split_ratio', '50');
          applySplitTracks();
        }
      );
    } else if (state.layout === 'grid' && visible.length >= 2) {
      const applyGridTracks = () => {
        ws.style.gridTemplateColumns = `calc(${state.gridColRatio}% - 4px) 8px minmax(0, 1fr)`;
        ws.style.gridTemplateRows = visible.length > 2 ? `calc(${state.gridRowRatio}% - 4px) 8px minmax(0, 1fr)` : '1fr';
      };
      applyGridTracks();
      const cells = [
        [1, 1],
        [3, 1],
        [1, 3],
        [3, 3],
      ];
      const paneHtmls = visible.map((s, idx) => {
        const [col, row] = cells[idx] || [1, 1];
        return buildPaneHtml(s).replace('<section class="term-pane', `<section style="grid-column:${col};grid-row:${row};" class="term-pane`);
      });
      paneHtmls.push('<div class="pane-resizer pane-resizer-v" data-pane-resizer="grid-col" style="grid-column:2;grid-row:1/-1;" title="Drag to resize columns (double-click to reset)"></div>');
      if (visible.length > 2) {
        paneHtmls.push('<div class="pane-resizer pane-resizer-h" data-pane-resizer="grid-row" style="grid-row:2;grid-column:1/-1;" title="Drag to resize rows (double-click to reset)"></div>');
      }
      ws.innerHTML = paneHtmls.join('');
      attachWorkspaceResizer(
        ws.querySelector('[data-pane-resizer="grid-col"]'),
        'x',
        (pct) => {
          state.gridColRatio = pct;
          localStorage.setItem('bp_grid_col_ratio', String(pct));
          applyGridTracks();
        },
        () => {
          state.gridColRatio = 50;
          localStorage.setItem('bp_grid_col_ratio', '50');
          applyGridTracks();
        }
      );
      if (visible.length > 2) {
        attachWorkspaceResizer(
          ws.querySelector('[data-pane-resizer="grid-row"]'),
          'y',
          (pct) => {
            state.gridRowRatio = pct;
            localStorage.setItem('bp_grid_row_ratio', String(pct));
            applyGridTracks();
          },
          () => {
            state.gridRowRatio = 50;
            localStorage.setItem('bp_grid_row_ratio', '50');
            applyGridTracks();
          }
        );
      }
    } else {
      ws.innerHTML = visible.map((s) => buildPaneHtml(s)).join('');
    }

    visible.forEach((s) => {
      const host = ws.querySelector(`[data-xterm="${s.id}"]`);
      if (host) mountXterm(s.id, host);
      bindPaneEvents(s.id);
      renderPaneLog(s.id);
    });
  }

  function buildBaudSelectHtml(s) {
    const cur = Number(s.config.baudRate || 115200);
    const list = BAUD_OPTIONS.includes(cur) ? BAUD_OPTIONS : [...BAUD_OPTIONS, cur].sort((a, b) => a - b);
    return `<select class="pane-baud-select" data-pane-baud="${escapeHtml(s.id)}" title="Switch baud rate on the fly">
      ${list.map((b) => `<option value="${b}" ${b === cur ? 'selected' : ''}>${b}</option>`).join('')}
    </select>`;
  }

  function buildPaneHtml(s) {
    const isSerial = s.type.includes('serial');
    const endpoint = isSerial ? s.config.port : `${s.config.host}:${s.config.port}`;
    const showTs = isShowTs(s.id);
    const isRaw = state.paneRawMode.has(s.id) ? state.paneRawMode.get(s.id) : true;
    const filterVal = state.paneFilters.get(s.id) || '';
    const isDown = s.status === 'disconnected' || s.status === 'paused' || s.status === 'error';
    const rxMode = state.paneRxMode.get(s.id) || 'text';
    const per = s.periodic || { active: false };
    const repeatOpen = Boolean(state.paneRepeatOpen.get(s.id) || per.active);

    return `
      <section class="term-pane ${s.id === state.activeSessionId ? 'focused' : ''}" data-pane-id="${escapeHtml(s.id)}">
        <div class="term-head">
          <div class="term-title-group">
            <span class="s-dot ${escapeHtml(s.status)}" data-dot="${escapeHtml(s.id)}"></span>
            <span class="type-badge ${isSerial ? 'serial' : 'telnet'}">${isSerial ? 'SERIAL' : 'TELNET'}</span>
            <span class="term-name">${escapeHtml(s.name)}</span>
            <span class="term-endpoint">${escapeHtml(endpoint)}</span>
            ${isSerial ? buildBaudSelectHtml(s) : ''}
          </div>
          <div class="term-tools">
            <button class="btn btn-xs ${isDown ? 'btn-warn' : 'btn-secondary'}" data-toggle-conn="${escapeHtml(s.id)}" title="${isDown ? 'Reconnect port (or press Enter in terminal)' : 'Temporarily disconnect & release port (keeps tab & logs)'}">${isDown ? 'Connect' : 'Disconnect'}</button>
            <select class="pane-baud-select" data-rx-mode="${escapeHtml(s.id)}" title="Receive display format: Text / HEX / HEX+ASCII Dump">
              <option value="text" ${rxMode === 'text' ? 'selected' : ''}>TXT</option>
              <option value="hex" ${rxMode === 'hex' ? 'selected' : ''}>HEX</option>
              <option value="dump" ${rxMode === 'dump' ? 'selected' : ''}>HEX+ASCII</option>
            </select>
            <button class="btn btn-xs btn-ghost" data-open-hl="${escapeHtml(s.id)}" title="Custom Keyword Regex Highlighting">HL</button>
            <button class="btn btn-xs btn-ghost" data-open-xfer="${escapeHtml(s.id)}" title="XMODEM / YMODEM / ZMODEM Serial File Transfer">File</button>
            <input class="term-search" data-filter="${escapeHtml(s.id)}" type="text" placeholder="Filter..." value="${escapeHtml(filterVal)}" />
            <button class="btn btn-xs btn-ghost" data-quote="${escapeHtml(s.id)}" title="Quote selected text (or recent logs) to AI Chat">Quote</button>
            <button class="btn btn-xs ${isRaw ? 'btn-primary' : 'btn-ghost'}" data-raw="${escapeHtml(s.id)}" title="Raw mode: send every keystroke immediately (U-Boot/vi/menuconfig)">Raw</button>
            <button class="btn btn-xs ${showTs ? 'btn-secondary' : 'btn-ghost'}" data-ts="${escapeHtml(s.id)}" title="Toggle millisecond timestamps (HH:mm:ss.SSS)">Time</button>
            <button class="btn btn-xs btn-ghost" data-export="${escapeHtml(s.id)}" title="Export log">Export</button>
            <button class="btn btn-xs btn-ghost" data-clear="${escapeHtml(s.id)}" title="Clear log">Clear</button>
            <button class="btn btn-xs btn-ghost pane-close-btn" data-close-pane="${escapeHtml(s.id)}" title="Close session tab">&times;</button>
          </div>
        </div>
        <div class="xterm-host" data-xterm="${escapeHtml(s.id)}"></div>
        <form class="term-input-bar" data-form="${escapeHtml(s.id)}">
          <select class="term-select-sm" data-eol="${escapeHtml(s.id)}" title="Line ending">
            <option value="\r\n">CRLF</option>
            <option value="\n">LF</option>
            <option value="\r">CR</option>
            <option value="">None</option>
          </select>
          <label class="hex-toggle" title="Send as raw hex bytes">
            <input type="checkbox" data-hex="${escapeHtml(s.id)}" /> HEX
          </label>
          <button type="button" class="btn btn-xs btn-secondary" data-ctrlc="${escapeHtml(s.id)}" title="Send Ctrl+C">^C</button>
          <input class="term-input" data-input="${escapeHtml(s.id)}" type="text" placeholder="Click terminal above to type directly (Enter to reconnect if disconnected)..." autocomplete="off" />
          <button type="button" class="btn btn-xs ${per.active ? 'btn-primary' : 'btn-ghost'}" data-repeat-toggle="${escapeHtml(s.id)}" title="Periodic / Auto-Repeat Send">↻</button>
          <button type="button" class="btn btn-xs btn-ghost" data-save-macro="${escapeHtml(s.id)}" title="Save current (or last sent) command as a Quick Macro">★</button>
          <button type="submit" class="btn btn-xs btn-primary">Send</button>
        </form>
        <div class="term-repeat-bar ${repeatOpen ? '' : 'hidden'} ${per.active ? 'active' : ''}" data-repeat-bar="${escapeHtml(s.id)}">
          <span>Auto-Repeat every</span>
          <input type="number" class="repeat-num-input" data-repeat-ms="${escapeHtml(s.id)}" value="${Number(per.intervalMs || 1000)}" min="50" max="3600000" step="100" />
          <span>ms · Max</span>
          <input type="number" class="repeat-num-input" data-repeat-max="${escapeHtml(s.id)}" value="${Number(per.maxCount || 0)}" min="0" max="100000" title="0 = infinite" />
          <button type="button" class="btn btn-xs ${per.active ? 'btn-danger' : 'btn-primary'}" data-repeat-run="${escapeHtml(s.id)}">${per.active ? '■ Stop' : '▶ Start'}</button>
          <span class="repeat-badge ${per.active ? 'running' : ''}" data-repeat-status="${escapeHtml(s.id)}">${per.active ? `Sent: ${per.sentCount || 0}` : 'Idle'}</span>
        </div>
      </section>
    `;
  }

  function renderControlMode() {
    const mode = state.controlMode || 'collaborative';
    $$('.ctrl-mode-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.ctrlMode === mode);
    });
  }

  function updatePaneHeaderStatus(sessionId) {
    const s = state.sessions.get(sessionId);
    if (!s) return;
    const dot = document.querySelector(`[data-dot="${sessionId}"]`);
    if (dot) dot.className = `s-dot ${s.status}`;
    const toggleBtn = document.querySelector(`[data-toggle-conn="${sessionId}"]`);
    if (toggleBtn) {
      const isDown = s.status === 'disconnected' || s.status === 'paused' || s.status === 'error';
      toggleBtn.textContent = isDown ? 'Connect' : 'Disconnect';
      toggleBtn.className = `btn btn-xs ${isDown ? 'btn-warn' : 'btn-secondary'}`;
      toggleBtn.title = isDown
        ? 'Reconnect port (or press Enter in terminal)'
        : 'Temporarily disconnect & release port (keeps tab & logs)';
    }
    const baudSel = document.querySelector(`[data-pane-baud="${sessionId}"]`);
    if (baudSel && s.config?.baudRate) {
      baudSel.value = String(s.config.baudRate);
    }
    const per = s.periodic || { active: false };
    const repToggle = document.querySelector(`[data-repeat-toggle="${sessionId}"]`);
    if (repToggle) repToggle.className = `btn btn-xs ${per.active ? 'btn-primary' : 'btn-ghost'}`;
    const repBar = document.querySelector(`[data-repeat-bar="${sessionId}"]`);
    if (repBar) {
      repBar.classList.toggle('active', Boolean(per.active));
      if (per.active) repBar.classList.remove('hidden');
    }
    const repRun = document.querySelector(`[data-repeat-run="${sessionId}"]`);
    if (repRun) {
      repRun.textContent = per.active ? '■ Stop' : '▶ Start';
      repRun.className = `btn btn-xs ${per.active ? 'btn-danger' : 'btn-primary'}`;
    }
    const repBadge = document.querySelector(`[data-repeat-status="${sessionId}"]`);
    if (repBadge) {
      repBadge.textContent = per.active
        ? `Sent: ${per.sentCount || 0}${per.maxCount > 0 ? `/${per.maxCount}` : ''}`
        : 'Idle';
      repBadge.classList.toggle('running', Boolean(per.active));
    }
  }

  function renderPaneLog(sessionId) {
    const inst = state.xtermMap.get(sessionId);
    if (!inst) return;
    const entries = state.buffers.get(sessionId) || [];
    const filter = (state.paneFilters.get(sessionId) || '').toLowerCase();
    const showTs = isShowTs(sessionId);
    const filtered = filter
      ? entries.filter((e) => stripAnsi(e.text).toLowerCase().includes(filter))
      : entries;

    pendingTermWrites.delete(sessionId);
    inst.term.reset();
    inst.atLineStart = true;
    inst.hexOffset = 0;
    let batch = '';
    for (const e of filtered) {
      batch += formatEntryForXterm(e, showTs, inst, sessionId);
    }
    if (batch) inst.term.write(batch);
  }

  function flushTermWrites() {
    termWriteRaf = 0;
    for (const [sid, chunk] of pendingTermWrites) {
      const inst = state.xtermMap.get(sid);
      if (inst && chunk) inst.term.write(chunk);
    }
    pendingTermWrites.clear();
  }

  function queueTermWrite(sessionId, chunk) {
    if (!chunk) return;
    const prev = pendingTermWrites.get(sessionId);
    pendingTermWrites.set(sessionId, prev ? prev + chunk : chunk);
    if (!termWriteRaf) {
      termWriteRaf = requestAnimationFrame(flushTermWrites);
    }
  }

  function appendEntryToPane(sessionId, entry) {
    const inst = state.xtermMap.get(sessionId);
    if (!inst) return;
    const filter = (state.paneFilters.get(sessionId) || '').toLowerCase();
    if (filter && !stripAnsi(entry.text).toLowerCase().includes(filter)) return;
    const showTs = isShowTs(sessionId);
    queueTermWrite(sessionId, formatEntryForXterm(entry, showTs, inst, sessionId));
  }

  async function disconnectSession(sessionId) {
    try {
      await api(`/api/sessions/${sessionId}/disconnect`, { method: 'POST' });
      toast('Port released (disconnected) — press Enter or Connect to resume');
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function reconnectSession(sessionId) {
    try {
      await api(`/api/sessions/${sessionId}/reconnect`, { method: 'POST' });
      toast('Reconnecting...');
    } catch (err) {
      toast(err.message, true);
    }
  }

  function toggleSessionConnection(sessionId) {
    const s = state.sessions.get(sessionId);
    if (!s) return;
    const isDown = s.status === 'disconnected' || s.status === 'paused' || s.status === 'error';
    if (isDown) reconnectSession(sessionId);
    else disconnectSession(sessionId);
  }

  async function closeSessionTab(sessionId) {
    try {
      await api(`/api/sessions/${sessionId}`, { method: 'DELETE' });
    } catch (err) {
      toast(err.message, true);
    }
  }

  function bindPaneEvents(sessionId) {
    const pane = document.querySelector(`[data-pane-id="${sessionId}"]`);
    if (!pane) return;

    pane.addEventListener('mousedown', () => {
      if (state.activeSessionId !== sessionId) {
        state.activeSessionId = sessionId;
        $$('.term-pane').forEach((p) => p.classList.toggle('focused', p.dataset.paneId === sessionId));
        renderSessions();
      }
    });

    pane.querySelector(`[data-toggle-conn="${sessionId}"]`)?.addEventListener('click', () => {
      toggleSessionConnection(sessionId);
    });

    pane.querySelector(`[data-rx-mode="${sessionId}"]`)?.addEventListener('change', (e) => {
      state.paneRxMode.set(sessionId, e.target.value);
      renderPaneLog(sessionId);
    });

    pane.querySelector(`[data-open-hl="${sessionId}"]`)?.addEventListener('click', () => {
      openHighlightsModal();
    });

    pane.querySelector(`[data-open-xfer="${sessionId}"]`)?.addEventListener('click', () => {
      openTransferModal(sessionId);
    });

    pane.querySelector(`[data-repeat-toggle="${sessionId}"]`)?.addEventListener('click', () => {
      const next = !state.paneRepeatOpen.get(sessionId);
      state.paneRepeatOpen.set(sessionId, next);
      pane.querySelector(`[data-repeat-bar="${sessionId}"]`)?.classList.toggle('hidden', !next);
    });

    pane.querySelector(`[data-repeat-run="${sessionId}"]`)?.addEventListener('click', async () => {
      const s = state.sessions.get(sessionId);
      if (s?.periodic?.active) {
        try {
          await api(`/api/sessions/${sessionId}/periodic/stop`, { method: 'POST' });
          toast('Periodic send stopped');
        } catch (err) {
          toast(err.message, true);
        }
        return;
      }
      const inp = pane.querySelector(`[data-input="${sessionId}"]`);
      const hist = state.cmdHistory.get(sessionId) || [];
      const data = (inp?.value || '').length > 0 ? inp.value : hist[hist.length - 1] || '';
      if (!data) return toast('Enter a command in the input box first', true);
      const intervalMs = Number(pane.querySelector(`[data-repeat-ms="${sessionId}"]`)?.value || 1000);
      const maxCount = Number(pane.querySelector(`[data-repeat-max="${sessionId}"]`)?.value || 0);
      const lineEnding = pane.querySelector(`[data-eol="${sessionId}"]`)?.value ?? '\r\n';
      const hex = Boolean(pane.querySelector(`[data-hex="${sessionId}"]`)?.checked);
      try {
        await api(`/api/sessions/${sessionId}/periodic/start`, {
          method: 'POST',
          body: JSON.stringify({ data, intervalMs, maxCount, lineEnding, hex }),
        });
        toast(`Auto-repeat started (${intervalMs}ms)`);
      } catch (err) {
        toast(err.message, true);
      }
    });

    pane.querySelector(`[data-close-pane="${sessionId}"]`)?.addEventListener('click', () => {
      closeSessionTab(sessionId);
    });

    pane.querySelector(`[data-pane-baud="${sessionId}"]`)?.addEventListener('change', async (e) => {
      try {
        const baudRate = Number(e.target.value);
        await api(`/api/sessions/${sessionId}/baudrate`, {
          method: 'POST',
          body: JSON.stringify({ baudRate }),
        });
        toast(`Switched baud rate to ${baudRate}`);
      } catch (err) {
        toast(err.message, true);
      }
    });

    const filterInput = pane.querySelector(`[data-filter="${sessionId}"]`);
    let filterTimer = null;
    filterInput?.addEventListener('input', (e) => {
      state.paneFilters.set(sessionId, e.target.value);
      clearTimeout(filterTimer);
      filterTimer = setTimeout(() => renderPaneLog(sessionId), 150);
    });

    pane.querySelector(`[data-quote="${sessionId}"]`)?.addEventListener('click', () => {
      quoteSessionToChat(sessionId);
    });

    pane.querySelector(`[data-raw="${sessionId}"]`)?.addEventListener('click', (e) => {
      const cur = state.paneRawMode.has(sessionId) ? state.paneRawMode.get(sessionId) : true;
      const next = !cur;
      state.paneRawMode.set(sessionId, next);
      e.currentTarget.className = `btn btn-xs ${next ? 'btn-primary' : 'btn-ghost'}`;
      if (next) state.paneDrafts.set(sessionId, '');
      state.xtermMap.get(sessionId)?.term.focus();
      toast(next ? 'Raw TTY mode ON (Tab/Enter/Arrows direct)' : 'Line mode ON (local edit + Enter)');
    });

    pane.querySelector(`[data-ts="${sessionId}"]`)?.addEventListener('click', (e) => {
      const next = !isShowTs(sessionId);
      state.paneTimestamps.set(sessionId, next);
      e.currentTarget.className = `btn btn-xs ${next ? 'btn-secondary' : 'btn-ghost'}`;
      renderPaneLog(sessionId);
    });

    pane.querySelector(`[data-clear="${sessionId}"]`)?.addEventListener('click', () => {
      api(`/api/sessions/${sessionId}/clear`, { method: 'POST' });
    });

    pane.querySelector(`[data-export="${sessionId}"]`)?.addEventListener('click', () => {
      const entries = state.buffers.get(sessionId) || [];
      const fmtLocal = (ts) => {
        const d = new Date(ts || Date.now());
        const p2 = (n) => String(n).padStart(2, '0');
        const p3 = (n) => String(n).padStart(3, '0');
        return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${p3(d.getMilliseconds())}`;
      };
      const outLines = [];
      let atLineStart = true;
      for (const e of entries) {
        const stamp = fmtLocal(e.ts);
        const tag = String(e.source || 'device').toUpperCase();
        const clean = stripAnsi(e.text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        const parts = clean.split('\n');
        for (let i = 0; i < parts.length; i++) {
          const seg = parts[i];
          const isLast = i === parts.length - 1;
          if (seg.length > 0) {
            if (atLineStart) {
              outLines.push(`[${stamp}] [${tag}] ${seg}`);
              atLineStart = false;
            } else {
              outLines[outLines.length - 1] += seg;
            }
          }
          if (!isLast) {
            atLineStart = true;
          }
        }
      }
      const text = outLines.join('\n') + (outLines.length ? '\n' : '');
      const now = new Date();
      const p2 = (n) => String(n).padStart(2, '0');
      const fileStamp = `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}-${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}`;
      const sess = state.sessions.get(sessionId);
      const safeName = String(sess?.name || sessionId).replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `boardpilot-${safeName || sessionId}-${fileStamp}.log`;
      a.click();
      URL.revokeObjectURL(a.href);
    });

    pane.querySelector(`[data-ctrlc="${sessionId}"]`)?.addEventListener('click', () => {
      sendToSession(sessionId, '', { control: 'ctrl-c' });
    });

    const form = pane.querySelector(`[data-form="${sessionId}"]`);
    const input = pane.querySelector(`[data-input="${sessionId}"]`);

    input?.addEventListener('keydown', (e) => {
      const hist = state.cmdHistory.get(sessionId) || [];
      if (e.key === 'ArrowUp' && hist.length > 0) {
        e.preventDefault();
        let idx = state.cmdHistIdx.has(sessionId) ? state.cmdHistIdx.get(sessionId) : hist.length;
        idx = Math.max(0, idx - 1);
        state.cmdHistIdx.set(sessionId, idx);
        input.value = hist[idx] || '';
      } else if (e.key === 'ArrowDown' && hist.length > 0) {
        e.preventDefault();
        let idx = state.cmdHistIdx.has(sessionId) ? state.cmdHistIdx.get(sessionId) : hist.length;
        idx = Math.min(hist.length, idx + 1);
        state.cmdHistIdx.set(sessionId, idx);
        input.value = hist[idx] || '';
      }
    });

    form?.addEventListener('submit', (e) => {
      e.preventDefault();
      const s = state.sessions.get(sessionId);
      if (s && (s.status === 'disconnected' || s.status === 'paused' || s.status === 'error')) {
        reconnectSession(sessionId);
        return;
      }
      const val = input.value;
      const eol = pane.querySelector(`[data-eol="${sessionId}"]`).value;
      const hex = pane.querySelector(`[data-hex="${sessionId}"]`).checked;
      sendToSession(sessionId, val, { lineEnding: eol, hex });
      if (val) {
        const hist = state.cmdHistory.get(sessionId) || [];
        if (hist[hist.length - 1] !== val) { hist.push(val); if (hist.length > 200) hist.shift(); }
        state.cmdHistory.set(sessionId, hist);
        state.cmdHistIdx.set(sessionId, hist.length);
      }
      input.value = '';
    });

    pane.querySelector(`[data-save-macro="${sessionId}"]`)?.addEventListener('click', () => {
      const hist = state.cmdHistory.get(sessionId) || [];
      const cmd = (input?.value || '').trim() || hist[hist.length - 1] || '';
      const eol = pane.querySelector(`[data-eol="${sessionId}"]`)?.value ?? '\r\n';
      const hex = Boolean(pane.querySelector(`[data-hex="${sessionId}"]`)?.checked);
      openMacroModal(-1, { cmd, lineEnding: eol, hex });
    });
  }

  function sendToSession(sessionId, data, opts = {}) {
    if (state.ws && state.ws.readyState === 1) {
      state.ws.send(
        JSON.stringify({
          type: 'send',
          sessionId,
          data,
          source: 'user',
          lineEnding: opts.lineEnding !== undefined ? opts.lineEnding : '\r\n',
          hex: Boolean(opts.hex),
          raw: Boolean(opts.raw),
          control: opts.control,
        })
      );
      return;
    }
    api(`/api/sessions/${sessionId}/send`, {
      method: 'POST',
      body: JSON.stringify({ data, source: 'user', ...opts }),
    }).catch((err) => toast(err.message, true));
  }

  // ===== Safety Guard Approvals (Red Banner) =====
  function renderGuardApprovals() {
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
  function renderPrompts() {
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
  function renderDshMcpSnippet() {
    const pre = $('#dsh-config-pre');
    if (!pre || !state.mcpInfo) return;
    const mode = $('#dsh-transport-select')?.value || 'stdio';
    pre.textContent = mode === 'streamable-http' ? state.mcpInfo.dshHttpYaml || '' : state.mcpInfo.dshStdioYaml || '';
  }

  async function loadMcpInfo() {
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

  function renderMcpActivity() {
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
  function renderJobHistory() {
    if (state.jobs.length > 0 && !$('#job-output').textContent) {
      const latest = state.jobs[0];
      $('#job-output').textContent = latest.output || '';
      $('#job-status-badge').textContent = latest.status === 'success' ? 'Last OK' : 'Last Fail';
      $('#job-status-badge').className = `badge ${latest.status === 'success' ? 'ok' : 'err'}`;
    }
  }

  function switchInspectorTab(tabName) {
    $$('.itab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tabName));
    $$('.ipanel').forEach((p) => p.classList.toggle('active', p.id === `panel-${tabName}`));
    $('#inspector-drawer').classList.remove('collapsed');
    $('#resizer-right')?.classList.remove('hidden');
    localStorage.setItem('bp_inspector_collapsed', '0');
  }

  async function runBuild() {
    switchInspectorTab('build');
    try {
      await api('/api/build', { method: 'POST', body: JSON.stringify({}) });
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function runFlash() {
    switchInspectorTab('build');
    try {
      await api('/api/flash', { method: 'POST', body: JSON.stringify({}) });
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function runVerify() {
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
  async function runDiagnostics() {
    if (!state.activeSessionId) return toast('Open a session first', true);
    switchInspectorTab('diag');
    try {
      const res = await api(`/api/sessions/${state.activeSessionId}/analyze`);
      renderDiagnostics(res);
    } catch (err) {
      toast(err.message, true);
    }
  }

  function renderDiagnostics(res) {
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

  async function runSymbolize() {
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

  // ===== Built-in AI Chat (Antigravity agy / Codex CLI) =====
  function getActiveChatThread() {
    return (
      state.chat.threads.find((t) => t.id === state.chat.activeThreadId) ||
      state.chat.threads[0] ||
      null
    );
  }

  function autoResizeChatInput() {
    const el = $('#chat-input');
    if (!el) return;
    el.style.height = 'auto';
    const nextH = Math.min(136, Math.max(24, el.scrollHeight));
    el.style.height = `${nextH}px`;
    el.style.overflowY = el.scrollHeight > 136 ? 'auto' : 'hidden';
  }

  function formatToolCallEntry(rawTool) {
    const str = String(rawTool || '').trim();
    const prefixMatch = str.match(/^(cmd|mcp|edit|tool)\s*:\s*([\s\S]*)$/i);
    const kind = prefixMatch ? prefixMatch[1].toLowerCase() : 'tool';
    const badge = kind.toUpperCase();
    const rawDetail = prefixMatch ? prefixMatch[2].trim() : str;
    let display = rawDetail;

    if (kind === 'cmd' && rawDetail) {
      const psMatch = rawDetail.match(
        /^(?:"[^"]*powershell(?:\.exe)?"|'[^']*powershell(?:\.exe)?'|[^\s"]*powershell(?:\.exe)?|pwsh(?:\.exe)?)\s+(?:-[A-Za-z]+\s+)*-(?:Command|c)\s+([\s\S]+)$/i
      );
      const shMatch = !psMatch
        ? rawDetail.match(/^(?:"?cmd(?:\.exe)?"?\s+\/c|(?:"?\/bin\/(?:ba|z)?sh"?|(?:ba|z)?sh)\s+-l?c)\s+([\s\S]+)$/i)
        : null;
      const inner = psMatch ? psMatch[1] : shMatch ? shMatch[1] : rawDetail;
      let cleaned = inner.trim();
      if (
        (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2) ||
        (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2)
      ) {
        cleaned = cleaned.slice(1, -1).trim();
      }
      display = cleaned.replace(/\s+/g, ' ').trim();
    }

    return {
      kind,
      badge,
      display: display || rawDetail,
      full: rawDetail || str,
    };
  }

  function renderToolCallsHtml(msg) {
    if (!msg?.tools || msg.tools.length === 0) return '';
    const entries = msg.tools.map(formatToolCallEntry);
    const counts = { cmd: 0, mcp: 0, edit: 0, tool: 0 };
    for (const e of entries) {
      counts[e.kind] = (counts[e.kind] || 0) + 1;
    }
    const breakdown = ['cmd', 'mcp', 'edit', 'tool']
      .filter((k) => counts[k] > 0)
      .map((k) => `${counts[k]} ${k}`)
      .join(' · ');
    const isStreaming = msg.status === 'streaming';
    const isOpen = state.chat.expandedTools.has(msg.id);
    const label = isStreaming
      ? `Running tools (${entries.length})`
      : `${entries.length} tool call${entries.length === 1 ? '' : 's'}`;
    const latestPreview = isStreaming ? entries[entries.length - 1]?.display || '' : '';
    const previewHtml = latestPreview
      ? `<span class="chat-tools-preview" title="${escapeHtml(entries[entries.length - 1].full)}">${escapeHtml(latestPreview)}</span>`
      : '';
    const rowsHtml = entries
      .map(
        (e) =>
          `<div class="chat-tool-row" title="${escapeHtml(e.full)}"><span class="chat-tool-badge ${e.kind}">${e.badge}</span><code class="chat-tool-detail">${escapeHtml(e.display)}</code></div>`
      )
      .join('');
    return `<details class="chat-tools-collapse" data-tools-msg="${escapeHtml(msg.id)}"${isOpen ? ' open' : ''}><summary class="chat-tools-summary"><span class="chat-tools-caret" aria-hidden="true">▸</span><span class="chat-tools-label">${escapeHtml(label)}</span>${breakdown ? `<span class="chat-tools-breakdown">${escapeHtml(breakdown)}</span>` : ''}${previewHtml}</summary><div class="chat-tools-list">${rowsHtml}</div></details>`;
  }

  function renderChatMarkdown(raw) {
    const text = String(raw || '');
    if (!text) return '';

    const RE = renderChatMarkdown._re || (renderChatMarkdown._re = {
      inlineCode: /(`[^`]+`)/g,
      link: /\[([^\]]+)\]\((https?:\/\/[^\s<>"')]+)\)/g,
      bold: /\*\*([^*\n]+)\*\*/g,
      strike: /~~([^~\n]+)~~/g,
      italic: /(^|[^*])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?!\*)/g,
      trimLeadNl: /^\r?\n/,
      trimTrailNl: /\r?\n$/,
      tableSep: /^:?-{2,}:?$/,
      crlf: /\r?\n/,
      heading: /^\s*(#{1,4})\s+(.+)$/,
      hr: /^\s*(?:---+|\*\*\*+|___+)\s*$/,
      quote: /^\s*>\s?/,
      ul: /^(\s*)[-*•]\s+(.+)$/,
      ol: /^(\s*)(\d+)\.\s+(.+)$/,
      fence: /```([a-zA-Z0-9_+#.-]*)[ \t]*(?:\r?\n)?([\s\S]*?)```/g,
      openFence: /```([a-zA-Z0-9_+#.-]*)[ \t]*\r?\n([\s\S]*)$/,
    });

    const formatInline = (rawStr) => {
      const segments = String(rawStr || '').split(RE.inlineCode);
      return segments
        .map((seg) => {
          if (seg.length >= 2 && seg.startsWith('`') && seg.endsWith('`')) {
            return `<code class="chat-inline-code">${escapeHtml(seg.slice(1, -1))}</code>`;
          }
          let s = escapeHtml(seg);
          s = s.replace(RE.link, '<a class="chat-link" href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
          s = s.replace(RE.bold, '<strong>$1</strong>');
          s = s.replace(RE.strike, '<del>$1</del>');
          s = s.replace(RE.italic, '$1<em>$2</em>');
          return s;
        })
        .join('');
    };

    const renderCodeBlock = (lang, code) => {
      const cleanLang = String(lang || '').trim();
      const cleanCode = String(code || '').replace(RE.trimLeadNl, '').replace(RE.trimTrailNl, '');
      return `<div class="chat-code-wrap"><div class="chat-code-header"><span class="chat-code-lang">${escapeHtml(cleanLang || 'text')}</span><button type="button" class="chat-code-copy" data-copy-code="1" title="Copy code">Copy</button></div><pre class="chat-code"><code>${escapeHtml(cleanCode)}</code></pre></div>`;
    };

    const splitTableCells = (line) => {
      let s = String(line || '').trim();
      if (s.startsWith('|')) s = s.slice(1);
      if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
      const cells = [];
      let cur = '';
      for (let idx = 0; idx < s.length; idx++) {
        if (s[idx] === '\\' && s[idx + 1] === '|') {
          cur += '|';
          idx++;
        } else if (s[idx] === '|') {
          cells.push(cur.trim());
          cur = '';
        } else {
          cur += s[idx];
        }
      }
      cells.push(cur.trim());
      return cells;
    };

    const isTableSepLine = (line) => {
      if (!line || !line.includes('|')) return false;
      const cells = splitTableCells(line);
      return cells.length > 0 && cells.every((c) => RE.tableSep.test(c));
    };

    const renderProse = (chunk) => {
      const lines = chunk.split(RE.crlf);
      const blocks = [];
      let paraLines = [];

      const flushPara = () => {
        if (paraLines.length === 0) return;
        blocks.push(`<p class="chat-p">${paraLines.map(formatInline).join('<br>')}</p>`);
        paraLines = [];
      };

      let i = 0;
      while (i < lines.length) {
        const line = lines[i];
        const trimmed = line.trim();

        if (!trimmed) {
          flushPara();
          i++;
          continue;
        }

        const hMatch = line.match(RE.heading);
        if (hMatch) {
          flushPara();
          blocks.push(`<div class="chat-heading h${hMatch[1].length}">${formatInline(hMatch[2])}</div>`);
          i++;
          continue;
        }

        if (RE.hr.test(line)) {
          flushPara();
          blocks.push('<hr class="chat-hr">');
          i++;
          continue;
        }

        if (line.includes('|') && i + 1 < lines.length && isTableSepLine(lines[i + 1])) {
          flushPara();
          const headers = splitTableCells(line);
          const sepCells = splitTableCells(lines[i + 1]);
          const aligns = sepCells.map((c) =>
            c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left'
          );
          const colCount = Math.max(headers.length, aligns.length);
          const alignAttr = (idx) =>
            aligns[idx] && aligns[idx] !== 'left' ? ` style="text-align:${aligns[idx]}"` : '';
          const thead = `<thead><tr>${Array.from({ length: colCount }, (_, idx) => `<th${alignAttr(idx)}>${formatInline(headers[idx] || '')}</th>`).join('')}</tr></thead>`;
          i += 2;
          const bodyRows = [];
          while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
            const cells = splitTableCells(lines[i]);
            bodyRows.push(
              `<tr>${Array.from({ length: colCount }, (_, idx) => `<td${alignAttr(idx)}>${formatInline(cells[idx] || '')}</td>`).join('')}</tr>`
            );
            i++;
          }
          const tbody = bodyRows.length ? `<tbody>${bodyRows.join('')}</tbody>` : '';
          blocks.push(`<div class="chat-table-wrap"><table class="chat-table">${thead}${tbody}</table></div>`);
          continue;
        }

        if (RE.quote.test(line)) {
          flushPara();
          const qLines = [];
          while (i < lines.length && RE.quote.test(lines[i])) {
            qLines.push(lines[i].replace(RE.quote, ''));
            i++;
          }
          blocks.push(`<blockquote class="chat-quote">${qLines.map(formatInline).join('<br>')}</blockquote>`);
          continue;
        }

        const ulMatch = line.match(RE.ul);
        if (ulMatch) {
          flushPara();
          const indentPx = Math.min(36, Math.floor((ulMatch[1] || '').length / 2) * 12);
          const padStyle = indentPx ? ` style="padding-left:${indentPx + 2}px"` : '';
          blocks.push(
            `<div class="chat-bullet"${padStyle}><span class="chat-bullet-dot">•</span><span>${formatInline(ulMatch[2])}</span></div>`
          );
          i++;
          continue;
        }

        const olMatch = line.match(RE.ol);
        if (olMatch) {
          flushPara();
          const indentPx = Math.min(36, Math.floor((olMatch[1] || '').length / 2) * 12);
          const padStyle = indentPx ? ` style="padding-left:${indentPx + 2}px"` : '';
          blocks.push(
            `<div class="chat-ol-item"${padStyle}><span class="chat-ol-num">${escapeHtml(olMatch[2])}.</span><span>${formatInline(olMatch[3])}</span></div>`
          );
          i++;
          continue;
        }

        paraLines.push(line);
        i++;
      }

      flushPara();
      return blocks.join('');
    };

    const parts = [];
    const fenceRe = RE.fence;
    fenceRe.lastIndex = 0;
    let lastIdx = 0;
    let m;

    while ((m = fenceRe.exec(text)) !== null) {
      if (m.index > lastIdx) {
        parts.push(renderProse(text.slice(lastIdx, m.index)));
      }
      parts.push(renderCodeBlock(m[1], m[2]));
      lastIdx = fenceRe.lastIndex;
    }

    if (lastIdx < text.length) {
      const tail = text.slice(lastIdx);
      const openFence = tail.match(RE.openFence);
      if (openFence) {
        const beforeOpen = tail.slice(0, openFence.index);
        if (beforeOpen) parts.push(renderProse(beforeOpen));
        parts.push(renderCodeBlock(openFence[1], openFence[2]));
      } else {
        parts.push(renderProse(tail));
      }
    }
    return parts.join('');
  }

  function addQuoteToChat({ label, content }) {
    if (!content || !String(content).trim()) return;
    state.chat.pendingQuotes.push({
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      label: String(label || 'Context'),
      content: String(content).trim(),
    });
    renderChatQuotes();
    $('#inspector-drawer')?.classList.remove('collapsed');
    $('#resizer-right')?.classList.remove('hidden');
    localStorage.setItem('bp_inspector_collapsed', '0');
    switchInspectorTab('chat');
    $('#chat-input')?.focus();
    toast(`Quoted "${label}" to AI Chat`);
  }

  function quoteSessionToChat(sessionId) {
    const sid = sessionId || state.activeSessionId;
    if (!sid) return toast('Open a terminal session first', true);
    const s = state.sessions.get(sid);
    const inst = state.xtermMap.get(sid);
    const selected = inst?.term?.hasSelection() ? inst.term.getSelection().trim() : '';
    if (selected) {
      const lineCount = selected.split(/\r?\n/).length;
      addQuoteToChat({ label: `${s?.name || sid} · ${lineCount}L`, content: selected });
      inst.term.clearSelection();
      return;
    }
    const entries = (state.buffers.get(sid) || []).slice(-40);
    if (entries.length === 0) return toast('No terminal output to quote yet', true);
    const text = entries
      .map((e) => `[${formatTimeMs(e.ts, e.tsStr)}] ${stripAnsi(e.text)}`)
      .join('')
      .trim();
    addQuoteToChat({ label: `${s?.name || sid} · recent ${entries.length}`, content: text });
  }

  function renderChatQuotes() {
    const el = $('#chat-quotes');
    if (!el) return;
    if (state.chat.pendingQuotes.length === 0) {
      el.innerHTML = '';
      el.classList.add('hidden');
      return;
    }
    el.classList.remove('hidden');
    el.innerHTML = state.chat.pendingQuotes
      .map(
        (q) => `
        <span class="quote-chip" title="${escapeHtml(q.content.slice(0, 400))}">
          <span>@${escapeHtml(q.label)}</span>
          <button type="button" data-rm-quote="${escapeHtml(q.id)}" title="Remove quote">&times;</button>
        </span>
      `
      )
      .join('');
    el.querySelectorAll('[data-rm-quote]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.chat.pendingQuotes = state.chat.pendingQuotes.filter((q) => q.id !== btn.dataset.rmQuote);
        renderChatQuotes();
      });
    });
  }

  const CHAT_PROVIDER_META = {
    agy: { short: 'AGY', name: 'Antigravity' },
    codex: { short: 'Codex', name: 'Codex' },
    dsh: { short: 'DSH', name: 'DeepSeek Harness' },
    custom: { short: 'API', name: 'Custom API' },
  };

  function closeChatPickers() {
    $('#chat-provider-menu')?.classList.add('hidden');
    $('#chat-model-menu')?.classList.add('hidden');
    $('#chat-provider-btn')?.setAttribute('aria-expanded', 'false');
    $('#chat-model-btn')?.setAttribute('aria-expanded', 'false');
  }

  function openChatPickerMenu(btnEl, menuEl) {
    if (!btnEl || !menuEl) return;
    const isAlreadyOpen = !menuEl.classList.contains('hidden');
    closeChatPickers();
    if (isAlreadyOpen) return;

    menuEl.style.visibility = 'hidden';
    menuEl.classList.remove('hidden');
    const rect = btnEl.getBoundingClientRect();
    const menuW = Math.min(296, Math.max(220, menuEl.offsetWidth || 240));
    const left = Math.min(window.innerWidth - menuW - 8, Math.max(8, rect.left));
    const bottom = Math.max(8, window.innerHeight - rect.top + 6);
    menuEl.style.left = `${Math.round(left)}px`;
    menuEl.style.bottom = `${Math.round(bottom)}px`;
    menuEl.style.top = 'auto';
    menuEl.style.visibility = 'visible';
    btnEl.setAttribute('aria-expanded', 'true');
  }

  function formatShortModelLabel(modelId, models) {
    if (!modelId) return 'Auto';
    const match = (models || []).find((m) => m.id === modelId);
    const raw = match ? match.label : modelId;
    return raw
      .replace(/\s*\((Latest|Fast|Antigravity default|Codex default[^)]*|DSH default[^)]*|Default:[^)]*)\)\s*/gi, '')
      .trim() || modelId;
  }

  async function refreshChatProviders({ showToast = true } = {}) {
    const t = getActiveChatThread();
    try {
      const res = await api('/api/chat/detect', {
        method: 'POST',
        body: JSON.stringify({
          autoLink: true,
          useWsl: Boolean(t?.useWsl),
          wslDistro: t?.wslDistro || '',
        }),
      });
      state.chat.providers = res.providers;
      if (res.overview?.threads) state.chat.threads = res.overview.threads;
      renderChatAll();
      if (showToast) toast('Re-scanned local agy/codex/dsh CLIs & models');
    } catch (err) {
      toast(err.message, true);
    }
  }

  function renderChatPickers() {
    const t = getActiveChatThread();
    const p = state.chat.providers;
    const activeProv = t?.provider || 'agy';
    const activeModel = t?.model || '';
    const useWsl = activeProv !== 'custom' && Boolean(t?.useWsl && p?.wsl?.supported);
    const meta = CHAT_PROVIDER_META[activeProv] || { short: activeProv.toUpperCase(), name: activeProv };
    const provInfo = p?.[activeProv];
    const models = provInfo?.models || [{ id: '', label: 'Auto (CLI default)' }];

    // Trigger buttons
    const provLabel = $('#chat-provider-label');
    if (provLabel) provLabel.textContent = meta.short;
    const provDot = $('#chat-provider-dot');
    if (provDot) {
      provDot.classList.remove('ok', 'miss', 'wsl');
      provDot.classList.add(useWsl ? 'wsl' : provInfo?.available ? 'ok' : 'miss');
    }
    const modelLabel = $('#chat-model-label');
    if (modelLabel) {
      modelLabel.textContent = formatShortModelLabel(activeModel, models);
    }
    const modelBtn = $('#chat-model-btn');
    if (modelBtn) {
      modelBtn.title = activeModel ? `Model: ${activeModel}` : 'Model: Auto (default)';
    }

    // Provider popover menu
    const provMenu = $('#chat-provider-menu');
    if (provMenu) {
      provMenu.innerHTML =
        `<div class="chat-picker-head"><span>AI Agent</span></div>` +
        ['agy', 'codex', 'dsh', 'custom']
          .map((pid) => {
            const pm = CHAT_PROVIDER_META[pid];
            const info = p?.[pid];
            const isCustom = pid === 'custom';
            const dotCls = !isCustom && useWsl ? 'wsl' : info?.available ? 'ok' : 'miss';
            const statusText = isCustom
              ? info?.available
                ? 'ready'
                : 'setup'
              : useWsl
                ? 'WSL'
                : info?.available
                  ? 'ready'
                  : 'not found';
            const activeCls = pid === activeProv ? 'active' : '';
            const subLabel = isCustom ? info?.protocol || 'openai' : pid;
            return `<button type="button" class="chat-picker-item ${activeCls}" role="option" aria-selected="${pid === activeProv}" data-pick-provider="${pid}"><span class="chat-picker-item-main"><span class="chat-status-dot ${dotCls}"></span><span class="chat-picker-item-text"><span class="chat-picker-item-title">${escapeHtml(isCustom && info?.name ? info.name : pm.name)}</span><span class="chat-picker-item-sub">${escapeHtml(subLabel)}</span></span></span><span class="chat-picker-item-right ${dotCls}"><span>${escapeHtml(statusText)}</span>${pid === activeProv ? '<span class="chat-picker-check">✓</span>' : ''}</span></button>`;
          })
          .join('');
      provMenu.querySelectorAll('[data-pick-provider]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const provider = btn.dataset.pickProvider;
          closeChatPickers();
          const cur = getActiveChatThread();
          if (!cur || cur.provider === provider) return;
          cur.provider = provider;
          cur.model = '';
          renderChatPickers();
          renderChatStatus();
          if (provider === 'custom' && !state.chat.providers?.custom?.available) {
            const dr = $('#chat-env-drawer');
            if (dr) {
              dr.classList.remove('hidden');
              $('#btn-chat-env-toggle')?.classList.add('active');
            }
            const box = $('#chat-custom-api-box');
            if (box) box.open = true;
            $('#custom-api-url')?.focus();
          }
          try {
            await api(`/api/chat/threads/${cur.id}`, {
              method: 'PUT',
              body: JSON.stringify({ provider, model: '' }),
            });
          } catch (err) {
            toast(err.message, true);
          }
        });
      });
    }

    // Model popover menu
    const modelMenu = $('#chat-model-menu');
    if (modelMenu) {
      const hasSelected = models.some((m) => m.id === activeModel);
      const list =
        activeModel && !hasSelected
          ? [...models, { id: activeModel, label: `${activeModel} (custom)` }]
          : models;
      modelMenu.innerHTML =
        `<div class="chat-picker-head"><span>${escapeHtml(meta.name)} Models</span><button type="button" class="chat-picker-refresh" id="btn-chat-models-refresh" title="Re-scan installed CLI models">↻ Refresh</button></div>` +
        list
          .map((m) => {
            const isSel = m.id === activeModel;
            const subHtml = m.id ? `<span class="chat-picker-item-sub">${escapeHtml(m.id)}</span>` : '';
            return `<button type="button" class="chat-picker-item ${isSel ? 'active' : ''}" role="option" aria-selected="${isSel}" data-pick-model="${escapeHtml(m.id)}"><span class="chat-picker-item-main"><span class="chat-picker-item-text"><span class="chat-picker-item-title">${escapeHtml(m.label)}</span>${subHtml}</span></span><span class="chat-picker-item-right">${isSel ? '<span class="chat-picker-check">✓</span>' : ''}</span></button>`;
          })
          .join('') +
        `<div class="chat-picker-divider"></div>` +
        `<button type="button" class="chat-picker-item" data-pick-model="__custom__"><span class="chat-picker-item-main"><span class="chat-picker-item-title">+ Custom model ID…</span></span></button>`;

      $('#btn-chat-models-refresh')?.addEventListener('click', (e) => {
        e.stopPropagation();
        refreshChatProviders({ showToast: true });
      });
      modelMenu.querySelectorAll('[data-pick-model]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const cur = getActiveChatThread();
          if (!cur) return;
          let model = btn.dataset.pickModel;
          closeChatPickers();
          if (model === '__custom__') {
            const entered = window.prompt(
              'Enter model ID (e.g. gemini-4-neon-xhigh, gpt-6.3-astra, deepseek-flash):',
              cur.model || ''
            );
            if (entered === null) return;
            model = entered.trim();
          }
          cur.model = model;
          renderChatPickers();
          try {
            await api(`/api/chat/threads/${cur.id}`, {
              method: 'PUT',
              body: JSON.stringify({ model }),
            });
          } catch (err) {
            toast(err.message, true);
          }
        });
      });
    }
  }


  function renderChatStatus() {
    const bar = $('#chat-provider-status');
    const p = state.chat.providers;
    if (!p) return;

    const t = getActiveChatThread();
    const activeProv = t?.provider || 'agy';
    const activeInfo = p[activeProv];
    const useWsl = activeProv !== 'custom' && Boolean(t?.useWsl && p.wsl?.supported);

    const dot = $('#chat-active-dot');
    if (dot) {
      dot.classList.remove('ok', 'miss', 'wsl');
      dot.classList.add(useWsl ? 'wsl' : activeInfo?.available ? 'ok' : 'miss');
    }

    const backendOutdated = !p.custom || (p.agy && p.agy.diagnosticsVersion !== 2);
    const notice = $('#chat-cli-missing-hint');
    if (notice) {
      if (backendOutdated) {
        notice.textContent = 'Backend server is running an older version — run restart.bat (or stop.bat then start.bat) to apply updates';
        notice.classList.remove('hidden');
      } else if (activeProv === 'custom' && !activeInfo?.available) {
        notice.textContent = 'Custom API not configured — click to set Base URL & API Key';
        notice.classList.remove('hidden');
      } else if (!useWsl && activeProv === 'agy' && activeInfo?.ideLauncher && !activeInfo?.available) {
        notice.textContent = 'Detected Antigravity IDE launcher, not standalone agy CLI — click to check setup';
        notice.classList.remove('hidden');
      } else if (!useWsl && activeInfo && !activeInfo.available) {
        notice.textContent = `${activeProv} CLI not found — click to check setup / switch`;
        notice.classList.remove('hidden');
      } else {
        notice.classList.add('hidden');
      }
    }

    if (bar) {
      const agyCls = p.agy?.available ? 'ok' : 'miss';
      const agyStatus = p.agy?.available ? 'ready' : p.agy?.ideLauncher ? 'IDE only' : 'not found';
      const codexCls = p.codex?.available ? 'ok' : 'miss';
      const dshCls = p.dsh?.available ? 'ok' : 'miss';
      const customCls = p.custom?.available ? 'ok' : 'miss';
      const customStatus = p.custom?.available ? 'ready' : 'setup';
      const linkedList = ['agy', 'codex', 'dsh'].filter((k) => p.mcpLinked?.[k]);
      bar.innerHTML = `
        <span class="cli-pill ${agyCls}" title="${escapeHtml([p.agy?.binary, p.agy?.version].filter(Boolean).join(' · ') || p.agy?.authHint || '')}">agy: ${agyStatus}</span>
        <span class="cli-pill ${codexCls}" title="${escapeHtml(p.codex?.binary || p.codex?.authHint || '')}">codex: ${p.codex?.available ? 'ready' : 'not found'}</span>
        <span class="cli-pill ${dshCls}" title="${escapeHtml(p.dsh?.binary || p.dsh?.authHint || '')}">dsh: ${p.dsh?.available ? 'ready' : 'not found'}</span>
        <span class="cli-pill ${customCls}" title="${escapeHtml(p.custom?.baseUrl || p.custom?.authHint || '')}">api: ${customStatus}</span>
        ${linkedList.length ? `<span class="cli-pill ok" title="Auto-linked MCP: ${escapeHtml(linkedList.join(', '))}">MCP linked (${escapeHtml(linkedList.join('/'))})</span>` : ''}
      `;
    }

    // Populate Custom API form without overwriting actively edited inputs
    if (p.custom) {
      const protoEl = $('#custom-api-protocol');
      if (protoEl && document.activeElement !== protoEl) {
        protoEl.value = p.custom.protocol === 'anthropic' ? 'anthropic' : 'openai';
      }
      const urlEl = $('#custom-api-url');
      if (urlEl && document.activeElement !== urlEl) {
        urlEl.value = p.custom.baseUrl || '';
      }
      const modelEl = $('#custom-api-model');
      if (modelEl && document.activeElement !== modelEl) {
        modelEl.value = p.custom.defaultModel || '';
      }
      const toolsEl = $('#custom-api-tools');
      if (toolsEl && document.activeElement !== toolsEl) {
        toolsEl.checked = p.custom.enableTools !== false;
      }
      const keyEl = $('#custom-api-key');
      if (keyEl) {
        keyEl.placeholder = p.custom.hasApiKey
          ? `Saved (${p.custom.apiKeyMasked}) — leave blank to keep`
          : 'API Key (sk-...)';
      }
      $('#btn-custom-api-clear-key')?.classList.toggle('hidden', !p.custom.hasApiKey);
    }

    // Show WSL box when running on Windows with WSL distros
    const wslBox = $('#chat-wsl-box');
    if (wslBox && p.wsl?.supported) {
      wslBox.classList.remove('hidden');
      const dSel = $('#chat-wsl-distro');
      dSel.innerHTML =
        `<option value="">Default WSL</option>` +
        (p.wsl.distros || []).map((d) => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join('');
      if (t) {
        $('#chat-use-wsl').checked = Boolean(t.useWsl);
        dSel.value = t.wslDistro || '';
        $('#chat-wsl-path').value = t.wslPath || '';
      }
    }
  }

  function renderChatQueue() {
    const tray = $('#chat-queue-tray');
    const t = getActiveChatThread();
    if (!tray) return;
    const queue = Array.isArray(t?.queue) ? t.queue : [];
    if (queue.length === 0) {
      tray.innerHTML = '';
      tray.classList.add('hidden');
      return;
    }
    tray.classList.remove('hidden');
    tray.innerHTML =
      `<div class="chat-queue-head"><span>Queued (${queue.length})</span><button type="button" class="chat-queue-clear" id="btn-chat-queue-clear">Clear</button></div>` +
      queue
        .map(
          (item) =>
            `<div class="chat-queue-item" title="${escapeHtml(item.text)}"><span class="chat-queue-badge">Queued</span><span class="chat-queue-text">${escapeHtml(item.text)}</span><button type="button" class="chat-queue-act now" data-q-now="${escapeHtml(item.id)}" title="Interrupt current reply &amp; send now">Now</button><button type="button" class="chat-queue-act rm" data-q-rm="${escapeHtml(item.id)}" title="Remove from queue">&times;</button></div>`
        )
        .join('');

    $('#btn-chat-queue-clear')?.addEventListener('click', async () => {
      if (!t) return;
      await api(`/api/chat/threads/${t.id}/queue`, { method: 'DELETE' }).catch(() => {});
    });
    tray.querySelectorAll('[data-q-now]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!t) return;
        await api(`/api/chat/threads/${t.id}/queue/${btn.dataset.qNow}/send-now`, { method: 'POST' }).catch((err) =>
          toast(err.message, true)
        );
      });
    });
    tray.querySelectorAll('[data-q-rm]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!t) return;
        await api(`/api/chat/threads/${t.id}/queue/${btn.dataset.qRm}`, { method: 'DELETE' }).catch((err) =>
          toast(err.message, true)
        );
      });
    });
  }

  function renderChatSendState() {
    const t = getActiveChatThread();
    const running = Boolean(t?.running);
    const sendBtn = $('#btn-chat-send');
    const stopBtn = $('#btn-chat-stop');
    const input = $('#chat-input');
    stopBtn?.classList.toggle('hidden', !running);
    if (sendBtn) {
      sendBtn.classList.remove('hidden');
      sendBtn.classList.toggle('queued-mode', running);
      sendBtn.title = running
        ? 'Queue follow-up (Enter) · Ctrl+Enter to interrupt & send now'
        : 'Send (Enter)';
      sendBtn.setAttribute('aria-label', running ? 'Queue follow-up' : 'Send');
    }
    if (input) {
      input.placeholder = running
        ? 'Queue follow-up (Enter) · Ctrl+Enter to send now…'
        : 'Ask AI to debug or patch…';
    }
  }

  function chatProviderLabel(id) {
    if (id === 'agy') return 'Antigravity';
    if (id === 'codex') return 'Codex';
    if (id === 'dsh') return 'DSH';
    if (id === 'custom') return state.chat.providers?.custom?.name || 'Custom API';
    return id ? String(id).toUpperCase() : 'AI';
  }

  function chatShortTime(ts) {
    try {
      return new Date(ts).toTimeString().slice(0, 8);
    } catch {
      return '';
    }
  }

  function buildChatMessageHtml(m) {
    const isUser = m.role === 'user';
    const stateCls = m.status === 'error' ? 'error' : m.status === 'stopped' ? 'stopped' : '';
    const quotesHtml =
      m.quotes && m.quotes.length > 0
        ? `<div class="chat-msg-tools">${m.quotes
            .map((q) => `<span class="quote-chip">@${escapeHtml(q.label)}</span>`)
            .join('')}</div>`
        : '';
    if (isUser) {
      return `<div class="chat-msg user" data-chat-msg="${escapeHtml(m.id)}"><div class="chat-msg-meta chat-user-meta"><span class="chat-msg-author">You</span><span class="chat-msg-meta-right"><button type="button" class="chat-copy-btn" data-copy-msg="${escapeHtml(m.id)}" title="Copy message">Copy</button><span title="${escapeHtml(formatTimeMs(m.ts))}">${escapeHtml(chatShortTime(m.ts))}</span></span></div>${quotesHtml}<div class="chat-user-text" data-chat-body="${escapeHtml(m.id)}">${escapeHtml(m.text || '')}</div></div>`;
    }

    const toolsHtml = renderToolCallsHtml(m);
    const author = `${chatProviderLabel(m.provider)}${m.model && m.model !== 'auto' ? ` · ${m.model}` : ''}`;
    const statusStr =
      m.status === 'streaming'
        ? 'streaming…'
        : m.status === 'stopped'
          ? 'stopped'
          : chatShortTime(m.ts);
    const dotCls =
      m.status === 'error'
        ? 'miss'
        : m.status === 'streaming'
          ? 'wsl'
          : m.status === 'stopped'
            ? ''
            : 'ok';
    const bodyHtml = m.text
      ? renderChatMarkdown(m.text)
      : m.status === 'streaming'
        ? '<span class="chat-thinking"><span>Thinking</span><span class="chat-thinking-dots"><i></i><i></i><i></i></span></span>'
        : '';
    const authActionHtml =
      m.authRequired?.provider === 'agy'
        ? `<div class="chat-auth-action"><button type="button" class="btn btn-xs btn-primary" data-start-agy-auth="1" data-auth-wsl="${m.authRequired.useWsl ? '1' : '0'}" data-auth-distro="${escapeHtml(m.authRequired.wslDistro || '')}">Sign in to Antigravity${m.authRequired.useWsl ? ' (WSL)' : ''}</button></div>`
        : '';
    return `<div class="chat-msg assistant ${stateCls}" data-chat-msg="${escapeHtml(m.id)}"><div class="chat-msg-meta"><span class="chat-msg-author"><span class="chat-status-dot ${dotCls}"></span><span>${escapeHtml(author)}</span></span><span class="chat-msg-meta-right"><button type="button" class="chat-copy-btn" data-copy-msg="${escapeHtml(m.id)}" title="Copy reply">Copy</button><span title="${escapeHtml(formatTimeMs(m.ts))}">${escapeHtml(statusStr)}</span></span></div>${toolsHtml}<div class="chat-body" data-chat-body="${escapeHtml(m.id)}">${bodyHtml}</div>${authActionHtml}</div>`;
  }

  function bindChatMessageNode(root, t) {
    root.querySelectorAll('details[data-tools-msg]').forEach((el) => {
      el.addEventListener('toggle', () => {
        const msgId = el.dataset.toolsMsg;
        if (!msgId) return;
        if (el.open) state.chat.expandedTools.add(msgId);
        else state.chat.expandedTools.delete(msgId);
      });
    });

    root.querySelectorAll('[data-copy-msg]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const msg = t.messages.find((x) => x.id === btn.dataset.copyMsg);
        if (!msg?.text) return;
        const ok = await copyToClipboard(msg.text);
        if (ok) {
          btn.textContent = 'Copied';
          btn.classList.add('copied');
          clearTimeout(btn._copyTimer);
          btn._copyTimer = setTimeout(() => {
            btn.textContent = 'Copy';
            btn.classList.remove('copied');
          }, 1200);
          toast(msg.role === 'user' ? 'Copied message' : 'Copied reply');
        } else {
          toast('Copy failed', true);
        }
      });
    });
  }

  function patchChatMessageTools(msg) {
    const box = $('#chat-messages');
    if (!box) return false;
    const escId = CSS.escape ? CSS.escape(msg.id) : msg.id;
    const msgEl = box.querySelector(`[data-chat-msg="${escId}"]`);
    if (!msgEl) return false;
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
    const toolsHtml = renderToolCallsHtml(msg);
    const existing = msgEl.querySelector(`details[data-tools-msg="${escId}"]`);
    const bodyEl = msgEl.querySelector(`[data-chat-body="${escId}"]`);
    const tmp = document.createElement('div');
    tmp.innerHTML = toolsHtml;
    const nextDetails = tmp.firstElementChild;
    if (!nextDetails) return false;
    if (existing) existing.replaceWith(nextDetails);
    else if (bodyEl) msgEl.insertBefore(nextDetails, bodyEl);
    else msgEl.appendChild(nextDetails);
    nextDetails.addEventListener('toggle', () => {
      if (nextDetails.open) state.chat.expandedTools.add(msg.id);
      else state.chat.expandedTools.delete(msg.id);
    });
    if (atBottom) box.scrollTop = box.scrollHeight;
    return true;
  }

  function patchChatMessageDone(msg) {
    const box = $('#chat-messages');
    const t = getActiveChatThread();
    if (!box || !t) return false;
    const escId = CSS.escape ? CSS.escape(msg.id) : msg.id;
    const msgEl = box.querySelector(`[data-chat-msg="${escId}"]`);
    if (!msgEl) return false;
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
    const tmp = document.createElement('div');
    tmp.innerHTML = buildChatMessageHtml(msg);
    const nextEl = tmp.firstElementChild;
    if (!nextEl) return false;
    msgEl.replaceWith(nextEl);
    bindChatMessageNode(nextEl, t);
    if (atBottom) box.scrollTop = box.scrollHeight;
    return true;
  }

  function renderChatMessages() {
    const box = $('#chat-messages');
    const t = getActiveChatThread();
    if (!box) return;

    if (!t || !t.messages || t.messages.length === 0) {
      box.innerHTML = `
        <div class="chat-empty">
          <div class="chat-empty-mark" aria-hidden="true">AI</div>
          <div class="chat-empty-title">BoardPilot AI</div>
          <div class="chat-empty-sub">Highlight terminal logs to quote near your cursor, then ask to diagnose, patch, or flash.</div>
          <div class="chat-quick-prompts">
            <button type="button" class="chat-quick-btn" data-quick-prompt="Analyze the current serial logs, identify the root cause in the project code, fix it, rebuild/flash and verify boot.">⚡ Diagnose serial error &amp; patch code</button>
            <button type="button" class="chat-quick-btn" data-quick-prompt="Inspect the project build &amp; flash instructions (including any U-Boot/TFTP commands) and summarize how to build and flash this board.">🔍 Inspect build &amp; U-Boot/TFTP flow</button>
            <button type="button" class="chat-quick-btn" data-quick-prompt="Read the latest serial logs and check if there are any panics, watchdogs, or peripheral errors. Decode any crash backtrace with addr2line.">🩺 Analyze logs &amp; decode backtrace</button>
          </div>
        </div>
      `;
      box.querySelectorAll('[data-quick-prompt]').forEach((btn) => {
        btn.addEventListener('click', () => {
          $('#chat-input').value = btn.dataset.quickPrompt;
          autoResizeChatInput();
          $('#chat-input').focus();
        });
      });
      return;
    }

    box.innerHTML = t.messages.map((m) => buildChatMessageHtml(m)).join('');
    bindChatMessageNode(box, t);
    box.scrollTop = box.scrollHeight;
  }

  async function startAgyAuthFlow({ useWsl = false, wslDistro = '' } = {}) {
    try {
      const auth = await api('/api/chat/agy-auth/start', {
        method: 'POST',
        body: JSON.stringify({
          useWsl: Boolean(useWsl),
          wslDistro: String(wslDistro || '').trim(),
        }),
      });
      state.chat.agyAuth = auth;
      renderAgyAuthCard();
    } catch (err) {
      toast(err.message || 'Failed to start Antigravity sign-in', true);
    }
  }

  function renderAgyAuthCard() {
    const card = $('#chat-agy-auth-card');
    if (!card) return;
    const auth = state.chat.agyAuth;
    const visibleStatuses = new Set(['starting', 'awaiting_code', 'submitting', 'success', 'error']);
    if (!auth || !visibleStatuses.has(auth.status)) {
      card.classList.add('hidden');
      card.innerHTML = '';
      card.classList.remove('ok', 'error');
      return;
    }

    const prevInput = $('#agy-auth-code-input')?.value || '';
    const hadFocus = document.activeElement?.id === 'agy-auth-code-input';

    card.classList.remove('hidden', 'ok', 'error');
    if (auth.status === 'success') card.classList.add('ok');
    else if (auth.status === 'error') card.classList.add('error');

    const envTag = auth.useWsl
      ? `WSL${auth.wslDistro ? ` · ${auth.wslDistro}` : ''}`
      : 'Local';
    const submitting = auth.status === 'submitting';
    const safeUrl = /^https:\/\//i.test(auth.authUrl || '') ? auth.authUrl : '';

    let bodyHtml = '';
    if (auth.status === 'awaiting_code' || auth.status === 'submitting') {
      const linksHtml = safeUrl
        ? `<div class="chat-agy-auth-links"><a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-xs btn-primary">1. Open Google Sign-In ↗</a><button type="button" id="btn-agy-auth-copy-url" class="btn btn-xs btn-ghost">Copy Link</button></div>`
        : '';
      bodyHtml = `${linksHtml}<form id="form-agy-auth-code" class="chat-agy-auth-form"><input id="agy-auth-code-input" type="text" placeholder="2. Paste Google code (4/0A...) here" autocomplete="off"${submitting ? ' disabled' : ''} /><button type="submit" class="btn btn-xs btn-primary"${submitting ? ' disabled' : ''}>${submitting ? 'Verifying…' : 'Submit Code'}</button></form>`;
    } else if (auth.status === 'error') {
      bodyHtml = `${auth.cliCmd ? `<div class="chat-agy-auth-cmd">${escapeHtml(auth.cliCmd)}</div>` : ''}<div class="chat-agy-auth-links"><button type="button" id="btn-agy-auth-retry" class="btn btn-xs btn-primary">Retry Sign-In</button></div>`;
    } else if (auth.status === 'success') {
      bodyHtml = `<div class="chat-agy-auth-links"><button type="button" id="btn-agy-auth-done" class="btn btn-xs btn-secondary">Done</button></div>`;
    }

    card.innerHTML = `<div class="chat-agy-auth-head"><span>Antigravity Sign-In (${escapeHtml(envTag)})</span><button type="button" id="btn-agy-auth-close" class="chat-icon-btn" title="Cancel / Dismiss">&times;</button></div><div class="chat-agy-auth-msg">${escapeHtml(auth.message || '')}</div>${bodyHtml}`;

    const inputEl = $('#agy-auth-code-input');
    if (inputEl && prevInput) inputEl.value = prevInput;
    if (inputEl && hadFocus && !submitting) inputEl.focus();

    const dismissAuth = async () => {
      if (auth.active) {
        try {
          state.chat.agyAuth = await api('/api/chat/agy-auth/cancel', { method: 'POST' });
        } catch {
          state.chat.agyAuth = null;
        }
      } else {
        state.chat.agyAuth = null;
      }
      renderAgyAuthCard();
    };

    $('#btn-agy-auth-close')?.addEventListener('click', dismissAuth);
    $('#btn-agy-auth-done')?.addEventListener('click', dismissAuth);
    $('#btn-agy-auth-retry')?.addEventListener('click', () => {
      startAgyAuthFlow({ useWsl: Boolean(auth.useWsl), wslDistro: auth.wslDistro || '' });
    });
    $('#btn-agy-auth-copy-url')?.addEventListener('click', async () => {
      if (!safeUrl) return;
      const ok = await copyToClipboard(safeUrl);
      toast(ok ? 'Copied Google sign-in link' : 'Copy failed', !ok);
    });
    $('#form-agy-auth-code')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const code = $('#agy-auth-code-input')?.value?.trim() || '';
      if (!code) return toast('Paste the 4/0A... authorization code first', true);
      try {
        const res = await api('/api/chat/agy-auth/submit', {
          method: 'POST',
          body: JSON.stringify({ code }),
        });
        state.chat.agyAuth = res;
        renderAgyAuthCard();
      } catch (err) {
        toast(err.message || 'Failed to submit code', true);
      }
    });
  }

  function renderChatAll() {
    const sel = $('#chat-thread-select');
    if (sel) {
      sel.innerHTML = state.chat.threads
        .map(
          (t) =>
            `<option value="${escapeHtml(t.id)}" ${t.id === state.chat.activeThreadId ? 'selected' : ''}>${escapeHtml(t.title)} (${t.messages?.length || 0})</option>`
        )
        .join('');
    }
    renderChatPickers();
    renderChatStatus();
    renderAgyAuthCard();
    renderChatQuotes();
    renderChatQueue();
    renderChatMessages();
    renderChatSendState();
  }

  async function sendChatMessage({ mode = 'queue' } = {}) {
    const t = getActiveChatThread();
    if (!t) return;
    const input = $('#chat-input');
    const text = input.value.trim();
    if (!text) return;
    const quotes = state.chat.pendingQuotes.map((q) => ({ label: q.label, content: q.content }));
    input.value = '';
    autoResizeChatInput();
    state.chat.pendingQuotes = [];
    renderChatQuotes();

    try {
      const res = await api(`/api/chat/threads/${t.id}/messages`, {
        method: 'POST',
        body: JSON.stringify({
          text,
          quotes,
          activeSessionId: state.activeSessionId,
          provider: t.provider || 'agy',
          model: t.model || '',
          mode,
        }),
      });
      if (res?.queued) {
        toast(res.interrupting ? 'Interrupting & sending…' : 'Queued follow-up');
      }
    } catch (err) {
      toast(err.message, true);
    }
  }

  // ===== Files / Editor =====
  async function loadFiles() {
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

  async function openFile(relPath) {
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

  // ===== Reusable Local Folder Browser Helper (uses native OS dialog in Electron Desktop App) =====
  function setupFolderBrowser({ btnId, boxId, homeId, upId, pathId, selectId, listId, inputId, onSelect }) {
    let fbState = { currentPath: '', parentPath: null, homePath: '' };

    async function loadDir(targetPath = '') {
      const box = $(boxId);
      box.classList.remove('hidden');
      try {
        const q = targetPath ? `?path=${encodeURIComponent(targetPath)}` : '';
        const res = await api(`/api/fs/browse${q}`);
        fbState = res;
        $(pathId).textContent = res.currentPath;
        $(upId).disabled = !res.parentPath;
        const list = $(listId);
        if (!res.directories || res.directories.length === 0) {
          list.innerHTML = '<div class="muted" style="padding:6px 8px;">No subdirectories here.</div>';
        } else {
          list.innerHTML = res.directories
            .map(
              (d) =>
                `<button type="button" class="fb-item" data-dir="${escapeHtml(d.path)}"><span>📁 ${escapeHtml(d.name)}</span><span class="muted">→</span></button>`
            )
            .join('');
          list.querySelectorAll('.fb-item').forEach((btn) => {
            btn.addEventListener('click', () => loadDir(btn.dataset.dir));
          });
        }
      } catch (err) {
        toast(err.message, true);
      }
    }

    $(btnId).addEventListener('click', async () => {
      if (window.boardpilotDesktop?.pickDirectory) {
        const picked = await window.boardpilotDesktop.pickDirectory($(inputId).value.trim());
        if (picked) {
          $(inputId).value = picked;
          if (onSelect) onSelect(picked);
        }
        return;
      }
      const box = $(boxId);
      if (!box.classList.contains('hidden')) box.classList.add('hidden');
      else loadDir($(inputId).value.trim());
    });
    $(homeId).addEventListener('click', () => loadDir(fbState.homePath || ''));
    $(upId).addEventListener('click', () => {
      if (fbState.parentPath) loadDir(fbState.parentPath);
    });
    $(selectId).addEventListener('click', () => {
      if (!fbState.currentPath) return;
      $(inputId).value = fbState.currentPath;
      if (onSelect) onSelect(fbState.currentPath);
      $(boxId).classList.add('hidden');
    });
  }

  // ===== Modals =====
  function openModal(id) {
    $(`#${id}`).classList.remove('hidden');
  }
  function closeModal(id) {
    $(`#${id}`).classList.add('hidden');
  }

  async function scanPorts() {
    const sel = $('#serial-port-select');
    sel.innerHTML = '<option>Scanning...</option>';
    try {
      const res = await api('/api/ports');
      sel.innerHTML = (res.ports || [])
        .map(
          (p) =>
            `<option value="${escapeHtml(p.path)}">${escapeHtml(p.path)} — ${escapeHtml(p.description || '')}</option>`
        )
        .join('');
    } catch (err) {
      sel.innerHTML = '<option value="VIRTUAL://UART0">VIRTUAL://UART0 (Simulator)</option>';
      toast(err.message, true);
    }
  }

  function openSerialModal() {
    openModal('modal-serial');
    scanPorts();
  }

  function openSettingsModal() {
    $('#set-logdir').value = state.settings.logDir || '';
    $('#set-maxlines').value = String(state.settings.maxBufferLines || 10000);
    $('#set-autosave').checked = Boolean(state.settings.autoSaveLogs);
    $('#set-showts').checked = Boolean(state.settings.showTimestamps);
    $('#set-guard').checked = Boolean(state.settings.guardEnabled);
    $('#set-guard-patterns').value = (state.settings.customGuardPatterns || []).join('\n');
    $('#logdir-browser').classList.add('hidden');
    openModal('modal-settings');
  }

  // ===== Bind Global UI Controls =====
  function initEvents() {
    $('#project-select').addEventListener('change', async (e) => {
      await api('/api/projects/select', {
        method: 'POST',
        body: JSON.stringify({ projectId: e.target.value }),
      });
      toast('Switched project');
    });

    $('#btn-new-project').addEventListener('click', () => openModal('modal-project'));
    $('#btn-settings').addEventListener('click', openSettingsModal);

    $$('[data-layout]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.layout = btn.dataset.layout;
        $$('[data-layout]').forEach((b) => b.classList.toggle('active', b === btn));
        renderWorkspace();
      });
    });

    $('#btn-split-dir')?.addEventListener('click', () => {
      state.splitDir = state.splitDir === 'vertical' ? 'horizontal' : 'vertical';
      localStorage.setItem('bp_split_dir', state.splitDir);
      renderWorkspace();
    });

    $('#btn-split-swap')?.addEventListener('click', () => {
      const ordered = getOrderedSessions();
      if (ordered.length < 2) return;
      const ids = ordered.map((s) => s.id);
      if (state.layout === 'grid' && ids.length > 2) {
        const visibleCount = Math.min(4, ids.length);
        const head = ids.slice(0, visibleCount);
        const rotated = [...head.slice(1), head[0]];
        state.sessionOrder = [...rotated, ...ids.slice(visibleCount)];
      } else {
        const [a, b, ...rest] = ids;
        state.sessionOrder = [b, a, ...rest];
      }
      renderSessions();
      renderWorkspace();
    });

    $$('.split-preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pct = Math.min(85, Math.max(15, Number(btn.dataset.splitRatio) || 50));
        if (state.layout === 'grid') {
          state.gridColRatio = pct;
          localStorage.setItem('bp_grid_col_ratio', String(pct));
          if (pct === 50) {
            state.gridRowRatio = 50;
            localStorage.setItem('bp_grid_row_ratio', '50');
          }
        } else {
          state.splitRatio = pct;
          localStorage.setItem('bp_split_ratio', String(pct));
        }
        renderWorkspace();
      });
    });

    $('#btn-grid-row-preset')?.addEventListener('click', () => {
      const r = Math.round(state.gridRowRatio);
      const next = r === 50 ? 70 : r > 50 ? 30 : 50;
      state.gridRowRatio = next;
      localStorage.setItem('bp_grid_row_ratio', String(next));
      renderWorkspace();
    });

    $$('.ctrl-mode-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const mode = btn.dataset.ctrlMode;
        try {
          const res = await api('/api/control-mode', {
            method: 'POST',
            body: JSON.stringify({ mode }),
          });
          state.controlMode = res.mode || mode;
          renderControlMode();
          toast(`Control mode: ${state.controlMode}`);
        } catch (err) {
          toast(err.message, true);
        }
      });
    });

    const toggleSidebar = () => {
      const sb = $('#left-sidebar');
      if (!sb) return;
      const next = !sb.classList.contains('collapsed');
      sb.classList.toggle('collapsed', next);
      $('#resizer-left')?.classList.toggle('hidden', next);
      localStorage.setItem('bp_sidebar_collapsed', next ? '1' : '0');
      setTimeout(fitAllTerminals, 60);
    };

    const toggleInspector = () => {
      const dr = $('#inspector-drawer');
      if (!dr) return;
      const next = !dr.classList.contains('collapsed');
      dr.classList.toggle('collapsed', next);
      $('#resizer-right')?.classList.toggle('hidden', next);
      localStorage.setItem('bp_inspector_collapsed', next ? '1' : '0');
      setTimeout(fitAllTerminals, 60);
    };

    $('#btn-toggle-sidebar')?.addEventListener('click', toggleSidebar);
    $('#btn-toggle-drawer')?.addEventListener('click', toggleInspector);

    const attachVerticalResizer = (handleId, targetId, side, minW, maxW, storageKey, onDblClick) => {
      const handle = $(handleId);
      const target = $(targetId);
      if (!handle || !target) return;
      handle.addEventListener('dblclick', onDblClick);
      handle.addEventListener('mousedown', (e) => {
        e.preventDefault();
        const startX = e.clientX;
        const startW = target.getBoundingClientRect().width;
        handle.classList.add('dragging');
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';

        const onMove = (mv) => {
          const delta = mv.clientX - startX;
          const nextW = Math.min(maxW, Math.max(minW, side === 'left' ? startW + delta : startW - delta));
          target.style.width = `${Math.round(nextW)}px`;
          scheduleFitAllTerminals();
        };

        const onUp = () => {
          handle.classList.remove('dragging');
          document.body.style.cursor = '';
          document.body.style.userSelect = '';
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          localStorage.setItem(storageKey, String(Math.round(target.getBoundingClientRect().width)));
          fitAllTerminals();
        };

        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      });
    };

    attachVerticalResizer('#resizer-left', '#left-sidebar', 'left', 160, 440, 'bp_sidebar_width', toggleSidebar);
    attachVerticalResizer('#resizer-right', '#inspector-drawer', 'right', 260, 560, 'bp_inspector_width_v2', toggleInspector);

    $$('.itab').forEach((tab) => {
      tab.addEventListener('click', () => switchInspectorTab(tab.dataset.tab));
    });

    $('#btn-add-serial').addEventListener('click', openSerialModal);
    $('#btn-add-telnet').addEventListener('click', () => openModal('modal-telnet'));
    $('#btn-clear-conn-history')?.addEventListener('click', () => {
      saveConnHistory([]);
      renderConnHistory();
      toast('Connection history cleared');
    });

    $('#btn-add-virtual-pair').addEventListener('click', async () => {
      try {
        const s = await api('/api/sessions/telnet', {
          method: 'POST',
          body: JSON.stringify({ name: 'Edge Linux Telnet', host: '127.0.0.1', port: 2323, virtual: true }),
        });
        state.activeSessionId = s.id;
        toast('Opened Virtual Edge Linux Telnet');
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-rescan-ports')?.addEventListener('click', scanPorts);
    $('#btn-panel-build')?.addEventListener('click', runBuild);
    $('#btn-panel-flash')?.addEventListener('click', runFlash);
    $('#btn-panel-verify')?.addEventListener('click', runVerify);
    $('#btn-run-diag').addEventListener('click', runDiagnostics);
    $('#btn-diag-ask-ai')?.addEventListener('click', () => {
      const parts = [];
      if (state.lastDiag?.findings?.length) {
        parts.push(
          'Diagnostics:\n' +
            state.lastDiag.findings.map((f) => `- [${f.severity}] ${f.title}: ${f.line}`).join('\n')
        );
      }
      if (state.lastSym?.frames?.length) {
        parts.push(
          'Symbolized Crash Backtrace:\n' +
            state.lastSym.frames.map((f) => `- ${f.address} ${f.symbol} (${f.location || f.raw})`).join('\n')
        );
      }
      if (parts.length === 0) {
        quoteSessionToChat(state.activeSessionId);
      } else {
        addQuoteToChat({ label: 'Diag & Backtrace', content: parts.join('\n\n') });
      }
    });
    $('#btn-symbolize').addEventListener('click', runSymbolize);
    $('#btn-refresh-files').addEventListener('click', loadFiles);

    // Built-in AI Chat bindings
    $('#chat-thread-select')?.addEventListener('change', async (e) => {
      try {
        await api(`/api/chat/threads/${e.target.value}/select`, { method: 'POST' });
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-chat-new')?.addEventListener('click', async () => {
      const t = getActiveChatThread();
      try {
        await api('/api/chat/threads', {
          method: 'POST',
          body: JSON.stringify({
            provider: t?.provider || undefined,
            model: t?.model || '',
          }),
        });
        toast('Started new conversation');
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-chat-del')?.addEventListener('click', async () => {
      const t = getActiveChatThread();
      if (!t) return;
      try {
        await api(`/api/chat/threads/${t.id}`, { method: 'DELETE' });
        toast('Conversation deleted');
      } catch (err) {
        toast(err.message, true);
      }
    });

    const toggleChatEnvDrawer = () => {
      const dr = $('#chat-env-drawer');
      if (!dr) return;
      const nextHidden = !dr.classList.contains('hidden');
      dr.classList.toggle('hidden', nextHidden);
      $('#btn-chat-env-toggle')?.classList.toggle('active', !nextHidden);
    };
    $('#btn-chat-env-toggle')?.addEventListener('click', toggleChatEnvDrawer);
    $('#chat-cli-missing-hint')?.addEventListener('click', () => {
      const dr = $('#chat-env-drawer');
      if (dr?.classList.contains('hidden')) toggleChatEnvDrawer();
      if (getActiveChatThread()?.provider === 'custom') {
        const box = $('#chat-custom-api-box');
        if (box) box.open = true;
        $('#custom-api-url')?.focus();
      }
    });
    $('#chat-cli-missing-hint')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const dr = $('#chat-env-drawer');
        if (dr?.classList.contains('hidden')) toggleChatEnvDrawer();
        if (getActiveChatThread()?.provider === 'custom') {
          const box = $('#chat-custom-api-box');
          if (box) box.open = true;
          $('#custom-api-url')?.focus();
        }
      }
    });

    $('#chat-provider-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      renderChatPickers();
      openChatPickerMenu($('#chat-provider-btn'), $('#chat-provider-menu'));
    });

    $('#chat-model-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      renderChatPickers();
      openChatPickerMenu($('#chat-model-btn'), $('#chat-model-menu'));
    });

    document.addEventListener('mousedown', (e) => {
      const target = e.target;
      if (
        target.closest?.('#chat-provider-menu') ||
        target.closest?.('#chat-model-menu') ||
        target.closest?.('#chat-provider-btn') ||
        target.closest?.('#chat-model-btn')
      ) {
        return;
      }
      closeChatPickers();
    });

    $('#chat-messages')?.addEventListener('click', async (e) => {
      const authBtn = e.target.closest?.('[data-start-agy-auth]');
      if (authBtn) {
        startAgyAuthFlow({
          useWsl: authBtn.dataset.authWsl === '1',
          wslDistro: authBtn.dataset.authDistro || '',
        });
        return;
      }
      const btn = e.target.closest?.('[data-copy-code]');
      if (!btn) return;
      const codeEl = btn.closest('.chat-code-wrap')?.querySelector('pre.chat-code code');
      const code = codeEl?.textContent ?? '';
      const ok = await copyToClipboard(code);
      if (ok) {
        btn.textContent = 'Copied';
        btn.classList.add('copied');
        clearTimeout(btn._copyTimer);
        btn._copyTimer = setTimeout(() => {
          btn.textContent = 'Copy';
          btn.classList.remove('copied');
        }, 1200);
        toast('Copied code');
      } else {
        toast('Copy failed', true);
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeChatPickers();
        $$('.modal:not(.hidden)').forEach((m) => m.classList.add('hidden'));
      }
    });

    $$('.modal').forEach((m) => {
      m.addEventListener('click', (e) => {
        if (e.target === m) m.classList.add('hidden');
      });
    });

    window.addEventListener('resize', closeChatPickers);

    $('#btn-agy-signin')?.addEventListener('click', () => {
      const t = getActiveChatThread();
      startAgyAuthFlow({
        useWsl: Boolean(t?.useWsl),
        wslDistro: t?.wslDistro || '',
      });
    });
    $('#btn-chat-detect')?.addEventListener('click', () => refreshChatProviders({ showToast: true }));

    $('#btn-custom-api-save')?.addEventListener('click', async () => {
      const payload = {
        protocol: $('#custom-api-protocol')?.value === 'anthropic' ? 'anthropic' : 'openai',
        baseUrl: $('#custom-api-url')?.value.trim() || '',
        apiKey: $('#custom-api-key')?.value.trim() || '',
        model: $('#custom-api-model')?.value.trim() || '',
        enableTools: $('#custom-api-tools')?.checked !== false,
      };
      try {
        const res = await api('/api/chat/custom-api', {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        if ($('#custom-api-key')) $('#custom-api-key').value = '';
        if (res.overview) {
          state.chat.providers = res.overview.providers;
          state.chat.threads = res.overview.threads || state.chat.threads;
        }
        renderChatAll();
        toast('Saved Custom API settings');
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-custom-api-models')?.addEventListener('click', async () => {
      const protocol = $('#custom-api-protocol')?.value === 'anthropic' ? 'anthropic' : 'openai';
      const baseUrl = $('#custom-api-url')?.value.trim() || '';
      const apiKey = $('#custom-api-key')?.value.trim() || '';
      const curModel = $('#custom-api-model')?.value.trim() || '';
      const btn = $('#btn-custom-api-models');
      if (btn) btn.disabled = true;
      try {
        const fetched = await api('/api/chat/custom-api/models', {
          method: 'POST',
          body: JSON.stringify({ protocol, baseUrl, apiKey }),
        });
        const models = Array.isArray(fetched.models) ? fetched.models : [];
        if (models.length === 0) {
          toast('Relay returned 0 models', true);
          return;
        }
        const defaultModel = curModel || models[0];
        const saved = await api('/api/chat/custom-api', {
          method: 'PUT',
          body: JSON.stringify({
            protocol,
            baseUrl,
            apiKey,
            model: defaultModel,
            models,
            enableTools: $('#custom-api-tools')?.checked !== false,
          }),
        });
        if ($('#custom-api-key')) $('#custom-api-key').value = '';
        if ($('#custom-api-model')) $('#custom-api-model').value = defaultModel;
        if (saved.overview) {
          state.chat.providers = saved.overview.providers;
          state.chat.threads = saved.overview.threads || state.chat.threads;
        }
        renderChatAll();
        toast(`Fetched ${models.length} models`);
      } catch (err) {
        toast(err.message, true);
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    $('#btn-custom-api-clear-key')?.addEventListener('click', async () => {
      try {
        const res = await api('/api/chat/custom-api', {
          method: 'PUT',
          body: JSON.stringify({ clearApiKey: true }),
        });
        if ($('#custom-api-key')) $('#custom-api-key').value = '';
        if (res.overview) {
          state.chat.providers = res.overview.providers;
          state.chat.threads = res.overview.threads || state.chat.threads;
        }
        renderChatAll();
        toast('Cleared saved API Key');
      } catch (err) {
        toast(err.message, true);
      }
    });

    const saveWslOpts = async () => {
      const t = getActiveChatThread();
      if (!t) return;
      await api(`/api/chat/threads/${t.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          useWsl: $('#chat-use-wsl')?.checked,
          wslDistro: $('#chat-wsl-distro')?.value || '',
          wslPath: $('#chat-wsl-path')?.value.trim() || '',
        }),
      }).catch(() => {});
    };
    $('#chat-use-wsl')?.addEventListener('change', saveWslOpts);
    $('#chat-wsl-distro')?.addEventListener('change', saveWslOpts);
    $('#chat-wsl-path')?.addEventListener('change', saveWslOpts);

    $('#btn-quote-terminal')?.addEventListener('click', () => quoteSessionToChat(state.activeSessionId));

    $('#form-chat')?.addEventListener('submit', (e) => {
      e.preventDefault();
      sendChatMessage({ mode: 'queue' });
    });

    $('#chat-input')?.addEventListener('input', autoResizeChatInput);

    $('#chat-input')?.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey || e.altKey) && e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        sendChatMessage({ mode: 'interrupt' });
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        sendChatMessage({ mode: 'queue' });
      }
    });

    $('#btn-chat-stop')?.addEventListener('click', async () => {
      const t = getActiveChatThread();
      if (!t) return;
      await api(`/api/chat/threads/${t.id}/stop`, { method: 'POST' }).catch(() => {});
      toast('Stopped generation');
    });

    $('#btn-save-file').addEventListener('click', async () => {
      if (!state.selectedFilePath) return;
      try {
        await api('/api/files/write', {
          method: 'POST',
          body: JSON.stringify({
            path: state.selectedFilePath,
            content: $('#file-editor').value,
            source: 'user',
          }),
        });
        toast(`Saved ${state.selectedFilePath}`);
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#dsh-transport-select')?.addEventListener('change', () => {
      renderDshMcpSnippet();
    });

    $('#btn-link-dsh')?.addEventListener('click', async () => {
      try {
        const transport = $('#dsh-transport-select')?.value || 'stdio';
        const res = await api('/api/mcp/link-dsh', {
          method: 'POST',
          body: JSON.stringify({
            transport,
            serverUrl: state.mcpInfo?.serverUrl || undefined,
          }),
        });
        toast(`Linked DeepSeek Harness (${res.transport}) -> ${res.dshHome}`);
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-copy-dsh')?.addEventListener('click', () => {
      copyToClipboard($('#dsh-config-pre').textContent);
      toast('Copied DeepSeek Harness YAML config');
    });

    $('#btn-copy-dsh-prompt')?.addEventListener('click', () => {
      const promptText = state.mcpInfo?.dshSelfInstallPrompt || '';
      if (promptText) {
        copyToClipboard(promptText);
        toast('Copied self-install prompt — paste into DeepSeek Harness chat');
      }
    });

    $('#btn-copy-codex').addEventListener('click', () => {
      copyToClipboard($('#codex-config-pre').textContent);
      toast('Copied Codex MCP config');
    });

    $('#btn-copy-antigravity').addEventListener('click', () => {
      copyToClipboard($('#antigravity-config-pre').textContent);
      toast('Copied Antigravity MCP config');
    });

    $('#btn-test-prompt').addEventListener('click', async () => {
      try {
        await api('/api/prompts', {
          method: 'POST',
          body: JSON.stringify({
            sessionId: state.activeSessionId,
            title: 'Please press RST button on the board',
            instruction: 'Hold BOOT, tap RST briefly to enter download mode, then click Done / Continue Debugging.',
            wait: false,
          }),
        });
      } catch (err) {
        toast(err.message, true);
      }
    });

    $$('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.close));
    });

    $('#form-serial').addEventListener('submit', async (e) => {
      e.preventDefault();
      const port = $('#serial-port-custom').value.trim() || $('#serial-port-select').value;
      const customBaud = Number($('#serial-baud-custom').value);
      const baudRate = customBaud >= 300 ? customBaud : Number($('#serial-baud').value);
      try {
        const s = await api('/api/sessions/serial', {
          method: 'POST',
          body: JSON.stringify({
            name: $('#serial-name').value.trim() || undefined,
            port,
            baudRate,
            dataBits: Number($('#serial-databits').value),
            parity: $('#serial-parity').value,
            stopBits: Number($('#serial-stopbits').value),
          }),
        });
        state.activeSessionId = s.id;
        closeModal('modal-serial');
        toast(`Opened ${s.name} @ ${baudRate}`);
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#form-telnet').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const s = await api('/api/sessions/telnet', {
          method: 'POST',
          body: JSON.stringify({
            name: $('#telnet-name').value.trim() || undefined,
            host: $('#telnet-host').value.trim(),
            port: Number($('#telnet-port').value),
            virtual: $('#telnet-virtual').checked,
          }),
        });
        state.activeSessionId = s.id;
        closeModal('modal-telnet');
        toast(`Opened ${s.name}`);
      } catch (err) {
        toast(err.message, true);
      }
    });

    setupFolderBrowser({
      btnId: '#btn-browse-folder',
      boxId: '#folder-browser',
      homeId: '#fb-home',
      upId: '#fb-up',
      pathId: '#fb-path',
      selectId: '#fb-select',
      listId: '#fb-list',
      inputId: '#proj-root',
      onSelect: (p) => {
        if (!$('#proj-name').value.trim()) {
          const parts = p.split(/[/\\]/).filter(Boolean);
          $('#proj-name').value = parts[parts.length - 1] || '';
        }
      },
    });

    setupFolderBrowser({
      btnId: '#btn-browse-logdir',
      boxId: '#logdir-browser',
      homeId: '#lb-home',
      upId: '#lb-up',
      pathId: '#lb-path',
      selectId: '#lb-select',
      listId: '#lb-list',
      inputId: '#set-logdir',
    });

    $('#form-project').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/projects', {
          method: 'POST',
          body: JSON.stringify({
            name: $('#proj-name').value.trim() || undefined,
            board: $('#proj-board').value.trim(),
            rootPath: $('#proj-root').value.trim(),
            buildCmd: $('#proj-build').value.trim(),
            flashCmd: $('#proj-flash').value.trim(),
            verifyPattern: $('#proj-verify').value.trim(),
          }),
        });
        $('#form-project').reset();
        $('#folder-browser').classList.add('hidden');
        closeModal('modal-project');
        toast('Project added and activated');
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#form-settings').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const customGuardPatterns = $('#set-guard-patterns')
          .value.split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        await api('/api/settings', {
          method: 'PUT',
          body: JSON.stringify({
            logDir: $('#set-logdir').value.trim(),
            maxBufferLines: Number($('#set-maxlines').value),
            autoSaveLogs: $('#set-autosave').checked,
            showTimestamps: $('#set-showts').checked,
            guardEnabled: $('#set-guard').checked,
            customGuardPatterns,
          }),
        });
        closeModal('modal-settings');
        toast('Settings saved');
      } catch (err) {
        toast(err.message, true);
      }
    });

    initV05Events();
  }

  // ===== v0.5.0: Multi-Core Unified Timeline =====
  function getCompiledTimelineFilterRe() {
    const q = (state.timeline.q || '').trim();
    if (q !== compiledTimelineQ) {
      compiledTimelineQ = q;
      if (!q) {
        compiledTimelineRe = null;
      } else {
        try {
          compiledTimelineRe = new RegExp(q, 'i');
        } catch {
          compiledTimelineRe = false;
        }
      }
    }
    return compiledTimelineRe;
  }

  function matchesTimelineFilter(ev) {
    const lvl = state.timeline.level || 'all';
    if (lvl !== 'all') {
      if (lvl === 'error' && ev.level !== 'error' && ev.level !== 'critical') return false;
      if (lvl === 'warn' && ev.level !== 'warn' && ev.level !== 'error' && ev.level !== 'critical') return false;
      if (lvl !== 'error' && lvl !== 'warn' && ev.level !== lvl) return false;
    }
    const re = getCompiledTimelineFilterRe();
    if (re === false) {
      const needle = compiledTimelineQ.toLowerCase();
      if (!String(ev.text || '').toLowerCase().includes(needle)) return false;
    } else if (re) {
      if (!re.test(ev.text || '') && !re.test(ev.coreName || '')) return false;
    }
    return true;
  }

  function buildTimelineRowHtml(ev) {
    const lvlCls = ev.level ? `lvl-${ev.level}` : '';
    const color = ev.color || '#2ea8a0';
    return `<div class="tl-row ${lvlCls}">
      <span class="tl-ts">${escapeHtml(ev.tsStr || formatTimeMs(ev.ts))}</span>
      <span class="tl-core" style="color:${escapeHtml(color)}">${escapeHtml(ev.coreName || ev.sessionId)}</span>
      <span class="tl-text">${escapeHtml(ev.text || '')}</span>
    </div>`;
  }

  function flushTimelineRows() {
    timelineFlushRaf = 0;
    const stream = $('#timeline-stream');
    const batch = pendingTimelineRows;
    pendingTimelineRows = [];
    if (!stream || batch.length === 0) return;
    const atBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 60;
    const tpl = document.createElement('template');
    tpl.innerHTML = batch.map(buildTimelineRowHtml).join('');
    stream.appendChild(tpl.content);
    while (stream.childElementCount > 1500) {
      stream.removeChild(stream.firstElementChild);
    }
    if (atBottom) stream.scrollTop = stream.scrollHeight;
  }

  function appendTimelineEventRow(ev) {
    if (!$('#timeline-stream') || !matchesTimelineFilter(ev)) return;
    pendingTimelineRows.push(ev);
    if (!timelineFlushRaf) {
      timelineFlushRaf = requestAnimationFrame(flushTimelineRows);
    }
  }

  function renderTimelineEvents() {
    if (timelineFlushRaf) {
      cancelAnimationFrame(timelineFlushRaf);
      timelineFlushRaf = 0;
    }
    pendingTimelineRows = [];
    const stream = $('#timeline-stream');
    if (!stream) return;
    const list = state.timeline.events.filter(matchesTimelineFilter).slice(-800);
    if (list.length === 0) {
      stream.innerHTML = '<div class="muted" style="padding:12px;">No merged timeline events match current filter yet.</div>';
      return;
    }
    stream.innerHTML = list.map(buildTimelineRowHtml).join('');
    stream.scrollTop = stream.scrollHeight;
  }

  function renderTimelineCoresBar() {
    const bar = $('#timeline-cores-bar');
    if (!bar) return;
    const cores = state.timeline.cores || [];
    if (cores.length === 0) {
      bar.innerHTML = '<span class="muted">Open 2+ Serial/Telnet sessions to align multi-core logs with millisecond clock offsets.</span>';
      return;
    }
    bar.innerHTML =
      '<span class="muted" style="margin-right:4px;">Clock Offsets (ms):</span>' +
      cores
        .map(
          (c) => `
          <span class="core-offset-chip">
            <span class="core-dot" style="background:${escapeHtml(c.color || '#2ea8a0')}"></span>
            <span>${escapeHtml(c.name)}</span>
            <input type="number" class="core-offset-input" data-core-offset="${escapeHtml(c.sessionId)}" value="${Number(c.offsetMs || 0)}" step="10" title="Clock offset in ms for ${escapeHtml(c.name)}" />
            <span>ms</span>
          </span>`
        )
        .join('');
    bar.querySelectorAll('[data-core-offset]').forEach((inp) => {
      inp.addEventListener('change', async () => {
        try {
          await api('/api/timeline/offset', {
            method: 'POST',
            body: JSON.stringify({ sessionId: inp.dataset.coreOffset, offsetMs: Number(inp.value || 0) }),
          });
          await hydrateTimeline();
          toast('Timeline clock offset updated');
        } catch (err) {
          toast(err.message, true);
        }
      });
    });
  }

  function renderTimelineCorrelation() {
    const box = $('#timeline-correlate-box');
    if (!box) return;
    const corr = state.timeline.correlation;
    if (!corr) {
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    if (!corr.clusters || corr.clusters.length === 0) {
      box.innerHTML = `<div class="block-head"><strong>Cross-Core Correlation (±${corr.windowMs}ms)</strong><button id="btn-tl-close-corr" class="btn btn-xs btn-ghost">×</button></div><div class="muted">Zero error/critical clusters found on the timeline.</div>`;
    } else {
      box.innerHTML =
        `<div class="block-head" style="margin-bottom:4px;"><strong>Cross-Core Error Correlation (${corr.clusters.length} cluster(s), ±${corr.windowMs}ms)</strong><button id="btn-tl-close-corr" class="btn btn-xs btn-ghost">×</button></div>` +
        corr.clusters
          .map(
            (cl, idx) => `
            <div style="margin-bottom:6px;padding:4px 6px;background:rgba(0,0,0,0.25);border-radius:4px;">
              <div><strong>#${idx + 1} [${escapeHtml(cl.anchor.coreName)}] ${escapeHtml(cl.anchor.tsStr)}</strong> — ${escapeHtml(cl.anchor.text)}</div>
              <div class="muted" style="font-size:10px;">Involved cores: ${escapeHtml((cl.involvedCores || []).join(', '))}</div>
              ${(cl.events || [])
                .slice(0, 8)
                .map(
                  (e) =>
                    `<div class="mono" style="font-size:10.5px;">${e.deltaMs >= 0 ? '+' : ''}${e.deltaMs}ms [${escapeHtml(e.coreName)}] ${escapeHtml(e.text)}</div>`
                )
                .join('')}
            </div>`
          )
          .join('');
    }
    $('#btn-tl-close-corr')?.addEventListener('click', () => {
      state.timeline.correlation = null;
      renderTimelineCorrelation();
    });
  }

  async function hydrateTimeline() {
    try {
      const res = await api('/api/timeline?limit=600');
      state.timeline.events = res.events || [];
      state.timeline.cores = res.cores || [];
      state.timeline.offsets = res.offsets || {};
      renderTimelineCoresBar();
      renderTimelineEvents();
    } catch (err) {
      toast(err.message, true);
    }
  }

  function renderTimelineView() {
    const ws = $('#terminal-workspace');
    ws.innerHTML = `
      <div class="timeline-shell">
        <div class="timeline-toolbar">
          <strong style="font-size:12px;">Unified Multi-Core Timeline</strong>
          <select id="tl-level-select" class="term-select-sm">
            <option value="all" ${state.timeline.level === 'all' ? 'selected' : ''}>All Levels</option>
            <option value="error" ${state.timeline.level === 'error' ? 'selected' : ''}>Errors / Critical</option>
            <option value="warn" ${state.timeline.level === 'warn' ? 'selected' : ''}>Warn+</option>
            <option value="ai" ${state.timeline.level === 'ai' ? 'selected' : ''}>AI Commands</option>
            <option value="user" ${state.timeline.level === 'user' ? 'selected' : ''}>User Input</option>
          </select>
          <input id="tl-search-input" type="text" class="term-input" style="max-width:260px;" placeholder="Filter across all cores (regex)…" value="${escapeHtml(state.timeline.q || '')}" />
          <button id="btn-tl-correlate" class="btn btn-xs btn-primary">Correlate Errors</button>
          <button id="btn-tl-quote" class="btn btn-xs btn-secondary">Quote to AI</button>
          <button id="btn-tl-refresh" class="btn btn-xs btn-ghost">↻ Refresh</button>
          <button id="btn-tl-clear" class="btn btn-xs btn-ghost">Clear</button>
        </div>
        <div id="timeline-cores-bar" class="timeline-cores-bar"></div>
        <div id="timeline-correlate-box" class="timeline-correlate-box hidden"></div>
        <div id="timeline-stream" class="timeline-stream"></div>
      </div>
    `;

    $('#tl-level-select')?.addEventListener('change', (e) => {
      state.timeline.level = e.target.value;
      renderTimelineEvents();
    });
    let tlSearchTimer = null;
    $('#tl-search-input')?.addEventListener('input', (e) => {
      state.timeline.q = e.target.value;
      clearTimeout(tlSearchTimer);
      tlSearchTimer = setTimeout(renderTimelineEvents, 150);
    });
    $('#btn-tl-refresh')?.addEventListener('click', hydrateTimeline);
    $('#btn-tl-clear')?.addEventListener('click', async () => {
      await api('/api/timeline/clear', { method: 'POST' }).catch(() => {});
      state.timeline.events = [];
      state.timeline.correlation = null;
      renderTimelineCorrelation();
      renderTimelineEvents();
    });
    $('#btn-tl-correlate')?.addEventListener('click', async () => {
      try {
        state.timeline.correlation = await api('/api/timeline/correlate?windowMs=800');
        renderTimelineCorrelation();
      } catch (err) {
        toast(err.message, true);
      }
    });
    $('#btn-tl-quote')?.addEventListener('click', () => {
      const lines = state.timeline.events
        .filter(matchesTimelineFilter)
        .slice(-50)
        .map((e) => `[${e.tsStr}] [${e.coreName}] ${e.text}`)
        .join('\n');
      if (!lines) return toast('No timeline events to quote', true);
      addQuoteToChat({ label: 'Multi-Core Timeline', content: lines });
    });

    const shell = ws.querySelector('.timeline-shell');
    const stream = $('#timeline-stream');
    if (shell && stream) {
      const tlFloat = document.createElement('div');
      tlFloat.className = 'xterm-quote-float hidden';
      tlFloat.innerHTML = `
        <button type="button" class="xq-btn xq-btn-primary" data-tl-xq-quote>Quote to AI</button>
        <span class="xq-sep" aria-hidden="true"></span>
        <button type="button" class="xq-btn" data-tl-xq-copy>Copy</button>
      `;
      const tlQuoteBtn = tlFloat.querySelector('[data-tl-xq-quote]');
      const tlCopyBtn = tlFloat.querySelector('[data-tl-xq-copy]');

      const getTlSelection = () => {
        const selObj = window.getSelection();
        if (!selObj || selObj.isCollapsed) return '';
        const anchor = selObj.anchorNode;
        const focus = selObj.focusNode;
        if (!anchor || (!stream.contains(anchor) && !(focus && stream.contains(focus)))) return '';
        return selObj.toString().trim();
      };

      const positionTlFloat = (clientX, clientY) => {
        const sel = getTlSelection();
        if (!sel) {
          tlFloat.classList.add('hidden');
          return;
        }
        const lineCount = sel.split(/\r?\n/).length;
        tlQuoteBtn.textContent = lineCount > 1 ? `Quote · ${lineCount}L` : 'Quote to AI';
        tlFloat.classList.remove('hidden');
        const sRect = shell.getBoundingClientRect();
        const w = tlFloat.offsetWidth || 152;
        const h = tlFloat.offsetHeight || 28;
        let left = clientX - sRect.left - w / 2;
        let top = clientY - sRect.top - h - 10;
        if (top < 6) top = clientY - sRect.top + 14;
        left = Math.max(8, Math.min(sRect.width - w - 8, left));
        top = Math.max(6, Math.min(sRect.height - h - 6, top));
        tlFloat.style.left = `${Math.round(left)}px`;
        tlFloat.style.top = `${Math.round(top)}px`;
      };

      tlQuoteBtn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const sel = getTlSelection();
        if (sel) {
          const lineCount = sel.split(/\r?\n/).length;
          addQuoteToChat({ label: `Timeline · ${lineCount}L`, content: sel });
          window.getSelection()?.removeAllRanges();
          tlFloat.classList.add('hidden');
        }
      });

      tlCopyBtn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const sel = getTlSelection();
        if (sel) {
          copyToClipboard(sel);
          toast('Copied selection');
          window.getSelection()?.removeAllRanges();
          tlFloat.classList.add('hidden');
        }
      });

      stream.addEventListener('mouseup', (e) => {
        requestAnimationFrame(() => positionTlFloat(e.clientX, e.clientY));
      });
      stream.addEventListener('mousedown', (e) => {
        if (!tlFloat.contains(e.target)) tlFloat.classList.add('hidden');
      });
      shell.appendChild(tlFloat);
    }

    hydrateTimeline();
    renderTimelineCorrelation();
  }

  // ===== v0.5.0: AI Closed-Loop Debugging State Machine =====
  const LOOP_PHASES = ['OBSERVE', 'DIAGNOSE', 'PATCH', 'BUILD', 'FLASH', 'VERIFY'];

  function renderWorkflow() {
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
  function renderProfiles() {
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

  function renderTestRuns() {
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
  function renderSecurityRegions() {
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

  function renderSecurity() {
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

  function renderAuditLog() {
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

  function initV05Events() {
    $('#btn-add-macro')?.addEventListener('click', () => openMacroModal(-1));

    $('#form-macro')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const cmd = $('#macro-cmd').value.trim();
      if (!cmd) return toast('Command cannot be empty', true);
      const firstLine = cmd.split(/\r?\n/).find((l) => l.trim()) || cmd;
      const label = $('#macro-label').value.trim() || firstLine.slice(0, 28);
      const eol = decodeMacroEol($('#macro-eol').value);
      const delayMs = Math.max(0, Math.min(Number($('#macro-delay').value || 150), 10000));
      const hex = Boolean($('#macro-hex').checked);
      const editIdx = Number($('#macro-edit-idx').value);

      const entry = { label, cmd, lineEnding: eol, hex, delayMs };
      const macros = [...(getActiveProject()?.macros || [])];
      if (editIdx >= 0 && editIdx < macros.length) {
        macros[editIdx] = entry;
      } else {
        macros.push(entry);
      }
      try {
        await saveProjectMacros(macros);
        closeModal('modal-macro');
        toast(editIdx >= 0 ? `Updated macro "${label}"` : `Added macro "${label}"`);
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-macro-delete')?.addEventListener('click', async () => {
      const editIdx = Number($('#macro-edit-idx').value);
      const macros = [...(getActiveProject()?.macros || [])];
      if (editIdx < 0 || editIdx >= macros.length) return;
      const removed = macros.splice(editIdx, 1)[0];
      try {
        await saveProjectMacros(macros);
        closeModal('modal-macro');
        toast(`Deleted macro "${removed?.label || ''}"`);
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-sec-mode-pill')?.addEventListener('click', () => {
      switchInspectorTab('security');
    });

    // Workflow controls
    $('#btn-wf-start')?.addEventListener('click', async () => {
      try {
        const res = await api('/api/workflow/start', {
          method: 'POST',
          body: JSON.stringify({
            goal: $('#wf-goal-input').value.trim() || 'Debug active target and verify boot',
            verifyPattern: $('#wf-verify-input').value.trim(),
            maxIterations: Number($('#wf-max-iter').value || 3),
            sessionId: state.activeSessionId,
          }),
        });
        state.workflow.current = res;
        renderWorkflow();
        toast('Closed-loop workflow started');
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-wf-auto')?.addEventListener('click', async () => {
      try {
        toast('Running automated Observe→Build→Flash→Verify cycle…');
        const res = await api('/api/workflow/auto', {
          method: 'POST',
          body: JSON.stringify({
            verifyPattern: $('#wf-verify-input').value.trim(),
            maxIterations: Number($('#wf-max-iter').value || 3),
            sessionId: state.activeSessionId,
          }),
        });
        state.workflow.current = res;
        renderWorkflow();
        toast(`Auto cycle finished: ${res.state}`, res.state !== 'PASSED');
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-wf-stop')?.addEventListener('click', async () => {
      try {
        const res = await api('/api/workflow/stop', { method: 'POST', body: JSON.stringify({ reason: 'Aborted from UI' }) });
        state.workflow.current = res;
        renderWorkflow();
        toast('Workflow aborted');
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-wf-quote')?.addEventListener('click', () => {
      const wf = state.workflow?.current;
      if (!wf) return toast('No workflow to quote', true);
      const text =
        `Workflow Goal: ${wf.goal}\nState: ${wf.state} (iter ${wf.iteration}/${wf.maxIterations})\n` +
        (wf.transitions || []).map((t) => `[${formatTimeMs(t.ts)}] ${t.from} -> ${t.to}: ${t.note}`).join('\n');
      addQuoteToChat({ label: `Loop (${wf.state})`, content: text });
    });

    // Board Profiles & Automated HIL Tests
    $('#profile-select')?.addEventListener('change', (e) => {
      state.selectedProfileId = e.target.value;
      renderProfiles();
    });

    $('#test-suite-select')?.addEventListener('change', (e) => {
      const prof = (state.profiles || []).find((p) => p.id === state.selectedProfileId);
      const su = (prof?.testSuites || []).find((s) => s.id === e.target.value);
      const sDesc = $('#test-suite-desc');
      if (sDesc) sDesc.textContent = su ? su.description || '' : '';
    });

    $('#btn-apply-profile')?.addEventListener('click', async () => {
      try {
        const res = await api('/api/profiles/apply', {
          method: 'POST',
          body: JSON.stringify({ profileId: state.selectedProfileId }),
        });
        toast(`Applied profile: ${res.profile.name}`);
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-run-test-suite')?.addEventListener('click', async () => {
      try {
        const suiteId = $('#test-suite-select')?.value;
        const sessionId = $('#test-session-select')?.value || state.activeSessionId;
        toast('Running automated HIL test suite…');
        await api('/api/tests/run', {
          method: 'POST',
          body: JSON.stringify({
            profileId: state.selectedProfileId,
            suiteId: suiteId || undefined,
            sessionId: sessionId || undefined,
          }),
        });
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-test-quote-ai')?.addEventListener('click', () => {
      const latest = (state.testRuns || [])[0];
      if (!latest) return toast('Run a test suite first', true);
      const lines = [
        `HIL Test Suite: ${latest.suiteName} (${latest.status.toUpperCase()} ${latest.passed}/${latest.total})`,
        ...(latest.steps || []).map(
          (st) => `${st.passed ? 'PASS' : 'FAIL'} #${st.index} ${st.name}: ${st.detail}${st.outputSnippet ? `\n  Output: ${st.outputSnippet}` : ''}`
        ),
      ].join('\n');
      addQuoteToChat({ label: `HIL Test (${latest.status})`, content: lines });
    });

    // Security controls
    $$('.sec-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.securityDraftMode = btn.dataset.secMode;
        $$('.sec-mode-btn').forEach((b) => b.classList.toggle('active', b === btn));
      });
    });

    $('#btn-add-region')?.addEventListener('click', () => {
      state.securityDraftRegions.push({ name: 'Partition', start: '0x00000000', end: '0x00040000' });
      renderSecurityRegions();
    });

    $('#btn-save-security')?.addEventListener('click', async () => {
      try {
        const permissions = {
          serialWrite: $('#perm-serialWrite').value,
          fileWrite: $('#perm-fileWrite').value,
          shellExec: $('#perm-shellExec').value,
          flashFirmware: $('#perm-flashFirmware').value,
          destructiveCmd: $('#perm-destructiveCmd').value,
        };
        const protectedRegions = state.securityDraftRegions.filter((r) => r.start && r.end);
        const newToken = $('#sec-api-token').value.trim();

        await api('/api/settings', {
          method: 'PUT',
          body: JSON.stringify({
            security: {
              mode: state.securityDraftMode,
              permissions,
              protectedRegions,
              apiToken: newToken,
            },
          }),
        });

        if (newToken !== state.apiToken) {
          state.apiToken = newToken;
          if (newToken) localStorage.setItem('boardpilot_api_token', newToken);
          else localStorage.removeItem('boardpilot_api_token');
        }
        toast(`Security policy saved (${state.securityDraftMode.toUpperCase()})`);
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-refresh-audit')?.addEventListener('click', async () => {
      try {
        const res = await api('/api/security/audit?limit=60');
        state.audit = res.audit || [];
        renderAuditLog();
        toast('Audit log refreshed');
      } catch (err) {
        toast(err.message, true);
      }
    });

    // ===== Keyword Regex Highlighting Modal =====
    $('#btn-hl-add')?.addEventListener('click', () => {
      state.highlightDraft.push({
        id: `hl-${Date.now()}`,
        pattern: '',
        color: 'cyan',
        bold: true,
        enabled: true,
      });
      renderHighlightRules();
    });

    $('#btn-hl-reset')?.addEventListener('click', () => {
      state.highlightDraft = [
        { id: 'hl-err', pattern: '\\b(ERROR|ERR|FATAL|PANIC|HardFault|Guru Meditation|NACK|TIMEOUT|FAIL(?:ED)?)\\b', color: 'red', bold: true, enabled: true },
        { id: 'hl-warn', pattern: '\\b(WARN(?:ING)?|RETRY|DEPRECATED)\\b', color: 'yellow', bold: false, enabled: true },
        { id: 'hl-ok', pattern: '\\b(SYSTEM_READY|INIT_OK|PASS(?:ED)?|SUCCESS|READY)\\b', color: 'green', bold: true, enabled: true },
      ];
      renderHighlightRules();
    });

    $('#btn-hl-save')?.addEventListener('click', async () => {
      const cleaned = state.highlightDraft
        .filter((r) => r && String(r.pattern || '').trim())
        .map((r) => ({ ...r, pattern: String(r.pattern).trim() }));
      try {
        await api('/api/settings', {
          method: 'PUT',
          body: JSON.stringify({ highlights: cleaned }),
        });
        closeModal('modal-highlights');
        toast(`Saved ${cleaned.length} highlight rule(s)`);
      } catch (err) {
        toast(err.message, true);
      }
    });

    // ===== Serial File Transfer Modal (XMODEM / YMODEM / ZMODEM) =====
    $('#xfer-direction')?.addEventListener('change', (e) => {
      const isRecv = e.target.value === 'receive';
      $('#xfer-send-fields')?.classList.toggle('hidden', isRecv);
      $('#xfer-recv-fields')?.classList.toggle('hidden', !isRecv);
      const protoSel = $('#xfer-protocol');
      if (isRecv && protoSel?.value === 'zmodem') protoSel.value = 'ymodem';
    });

    $$('[data-xfer-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pre = btn.dataset.xferPreset;
        $('#xfer-pre-cmd').value = pre;
        if (pre === 'loady') $('#xfer-protocol').value = 'ymodem';
        else if (pre === 'loadx') $('#xfer-protocol').value = 'xmodem-1k';
        else if (pre === 'rz') $('#xfer-protocol').value = 'zmodem';
      });
    });

    $('#btn-xfer-refresh')?.addEventListener('click', refreshTransferDownloads);

    $('#btn-xfer-cancel')?.addEventListener('click', async () => {
      const sid = $('#xfer-session-id').value || state.activeSessionId;
      if (!sid) return;
      try {
        await api(`/api/sessions/${sid}/transfer/cancel`, { method: 'POST' });
        toast('Sent CAN cancel sequence');
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#form-transfer')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const sid = $('#xfer-session-id').value || state.activeSessionId;
      if (!sid) return toast('No active session selected', true);
      const direction = $('#xfer-direction').value;
      const protocol = $('#xfer-protocol').value;
      const preCmd = $('#xfer-pre-cmd').value.trim();

      const startBtn = $('#btn-xfer-start');
      const cancelBtn = $('#btn-xfer-cancel');
      startBtn.disabled = true;
      cancelBtn.classList.remove('hidden');
      $('#xfer-progress-wrap')?.classList.remove('hidden');
      $('#xfer-progress-label').textContent = `Starting ${protocol.toUpperCase()} ${direction}…`;
      $('#xfer-progress-stats').textContent = '0%';
      $('#xfer-bar-fill').style.width = '0%';

      try {
        if (direction === 'receive') {
          const filename = $('#xfer-recv-name').value.trim() || 'received.bin';
          const res = await api(`/api/sessions/${sid}/transfer/receive`, {
            method: 'POST',
            body: JSON.stringify({ protocol, filename, preCmd }),
          });
          toast(`Received "${res.filename}" (${formatBytes(res.totalBytes)})`);
          refreshTransferDownloads();
        } else {
          const fileInput = $('#xfer-file-input');
          const filePath = $('#xfer-file-path').value.trim();
          const file = fileInput?.files?.[0] || null;
          if (!file && !filePath) {
            throw new Error('Choose a local file or enter a server/project file path');
          }
          const payload = { protocol, preCmd };
          if (file) {
            payload.filename = file.name;
            payload.contentBase64 = await fileToBase64(file);
          } else {
            payload.filePath = filePath;
          }
          const res = await api(`/api/sessions/${sid}/transfer/send`, {
            method: 'POST',
            body: JSON.stringify(payload),
          });
          toast(`Sent "${res.filename}" (${formatBytes(res.totalBytes)}) via ${protocol.toUpperCase()}`);
        }
      } catch (err) {
        toast(err.message, true);
      } finally {
        startBtn.disabled = false;
        cancelBtn.classList.add('hidden');
      }
    });
  }

  function renderHighlightRules() {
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

  function openHighlightsModal() {
    state.highlightDraft = (state.settings.highlights || []).map((r) => ({ ...r }));
    renderHighlightRules();
    openModal('modal-highlights');
  }

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result || '');
        const idx = res.indexOf(',');
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      reader.onerror = () => reject(new Error('Failed to read selected file'));
      reader.readAsDataURL(file);
    });
  }

  function updateTransferProgress(p) {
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

  async function refreshTransferDownloads() {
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

  function openTransferModal(sessionId) {
    const sid = sessionId || state.activeSessionId;
    if (!sid) return toast('Open a serial or Telnet session first', true);
    const s = state.sessions.get(sid);
    $('#xfer-session-id').value = sid;
    $('#modal-xfer-title').textContent = `Serial File Transfer — ${s?.name || sid}`;
    refreshTransferDownloads();
    openModal('modal-transfer');
  }

  initEvents();
  connectWs();
})();
