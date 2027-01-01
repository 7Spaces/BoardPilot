import { state, runtime, hooks } from './state.js';
import { $, escapeHtml, formatTimeMs, api, toast, stripAnsi, copyToClipboard } from './core.js';

// ===== v0.5.0: Multi-Core Unified Timeline =====
export function getCompiledTimelineFilterRe() {
  const q = (state.timeline.q || '').trim();
  if (q !== runtime.compiledTimelineQ) {
    runtime.compiledTimelineQ = q;
    if (!q) {
      runtime.compiledTimelineRe = null;
    } else {
      try {
        runtime.compiledTimelineRe = new RegExp(q, 'i');
      } catch {
        runtime.compiledTimelineRe = false;
      }
    }
  }
  return runtime.compiledTimelineRe;
}

export function matchesTimelineFilter(ev) {
  const lvl = state.timeline.level || 'all';
  if (lvl !== 'all') {
    if (lvl === 'error' && ev.level !== 'error' && ev.level !== 'critical') return false;
    if (lvl === 'warn' && ev.level !== 'warn' && ev.level !== 'error' && ev.level !== 'critical') return false;
    if (lvl !== 'error' && lvl !== 'warn' && ev.level !== lvl) return false;
  }
  const re = getCompiledTimelineFilterRe();
  if (re === false) {
    const needle = runtime.compiledTimelineQ.toLowerCase();
    if (!String(ev.text || '').toLowerCase().includes(needle)) return false;
  } else if (re) {
    if (!re.test(ev.text || '') && !re.test(ev.coreName || '')) return false;
  }
  return true;
}

export function buildTimelineRowHtml(ev) {
  const lvlCls = ev.level ? `lvl-${ev.level}` : '';
  const color = ev.color || '#2ea8a0';
  return `<div class="tl-row ${lvlCls}">
    <span class="tl-ts">${escapeHtml(ev.tsStr || formatTimeMs(ev.ts))}</span>
    <span class="tl-core" style="color:${escapeHtml(color)}">${escapeHtml(ev.coreName || ev.sessionId)}</span>
    <span class="tl-text">${escapeHtml(ev.text || '')}</span>
  </div>`;
}

export function flushTimelineRows() {
  runtime.timelineFlushRaf = 0;
  const stream = $('#timeline-stream');
  const batch = runtime.pendingTimelineRows;
  runtime.pendingTimelineRows = [];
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

export function appendTimelineEventRow(ev) {
  if (!$('#timeline-stream') || !matchesTimelineFilter(ev)) return;
  runtime.pendingTimelineRows.push(ev);
  if (!runtime.timelineFlushRaf) {
    runtime.timelineFlushRaf = requestAnimationFrame(flushTimelineRows);
  }
}

export function renderTimelineEvents() {
  if (runtime.timelineFlushRaf) {
    cancelAnimationFrame(runtime.timelineFlushRaf);
    runtime.timelineFlushRaf = 0;
  }
  runtime.pendingTimelineRows = [];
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

export function renderTimelineCoresBar() {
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

export function renderTimelineCorrelation() {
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

export async function hydrateTimeline() {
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

export function renderTimelineView() {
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
    hooks.addQuoteToChat({ label: 'Multi-Core Timeline', content: lines });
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
        hooks.addQuoteToChat({ label: `Timeline · ${lineCount}L`, content: sel });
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

