import { state, runtime, hooks, BAUD_OPTIONS } from './state.js';
import { $, $$, escapeHtml, copyToClipboard, stripAnsi, formatTimeMs, api, toast, isShowTs, openModal, getActiveProject } from './core.js';
import { formatEntryForXterm } from './terminal-format.js';
import { renderTimelineView } from './timeline.js';
import { addQuoteToChat, quoteSessionToChat } from './chat.js';
import { openHighlightsModal, openTransferModal } from './inspector.js';

export function scheduleFitAllTerminals() {
  if (runtime.fitAllRaf) return;
  runtime.fitAllRaf = requestAnimationFrame(() => {
    runtime.fitAllRaf = 0;
    fitAllTerminals();
  });
}

// ===== xterm.js Lifecycle =====
export function disposeXterm(sessionId) {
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

export function disposeAllXterms() {
  for (const id of Array.from(state.xtermMap.keys())) {
    disposeXterm(id);
  }
}


export function mountXterm(sessionId, container) {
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
export function getOrderedSessions() {
  const ids = Array.from(state.sessions.keys());
  const validOrder = state.sessionOrder.filter((id) => state.sessions.has(id));
  for (const id of ids) {
    if (!validOrder.includes(id)) validOrder.push(id);
  }
  state.sessionOrder = validOrder;
  return validOrder.map((id) => state.sessions.get(id)).filter(Boolean);
}

export function getVisibleSessions() {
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

export function fitAllTerminals() {
  for (const inst of state.xtermMap.values()) {
    try {
      inst.fitAddon?.fit();
    } catch {
      // ignore
    }
  }
}

export function syncSplitControls() {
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

export function attachWorkspaceResizer(handle, axis, onRatioChange, onReset) {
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

export function renderWorkspace() {
  const ws = $('#terminal-workspace');
  ws.className = `terminal-workspace layout-${state.layout}`;
  ws.style.gridTemplateColumns = '';
  ws.style.gridTemplateRows = '';
  syncSplitControls();
  hooks.syncTimelineSubscription();

  if (state.layout === 'timeline') {
    if (runtime.mountedLayoutMode !== 'timeline') {
      runtime.pendingTermWrites.clear();
      disposeAllXterms();
      runtime.mountedLayoutMode = 'timeline';
    }
    renderTimelineView();
    return;
  }

  if (runtime.timelineFlushRaf) {
    cancelAnimationFrame(runtime.timelineFlushRaf);
    runtime.timelineFlushRaf = 0;
  }
  runtime.pendingTimelineRows = [];

  const visible = getVisibleSessions();

  if (visible.length === 0) {
    runtime.pendingTermWrites.clear();
    disposeAllXterms();
    runtime.mountedLayoutMode = 'empty';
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
    $('#empty-open-serial')?.addEventListener('click', hooks.openSerialModal);
    $('#empty-open-telnet')?.addEventListener('click', () => openModal('modal-telnet'));
    return;
  }

  if (state.layout === 'tabs') {
    const active = visible[0];
    if (runtime.mountedLayoutMode !== 'tabs') {
      runtime.pendingTermWrites.clear();
      disposeAllXterms();
      ws.innerHTML = '';
      runtime.mountedLayoutMode = 'tabs';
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

  runtime.pendingTermWrites.clear();
  disposeAllXterms();
  runtime.mountedLayoutMode = state.layout;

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

export function buildBaudSelectHtml(s) {
  const cur = Number(s.config.baudRate || 115200);
  const list = BAUD_OPTIONS.includes(cur) ? BAUD_OPTIONS : [...BAUD_OPTIONS, cur].sort((a, b) => a - b);
  return `<select class="pane-baud-select" data-pane-baud="${escapeHtml(s.id)}" title="Switch baud rate on the fly">
    ${list.map((b) => `<option value="${b}" ${b === cur ? 'selected' : ''}>${b}</option>`).join('')}
  </select>`;
}

export function buildPaneHtml(s) {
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


export function updatePaneHeaderStatus(sessionId) {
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

export function renderPaneLog(sessionId) {
  const inst = state.xtermMap.get(sessionId);
  if (!inst) return;
  const entries = state.buffers.get(sessionId) || [];
  const filter = (state.paneFilters.get(sessionId) || '').toLowerCase();
  const showTs = isShowTs(sessionId);
  const filtered = filter
    ? entries.filter((e) => stripAnsi(e.text).toLowerCase().includes(filter))
    : entries;

  runtime.pendingTermWrites.delete(sessionId);
  inst.term.reset();
  inst.atLineStart = true;
  inst.hexOffset = 0;
  let batch = '';
  for (const e of filtered) {
    batch += formatEntryForXterm(e, showTs, inst, sessionId);
  }
  if (batch) inst.term.write(batch);
}

export function flushTermWrites() {
  runtime.termWriteRaf = 0;
  for (const [sid, chunk] of runtime.pendingTermWrites) {
    const inst = state.xtermMap.get(sid);
    if (inst && chunk) inst.term.write(chunk);
  }
  runtime.pendingTermWrites.clear();
}

export function queueTermWrite(sessionId, chunk) {
  if (!chunk) return;
  const prev = runtime.pendingTermWrites.get(sessionId);
  runtime.pendingTermWrites.set(sessionId, prev ? prev + chunk : chunk);
  if (!runtime.termWriteRaf) {
    runtime.termWriteRaf = requestAnimationFrame(flushTermWrites);
  }
}

export function appendEntryToPane(sessionId, entry) {
  const inst = state.xtermMap.get(sessionId);
  if (!inst) return;
  const filter = (state.paneFilters.get(sessionId) || '').toLowerCase();
  if (filter && !stripAnsi(entry.text).toLowerCase().includes(filter)) return;
  const showTs = isShowTs(sessionId);
  queueTermWrite(sessionId, formatEntryForXterm(entry, showTs, inst, sessionId));
}

export async function disconnectSession(sessionId) {
  try {
    await api(`/api/sessions/${sessionId}/disconnect`, { method: 'POST' });
    toast('Port released (disconnected) — press Enter or Connect to resume');
  } catch (err) {
    toast(err.message, true);
  }
}

export async function reconnectSession(sessionId) {
  try {
    await api(`/api/sessions/${sessionId}/reconnect`, { method: 'POST' });
    toast('Reconnecting...');
  } catch (err) {
    toast(err.message, true);
  }
}

export function toggleSessionConnection(sessionId) {
  const s = state.sessions.get(sessionId);
  if (!s) return;
  const isDown = s.status === 'disconnected' || s.status === 'paused' || s.status === 'error';
  if (isDown) reconnectSession(sessionId);
  else disconnectSession(sessionId);
}

export async function closeSessionTab(sessionId) {
  try {
    await api(`/api/sessions/${sessionId}`, { method: 'DELETE' });
  } catch (err) {
    toast(err.message, true);
  }
}

export function bindPaneEvents(sessionId) {
  const pane = document.querySelector(`[data-pane-id="${sessionId}"]`);
  if (!pane) return;

  pane.addEventListener('mousedown', () => {
    if (state.activeSessionId !== sessionId) {
      state.activeSessionId = sessionId;
      $$('.term-pane').forEach((p) => p.classList.toggle('focused', p.dataset.paneId === sessionId));
      hooks.renderSessions();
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
    hooks.openMacroModal(-1, { cmd, lineEnding: eol, hex });
  });
}

export function sendToSession(sessionId, data, opts = {}) {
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

