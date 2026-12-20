'use strict';

(() => {
  const state = {
    projects: [],
    activeProjectId: null,
    sessions: new Map(), // id -> session object
    buffers: new Map(), // id -> array of entries
    cmdHistory: new Map(), // id -> string[]
    cmdHistIdx: new Map(), // id -> number
    paneFilters: new Map(), // id -> string
    paneTimestamps: new Map(), // id -> boolean
    paneDrafts: new Map(), // id -> string
    paneRawMode: new Map(), // id -> boolean
    activeSessionId: null,
    layout: 'tabs', // 'tabs' | 'split' | 'grid'
    prompts: [],
    jobs: [],
    mcpActivity: [],
    mcpInfo: null,
    selectedFilePath: null,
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
    toast._t = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  function playAlertTone() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(660, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.14);
      gain.gain.setValueAtTime(0.08, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.26);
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

  function formatTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    return d.toTimeString().slice(0, 8);
  }

  function formatBytes(n) {
    if (!n) return '0 B';
    if (n < 1024) return `${n} B`;
    return `${(n / 1024).toFixed(1)} KB`;
  }

  function getActiveProject() {
    return state.projects.find((p) => p.id === state.activeProjectId) || state.projects[0] || null;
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
      state.prompts = payload.prompts || [];
      state.jobs = payload.jobs || [];
      state.mcpActivity = payload.mcpActivity || [];

      state.sessions.clear();
      for (const s of payload.sessions || []) {
        state.sessions.set(s.id, s);
        if (!state.buffers.has(s.id)) state.buffers.set(s.id, []);
      }
      if (!state.activeSessionId && state.sessions.size > 0) {
        state.activeSessionId = Array.from(state.sessions.keys())[0];
      }

      renderProjects();
      renderSessions();
      renderPrompts();
      renderMcpActivity();
      renderJobHistory();
      renderWorkspace();

      // Hydrate existing buffers
      for (const s of state.sessions.values()) {
        api(`/api/sessions/${s.id}/read?maxEntries=400`)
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

    if (type === 'session_updated') {
      const existed = state.sessions.has(payload.id);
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
      if (buf.length > 1500) buf.splice(0, buf.length - 1500);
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

    if (type === 'user_prompt') {
      state.prompts.unshift(payload);
      renderPrompts();
      playAlertTone();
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
      bindPaneEvents(s.id);
      renderPaneLog(s.id);
    });
  }

  function buildPaneHtml(s) {
    const isSerial = s.type.includes('serial');
    const endpoint = isSerial
      ? `${s.config.port} @ ${s.config.baudRate}`
      : `${s.config.host}:${s.config.port}`;
    const showTs = Boolean(state.paneTimestamps.get(s.id));
    const isRaw = Boolean(state.paneRawMode.get(s.id));
    const filterVal = state.paneFilters.get(s.id) || '';
    const draftVal = state.paneDrafts.get(s.id) || '';

    return `
      <section class="term-pane ${s.id === state.activeSessionId ? 'focused' : ''}" data-pane-id="${escapeHtml(s.id)}">
        <div class="term-head">
          <div class="term-title-group">
            <span class="s-dot ${escapeHtml(s.status)}" data-dot="${escapeHtml(s.id)}"></span>
            <span class="type-badge ${isSerial ? 'serial' : 'telnet'}">${isSerial ? 'SERIAL' : 'TELNET'}</span>
            <span class="term-name">${escapeHtml(s.name)}</span>
            <span class="term-endpoint">${escapeHtml(endpoint)}</span>
          </div>
          <div class="term-tools">
            <input class="term-search" data-filter="${escapeHtml(s.id)}" type="text" placeholder="Filter..." value="${escapeHtml(filterVal)}" />
            <button class="btn btn-xs ${isRaw ? 'btn-primary' : 'btn-ghost'}" data-raw="${escapeHtml(s.id)}" title="Raw mode: send every keystroke immediately (for U-Boot/vi/menus)">Raw</button>
            <button class="btn btn-xs ${showTs ? 'btn-secondary' : 'btn-ghost'}" data-ts="${escapeHtml(s.id)}" title="Toggle timestamps">Time</button>
            <button class="btn btn-xs btn-ghost" data-export="${escapeHtml(s.id)}" title="Export log">Export</button>
            <button class="btn btn-xs btn-ghost" data-clear="${escapeHtml(s.id)}" title="Clear log">Clear</button>
          </div>
        </div>
        <div class="term-log" data-log="${escapeHtml(s.id)}" tabindex="0" role="textbox" aria-label="Interactive terminal ${escapeHtml(s.name)}" title="Click here and type directly (Enter to send, or enable Raw for char-by-char)">
          <div class="term-log-content" data-log-content="${escapeHtml(s.id)}"></div><span class="term-live-line" data-live-line="${escapeHtml(s.id)}"><span class="term-live-text" data-live-text="${escapeHtml(s.id)}">${escapeHtml(draftVal)}</span><span class="term-cursor" aria-hidden="true"></span></span>
        </div>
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
          <input class="term-input" data-input="${escapeHtml(s.id)}" type="text" placeholder="Click terminal above to type directly, or send here..." autocomplete="off" />
          <button type="submit" class="btn btn-xs btn-primary">Send</button>
        </form>
      </section>
    `;
  }

  function updatePaneHeaderStatus(sessionId) {
    const s = state.sessions.get(sessionId);
    const dot = document.querySelector(`[data-dot="${sessionId}"]`);
    if (dot && s) dot.className = `s-dot ${s.status}`;
  }

  function updatePaneDraft(sessionId, text) {
    state.paneDrafts.set(sessionId, text);
    const liveEl = document.querySelector(`[data-live-text="${sessionId}"]`);
    if (liveEl) liveEl.textContent = text;
    const logEl = document.querySelector(`[data-log="${sessionId}"]`);
    if (logEl) logEl.scrollTop = logEl.scrollHeight;
  }

  function formatEntryHtml(entry, showTs) {
    const clean = stripAnsi(entry.text);
    const cls = ['log-line', `src-${entry.source}`];
    if (entry.source === 'device' || entry.source === 'system') {
      if (/(ERROR|CRITICAL|Guru Meditation|HardFault|Kernel panic|FAIL|NACK|TIMEOUT)/i.test(clean)) {
        cls.push('lvl-error');
      } else if (/(\[WARN\]|WARNING)/i.test(clean)) {
        cls.push('lvl-warn');
      }
    }
    const tsHtml = showTs ? `<span class="log-tag ts">${formatTime(entry.ts)}</span>` : '';
    const srcTag =
      entry.source === 'ai'
        ? `<span class="log-tag ai">AI</span>`
        : entry.source === 'user'
          ? `<span class="log-tag user">USER</span>`
          : '';
    return `<span class="${cls.join(' ')}">${tsHtml}${srcTag}${escapeHtml(clean)}</span>`;
  }

  function renderPaneLog(sessionId) {
    const logEl = document.querySelector(`[data-log="${sessionId}"]`);
    const contentEl = document.querySelector(`[data-log-content="${sessionId}"]`);
    if (!logEl || !contentEl) return;
    const entries = state.buffers.get(sessionId) || [];
    const filter = (state.paneFilters.get(sessionId) || '').toLowerCase();
    const showTs = Boolean(state.paneTimestamps.get(sessionId));
    const filtered = filter
      ? entries.filter((e) => stripAnsi(e.text).toLowerCase().includes(filter))
      : entries;
    contentEl.innerHTML = filtered.map((e) => formatEntryHtml(e, showTs)).join('');
    logEl.scrollTop = logEl.scrollHeight;
  }

  function appendEntryToPane(sessionId, entry) {
    const logEl = document.querySelector(`[data-log="${sessionId}"]`);
    const contentEl = document.querySelector(`[data-log-content="${sessionId}"]`);
    if (!logEl || !contentEl) return;
    const filter = (state.paneFilters.get(sessionId) || '').toLowerCase();
    if (filter && !stripAnsi(entry.text).toLowerCase().includes(filter)) return;
    const nearBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 60;
    const showTs = Boolean(state.paneTimestamps.get(sessionId));
    contentEl.insertAdjacentHTML('beforeend', formatEntryHtml(entry, showTs));
    if (nearBottom) logEl.scrollTop = logEl.scrollHeight;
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

    const filterInput = pane.querySelector(`[data-filter="${sessionId}"]`);
    filterInput?.addEventListener('input', (e) => {
      state.paneFilters.set(sessionId, e.target.value);
      renderPaneLog(sessionId);
    });

    pane.querySelector(`[data-raw="${sessionId}"]`)?.addEventListener('click', (e) => {
      const next = !state.paneRawMode.get(sessionId);
      state.paneRawMode.set(sessionId, next);
      e.currentTarget.className = `btn btn-xs ${next ? 'btn-primary' : 'btn-ghost'}`;
      if (next) updatePaneDraft(sessionId, '');
      pane.querySelector(`[data-log="${sessionId}"]`)?.focus();
      toast(next ? 'Raw mode ON: keystrokes sent immediately' : 'Line mode ON: press Enter to send');
    });

    pane.querySelector(`[data-ts="${sessionId}"]`)?.addEventListener('click', (e) => {
      const next = !state.paneTimestamps.get(sessionId);
      state.paneTimestamps.set(sessionId, next);
      e.currentTarget.className = `btn btn-xs ${next ? 'btn-secondary' : 'btn-ghost'}`;
      renderPaneLog(sessionId);
    });

    pane.querySelector(`[data-clear="${sessionId}"]`)?.addEventListener('click', () => {
      api(`/api/sessions/${sessionId}/clear`, { method: 'POST' });
    });

    pane.querySelector(`[data-export="${sessionId}"]`)?.addEventListener('click', () => {
      const entries = state.buffers.get(sessionId) || [];
      const text = entries.map((e) => `[${new Date(e.ts).toISOString()}] [${e.source}] ${stripAnsi(e.text)}`).join('');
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

    // Direct interactive typing inside the center terminal box
    const logEl = pane.querySelector(`[data-log="${sessionId}"]`);
    logEl?.addEventListener('click', () => {
      const sel = window.getSelection();
      if (sel && sel.toString().length > 0) return; // allow text selection/copy
      logEl.focus();
    });

    logEl?.addEventListener('paste', (e) => {
      e.preventDefault();
      const text = (e.clipboardData || window.clipboardData)?.getData('text') || '';
      if (!text) return;
      const eol = pane.querySelector(`[data-eol="${sessionId}"]`)?.value ?? '\r\n';
      if (state.paneRawMode.get(sessionId)) {
        sendToSession(sessionId, text, { lineEnding: '' });
        return;
      }
      if (/[\r\n]/.test(text)) {
        const lines = text.replace(/\r\n/g, '\n').split('\n');
        const currentDraft = state.paneDrafts.get(sessionId) || '';
        lines[0] = currentDraft + lines[0];
        const last = lines.pop();
        for (const line of lines) {
          sendToSession(sessionId, line, { lineEnding: eol });
        }
        updatePaneDraft(sessionId, last || '');
      } else {
        updatePaneDraft(sessionId, (state.paneDrafts.get(sessionId) || '') + text);
      }
    });

    logEl?.addEventListener('keydown', (e) => {
      if (e.isComposing) return;

      // Allow browser copy when text is selected (Cmd+C / Ctrl+C)
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c') {
        const sel = window.getSelection();
        if (sel && sel.toString().length > 0) return;
        if (e.ctrlKey) {
          e.preventDefault();
          updatePaneDraft(sessionId, '');
          sendToSession(sessionId, '', { control: 'ctrl-c' });
          return;
        }
      }

      // Allow Cmd+V / Ctrl+V paste and Cmd+A / Cmd+R / Cmd+L browser shortcuts
      if (e.metaKey) return;

      if (e.ctrlKey && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        sendToSession(sessionId, '', { control: 'ctrl-d' });
        return;
      }

      if (e.ctrlKey && e.key.toLowerCase() === 'v') return;

      const isRaw = Boolean(state.paneRawMode.get(sessionId));
      const eol = pane.querySelector(`[data-eol="${sessionId}"]`)?.value ?? '\r\n';

      if (isRaw) {
        if (e.key === 'Enter') {
          e.preventDefault();
          sendToSession(sessionId, '', { lineEnding: eol || '\r' });
        } else if (e.key === 'Backspace') {
          e.preventDefault();
          sendToSession(sessionId, '\x7f', { lineEnding: '' });
        } else if (e.key === 'Tab') {
          e.preventDefault();
          sendToSession(sessionId, '\t', { lineEnding: '' });
        } else if (e.key === 'Escape') {
          e.preventDefault();
          sendToSession(sessionId, '\x1b', { lineEnding: '' });
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          sendToSession(sessionId, '\x1b[A', { lineEnding: '' });
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          sendToSession(sessionId, '\x1b[B', { lineEnding: '' });
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          sendToSession(sessionId, '\x1b[C', { lineEnding: '' });
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          sendToSession(sessionId, '\x1b[D', { lineEnding: '' });
        } else if (e.key.length === 1 && !e.ctrlKey && !e.altKey) {
          e.preventDefault();
          sendToSession(sessionId, e.key, { lineEnding: '' });
        }
        return;
      }

      // Line mode (default): live inline draft at cursor, Enter to send
      const draft = state.paneDrafts.get(sessionId) || '';
      const hist = state.cmdHistory.get(sessionId) || [];

      if (e.key === 'Enter') {
        e.preventDefault();
        sendToSession(sessionId, draft, { lineEnding: eol });
        if (draft) {
          if (hist[hist.length - 1] !== draft) hist.push(draft);
          state.cmdHistory.set(sessionId, hist);
          state.cmdHistIdx.set(sessionId, hist.length);
        }
        updatePaneDraft(sessionId, '');
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        if (draft.length > 0) updatePaneDraft(sessionId, draft.slice(0, -1));
      } else if (e.key === 'Escape') {
        e.preventDefault();
        updatePaneDraft(sessionId, '');
      } else if (e.key === 'Tab') {
        e.preventDefault();
        updatePaneDraft(sessionId, draft + '\t');
      } else if (e.key === 'ArrowUp' && hist.length > 0) {
        e.preventDefault();
        let idx = state.cmdHistIdx.has(sessionId) ? state.cmdHistIdx.get(sessionId) : hist.length;
        idx = Math.max(0, idx - 1);
        state.cmdHistIdx.set(sessionId, idx);
        updatePaneDraft(sessionId, hist[idx] || '');
      } else if (e.key === 'ArrowDown' && hist.length > 0) {
        e.preventDefault();
        let idx = state.cmdHistIdx.has(sessionId) ? state.cmdHistIdx.get(sessionId) : hist.length;
        idx = Math.min(hist.length, idx + 1);
        state.cmdHistIdx.set(sessionId, idx);
        updatePaneDraft(sessionId, hist[idx] || '');
      } else if (e.key.length === 1 && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        updatePaneDraft(sessionId, draft + e.key);
      }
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
      if (res.analysis) {
        renderDiagnostics(res.analysis);
      }
    } catch (err) {
      toast(err.message, true);
    }
  }

  // ===== Diagnostics =====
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

    $$('.seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.layout = btn.dataset.layout;
        $$('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
        renderWorkspace();
      });
    });

    $('#btn-toggle-drawer').addEventListener('click', () => {
      $('#inspector-drawer').classList.toggle('collapsed');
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
    $('#btn-refresh-files').addEventListener('click', loadFiles);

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
      try {
        const s = await api('/api/sessions/serial', {
          method: 'POST',
          body: JSON.stringify({
            name: $('#serial-name').value.trim() || undefined,
            port,
            baudRate: Number($('#serial-baud').value),
            dataBits: Number($('#serial-databits').value),
            parity: $('#serial-parity').value,
            stopBits: Number($('#serial-stopbits').value),
          }),
        });
        state.activeSessionId = s.id;
        closeModal('modal-serial');
        toast(`Opened ${s.name}`);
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

    let fbState = { currentPath: '', parentPath: null, homePath: '' };

    async function loadFolderBrowser(targetPath = '') {
      const box = $('#folder-browser');
      box.classList.remove('hidden');
      try {
        const q = targetPath ? `?path=${encodeURIComponent(targetPath)}` : '';
        const res = await api(`/api/fs/browse${q}`);
        fbState = res;
        $('#fb-path').textContent = res.currentPath;
        $('#fb-up').disabled = !res.parentPath;
        const list = $('#fb-list');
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
            btn.addEventListener('click', () => loadFolderBrowser(btn.dataset.dir));
          });
        }
      } catch (err) {
        toast(err.message, true);
      }
    }

    $('#btn-browse-folder').addEventListener('click', () => {
      const box = $('#folder-browser');
      if (!box.classList.contains('hidden')) {
        box.classList.add('hidden');
      } else {
        loadFolderBrowser($('#proj-root').value.trim());
      }
    });

    $('#fb-home').addEventListener('click', () => loadFolderBrowser(fbState.homePath || ''));
    $('#fb-up').addEventListener('click', () => {
      if (fbState.parentPath) loadFolderBrowser(fbState.parentPath);
    });
    $('#fb-select').addEventListener('click', () => {
      if (!fbState.currentPath) return;
      $('#proj-root').value = fbState.currentPath;
      if (!$('#proj-name').value.trim()) {
        const parts = fbState.currentPath.split(/[/\\]/).filter(Boolean);
        $('#proj-name').value = parts[parts.length - 1] || '';
      }
      $('#folder-browser').classList.add('hidden');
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
  }

  initEvents();
  connectWs();
})();
