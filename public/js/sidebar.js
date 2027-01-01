import { state, runtime, CONN_HISTORY_KEY } from './state.js';
import { $, escapeHtml, formatBytes, api, toast, getActiveProject, openModal } from './core.js';
import { renderWorkspace, sendToSession, toggleSessionConnection, closeSessionTab } from './terminal.js';

export function scheduleRxFlush(sessionId) {
  runtime.dirtyRxSessions.add(sessionId);
  if (runtime.rxFlushTimer) return;
  runtime.rxFlushTimer = setTimeout(() => {
    runtime.rxFlushTimer = null;
    for (const sid of runtime.dirtyRxSessions) {
      const s = state.sessions.get(sid);
      if (!s || s.status === 'disconnected' || s.status === 'paused' || s.status === 'error') continue;
      const el = document.querySelector(`[data-sid-rx="${CSS.escape ? CSS.escape(sid) : sid}"]`);
      if (el) el.textContent = ` · RX ${formatBytes(s.rxBytes)}`;
    }
    runtime.dirtyRxSessions.clear();
  }, 250);
}

export function renderProjects() {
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

export function migrateLegacyLocalMacros(proj) {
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

export function decodeMacroEol(code, sessionId) {
  if (code === undefined || code === null) {
    const isRaw = sessionId && state.paneRawMode.has(sessionId) ? state.paneRawMode.get(sessionId) : true;
    return isRaw ? '\r' : '\r\n';
  }
  if (code === 'LF' || code === '\n') return '\n';
  if (code === 'CR' || code === '\r') return '\r';
  if (code === 'NONE' || code === '') return '';
  return '\r\n';
}

export function encodeMacroEol(eol) {
  if (eol === '\n' || eol === 'LF') return 'LF';
  if (eol === '\r' || eol === 'CR') return 'CR';
  if (eol === '' || eol === 'NONE') return 'NONE';
  return 'CRLF';
}

export async function saveProjectMacros(macros) {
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

export async function runQuickMacro(m) {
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

export function openMacroModal(editIdx = -1, prefill = null) {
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

export function renderMacros(proj) {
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

export function loadConnHistory() {
  try {
    const list = JSON.parse(localStorage.getItem(CONN_HISTORY_KEY) || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function saveConnHistory(list) {
  localStorage.setItem(CONN_HISTORY_KEY, JSON.stringify(list.slice(0, 12)));
}

export function connHistoryKeyForSession(s) {
  if (!s || !s.config) return '';
  if (s.type.includes('serial')) return `serial:${s.config.port}`;
  return `telnet:${s.config.host}:${s.config.port}`;
}

export function recordConnHistory(s) {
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

export async function connectFromHistory(item) {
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

export function renderConnHistory() {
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
export function renderSessions() {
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


export async function scanPorts() {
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

export function openSerialModal() {
  openModal('modal-serial');
  scanPorts();
}

