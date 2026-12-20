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
    },
    sessions: new Map(), // id -> session object
    buffers: new Map(), // id -> array of entries
    cmdHistory: new Map(), // id -> string[]
    cmdHistIdx: new Map(), // id -> number
    paneFilters: new Map(), // id -> string
    paneTimestamps: new Map(), // id -> boolean
    paneDrafts: new Map(), // id -> string
    paneRawMode: new Map(), // id -> boolean
    xtermMap: new Map(), // id -> { term, fitAddon, resizeObs, atLineStart }
    activeSessionId: null,
    layout: 'tabs', // 'tabs' | 'split' | 'grid'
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
    const res = await fetch(path, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options,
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
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    state.ws = ws;

    ws.onopen = () => {
      $('#ws-indicator').classList.add('connected');
      $('#ws-label').textContent = 'Live';
    };

    ws.onclose = () => {
      $('#ws-indicator').classList.remove('connected');
      $('#ws-label').textContent = 'Reconnecting';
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

      state.sessions.clear();
      for (const s of payload.sessions || []) {
        state.sessions.set(s.id, s);
        if (!state.buffers.has(s.id)) state.buffers.set(s.id, []);
      }
      if (!state.activeSessionId && state.sessions.size > 0) {
        state.activeSessionId = Array.from(state.sessions.keys())[0];
      }

      renderSettingsMeta();
      renderProjects();
      renderSessions();
      renderGuardApprovals();
      renderPrompts();
      renderMcpActivity();
      renderJobHistory();
      renderChatAll();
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

    if (type === 'settings_updated') {
      state.settings = { ...state.settings, ...payload };
      renderSettingsMeta();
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
      box.textContent += payload.text;
      box.scrollTop = box.scrollHeight;
      return;
    }

    if (type === 'job_finished') {
      const ok = payload.status === 'success';
      $('#job-status-badge').textContent = ok ? `${payload.kind.toUpperCase()} OK` : `${payload.kind.toUpperCase()} FAIL (${payload.exitCode})`;
      $('#job-status-badge').className = `badge ${ok ? 'ok' : 'err'}`;
      state.jobs.unshift(payload);
      toast(ok ? `${payload.kind} completed` : `${payload.kind} failed (exit ${payload.exitCode})`, !ok);
      return;
    }

    if (type === 'guard_approval') {
      state.guardApprovals.unshift(payload);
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

    const macroList = $('#macro-list');
    macroList.innerHTML = (proj.macros || [])
      .map(
        (m) =>
          `<button class="macro-btn" data-cmd="${escapeHtml(m.cmd)}">${escapeHtml(m.label)}</button>`
      )
      .join('');
    macroList.querySelectorAll('.macro-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!state.activeSessionId) return toast('Open a session first', true);
        sendToSession(state.activeSessionId, btn.dataset.cmd);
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
          const endpoint =
            s.type.includes('serial')
              ? `${s.config.port} · ${s.config.baudRate}`
              : `${s.config.host}:${s.config.port}`;
          return `
            <div class="session-item ${isActive ? 'active' : ''}" data-sid="${escapeHtml(s.id)}">
              <span class="s-dot ${escapeHtml(s.status)}"></span>
              <div class="s-meta">
                <div class="s-name">${escapeHtml(s.name)}</div>
                <div class="s-sub">${escapeHtml(endpoint)} · RX ${formatBytes(s.rxBytes)}</div>
              </div>
              <button class="s-close" data-close-sid="${escapeHtml(s.id)}" title="Close session">&times;</button>
            </div>
          `;
        })
        .join('');

      list.querySelectorAll('.session-item').forEach((el) => {
        el.addEventListener('click', (e) => {
          if (e.target.dataset.closeSid) return;
          state.activeSessionId = el.dataset.sid;
          renderSessions();
          renderWorkspace();
        });
      });

      list.querySelectorAll('.s-close').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          await api(`/api/sessions/${btn.dataset.closeSid}`, { method: 'DELETE' });
        });
      });
    }

    // Tabbar
    const tabbar = $('#terminal-tabbar');
    tabbar.innerHTML = sessions
      .map(
        (s) => `
        <button class="term-tab ${s.id === state.activeSessionId ? 'active' : ''}" data-sid="${escapeHtml(s.id)}">
          <span class="s-dot ${escapeHtml(s.status)}"></span>
          <span>${escapeHtml(s.name)}</span>
        </button>
      `
      )
      .join('');
    tabbar.querySelectorAll('.term-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        state.activeSessionId = tab.dataset.sid;
        renderSessions();
        renderWorkspace();
      });
    });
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

  function formatEntryForXterm(entry, showTs, inst) {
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

    // Device stream: preserve native ANSI colors, highlight plain error/warn lines, inject ms timestamp at line starts
    const hasAnsi = /\x1b\[/.test(raw);
    let colorOpen = '';
    let colorClose = '';
    if (!hasAnsi) {
      if (/(ERROR|CRITICAL|Guru Meditation|HardFault|Kernel panic|FAIL|NACK|TIMEOUT)/i.test(raw)) {
        colorOpen = '\x1b[91m';
        colorClose = '\x1b[0m';
      } else if (/(\[WARN\]|WARNING)/i.test(raw)) {
        colorOpen = '\x1b[93m';
        colorClose = '\x1b[0m';
      }
    }

    if (!showTs) {
      inst.atLineStart = raw.endsWith('\n');
      return `${colorOpen}${raw}${colorClose}`;
    }

    const parts = raw.split('\r\n');
    let out = '';
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      const isLast = i === parts.length - 1;
      if (seg.length > 0) {
        if (inst.atLineStart) {
          out += tsPrefix;
          inst.atLineStart = false;
        }
        out += `${colorOpen}${seg}${colorClose}`;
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

    // Floating "Quote to AI" button when user selects text in terminal
    const floatBtn = document.createElement('button');
    floatBtn.type = 'button';
    floatBtn.className = 'btn btn-xs btn-primary xterm-quote-float hidden';
    floatBtn.textContent = 'Quote to AI';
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

      // Press Enter to Reconnect when disconnected or errored!
      if (s && (s.status === 'disconnected' || s.status === 'error')) {
        if (data === '\r' || data === '\n') {
          reconnectSession(sessionId);
        }
        return;
      }

      const isRaw = Boolean(state.paneRawMode.get(sessionId));
      if (isRaw) {
        if (data === '\x03') {
          sendToSession(sessionId, '', { control: 'ctrl-c' });
        } else if (data === '\x04') {
          sendToSession(sessionId, '', { control: 'ctrl-d' });
        } else if (data === '\r') {
          sendToSession(sessionId, '', { lineEnding: eol || '\r' });
        } else {
          sendToSession(sessionId, data, { lineEnding: '' });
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
  function getVisibleSessions() {
    const all = Array.from(state.sessions.values());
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

  function renderWorkspace() {
    disposeAllXterms();
    const ws = $('#terminal-workspace');
    ws.className = `terminal-workspace layout-${state.layout}`;
    const visible = getVisibleSessions();

    if (visible.length === 0) {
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

    ws.innerHTML = visible.map((s) => buildPaneHtml(s)).join('');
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
    const isRaw = Boolean(state.paneRawMode.get(s.id));
    const filterVal = state.paneFilters.get(s.id) || '';
    const isDown = s.status === 'disconnected' || s.status === 'error';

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
            <button class="btn btn-xs btn-warn ${isDown ? '' : 'hidden'}" data-reconnect="${escapeHtml(s.id)}" title="Reconnect (or press Enter in terminal)">Reconnect</button>
            <input class="term-search" data-filter="${escapeHtml(s.id)}" type="text" placeholder="Filter..." value="${escapeHtml(filterVal)}" />
            <button class="btn btn-xs btn-ghost" data-quote="${escapeHtml(s.id)}" title="Quote selected text (or recent logs) to AI Chat">Quote</button>
            <button class="btn btn-xs ${isRaw ? 'btn-primary' : 'btn-ghost'}" data-raw="${escapeHtml(s.id)}" title="Raw mode: send every keystroke immediately (U-Boot/vi/menuconfig)">Raw</button>
            <button class="btn btn-xs ${showTs ? 'btn-secondary' : 'btn-ghost'}" data-ts="${escapeHtml(s.id)}" title="Toggle millisecond timestamps (HH:mm:ss.SSS)">Time</button>
            <button class="btn btn-xs btn-ghost" data-export="${escapeHtml(s.id)}" title="Export log">Export</button>
            <button class="btn btn-xs btn-ghost" data-clear="${escapeHtml(s.id)}" title="Clear log">Clear</button>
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
          <button type="submit" class="btn btn-xs btn-primary">Send</button>
        </form>
      </section>
    `;
  }

  function updatePaneHeaderStatus(sessionId) {
    const s = state.sessions.get(sessionId);
    if (!s) return;
    const dot = document.querySelector(`[data-dot="${sessionId}"]`);
    if (dot) dot.className = `s-dot ${s.status}`;
    const recBtn = document.querySelector(`[data-reconnect="${sessionId}"]`);
    if (recBtn) {
      const isDown = s.status === 'disconnected' || s.status === 'error';
      recBtn.classList.toggle('hidden', !isDown);
    }
    const baudSel = document.querySelector(`[data-pane-baud="${sessionId}"]`);
    if (baudSel && s.config?.baudRate) {
      baudSel.value = String(s.config.baudRate);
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
    let batch = '';
    for (const e of filtered) {
      batch += formatEntryForXterm(e, showTs, inst);
    }
    if (batch) inst.term.write(batch);
  }

  function appendEntryToPane(sessionId, entry) {
    const inst = state.xtermMap.get(sessionId);
    if (!inst) return;
    const filter = (state.paneFilters.get(sessionId) || '').toLowerCase();
    if (filter && !stripAnsi(entry.text).toLowerCase().includes(filter)) return;
    const showTs = isShowTs(sessionId);
    inst.term.write(formatEntryForXterm(entry, showTs, inst));
  }

  async function reconnectSession(sessionId) {
    try {
      await api(`/api/sessions/${sessionId}/reconnect`, { method: 'POST' });
      toast('Reconnecting...');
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

    pane.querySelector(`[data-reconnect="${sessionId}"]`)?.addEventListener('click', () => {
      reconnectSession(sessionId);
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
    filterInput?.addEventListener('input', (e) => {
      state.paneFilters.set(sessionId, e.target.value);
      renderPaneLog(sessionId);
    });

    pane.querySelector(`[data-quote="${sessionId}"]`)?.addEventListener('click', () => {
      quoteSessionToChat(sessionId);
    });

    pane.querySelector(`[data-raw="${sessionId}"]`)?.addEventListener('click', (e) => {
      const next = !state.paneRawMode.get(sessionId);
      state.paneRawMode.set(sessionId, next);
      e.currentTarget.className = `btn btn-xs ${next ? 'btn-primary' : 'btn-ghost'}`;
      if (next) state.paneDrafts.set(sessionId, '');
      state.xtermMap.get(sessionId)?.term.focus();
      toast(next ? 'Raw mode ON: keystrokes sent immediately' : 'Line mode ON: press Enter to send');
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
      const text = entries
        .map((e) => `[${new Date(e.ts).toISOString()}] [${e.source.toUpperCase()}] ${stripAnsi(e.text)}`)
        .join('');
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `boardpilot-${sessionId}.log`;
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
      if (s && (s.status === 'disconnected' || s.status === 'error')) {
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
          <input id="guard-reply-note" type="text" placeholder="Optional note..." />
          <button id="btn-guard-allow" class="btn btn-sm btn-danger">Allow &amp; Execute</button>
          <button id="btn-guard-reject" class="btn btn-sm btn-secondary">Reject</button>
        </div>
      `;
      $('#btn-guard-allow').addEventListener('click', async () => {
        const note = $('#guard-reply-note').value;
        await api(`/api/guard/approvals/${g.id}/resolve`, {
          method: 'POST',
          body: JSON.stringify({ approved: true, note }),
        });
        toast('Command approved and executing');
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
  async function loadMcpInfo() {
    try {
      const info = await api('/api/mcp/info');
      state.mcpInfo = info;
      $('#mcp-http-url').textContent = `${info.serverUrl}/mcp`;
      $('#mcp-stdio-entry').textContent = info.mcpEntry;
      $('#codex-config-pre').textContent = info.codexToml;
      $('#antigravity-config-pre').textContent = info.antigravityJson;
      state.mcpActivity = info.activity || [];
      renderMcpActivity();
    } catch (err) {
      console.error(err);
    }
  }

  function renderMcpActivity() {
    const el = $('#mcp-activity-list');
    if (!state.mcpActivity || state.mcpActivity.length === 0) {
      el.innerHTML = '<div class="muted">Waiting for Codex / Antigravity MCP calls...</div>';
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

  function addQuoteToChat({ label, content }) {
    if (!content || !String(content).trim()) return;
    state.chat.pendingQuotes.push({
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      label: String(label || 'Context'),
      content: String(content).trim(),
    });
    renderChatQuotes();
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
      el.innerHTML = '<span class="muted" style="font-size:10px;">Select terminal output to quote context…</span>';
      return;
    }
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

  function renderChatModels(providerId, selectedModel) {
    const sel = $('#chat-model-select');
    if (!sel) return;
    const prov = state.chat.providers?.[providerId];
    const models = prov?.models || [{ id: '', label: 'Auto (CLI default)' }];
    const hasSelected = models.some((m) => m.id === selectedModel);
    const list =
      selectedModel && !hasSelected
        ? [...models, { id: selectedModel, label: `${selectedModel} (custom)` }]
        : models;

    sel.innerHTML =
      list
        .map(
          (m) =>
            `<option value="${escapeHtml(m.id)}" ${m.id === (selectedModel || '') ? 'selected' : ''}>${escapeHtml(m.label)}</option>`
        )
        .join('') + `<option value="__custom__">Custom model…</option>`;
  }

  function renderChatStatus() {
    const bar = $('#chat-provider-status');
    const p = state.chat.providers;
    if (!bar || !p) return;
    const agyCls = p.agy?.available ? 'ok' : 'miss';
    const codexCls = p.codex?.available ? 'ok' : 'miss';
    const linked = p.mcpLinked?.agy || p.mcpLinked?.codex;
    bar.innerHTML = `
      <span class="cli-pill ${agyCls}" title="${escapeHtml(p.agy?.binary || p.agy?.authHint || '')}">agy: ${p.agy?.available ? 'ready' : 'not found'}</span>
      <span class="cli-pill ${codexCls}" title="${escapeHtml(p.codex?.binary || p.codex?.authHint || '')}">codex: ${p.codex?.available ? 'ready' : 'not found'}</span>
      ${linked ? '<span class="cli-pill ok">MCP auto-linked</span>' : ''}
    `;

    // Show WSL box when running on Windows with WSL distros
    const wslBox = $('#chat-wsl-box');
    const t = getActiveChatThread();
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
          <div style="font-size:13px;color:var(--text);font-weight:600;">Direct Embedded AI Chat</div>
          <div class="muted">Reuses your local signed-in Antigravity (agy) or Codex (codex) account — no API key needed. Highlight any terminal output to quote it here.</div>
          <div class="chat-quick-prompts">
            <button type="button" class="chat-quick-btn" data-quick-prompt="Analyze the current serial logs, identify the root cause in the project code, fix it, rebuild/flash and verify boot.">⚡ Diagnose serial error, patch code &amp; verify</button>
            <button type="button" class="chat-quick-btn" data-quick-prompt="Inspect the project build &amp; flash instructions (including any U-Boot/TFTP commands) and summarize how to build and flash this board.">🔍 Inspect project board, build &amp; U-Boot/TFTP flow</button>
            <button type="button" class="chat-quick-btn" data-quick-prompt="Read the latest serial logs and check if there are any panics, watchdogs, or peripheral errors. Decode any crash backtrace with addr2line.">🩺 Analyze logs &amp; decode crash backtrace</button>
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
          ? 'YOU'
          : `${(m.provider || 'ai').toUpperCase()}${m.model && m.model !== 'auto' ? ` · ${m.model}` : ''}`;
        const statusStr = m.status === 'streaming' ? 'streaming…' : formatTimeMs(m.ts);
        return `
          <div class="chat-msg ${isUser ? 'user' : 'assistant'} ${errCls}">
            <div class="chat-msg-head">
              <span>${escapeHtml(headLeft)}</span>
              <span>${escapeHtml(statusStr)}</span>
            </div>
            ${quotesHtml}
            ${toolsHtml}
            <div data-chat-body="${escapeHtml(m.id)}">${escapeHtml(m.text || (m.status === 'streaming' ? 'Thinking…' : ''))}</div>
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
            `<option value="${escapeHtml(t.id)}" ${t.id === state.chat.activeThreadId ? 'selected' : ''}>${escapeHtml(t.title)} (${t.messages?.length || 0})</option>`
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

    $$('.seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.layout = btn.dataset.layout;
        $$('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
        renderWorkspace();
      });
    });

    $('#btn-toggle-drawer').addEventListener('click', () => {
      $('#inspector-drawer').classList.toggle('collapsed');
      setTimeout(() => {
        for (const inst of state.xtermMap.values()) {
          try {
            inst.fitAddon?.fit();
          } catch {
            // ignore
          }
        }
      }, 60);
    });

    $$('.itab').forEach((tab) => {
      tab.addEventListener('click', () => switchInspectorTab(tab.dataset.tab));
    });

    $('#btn-add-serial').addEventListener('click', openSerialModal);
    $('#btn-add-telnet').addEventListener('click', () => openModal('modal-telnet'));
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

    $('#btn-rescan-ports').addEventListener('click', scanPorts);
    $('#btn-quick-build').addEventListener('click', runBuild);
    $('#btn-quick-flash').addEventListener('click', runFlash);
    $('#btn-quick-verify').addEventListener('click', runVerify);
    $('#btn-panel-build').addEventListener('click', runBuild);
    $('#btn-panel-flash').addEventListener('click', runFlash);
    $('#btn-panel-verify').addEventListener('click', runVerify);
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
      try {
        await api('/api/chat/threads', {
          method: 'POST',
          body: JSON.stringify({
            provider: $('#chat-provider-select')?.value || undefined,
            model: $('#chat-model-select')?.value === '__custom__' ? '' : $('#chat-model-select')?.value || '',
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
        const entered = window.prompt('Enter model ID (e.g. gemini-4-neon, gpt-5.4, o3):', t.model || '');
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
        toast('Re-scanned local agy/codex CLIs & linked MCP');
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

    $('#btn-copy-codex').addEventListener('click', () => {
      navigator.clipboard?.writeText($('#codex-config-pre').textContent);
      toast('Copied Codex MCP config');
    });

    $('#btn-copy-antigravity').addEventListener('click', () => {
      navigator.clipboard?.writeText($('#antigravity-config-pre').textContent);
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
  }

  initEvents();
  connectWs();
})();
