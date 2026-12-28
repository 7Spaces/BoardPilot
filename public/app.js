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
    activeTransfer: null,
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
    },
    lastDiag: null,
    lastSym: null,
    apiToken: localStorage.getItem('boardpilot_api_token') || '',
    timeline: {
      events: [],
      cores: [],
      offsets: {},
      level: 'all',
      q: '',
      correlation: null,
    },
    workflow: {
      current: null,
      history: [],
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

  function playAlertTone(urgent = false) {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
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

  const STATUS_ZH = {
    IDLE: '空闲',
    OBSERVE: '观察',
    DIAGNOSE: '诊断',
    PATCH: '修改',
    BUILD: '构建',
    FLASH: '烧录',
    VERIFY: '验证',
    PASSED: '通过',
    FAILED: '失败',
    ABORTED: '已中止',
    NEED_HUMAN: '需人工',
    pending: '待确认',
    approved: '已允许',
    rejected: '已拒绝',
    denied: '已拒绝',
    timeout: '已超时',
    completed: '已完成',
    cancelled: '已取消',
    running: '运行中',
    passed: '通过',
    failed: '失败',
    allowed: '已允许',
    blocked: '已拦截',
    healthy: '正常',
    warning: '警告',
    error: '错误',
    critical: '严重',
    manual: '手动',
    collaborative: '协作',
    autopilot: '自动',
    read_only: '只读',
    supervised: '受控',
    autonomous: '自主',
    send: '发送',
    receive: '接收',
    build: '构建',
    flash: '烧录',
    verify: '验证',
    exec: '执行',
    test: '测试',
  };

  function zhStatus(value, fallback = '') {
    const key = String(value ?? '');
    return STATUS_ZH[key] || fallback || key;
  }

  function zhChatLabel(label) {
    return String(label ?? '').replace(/^Auto \((.+?) default\)$/, '自动（$1 默认）');
  }

  function zhThreadTitle(title) {
    return String(title ?? '')
      .replace(/^Debug Session #(\d+)$/, '调试会话 #$1')
      .replace(/^Debug Chat #(\d+)$/, '调试对话 #$1');
  }

  function zhDiagSummary(summary) {
    const text = String(summary || '');
    if (text === 'No errors or anomalies detected in recent logs.') return '最近日志中未发现错误或异常。';
    const m = /^Found (\d+) critical, (\d+) error, and (\d+) warning item\(s\)\.$/.exec(text);
    if (m) return `发现 ${m[1]} 个严重、${m[2]} 个错误和 ${m[3]} 个警告。`;
    return text;
  }

  function getActiveProject() {
    return state.projects.find((p) => p.id === state.activeProjectId) || state.projects[0] || null;
  }

  function isShowTs(sessionId) {
    if (state.paneTimestamps.has(sessionId)) return Boolean(state.paneTimestamps.get(sessionId));
    return Boolean(state.settings.showTimestamps);
  }

  // ===== WebSocket =====
  function connectWs() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const tokenQuery = state.apiToken ? `?token=${encodeURIComponent(state.apiToken)}` : '';
    const ws = new WebSocket(`${proto}//${location.host}/ws${tokenQuery}`);
    state.ws = ws;

    ws.onopen = () => {
      $('#ws-indicator').classList.add('connected');
      $('#ws-label').textContent = '在线';
    };

    ws.onclose = () => {
      $('#ws-indicator').classList.remove('connected');
      $('#ws-label').textContent = '重连中';
      setTimeout(connectWs, 1800);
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
      if (payload.settings) state.settings = { ...state.settings, ...payload.settings };
      state.prompts = payload.prompts || [];
      state.guardApprovals = payload.guardApprovals || [];
      state.jobs = payload.jobs || [];
      state.mcpActivity = payload.mcpActivity || [];
      if (payload.chat) {
        state.chat.providers = payload.chat.providers;
        state.chat.activeThreadId = payload.chat.activeThreadId;
        state.chat.threads = payload.chat.threads || [];
      }
      if (payload.workflow) state.workflow = payload.workflow;
      if (payload.profiles) state.profiles = payload.profiles;
      if (payload.testRuns) state.testRuns = payload.testRuns;
      if (payload.audit) state.audit = payload.audit;
      if (payload.controlMode) state.controlMode = payload.controlMode;
      const urlMode = new URLSearchParams(window.location.search).get('mode');
      const isPluginMode = (urlMode || payload.mode || 'standalone') === 'plugin';
      state.uiMode = isPluginMode ? 'plugin' : 'standalone';
      document.body.classList.toggle('mode-plugin', isPluginMode);
      if (isPluginMode && $('.itab.active')?.dataset?.tab === 'chat') {
        switchInspectorTab('diag');
      }
      const savedLeftW = localStorage.getItem('bp_sidebar_width');
      if (savedLeftW && $('#left-sidebar')) $('#left-sidebar').style.width = `${savedLeftW}px`;
      const savedRightW = localStorage.getItem('bp_inspector_width');
      if (savedRightW && $('#inspector-drawer')) $('#inspector-drawer').style.width = `${savedRightW}px`;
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
      state.settings = { ...state.settings, ...payload };
      renderSettingsMeta();
      renderSecurity();
      for (const id of state.xtermMap.keys()) {
        renderPaneLog(id);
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
      disposeXterm(payload.sessionId);
      state.sessions.delete(payload.sessionId);
      state.buffers.delete(payload.sessionId);
      if (state.activeSessionId === payload.sessionId) {
        state.activeSessionId = state.sessions.size > 0 ? Array.from(state.sessions.keys())[0] : null;
      }
      renderSessions();
      renderWorkspace();
      return;
    }

    if (type === 'session_cleared') {
      state.buffers.set(payload.sessionId, []);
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
        renderSessions();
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
        toast(`AI 已修改 ${payload.path}`);
      }
      return;
    }

    if (type === 'job_started') {
      const kindLabel = zhStatus(payload.kind, String(payload.kind || '').toUpperCase());
      $('#job-status-badge').textContent = `${kindLabel} 运行中…`;
      $('#job-status-badge').className = 'badge warn';
      $('#job-output').textContent = `$ ${payload.cmd}\n`;
      return;
    }

    if (type === 'job_output') {
      const box = $('#job-output');
      box.textContent += payload.text;
      box.scrollTop = box.scrollHeight;
      return;
    }

    if (type === 'job_finished') {
      const ok = payload.status === 'success';
      const kindLabel = zhStatus(payload.kind, String(payload.kind || '').toUpperCase());
      $('#job-status-badge').textContent = ok ? `${kindLabel} 成功` : `${kindLabel} 失败 (${payload.exitCode})`;
      $('#job-status-badge').className = `badge ${ok ? 'ok' : 'err'}`;
      state.jobs.unshift(payload);
      toast(ok ? `${zhStatus(payload.kind, payload.kind)} 完成` : `${zhStatus(payload.kind, payload.kind)} 失败（退出码 ${payload.exitCode})`, !ok);
      return;
    }

    if (type === 'guard_approval') {
      state.guardApprovals.unshift(payload);
      renderGuardApprovals();
      playAlertTone(true);
      toast(`安全防护已拦截：${payload.command}`, true);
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
      renderPrompts();
      playAlertTone(false);
      toast(`AI 需要你执行操作：${payload.title}`);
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
      state.activeTransfer = payload;
      updateTransferProgress(payload);
      return;
    }

    if (type === 'test_run_started') {
      state.testRuns.unshift(payload);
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
          ? `HIL 测试通过 (${payload.passed}/${payload.total})`
          : `HIL 测试失败 (${payload.failed}/${payload.total} 失败)`,
        !payload.ok
      );
      return;
    }

    if (type === 'chat_threads_updated') {
      state.chat.providers = payload.providers || state.chat.providers;
      state.chat.activeThreadId = payload.activeThreadId;
      state.chat.threads = payload.threads || [];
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
          const bodyEl = document.querySelector(`[data-chat-body="${msg.id}"]`);
          if (bodyEl) {
            bodyEl.textContent = msg.text;
            const box = $('#chat-messages');
            if (box) box.scrollTop = box.scrollHeight;
          } else {
            renderChatMessages();
          }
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
        if (t.id === state.chat.activeThreadId) renderChatMessages();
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
          renderChatMessages();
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
    }
  }

  function renderSettingsMeta() {
    const el = $('#meta-logdir');
    if (el) {
      el.textContent = state.settings.autoSaveLogs
        ? `${state.settings.logDir} (${state.settings.maxBufferLines} 行)`
        : '磁盘自动保存：关闭';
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
    $('#meta-board').textContent = proj.board || '自动（由 AI 从代码库识别）';
    $('#meta-path').textContent = proj.rootPath || '—';
    $('#build-cmd-hint').textContent =
      proj.buildCmd || proj.flashCmd
        ? `构建：${proj.buildCmd || '（AI 自动）'}\n烧录：${proj.flashCmd || '（AI 自动）'}`
        : 'AI 自动发现模式：AI 会检查项目文件，并通过 boardpilot_run_command 执行对应开发板的构建/烧录命令。';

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
    if (!proj) throw new Error('没有活动项目');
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
    if (!state.activeSessionId) return toast('请先打开一个会话', true);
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

    toast(`正在运行宏 "${m.label}" (${lines.length} 行)…`);
    for (let i = 0; i < lines.length; i++) {
      sendToSession(sid, lines[i], { lineEnding: eol, hex });
      if (i < lines.length - 1 && delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }

  function openMacroModal(editIdx = -1, prefill = null) {
    const proj = getActiveProject();
    if (!proj) return toast('没有活动项目', true);
    const macros = proj.macros || [];
    const existing = editIdx >= 0 ? macros[editIdx] : null;
    const src = existing || prefill || {};

    $('#macro-edit-idx').value = String(existing ? editIdx : -1);
    $('#modal-macro-title').textContent = existing ? '编辑快捷宏' : '添加快捷宏';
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
      macroList.innerHTML = '<div class="muted" style="font-size:11px;">还没有快捷宏。点击 <strong>+ 宏</strong> 或终端中的 ★ 添加。</div>';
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
        const eolLabel = m.lineEnding !== undefined ? encodeMacroEol(m.lineEnding) : '自动';
        const tip = `${m.cmd}\n[${m.hex ? 'HEX' : eolLabel}${lineCount > 1 ? ` · ${m.delayMs ?? 150}毫秒/行` : ''}] （右键编辑）`;
        return `
          <div class="macro-chip">
            <button class="macro-btn" data-macro-idx="${i}" title="${escapeHtml(tip)}">
              <span>${escapeHtml(m.label || m.cmd)}</span>${tagHtml}
            </button>
            <span class="macro-chip-actions">
              <button class="macro-icon-btn" data-macro-edit="${i}" title="编辑宏">✎</button>
              <button class="macro-icon-btn del" data-macro-del="${i}" title="删除宏">&times;</button>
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
          toast(`已删除宏 "${removed?.label || ''}"`);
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
        toast(`已连接 ${s.name} @ ${item.baudRate}`);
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
        toast(`已连接 ${s.name}`);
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
          <div class="conn-history-item" data-hist-key="${escapeHtml(item.key)}">
            <div class="conn-hist-meta" data-hist-connect="${escapeHtml(item.key)}" title="点击连接 ${escapeHtml(sub)}">
              <div class="conn-hist-name">${escapeHtml(item.name)}</div>
              <div class="conn-hist-sub">${escapeHtml(sub)}</div>
            </div>
            <button class="btn btn-xs ${isOpen ? 'btn-ghost' : 'btn-secondary'}" data-hist-connect="${escapeHtml(item.key)}">${isOpen ? '打开' : '连接'}</button>
            <button class="s-close" data-hist-del="${escapeHtml(item.key)}" title="从历史记录移除">&times;</button>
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
      list.innerHTML = '<div class="muted" style="padding:6px 2px;">暂无活动会话。</div>';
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
              ? ' · 已断开'
              : s.status === 'paused'
                ? ' · 已暂停'
                : s.status === 'error'
                  ? ' · 错误'
                  : ` · RX ${formatBytes(s.rxBytes)}`;
          return `
            <div class="session-item ${isActive ? 'active' : ''} ${isDown ? 'is-down' : ''}" data-sid="${escapeHtml(s.id)}">
              <span class="s-dot ${escapeHtml(s.status)}"></span>
              <div class="s-meta">
                <div class="s-name">${escapeHtml(s.name)}</div>
                <div class="s-sub">${escapeHtml(endpoint)}${escapeHtml(statusSuffix)}</div>
              </div>
              <button class="s-action ${isDown ? 'is-connect' : ''}" data-toggle-sid="${escapeHtml(s.id)}" title="${isDown ? '重连端口' : '断开（释放端口并保留标签页）'}">${isDown ? '▶' : '⏸'}</button>
              <button class="s-close" data-close-sid="${escapeHtml(s.id)}" title="关闭会话标签页">&times;</button>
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
          <span class="term-tab-close" data-tab-close="${escapeHtml(s.id)}" title="关闭会话标签页">&times;</span>
        </button>
      `
        )
        .join('') +
      `<button id="tabbar-add-serial" class="term-tab-add" title="再开一个串口">+</button>` +
      `<button id="tabbar-add-telnet" class="term-tab-add term-tab-add-sub" title="打开 Telnet">+ Telnet</button>`;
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
          : '<option value="">未打开会话</option>';
    }
  }

  // ===== xterm.js Lifecycle =====
  function disposeXterm(sessionId) {
    const inst = state.xtermMap.get(sessionId);
    if (!inst) return;
    try {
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
    return new TextEncoder().encode(String(entry.text || ''));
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
      container.innerHTML = '<div class="muted" style="padding:12px;">xterm.js 加载失败。</div>';
      return null;
    }

    const term = new TerminalCtor({
      cursorBlink: true,
      cursorStyle: 'block',
      fontFamily: "'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, 'PingFang SC', 'Microsoft YaHei', monospace",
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

    // Floating "Quote to AI" button when user selects text in terminal
    const floatBtn = document.createElement('button');
    floatBtn.type = 'button';
    floatBtn.className = 'btn btn-xs btn-primary xterm-quote-float hidden';
    floatBtn.textContent = '引用到 AI';
    floatBtn.addEventListener('mousedown', (e) => {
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
        floatBtn.classList.add('hidden');
      }
    });
    container.appendChild(floatBtn);

    term.onSelectionChange(() => {
      const hasSel = term.hasSelection() && term.getSelection().trim().length > 0;
      floatBtn.classList.toggle('hidden', !hasSel);
    });

    // Copy on Cmd+C / Ctrl+C when selection exists; otherwise let Ctrl+C go to device
    term.attachCustomKeyEventHandler((ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'c' && term.hasSelection()) {
        navigator.clipboard?.writeText(term.getSelection());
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
          if (hist[hist.length - 1] !== draft) hist.push(draft);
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
        fitAllTerminals();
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
    disposeAllXterms();
    const ws = $('#terminal-workspace');
    ws.className = `terminal-workspace layout-${state.layout}`;
    ws.style.gridTemplateColumns = '';
    ws.style.gridTemplateRows = '';
    syncSplitControls();
    if (state.layout === 'timeline') {
      renderTimelineView();
      return;
    }
    const visible = getVisibleSessions();

    if (visible.length === 0) {
      ws.innerHTML = `
        <div class="empty-state">
          <div style="font-size:14px;color:var(--text);">未打开终端会话</div>
          <div class="muted">连接真实串口、Telnet 主机，或启动内置虚拟 Demo MCU。</div>
          <div class="btn-row">
            <button id="empty-open-serial" class="btn btn-primary">+ 打开串口</button>
            <button id="empty-open-telnet" class="btn btn-secondary">+ 打开 Telnet</button>
          </div>
        </div>
      `;
      $('#empty-open-serial')?.addEventListener('click', openSerialModal);
      $('#empty-open-telnet')?.addEventListener('click', () => openModal('modal-telnet'));
      return;
    }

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
        `<div class="pane-resizer ${isVert ? 'pane-resizer-h' : 'pane-resizer-v'}" data-pane-resizer="split" title="拖动调整分栏比例（双击重置为 50%）"></div>`,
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
      paneHtmls.push('<div class="pane-resizer pane-resizer-v" data-pane-resizer="grid-col" style="grid-column:2;grid-row:1/-1;" title="拖动调整列宽（双击重置）"></div>');
      if (visible.length > 2) {
        paneHtmls.push('<div class="pane-resizer pane-resizer-h" data-pane-resizer="grid-row" style="grid-row:2;grid-column:1/-1;" title="拖动调整行高（双击重置）"></div>');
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
    return `<select class="pane-baud-select" data-pane-baud="${escapeHtml(s.id)}" title="动态切换波特率">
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
            <span class="type-badge ${isSerial ? 'serial' : 'telnet'}">${isSerial ? '串口' : 'Telnet'}</span>
            <span class="term-name">${escapeHtml(s.name)}</span>
            <span class="term-endpoint">${escapeHtml(endpoint)}</span>
            ${isSerial ? buildBaudSelectHtml(s) : ''}
          </div>
          <div class="term-tools">
            <button class="btn btn-xs ${isDown ? 'btn-warn' : 'btn-secondary'}" data-toggle-conn="${escapeHtml(s.id)}" title="${isDown ? '重连端口（或在终端按 Enter）' : '临时断开并释放端口（保留标签页与日志）'}">${isDown ? '连接' : '断开'}</button>
            <select class="pane-baud-select" data-rx-mode="${escapeHtml(s.id)}" title="接收显示格式：文本 / HEX / HEX+ASCII">
              <option value="text" ${rxMode === 'text' ? 'selected' : ''}>TXT</option>
              <option value="hex" ${rxMode === 'hex' ? 'selected' : ''}>HEX</option>
              <option value="dump" ${rxMode === 'dump' ? 'selected' : ''}>HEX+ASCII</option>
            </select>
            <button class="btn btn-xs btn-ghost" data-open-hl="${escapeHtml(s.id)}" title="自定义关键词正则高亮">HL</button>
            <button class="btn btn-xs btn-ghost" data-open-xfer="${escapeHtml(s.id)}" title="XMODEM / YMODEM / ZMODEM 串口文件传输">文件</button>
            <input class="term-search" data-filter="${escapeHtml(s.id)}" type="text" placeholder="筛选…" value="${escapeHtml(filterVal)}" />
            <button class="btn btn-xs btn-ghost" data-quote="${escapeHtml(s.id)}" title="将选中文本（或最近日志）引用到 AI 对话">引用</button>
            <button class="btn btn-xs ${isRaw ? 'btn-primary' : 'btn-ghost'}" data-raw="${escapeHtml(s.id)}" title="原始模式：立即发送每次按键（适用于 U-Boot/vi/menuconfig）">原始</button>
            <button class="btn btn-xs ${showTs ? 'btn-secondary' : 'btn-ghost'}" data-ts="${escapeHtml(s.id)}" title="切换毫秒时间戳（HH:mm:ss.SSS）">时间戳</button>
            <button class="btn btn-xs btn-ghost" data-export="${escapeHtml(s.id)}" title="导出日志">导出</button>
            <button class="btn btn-xs btn-ghost" data-clear="${escapeHtml(s.id)}" title="清空日志">清空</button>
            <button class="btn btn-xs btn-ghost pane-close-btn" data-close-pane="${escapeHtml(s.id)}" title="关闭会话标签页">&times;</button>
          </div>
        </div>
        <div class="xterm-host" data-xterm="${escapeHtml(s.id)}"></div>
        <form class="term-input-bar" data-form="${escapeHtml(s.id)}">
          <select class="term-select-sm" data-eol="${escapeHtml(s.id)}" title="换行符">
            <option value="\r\n">CRLF</option>
            <option value="\n">LF</option>
            <option value="\r">CR</option>
            <option value="">无</option>
          </select>
          <label class="hex-toggle" title="以原始 HEX 字节发送">
            <input type="checkbox" data-hex="${escapeHtml(s.id)}" /> HEX
          </label>
          <button type="button" class="btn btn-xs btn-secondary" data-ctrlc="${escapeHtml(s.id)}" title="发送 Ctrl+C">^C</button>
          <input class="term-input" data-input="${escapeHtml(s.id)}" type="text" placeholder="点击上方终端可直接输入（断开时按 Enter 重连）…" autocomplete="off" />
          <button type="button" class="btn btn-xs ${per.active ? 'btn-primary' : 'btn-ghost'}" data-repeat-toggle="${escapeHtml(s.id)}" title="周期 / 自动重复发送">↻</button>
          <button type="button" class="btn btn-xs btn-ghost" data-save-macro="${escapeHtml(s.id)}" title="将当前（或最后发送的）命令保存为快捷宏">★</button>
          <button type="submit" class="btn btn-xs btn-primary">发送</button>
        </form>
        <div class="term-repeat-bar ${repeatOpen ? '' : 'hidden'} ${per.active ? 'active' : ''}" data-repeat-bar="${escapeHtml(s.id)}">
          <span>自动重复间隔</span>
          <input type="number" class="repeat-num-input" data-repeat-ms="${escapeHtml(s.id)}" value="${Number(per.intervalMs || 1000)}" min="50" max="3600000" step="100" />
          <span>毫秒 · 最大次数</span>
          <input type="number" class="repeat-num-input" data-repeat-max="${escapeHtml(s.id)}" value="${Number(per.maxCount || 0)}" min="0" max="100000" title="0 = 无限" />
          <button type="button" class="btn btn-xs ${per.active ? 'btn-danger' : 'btn-primary'}" data-repeat-run="${escapeHtml(s.id)}">${per.active ? '■ 停止' : '▶ 开始'}</button>
          <span class="repeat-badge ${per.active ? 'running' : ''}" data-repeat-status="${escapeHtml(s.id)}">${per.active ? `已发送： ${per.sentCount || 0}` : '空闲'}</span>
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
      toggleBtn.textContent = isDown ? '连接' : '断开';
      toggleBtn.className = `btn btn-xs ${isDown ? 'btn-warn' : 'btn-secondary'}`;
      toggleBtn.title = isDown
        ? '重连端口（或在终端按 Enter）'
        : '临时断开并释放端口（保留标签页与日志）';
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
      repRun.textContent = per.active ? '■ 停止' : '▶ 开始';
      repRun.className = `btn btn-xs ${per.active ? 'btn-danger' : 'btn-primary'}`;
    }
    const repBadge = document.querySelector(`[data-repeat-status="${sessionId}"]`);
    if (repBadge) {
      repBadge.textContent = per.active
        ? `已发送： ${per.sentCount || 0}${per.maxCount > 0 ? `/${per.maxCount}` : ''}`
        : '空闲';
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

    inst.term.reset();
    inst.atLineStart = true;
    inst.hexOffset = 0;
    let batch = '';
    for (const e of filtered) {
      batch += formatEntryForXterm(e, showTs, inst, sessionId);
    }
    if (batch) inst.term.write(batch);
  }

  function appendEntryToPane(sessionId, entry) {
    const inst = state.xtermMap.get(sessionId);
    if (!inst) return;
    const filter = (state.paneFilters.get(sessionId) || '').toLowerCase();
    if (filter && !stripAnsi(entry.text).toLowerCase().includes(filter)) return;
    const showTs = isShowTs(sessionId);
    inst.term.write(formatEntryForXterm(entry, showTs, inst, sessionId));
  }

  async function disconnectSession(sessionId) {
    try {
      await api(`/api/sessions/${sessionId}/disconnect`, { method: 'POST' });
      toast('端口已释放（已断开）——按 Enter 或点击连接继续');
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function reconnectSession(sessionId) {
    try {
      await api(`/api/sessions/${sessionId}/reconnect`, { method: 'POST' });
      toast('正在重连…');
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
          toast('周期发送已停止');
        } catch (err) {
          toast(err.message, true);
        }
        return;
      }
      const inp = pane.querySelector(`[data-input="${sessionId}"]`);
      const hist = state.cmdHistory.get(sessionId) || [];
      const data = (inp?.value || '').length > 0 ? inp.value : hist[hist.length - 1] || '';
      if (!data) return toast('请先在输入框中输入命令', true);
      const intervalMs = Number(pane.querySelector(`[data-repeat-ms="${sessionId}"]`)?.value || 1000);
      const maxCount = Number(pane.querySelector(`[data-repeat-max="${sessionId}"]`)?.value || 0);
      const lineEnding = pane.querySelector(`[data-eol="${sessionId}"]`)?.value ?? '\r\n';
      const hex = Boolean(pane.querySelector(`[data-hex="${sessionId}"]`)?.checked);
      try {
        await api(`/api/sessions/${sessionId}/periodic/start`, {
          method: 'POST',
          body: JSON.stringify({ data, intervalMs, maxCount, lineEnding, hex }),
        });
          toast(`自动重复已启动（每 ${intervalMs} 毫秒）`);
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
        toast(`波特率已切换为 ${baudRate}`);
      } catch (err) {
        toast(err.message, true);
      }
    });

    const filterInput = pane.querySelector(`[data-filter="${sessionId}"]`);
    filterInput?.addEventListener('input', (e) => {
      state.paneFilters.set(sessionId, e.target.value);
      renderPaneLog(sessionId);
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
      toast(next ? '原始 TTY 模式开启（Tab/Enter/方向键直通）' : '行模式开启（本地编辑 + Enter 发送）');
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
        if (hist[hist.length - 1] !== val) hist.push(val);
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
          <span class="global-alert-title">高危命令已拦截——需要审批（${escapeHtml(g.channel)})</span>
          <span style="font-size:12px;">
            <code class="guard-cmd-chip">${escapeHtml(g.command)}</code>
            <span class="muted" style="margin-left:6px;">${escapeHtml(g.reason)}</span>
          </span>
        </div>
        <div class="global-alert-actions">
          <label class="guard-always-label" title="勾选后，后续同类烧录/验证指令将自动允许，不再重复弹窗确认">
            <input id="guard-always-allow" type="checkbox" /> 默认允许此类操作
          </label>
          <input id="guard-reply-note" type="text" placeholder="可选备注…" />
          <button id="btn-guard-allow" class="btn btn-sm btn-danger">允许并执行</button>
          <button id="btn-guard-reject" class="btn btn-sm btn-secondary">拒绝</button>
        </div>
      `;
      $('#btn-guard-allow').addEventListener('click', async () => {
        const note = $('#guard-reply-note').value;
        const alwaysAllow = Boolean($('#guard-always-allow')?.checked);
        await api(`/api/guard/approvals/${g.id}/resolve`, {
          method: 'POST',
          body: JSON.stringify({ approved: true, alwaysAllow, note }),
        });
        toast(alwaysAllow ? '已允许并设为默认允许此类操作' : '命令已批准并开始执行');
      });
      $('#btn-guard-reject').addEventListener('click', async () => {
        const note = $('#guard-reply-note').value;
        await api(`/api/guard/approvals/${g.id}/resolve`, {
          method: 'POST',
          body: JSON.stringify({ approved: false, note }),
        });
        toast('已拒绝危险命令');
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
                <span class="badge ${g.status === 'pending' ? 'err' : g.status === 'approved' ? 'warn' : ''}">${escapeHtml(zhStatus(g.status))}</span>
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
          <span class="global-alert-title">AI 需要你执行操作：${escapeHtml(p.title)}</span>
          <span style="font-size:12px;">${escapeHtml(p.instruction)}</span>
        </div>
        <div class="global-alert-actions">
          <input id="prompt-reply-note" type="text" placeholder="给 AI 的备注（可选，例如：已按 RST）" />
          <button id="btn-prompt-continue" class="btn btn-sm btn-warn">完成 / 继续调试</button>
          <button id="btn-prompt-cancel" class="btn btn-sm btn-ghost">取消</button>
        </div>
      `;
      $('#btn-prompt-continue').addEventListener('click', async () => {
        const note = $('#prompt-reply-note').value;
        await api(`/api/prompts/${p.id}/resolve`, {
          method: 'POST',
          body: JSON.stringify({ status: 'completed', note }),
        });
        toast('已向 AI 发送确认');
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
      hist.innerHTML = '<div class="muted">暂无 AI 人工交接提醒。</div>';
    } else {
      hist.innerHTML = state.prompts
        .slice(0, 20)
        .map(
          (p) => `
          <div class="activity-item">
            <div class="block-head">
              <strong>${escapeHtml(p.title)}</strong>
              <span class="badge ${p.status === 'pending' ? 'warn' : p.status === 'completed' ? 'ok' : ''}">${escapeHtml(zhStatus(p.status))}</span>
            </div>
            <div class="muted" style="margin-top:3px;">${escapeHtml(p.instruction)}</div>
            ${p.responseNote ? `<div style="margin-top:4px;color:var(--user-color);font-size:11px;">用户：${escapeHtml(p.responseNote)}</div>` : ''}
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
            : `${net[0].url} （WSL/局域网请用 HOST=0.0.0.0 启动）`;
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
      el.innerHTML = '<div class="muted">等待 Codex / Antigravity / DeepSeek Harness 的 MCP 调用…</div>';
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
      $('#job-status-badge').textContent = latest.status === 'success' ? '最近成功' : '最近失败';
      $('#job-status-badge').className = `badge ${latest.status === 'success' ? 'ok' : 'err'}`;
    }
  }

  function switchInspectorTab(tabName) {
    $$('.itab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tabName));
    $$('.ipanel').forEach((p) => p.classList.toggle('active', p.id === `panel-${tabName}`));
    $('#inspector-drawer').classList.remove('collapsed');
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
      if (res.ok) toast('构建 + 烧录 + 验证 通过');
      else toast(`验证停止于 ${res.stage}`, true);
      if (res.analysis) renderDiagnostics(res.analysis);
    } catch (err) {
      toast(err.message, true);
    }
  }

  // ===== Diagnostics & Crash Symbolizer =====
  async function runDiagnostics() {
    if (!state.activeSessionId) return toast('请先打开一个会话', true);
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
    sum.innerHTML = `<strong style="color:${color};text-transform:uppercase;">${escapeHtml(zhStatus(res.health, res.health))}</strong> — ${escapeHtml(zhDiagSummary(res.summary))}`;

    const list = $('#diag-findings');
    if (!res.findings || res.findings.length === 0) {
      list.innerHTML = '<div class="muted">未发现故障、panic 或错误模式。</div>';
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
    if (!state.activeSessionId) return toast('请先打开一个会话', true);
    const outEl = $('#sym-results');
    outEl.innerHTML = '<div class="muted">正在用 addr2line 解析地址…</div>';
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
          ? `<div class="finding-line">提取的地址：${escapeHtml(res.addresses.join(', '))}</div>`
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

  function addQuoteToChat({ label, content }) {
    if (!content || !String(content).trim()) return;
    state.chat.pendingQuotes.push({
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      label: String(label || '上下文'),
      content: String(content).trim(),
    });
    renderChatQuotes();
    switchInspectorTab('chat');
    $('#chat-input')?.focus();
    toast(`已引用 "${label}" 到 AI 对话`);
  }

  function quoteSessionToChat(sessionId) {
    const sid = sessionId || state.activeSessionId;
    if (!sid) return toast('请先打开终端会话', true);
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
    if (entries.length === 0) return toast('暂无可引用的终端输出', true);
    const text = entries
      .map((e) => `[${formatTimeMs(e.ts, e.tsStr)}] ${stripAnsi(e.text)}`)
      .join('')
      .trim();
    addQuoteToChat({ label: `${s?.name || sid} · 最近 ${entries.length}`, content: text });
  }

  function renderChatQuotes() {
    const el = $('#chat-quotes');
    if (!el) return;
    if (state.chat.pendingQuotes.length === 0) {
      el.innerHTML = '<span class="muted" style="font-size:10px;">选择终端输出以引用上下文…</span>';
      return;
    }
    el.innerHTML = state.chat.pendingQuotes
      .map(
        (q) => `
        <span class="quote-chip" title="${escapeHtml(q.content.slice(0, 400))}">
          <span>@${escapeHtml(q.label)}</span>
          <button type="button" data-rm-quote="${escapeHtml(q.id)}" title="移除引用">&times;</button>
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

  function renderChatModels(providerId, selectedModel) {
    const sel = $('#chat-model-select');
    if (!sel) return;
    const prov = state.chat.providers?.[providerId];
    const models = prov?.models || [{ id: '', label: '自动（CLI 默认）' }];
    const hasSelected = models.some((m) => m.id === selectedModel);
    const list =
      selectedModel && !hasSelected
        ? [...models, { id: selectedModel, label: `${selectedModel}（自定义）` }]
        : models;

    sel.innerHTML =
      list
        .map(
          (m) =>
            `<option value="${escapeHtml(m.id)}" ${m.id === (selectedModel || '') ? 'selected' : ''}>${escapeHtml(zhChatLabel(m.label))}</option>`
        )
        .join('') + `<option value="__custom__">自定义模型…</option>`;
  }

  function renderChatStatus() {
    const bar = $('#chat-provider-status');
    const p = state.chat.providers;
    if (!bar || !p) return;
    const agyCls = p.agy?.available ? 'ok' : 'miss';
    const codexCls = p.codex?.available ? 'ok' : 'miss';
    const dshCls = p.dsh?.available ? 'ok' : 'miss';
    const linkedList = ['agy', 'codex', 'dsh'].filter((k) => p.mcpLinked?.[k]);
    bar.innerHTML = `
      <span class="cli-pill ${agyCls}" title="${escapeHtml(p.agy?.binary || p.agy?.authHint || '')}">agy: ${p.agy?.available ? '可用' : '未找到'}</span>
      <span class="cli-pill ${codexCls}" title="${escapeHtml(p.codex?.binary || p.codex?.authHint || '')}">codex: ${p.codex?.available ? '可用' : '未找到'}</span>
      <span class="cli-pill ${dshCls}" title="${escapeHtml(p.dsh?.binary || p.dsh?.authHint || '')}">dsh: ${p.dsh?.available ? '可用' : '未找到'}</span>
      ${linkedList.length ? `<span class="cli-pill ok" title="自动连接的 MCP：${escapeHtml(linkedList.join(', '))}">MCP 已连接 (${escapeHtml(linkedList.join('/'))})</span>` : ''}
    `;

    // Show WSL box when running on Windows with WSL distros
    const wslBox = $('#chat-wsl-box');
    const t = getActiveChatThread();
    if (wslBox && p.wsl?.supported) {
      wslBox.classList.remove('hidden');
      const dSel = $('#chat-wsl-distro');
      dSel.innerHTML =
        `<option value="">默认 WSL</option>` +
        (p.wsl.distros || []).map((d) => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join('');
      if (t) {
        $('#chat-use-wsl').checked = Boolean(t.useWsl);
        dSel.value = t.wslDistro || '';
        $('#chat-wsl-path').value = t.wslPath || '';
      }
    }
  }

  function renderChatSendState() {
    const t = getActiveChatThread();
    const running = Boolean(t?.running);
    $('#btn-chat-send')?.classList.toggle('hidden', running);
    $('#btn-chat-stop')?.classList.toggle('hidden', !running);
  }

  function renderChatMessages() {
    const box = $('#chat-messages');
    const t = getActiveChatThread();
    if (!box) return;

    if (!t || !t.messages || t.messages.length === 0) {
      box.innerHTML = `
        <div class="chat-empty">
          <div style="font-size:13px;color:var(--text);font-weight:600;">嵌入式 AI 直连对话</div>
          <div class="muted">复用本机的 Antigravity (agy)、Codex (codex) 或 DeepSeek Harness (dsh) CLI。选中任意终端输出即可引用到这里。</div>
          <div class="chat-quick-prompts">
            <button type="button" class="chat-quick-btn" data-quick-prompt="Analyze the current serial logs, identify the root cause in the project code, fix it, rebuild/flash and verify boot.">⚡ 诊断串口错误、修改代码并验证</button>
            <button type="button" class="chat-quick-btn" data-quick-prompt="Inspect the project build &amp; flash instructions (including any U-Boot/TFTP commands) and summarize how to build and flash this board.">🔍 检查开发板与构建 / U-Boot/TFTP 流程</button>
            <button type="button" class="chat-quick-btn" data-quick-prompt="Read the latest serial logs and check if there are any panics, watchdogs, or peripheral errors. Decode any crash backtrace with addr2line.">🩺 分析日志并解析崩溃回溯</button>
          </div>
        </div>
      `;
      box.querySelectorAll('[data-quick-prompt]').forEach((btn) => {
        btn.addEventListener('click', () => {
          $('#chat-input').value = btn.dataset.quickPrompt;
          $('#chat-input').focus();
        });
      });
      return;
    }

    box.innerHTML = t.messages
      .map((m) => {
        const isUser = m.role === 'user';
        const errCls = m.status === 'error' ? 'error' : '';
        const quotesHtml =
          m.quotes && m.quotes.length > 0
            ? `<div class="chat-msg-tools">${m.quotes
                .map((q) => `<span class="quote-chip">@${escapeHtml(q.label)}</span>`)
                .join('')}</div>`
            : '';
        const toolsHtml =
          m.tools && m.tools.length > 0
            ? `<div class="chat-msg-tools">${m.tools
                .map((tool) => `<span class="tool-chip">${escapeHtml(tool)}</span>`)
                .join('')}</div>`
            : '';
        const headLeft = isUser
          ? '我'
          : `${(m.provider || 'ai').toUpperCase()}${m.model && m.model !== 'auto' ? ` · ${m.model}` : ''}`;
        const statusStr = m.status === 'streaming' ? '生成中…' : formatTimeMs(m.ts);
        return `
          <div class="chat-msg ${isUser ? 'user' : 'assistant'} ${errCls}">
            <div class="chat-msg-head">
              <span>${escapeHtml(headLeft)}</span>
              <span>${escapeHtml(statusStr)}</span>
            </div>
            ${quotesHtml}
            ${toolsHtml}
            <div data-chat-body="${escapeHtml(m.id)}">${escapeHtml(m.text || (m.status === 'streaming' ? '思考中…' : ''))}</div>
          </div>
        `;
      })
      .join('');
    box.scrollTop = box.scrollHeight;
  }

  function renderChatAll() {
    const sel = $('#chat-thread-select');
    if (sel) {
      sel.innerHTML = state.chat.threads
        .map(
          (t) =>
            `<option value="${escapeHtml(t.id)}" ${t.id === state.chat.activeThreadId ? 'selected' : ''}>${escapeHtml(zhThreadTitle(t.title))} (${t.messages?.length || 0})</option>`
        )
        .join('');
    }
    const t = getActiveChatThread();
    if (t) {
      const provSel = $('#chat-provider-select');
      if (provSel) provSel.value = t.provider || 'agy';
      renderChatModels(t.provider || 'agy', t.model || '');
    }
    renderChatStatus();
    renderChatQuotes();
    renderChatMessages();
    renderChatSendState();
  }

  async function sendChatMessage() {
    const t = getActiveChatThread();
    if (!t) return;
    const input = $('#chat-input');
    const text = input.value.trim();
    if (!text) return;
    const quotes = state.chat.pendingQuotes.map((q) => ({ label: q.label, content: q.content }));
    input.value = '';
    state.chat.pendingQuotes = [];
    renderChatQuotes();

    try {
      await api(`/api/chat/threads/${t.id}/messages`, {
        method: 'POST',
        body: JSON.stringify({
          text,
          quotes,
          activeSessionId: state.activeSessionId,
          provider: $('#chat-provider-select').value,
          model: $('#chat-model-select').value === '__custom__' ? t.model : $('#chat-model-select').value,
        }),
      });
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
          list.innerHTML = '<div class="muted" style="padding:6px 8px;">此处没有子目录。</div>';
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
    sel.innerHTML = '<option>扫描中…</option>';
    try {
      const res = await api('/api/ports');
      sel.innerHTML = (res.ports || [])
        .map(
          (p) =>
            `<option value="${escapeHtml(p.path)}">${escapeHtml(p.path)} — ${escapeHtml(p.description || '')}</option>`
        )
        .join('');
    } catch (err) {
      sel.innerHTML = '<option value="VIRTUAL://UART0">VIRTUAL://UART0（模拟器）</option>';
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
      toast('已切换项目');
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
          toast(`控制模式：${zhStatus(state.controlMode)}`);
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
          fitAllTerminals();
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
    attachVerticalResizer('#resizer-right', '#inspector-drawer', 'right', 240, 700, 'bp_inspector_width', toggleInspector);

    $$('.itab').forEach((tab) => {
      tab.addEventListener('click', () => switchInspectorTab(tab.dataset.tab));
    });

    $('#btn-add-serial').addEventListener('click', openSerialModal);
    $('#btn-add-telnet').addEventListener('click', () => openModal('modal-telnet'));
    $('#btn-clear-conn-history')?.addEventListener('click', () => {
      saveConnHistory([]);
      renderConnHistory();
      renderWorkspace();
      toast('已清空连接历史');
    });

    $('#btn-add-virtual-pair').addEventListener('click', async () => {
      try {
        const s = await api('/api/sessions/telnet', {
          method: 'POST',
          body: JSON.stringify({ name: 'Edge Linux Telnet', host: '127.0.0.1', port: 2323, virtual: true }),
        });
        state.activeSessionId = s.id;
        toast('已打开虚拟 Edge Linux Telnet');
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-rescan-ports')?.addEventListener('click', scanPorts);
    $('#btn-quick-build')?.addEventListener('click', runBuild);
    $('#btn-quick-flash')?.addEventListener('click', runFlash);
    $('#btn-quick-verify')?.addEventListener('click', runVerify);
    $('#btn-panel-build')?.addEventListener('click', runBuild);
    $('#btn-panel-flash')?.addEventListener('click', runFlash);
    $('#btn-panel-verify')?.addEventListener('click', runVerify);
    $('#btn-run-diag').addEventListener('click', runDiagnostics);
    $('#btn-diag-ask-ai')?.addEventListener('click', () => {
      const parts = [];
      if (state.lastDiag?.findings?.length) {
        parts.push(
          '诊断：\n' +
            state.lastDiag.findings.map((f) => `- [${f.severity}] ${f.title}: ${f.line}`).join('\n')
        );
      }
      if (state.lastSym?.frames?.length) {
        parts.push(
          '符号化崩溃回溯：\n' +
            state.lastSym.frames.map((f) => `- ${f.address} ${f.symbol} (${f.location || f.raw})`).join('\n')
        );
      }
      if (parts.length === 0) {
        quoteSessionToChat(state.activeSessionId);
      } else {
        addQuoteToChat({ label: '诊断与回溯', content: parts.join('\n\n') });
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
      try {
        await api('/api/chat/threads', {
          method: 'POST',
          body: JSON.stringify({
            provider: $('#chat-provider-select')?.value || undefined,
            model: $('#chat-model-select')?.value === '__custom__' ? '' : $('#chat-model-select')?.value || '',
          }),
        });
        toast('已开始新对话');
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-chat-del')?.addEventListener('click', async () => {
      const t = getActiveChatThread();
      if (!t) return;
      try {
        await api(`/api/chat/threads/${t.id}`, { method: 'DELETE' });
        toast('已删除对话');
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#chat-provider-select')?.addEventListener('change', async (e) => {
      const t = getActiveChatThread();
      if (!t) return;
      const provider = e.target.value;
      renderChatModels(provider, '');
      try {
        await api(`/api/chat/threads/${t.id}`, {
          method: 'PUT',
          body: JSON.stringify({ provider, model: '' }),
        });
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#chat-model-select')?.addEventListener('change', async (e) => {
      const t = getActiveChatThread();
      if (!t) return;
      let model = e.target.value;
      if (model === '__custom__') {
        const entered = window.prompt('输入模型 ID（例如 gemini-4-neon、gpt-5.4、o3）：', t.model || '');
        if (entered === null) {
          renderChatModels(t.provider, t.model);
          return;
        }
        model = entered.trim();
      }
      try {
        await api(`/api/chat/threads/${t.id}`, {
          method: 'PUT',
          body: JSON.stringify({ model }),
        });
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-chat-detect')?.addEventListener('click', async () => {
      try {
        const res = await api('/api/chat/detect', {
          method: 'POST',
          body: JSON.stringify({ autoLink: true }),
        });
        state.chat.providers = res.providers;
        renderChatAll();
        toast('已重新扫描本地 agy/codex/dsh CLI 并连接 MCP');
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
      sendChatMessage();
    });

    $('#chat-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        sendChatMessage();
      }
    });

    $('#btn-chat-stop')?.addEventListener('click', async () => {
      const t = getActiveChatThread();
      if (!t) return;
      await api(`/api/chat/threads/${t.id}/stop`, { method: 'POST' }).catch(() => {});
      toast('已停止生成');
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
        toast(`已保存 ${state.selectedFilePath}`);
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
        toast(`已接入 DeepSeek Harness (${res.transport}) -> ${res.dshHome}`);
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-copy-dsh')?.addEventListener('click', () => {
      navigator.clipboard?.writeText($('#dsh-config-pre').textContent);
      toast('已复制 DeepSeek Harness YAML 配置');
    });

    $('#btn-copy-dsh-prompt')?.addEventListener('click', () => {
      const promptText = state.mcpInfo?.dshSelfInstallPrompt || '';
      if (promptText) {
        navigator.clipboard?.writeText(promptText);
        toast('已复制自安装提示词——请粘贴到 DeepSeek Harness 对话');
      }
    });

    $('#btn-copy-codex').addEventListener('click', () => {
      navigator.clipboard?.writeText($('#codex-config-pre').textContent);
      toast('已复制 Codex MCP 配置');
    });

    $('#btn-copy-antigravity').addEventListener('click', () => {
      navigator.clipboard?.writeText($('#antigravity-config-pre').textContent);
      toast('已复制 Antigravity MCP 配置');
    });

    $('#btn-test-prompt').addEventListener('click', async () => {
      try {
        await api('/api/prompts', {
          method: 'POST',
          body: JSON.stringify({
            sessionId: state.activeSessionId,
            title: '请按下开发板上的 RST 按键',
            instruction: '按住 BOOT，短按 RST 进入下载模式，然后点击“完成 / 继续调试”。',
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
        toast(`已打开 ${s.name} @ ${baudRate}`);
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
        toast(`已打开 ${s.name}`);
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
        toast('项目已添加并激活');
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
        toast('设置已保存');
      } catch (err) {
        toast(err.message, true);
      }
    });

    initV05Events();
  }

  // ===== v0.5.0: Multi-Core Unified Timeline =====
  function matchesTimelineFilter(ev) {
    const lvl = state.timeline.level || 'all';
    if (lvl !== 'all') {
      if (lvl === 'error' && ev.level !== 'error' && ev.level !== 'critical') return false;
      if (lvl === 'warn' && ev.level !== 'warn' && ev.level !== 'error' && ev.level !== 'critical') return false;
      if (lvl !== 'error' && lvl !== 'warn' && ev.level !== lvl) return false;
    }
    const q = (state.timeline.q || '').trim();
    if (q) {
      try {
        const re = new RegExp(q, 'i');
        if (!re.test(ev.text || '') && !re.test(ev.coreName || '')) return false;
      } catch {
        if (!String(ev.text || '').toLowerCase().includes(q.toLowerCase())) return false;
      }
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

  function appendTimelineEventRow(ev) {
    const stream = $('#timeline-stream');
    if (!stream || !matchesTimelineFilter(ev)) return;
    const atBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 60;
    stream.insertAdjacentHTML('beforeend', buildTimelineRowHtml(ev));
    while (stream.childElementCount > 1500) {
      stream.removeChild(stream.firstElementChild);
    }
    if (atBottom) stream.scrollTop = stream.scrollHeight;
  }

  function renderTimelineEvents() {
    const stream = $('#timeline-stream');
    if (!stream) return;
    const list = state.timeline.events.filter(matchesTimelineFilter).slice(-800);
    if (list.length === 0) {
      stream.innerHTML = '<div class="muted" style="padding:12px;">当前筛选条件下暂无合并时间线事件。</div>';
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
      bar.innerHTML = '<span class="muted">打开 2 个以上串口/Telnet 会话，以毫秒级时钟偏移对齐多核日志。</span>';
      return;
    }
    bar.innerHTML =
      '<span class="muted" style="margin-right:4px;">时钟偏移（毫秒）：</span>' +
      cores
        .map(
          (c) => `
          <span class="core-offset-chip">
            <span class="core-dot" style="background:${escapeHtml(c.color || '#2ea8a0')}"></span>
            <span>${escapeHtml(c.name)}</span>
            <input type="number" class="core-offset-input" data-core-offset="${escapeHtml(c.sessionId)}" value="${Number(c.offsetMs || 0)}" step="10" title="时钟偏移（毫秒），会话：${escapeHtml(c.name)}" />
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
          toast('时间线时钟偏移已更新');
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
      box.innerHTML = `<div class="block-head"><strong>跨核关联 (±${corr.windowMs}ms)</strong><button id="btn-tl-close-corr" class="btn btn-xs btn-ghost">×</button></div><div class="muted">时间线上未发现错误/严重级别事件聚类。</div>`;
    } else {
      box.innerHTML =
        `<div class="block-head" style="margin-bottom:4px;"><strong>跨核错误关联 (${corr.clusters.length} 个聚类，±${corr.windowMs}ms)</strong><button id="btn-tl-close-corr" class="btn btn-xs btn-ghost">×</button></div>` +
        corr.clusters
          .map(
            (cl, idx) => `
            <div style="margin-bottom:6px;padding:4px 6px;background:rgba(0,0,0,0.25);border-radius:4px;">
              <div><strong>#${idx + 1} [${escapeHtml(cl.anchor.coreName)}] ${escapeHtml(cl.anchor.tsStr)}</strong> — ${escapeHtml(cl.anchor.text)}</div>
              <div class="muted" style="font-size:10px;">涉及的核：${escapeHtml((cl.involvedCores || []).join(', '))}</div>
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
          <strong style="font-size:12px;">统一多核时间线</strong>
          <select id="tl-level-select" class="term-select-sm">
            <option value="all" ${state.timeline.level === 'all' ? 'selected' : ''}>全部级别</option>
            <option value="error" ${state.timeline.level === 'error' ? 'selected' : ''}>错误 / 严重</option>
            <option value="warn" ${state.timeline.level === 'warn' ? 'selected' : ''}>警告及以上</option>
            <option value="ai" ${state.timeline.level === 'ai' ? 'selected' : ''}>AI 命令</option>
            <option value="user" ${state.timeline.level === 'user' ? 'selected' : ''}>用户输入</option>
          </select>
          <input id="tl-search-input" type="text" class="term-input" style="max-width:260px;" placeholder="跨所有核筛选（正则）…" value="${escapeHtml(state.timeline.q || '')}" />
          <button id="btn-tl-correlate" class="btn btn-xs btn-primary">关联错误</button>
          <button id="btn-tl-quote" class="btn btn-xs btn-secondary">引用到 AI</button>
          <button id="btn-tl-refresh" class="btn btn-xs btn-ghost">↻ 刷新</button>
          <button id="btn-tl-clear" class="btn btn-xs btn-ghost">清空</button>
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
    $('#tl-search-input')?.addEventListener('input', (e) => {
      state.timeline.q = e.target.value;
      renderTimelineEvents();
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
      if (!lines) return toast('没有可引用的时间线事件', true);
      addQuoteToChat({ label: '多核时间线', content: lines });
    });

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
    badge.textContent = zhStatus(curState, curState);
    badge.className = `badge ${
      curState === 'PASSED' ? 'ok' : curState === 'FAILED' || curState === 'ABORTED' ? 'err' : curState === 'IDLE' ? '' : 'warn'
    }`;

    const activeIdx = LOOP_PHASES.indexOf(curState);
    stepper.innerHTML = LOOP_PHASES.map((phase, idx) => {
      let cls = '';
      if (curState === 'PASSED') cls = 'done';
      else if (idx === activeIdx) cls = 'active';
      else if (activeIdx > idx) cls = 'done';
      return `<div class="wf-step ${cls}">${zhStatus(phase, phase)}</div>`;
    }).join('');

    if (!wf) {
      meta.textContent = '当前没有工作流。可以启动一个受跟踪的闭环，或运行自动化的构建→烧录→验证循环。';
      list.innerHTML = '<div class="muted">暂无状态转换。</div>';
      return;
    }

    meta.innerHTML = `
      <div><strong>目标：</strong> ${escapeHtml(wf.goal)}</div>
      <div class="mono" style="font-size:10.5px;margin-top:2px;">迭代 ${wf.iteration}/${wf.maxIterations} · 验证：${escapeHtml(wf.verifyPattern || '（无）')}</div>
      <div style="margin-top:2px;">${escapeHtml(wf.lastNote || '')}</div>
    `;

    const trs = (wf.transitions || []).slice().reverse();
    list.innerHTML = trs
      .map(
        (t) => `
        <div class="activity-item">
          <div class="activity-head">
            <span class="mono">${escapeHtml(zhStatus(t.from, t.from))} → <strong>${escapeHtml(zhStatus(t.to, t.to))}</strong> （迭代 ${t.iteration})</span>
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
      const regions = (cur.protectedRegions || []).map((r) => `${r.name} (${r.start}-${r.end})`).join(', ') || '无';
      meta.innerHTML = `
        <div><strong>芯片：</strong> ${escapeHtml(cur.chip)} · <strong>波特率：</strong> ${cur.defaultBaud}</div>
        <div>${escapeHtml(cur.description || '')}</div>
        <div class="mono" style="font-size:10px;margin-top:3px;">构建： ${escapeHtml(cur.buildCmd || '（AI 自动）')} | 验证： ${escapeHtml(cur.verifyPattern || '—')}</div>
        <div class="mono" style="font-size:10px;">锁定 Flash： ${escapeHtml(regions)}</div>
      `;
    }

    const suites = cur?.testSuites || [];
    if (sSel) {
      sSel.innerHTML =
        suites.length > 0
          ? suites.map((su) => `<option value="${escapeHtml(su.id)}">${escapeHtml(su.name)} (${su.steps.length} 步)</option>`).join('')
          : '<option value="">此配置没有测试套件</option>';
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
          : '<option value="">未打开会话</option>';
    }
  }

  function renderTestRuns() {
    const el = $('#test-run-report');
    if (!el) return;
    const latest = (state.testRuns || [])[0];
    if (!latest) {
      el.innerHTML = '<div class="muted">选择测试套件并点击“运行套件”以验证实际硬件。</div>';
      return;
    }
    const badgeCls = latest.status === 'running' ? 'warn' : latest.ok ? 'ok' : 'err';
    const head = `
      <div class="finding-item ${latest.ok ? 'info' : 'error'}" style="margin-bottom:6px;">
        <div class="block-head">
          <strong>${escapeHtml(latest.suiteName)}</strong>
          <span class="badge ${badgeCls}">${escapeHtml(zhStatus(latest.status, String(latest.status || '').toUpperCase()))} ${latest.passed}/${latest.total}</span>
        </div>
        <div class="muted mono" style="font-size:10px;">会话： ${escapeHtml(latest.sessionName || latest.sessionId)} · ${latest.durationMs || 0}ms</div>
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
      box.innerHTML = '<div class="muted">未配置受保护的 Flash 区域。</div>';
      return;
    }
    box.innerHTML = state.securityDraftRegions
      .map(
        (r, i) => `
        <div class="region-row" data-region-idx="${i}">
          <input type="text" data-rf="name" value="${escapeHtml(r.name || '')}" placeholder="名称" style="flex:1.2;" />
          <input type="text" data-rf="start" value="${escapeHtml(r.start || '')}" placeholder="0x00000000" style="flex:1;" />
          <input type="text" data-rf="end" value="${escapeHtml(r.end || '')}" placeholder="0x00080000" style="flex:1;" />
          <button type="button" class="btn btn-xs btn-ghost" data-rm-region="${i}" title="移除">&times;</button>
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
      pill.textContent = mode === 'read_only' ? '只读' : mode === 'autonomous' ? '自动' : '受控模式';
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
      el.innerHTML = '<div class="muted">暂无安全审计记录。</div>';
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
              <span class="badge ${ok ? 'ok' : 'err'}">${escapeHtml(zhStatus(a.decision, String(a.decision || '').toUpperCase()))}</span>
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
      if (!cmd) return toast('命令不能为空', true);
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
        toast(editIdx >= 0 ? `已更新宏 "${label}"` : `已添加宏 "${label}"`);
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
        toast(`已删除宏 "${removed?.label || ''}"`);
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-sec-mode-pill')?.addEventListener('click', () => {
      $('#inspector-drawer')?.classList.remove('collapsed');
      switchInspectorTab('security');
    });

    // Workflow controls
    $('#btn-wf-start')?.addEventListener('click', async () => {
      try {
        const res = await api('/api/workflow/start', {
          method: 'POST',
          body: JSON.stringify({
            goal: $('#wf-goal-input').value.trim() || '调试当前目标并验证启动',
            verifyPattern: $('#wf-verify-input').value.trim(),
            maxIterations: Number($('#wf-max-iter').value || 3),
            sessionId: state.activeSessionId,
          }),
        });
        state.workflow.current = res;
        renderWorkflow();
        toast('闭环工作流已启动');
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-wf-auto')?.addEventListener('click', async () => {
      try {
        toast('正在运行自动化 观察→构建→烧录→验证 循环…');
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
        toast(`自动循环完成：${zhStatus(res.state, res.state)}`, res.state !== 'PASSED');
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-wf-stop')?.addEventListener('click', async () => {
      try {
        const res = await api('/api/workflow/stop', { method: 'POST', body: JSON.stringify({ reason: '用户从界面中止' }) });
        state.workflow.current = res;
        renderWorkflow();
        toast('工作流已中止');
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-wf-quote')?.addEventListener('click', () => {
      const wf = state.workflow?.current;
      if (!wf) return toast('没有可引用的工作流', true);
      const text =
        `工作流目标：${wf.goal}\n状态：${zhStatus(wf.state, wf.state)}（迭代 ${wf.iteration}/${wf.maxIterations})\n` +
        (wf.transitions || []).map((t) => `[${formatTimeMs(t.ts)}] ${t.from} -> ${t.to}: ${t.note}`).join('\n');
      addQuoteToChat({ label: `闭环（${zhStatus(wf.state, wf.state)}）`, content: text });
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
        toast(`已应用配置：${res.profile.name}`);
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-run-test-suite')?.addEventListener('click', async () => {
      try {
        const suiteId = $('#test-suite-select')?.value;
        const sessionId = $('#test-session-select')?.value || state.activeSessionId;
        toast('正在运行自动化 HIL 测试套件…');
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
      if (!latest) return toast('请先运行一个测试套件', true);
      const lines = [
        `HIL 测试套件：${latest.suiteName} (${zhStatus(latest.status, latest.status.toUpperCase())} ${latest.passed}/${latest.total})`,
        ...(latest.steps || []).map(
          (st) => `${st.passed ? 'PASS' : 'FAIL'} #${st.index} ${st.name}: ${st.detail}${st.outputSnippet ? `\n  输出：${st.outputSnippet}` : ''}`
        ),
      ].join('\n');
      addQuoteToChat({ label: `HIL 测试（${zhStatus(latest.status, latest.status)}）`, content: lines });
    });

    // Security controls
    $$('.sec-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.securityDraftMode = btn.dataset.secMode;
        $$('.sec-mode-btn').forEach((b) => b.classList.toggle('active', b === btn));
      });
    });

    $('#btn-add-region')?.addEventListener('click', () => {
      state.securityDraftRegions.push({ name: '分区', start: '0x00000000', end: '0x00040000' });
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
        toast(`安全策略已保存（${zhStatus(state.securityDraftMode, state.securityDraftMode.toUpperCase())}）`);
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#btn-refresh-audit')?.addEventListener('click', async () => {
      try {
        const res = await api('/api/security/audit?limit=60');
        state.audit = res.audit || [];
        renderAuditLog();
        toast('审计日志已刷新');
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
        toast(`已保存 ${cleaned.length} 条高亮规则`);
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
        toast('已发送 CAN 取消序列');
      } catch (err) {
        toast(err.message, true);
      }
    });

    $('#form-transfer')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const sid = $('#xfer-session-id').value || state.activeSessionId;
      if (!sid) return toast('未选择活动会话', true);
      const direction = $('#xfer-direction').value;
      const protocol = $('#xfer-protocol').value;
      const preCmd = $('#xfer-pre-cmd').value.trim();

      const startBtn = $('#btn-xfer-start');
      const cancelBtn = $('#btn-xfer-cancel');
      startBtn.disabled = true;
      cancelBtn.classList.remove('hidden');
      $('#xfer-progress-wrap')?.classList.remove('hidden');
      $('#xfer-progress-label').textContent = `正在开始 ${protocol.toUpperCase()} ${zhStatus(direction, direction)}…`;
      $('#xfer-progress-stats').textContent = '0%';
      $('#xfer-bar-fill').style.width = '0%';

      try {
        if (direction === 'receive') {
          const filename = $('#xfer-recv-name').value.trim() || 'received.bin';
          const res = await api(`/api/sessions/${sid}/transfer/receive`, {
            method: 'POST',
            body: JSON.stringify({ protocol, filename, preCmd }),
          });
          toast(`已接收 "${res.filename}" (${formatBytes(res.totalBytes)})`);
          refreshTransferDownloads();
        } else {
          const fileInput = $('#xfer-file-input');
          const filePath = $('#xfer-file-path').value.trim();
          const file = fileInput?.files?.[0] || null;
          if (!file && !filePath) {
            throw new Error('请选择本地文件，或输入服务器/项目文件路径');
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
          toast(`已发送 "${res.filename}" (${formatBytes(res.totalBytes)}), 通过 ${protocol.toUpperCase()}`);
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
      box.innerHTML = '<div class="muted">还没有高亮规则。点击“+ 添加规则”创建。</div>';
      return;
    }
    const colorOpts = [
      ['red', '红色'],
      ['yellow', '黄色'],
      ['green', '绿色'],
      ['cyan', '青色'],
      ['blue', '蓝色'],
      ['magenta', '品红'],
      ['bg-red', '红底'],
      ['bg-yellow', '黄底'],
      ['bg-green', '绿底'],
      ['bg-cyan', '青底'],
    ];
    box.innerHTML = state.highlightDraft
      .map(
        (r, i) => `
        <div class="hl-row" data-hl-idx="${i}">
          <input type="checkbox" data-hl-f="enabled" ${r.enabled !== false ? 'checked' : ''} title="启用规则" />
          <input type="text" data-hl-f="pattern" value="${escapeHtml(r.pattern || '')}" placeholder="关键词或正则（例如 i2c|spi|ble）" />
          <select data-hl-f="color">
            ${colorOpts.map(([v, lbl]) => `<option value="${v}" ${r.color === v ? 'selected' : ''}>${lbl}</option>`).join('')}
          </select>
          <label class="hex-toggle" title="加粗"><input type="checkbox" data-hl-f="bold" ${r.bold ? 'checked' : ''} />B</label>
          <button type="button" class="btn btn-xs btn-ghost" data-hl-rm="${i}" title="移除规则">&times;</button>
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
      reader.onerror = () => reject(new Error('读取所选文件失败'));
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
      lbl.textContent = `${p.protocol.toUpperCase()} ${zhStatus(p.direction, p.direction)}：${p.filename}（${zhStatus(p.status, p.status)}）`;
    }
    if (stats) {
      stats.textContent = `${p.percent || 0}% · ${formatBytes(p.transferredBytes)} / ${formatBytes(p.totalBytes)} · ${speedKb} KB/s${p.retries ? ` · ${p.retries} 次重试` : ''}`;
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
        box.innerHTML = '<div class="muted">尚未从开发板接收文件。</div>';
        return;
      }
      box.innerHTML = files
        .map(
          (f) => `
          <div class="activity-item">
            <div class="activity-head">
              <span class="mono">${escapeHtml(f.filename)} (${formatBytes(f.size)})</span>
              <a class="btn btn-xs btn-secondary" href="/api/transfers/download/${encodeURIComponent(f.filename)}" download="${escapeHtml(f.filename)}">下载</a>
            </div>
          </div>`
        )
        .join('');
    } catch {
      box.innerHTML = '<div class="muted">无法加载下载列表。</div>';
    }
  }

  function openTransferModal(sessionId) {
    const sid = sessionId || state.activeSessionId;
    if (!sid) return toast('请先打开串口或 Telnet 会话', true);
    const s = state.sessions.get(sid);
    $('#xfer-session-id').value = sid;
    $('#modal-xfer-title').textContent = `串口文件传输 — ${s?.name || sid}`;
    refreshTransferDownloads();
    openModal('modal-transfer');
  }

  // ===== WSL: Map Windows COM ports into WSL (usbipd-win) =====
  let wslComRows = [];
  let wslComRequestSeq = 0;

  const USBIPD_STATE_ZH = {
    attached: '已映射到 WSL',
    shared: '已共享',
    not_shared: '未共享',
  };

  function stripComSuffix(name) {
    return String(name || '').replace(/\s*\(COM\d+\)\s*$/i, '');
  }

  function setWslComMessage(text, kind = '') {
    const el = $('#wsl-com-message');
    if (!el) return;
    el.textContent = text || '';
    el.className = `wsl-com-message${kind ? ` is-${kind}` : ''}${text ? '' : ' hidden'}`;
  }

  function wslComRowHtml(row) {
    const u = row.usbipd;
    const comLabel = row.com || '未识别 COM';
    const name = stripComSuffix(row.name) || comLabel;
    const subParts = [];
    if (u) {
      subParts.push(`BUSID ${u.busid}`);
      if (u.vidpid) subParts.push(u.vidpid);
      subParts.push(USBIPD_STATE_ZH[u.state] || u.stateRaw || '状态未知');
    } else {
      subParts.push('usbipd-win 中未找到对应的 USB 设备');
    }
    if (row.manufacturer) subParts.push(row.manufacturer);

    let badge;
    if (row.mapped) badge = '<span class="badge ok">已映射</span>';
    else if (row.action === 'attach') badge = '<span class="badge">已共享</span>';
    else if (row.action === 'bind_attach') badge = '<span class="badge warn">未共享</span>';
    else if (row.reason === 'unknown_state') badge = '<span class="badge warn">状态未知</span>';
    else badge = '<span class="badge">不可映射</span>';

    let button;
    if (row.mapped) {
      button = '<button type="button" class="btn btn-xs btn-secondary" disabled>已映射</button>';
    } else if (row.mappable && u) {
      const label = row.action === 'bind_attach' ? '绑定并映射' : '映射到 WSL';
      button = `<button type="button" class="btn btn-xs btn-primary" data-wsl-attach="${escapeHtml(u.busid)}">${label}</button>`;
    } else {
      button = '<button type="button" class="btn btn-xs btn-secondary" disabled>不可映射</button>';
    }

    return `
      <div class="wsl-com-item">
        <div class="wsl-com-main">
          <div class="wsl-com-line">
            <span class="wsl-com-port mono">${escapeHtml(comLabel)}</span>
            <span class="wsl-com-name" title="${escapeHtml(row.name)}">${escapeHtml(name)}</span>
          </div>
          <div class="wsl-com-sub muted">${escapeHtml(subParts.join(' · '))}</div>
        </div>
        <div class="wsl-com-actions">
          ${badge}
          ${button}
        </div>
      </div>`;
  }

  function renderWslComPorts(data) {
    const rows = Array.isArray(data.rows) ? data.rows : [];
    wslComRows = rows;
    const summary = $('#wsl-com-summary');
    if (summary) {
      const distro = data.distro ? `WSL 发行版 ${data.distro}` : 'WSL';
      summary.textContent = `${distro} · 发现 ${rows.length} 个 Windows COM 口`;
    }
    const list = $('#wsl-com-list');
    if (list) {
      list.innerHTML = rows.length
        ? rows.map(wslComRowHtml).join('')
        : '<div class="muted" style="font-size:11px;">未在 Windows 中找到 COM 串口。</div>';
    }
    const tty = $('#wsl-com-tty');
    if (tty) {
      const devices = data.ttyDevices || [];
      tty.textContent = devices.length
        ? `当前 WSL 串口节点：${devices.join('  ')}`
        : '当前 WSL 尚未出现 /dev/ttyUSB* 或 /dev/ttyACM* 节点。';
    }
  }

  async function refreshWslComPorts() {
    const seq = ++wslComRequestSeq;
    const refreshBtn = $('#btn-wsl-com-refresh');
    if (refreshBtn) refreshBtn.disabled = true;
    setWslComMessage('正在枚举 Windows COM 口和 usbipd-win 状态…', 'info');
    try {
      const data = await api('/api/wsl-com/ports');
      if (seq !== wslComRequestSeq) return;
      renderWslComPorts(data);
      setWslComMessage('');
    } catch (err) {
      if (seq !== wslComRequestSeq) return;
      wslComRows = [];
      const list = $('#wsl-com-list');
      if (list) list.innerHTML = '';
      const summary = $('#wsl-com-summary');
      if (summary) summary.textContent = '无法枚举 Windows COM 口';
      const tty = $('#wsl-com-tty');
      if (tty) tty.textContent = '';
      setWslComMessage(err.message || '枚举 Windows COM 口失败', 'error');
    } finally {
      if (seq === wslComRequestSeq && refreshBtn) refreshBtn.disabled = false;
    }
  }

  function bindWslComEvents() {
    const openers = [$('#btn-wsl-com-map'), $('#btn-wsl-com-map-serial')].filter(Boolean);
    if (openers.length === 0) return;
    openers.forEach((btn) => {
      btn.addEventListener('click', () => {
        openModal('modal-wsl-com');
        refreshWslComPorts();
      });
    });
    $('#btn-wsl-com-refresh')?.addEventListener('click', () => refreshWslComPorts());
    $('#wsl-com-list')?.addEventListener('click', async (event) => {
      const btn = event.target.closest('[data-wsl-attach]');
      if (!btn || btn.disabled) return;
      const busid = btn.dataset.wslAttach;
      const row = wslComRows.find((item) => item.usbipd?.busid === busid);
      if (!row) return;

      const comLabel = row.com || busid;
      const needsBind = row.action === 'bind_attach';
      const originalLabel = btn.textContent;
      btn.disabled = true;
      btn.textContent = needsBind ? '等待 UAC…' : '映射中…';
      setWslComMessage(
        needsBind
          ? `正在绑定 ${comLabel} 并映射到 WSL。请在 Windows 桌面弹出的 UAC 窗口点击“是”…`
          : `正在将 ${comLabel} 映射到 WSL…`,
        'info'
      );

      try {
        const res = await api('/api/wsl-com/attach', {
          method: 'POST',
          body: JSON.stringify({ busid }),
        });
        const newDevices = res.newDevices || [];
        const label = res.com || comLabel;
        if (res.alreadyAttached) {
          toast(`${label} 已经映射到 WSL`);
        } else if (newDevices.length) {
          toast(`${label} 已映射到 WSL：${newDevices.join(', ')}`);
        } else {
          toast(`${label} 已映射到 WSL`);
        }
        await refreshWslComPorts();
        await scanPorts();
        if (res.warning) {
          setWslComMessage(res.warning, 'warn');
        } else if (newDevices.length) {
          setWslComMessage(`映射成功：${newDevices.join(', ')}。请关闭本窗口并点击“+ 串口”选择该端口。`, 'success');
        } else if (res.alreadyAttached) {
          setWslComMessage(`${label} 之前已经映射到 WSL。`, 'success');
        } else {
          setWslComMessage(`${label} 已映射到 WSL。`, 'success');
        }
      } catch (err) {
        setWslComMessage(err.message || '映射失败', 'error');
        toast(err.message || '映射失败', true);
        btn.disabled = false;
        btn.textContent = originalLabel;
      }
    });
  }

  async function initWslComUi() {
    const buttons = [$('#btn-wsl-com-map'), $('#btn-wsl-com-map-serial')].filter(Boolean);
    if (buttons.length === 0) return;
    try {
      const status = await api('/api/wsl-com/status');
      if (!status.isWsl) return;
      const title = status.supported
        ? `通过 usbipd-win 将 Windows COM 映射到 WSL${status.distro ? `（${status.distro}）` : ''}`
        : status.message || '当前 WSL 环境缺少 Windows 互操作或 usbipd-win';
      buttons.forEach((btn) => {
        btn.classList.remove('hidden');
        btn.title = title;
      });
    } catch {
      // Older backend (404) or no WSL support: keep the button hidden.
    }
  }

  initEvents();
  bindWslComEvents();
  initWslComUi();
  connectWs();
})();
