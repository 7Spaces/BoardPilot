import { state, runtime, hooks } from './state.js';
import { $, escapeHtml, copyToClipboard, stripAnsi, formatTimeMs, api, toast } from './core.js';
import { formatToolCallEntry, renderChatMarkdown } from './chat-markdown.js';

export function flushChatDelta() {
  runtime.chatDeltaRaf = 0;
  const t = getActiveChatThread();
  if (!t || !runtime.chatDeltaMsgId) return;
  const msg = t.messages.find((m) => m.id === runtime.chatDeltaMsgId);
  if (!msg) return;
  const bodyEl = document.querySelector(`[data-chat-body="${msg.id}"]`);
  if (bodyEl) {
    bodyEl.innerHTML = renderChatMarkdown(msg.text);
    const box = $('#chat-messages');
    if (box && runtime.chatDeltaAtBottom) box.scrollTop = box.scrollHeight;
  } else {
    renderChatMessages();
  }
}

export function queueChatDelta(msgId) {
  const box = $('#chat-messages');
  if (box) {
    runtime.chatDeltaAtBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
  }
  runtime.chatDeltaMsgId = msgId;
  if (!runtime.chatDeltaRaf) {
    runtime.chatDeltaRaf = requestAnimationFrame(flushChatDelta);
  }
}


// ===== Built-in AI Chat (Antigravity agy / Codex CLI) =====
export function getActiveChatThread() {
  return (
    state.chat.threads.find((t) => t.id === state.chat.activeThreadId) ||
    state.chat.threads[0] ||
    null
  );
}

export function autoResizeChatInput() {
  const el = $('#chat-input');
  if (!el) return;
  el.style.height = 'auto';
  const nextH = Math.min(136, Math.max(24, el.scrollHeight));
  el.style.height = `${nextH}px`;
  el.style.overflowY = el.scrollHeight > 136 ? 'auto' : 'hidden';
}

export function renderToolCallsHtml(msg) {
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


export function addQuoteToChat({ label, content }) {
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
  hooks.switchInspectorTab('chat');
  $('#chat-input')?.focus();
  toast(`Quoted "${label}" to AI Chat`);
}

export function quoteSessionToChat(sessionId) {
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

export function renderChatQuotes() {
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

export const CHAT_PROVIDER_META = {
  agy: { short: 'AGY', name: 'Antigravity' },
  codex: { short: 'Codex', name: 'Codex' },
  dsh: { short: 'DSH', name: 'DeepSeek Harness' },
  custom: { short: 'API', name: 'Custom API' },
};

export function closeChatPickers() {
  $('#chat-provider-menu')?.classList.add('hidden');
  $('#chat-model-menu')?.classList.add('hidden');
  $('#chat-provider-btn')?.setAttribute('aria-expanded', 'false');
  $('#chat-model-btn')?.setAttribute('aria-expanded', 'false');
}

export function openChatPickerMenu(btnEl, menuEl) {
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

export function formatShortModelLabel(modelId, models) {
  if (!modelId) return 'Auto';
  const match = (models || []).find((m) => m.id === modelId);
  const raw = match ? match.label : modelId;
  return raw
    .replace(/\s*\((Latest|Fast|Antigravity default|Codex default[^)]*|DSH default[^)]*|Default:[^)]*)\)\s*/gi, '')
    .trim() || modelId;
}

export async function refreshChatProviders({ showToast = true } = {}) {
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

export function renderChatPickers() {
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


export function renderChatStatus() {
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

export function renderChatQueue() {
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

export function renderChatSendState() {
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

export function chatProviderLabel(id) {
  if (id === 'agy') return 'Antigravity';
  if (id === 'codex') return 'Codex';
  if (id === 'dsh') return 'DSH';
  if (id === 'custom') return state.chat.providers?.custom?.name || 'Custom API';
  return id ? String(id).toUpperCase() : 'AI';
}

export function chatShortTime(ts) {
  try {
    return new Date(ts).toTimeString().slice(0, 8);
  } catch {
    return '';
  }
}

export function buildChatMessageHtml(m) {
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

export function bindChatMessageNode(root, t) {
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

export function patchChatMessageTools(msg) {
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

export function patchChatMessageDone(msg) {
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

export function renderChatMessages() {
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

export async function startAgyAuthFlow({ useWsl = false, wslDistro = '' } = {}) {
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

export function renderAgyAuthCard() {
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

export function renderChatAll() {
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

export async function sendChatMessage({ mode = 'queue' } = {}) {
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

