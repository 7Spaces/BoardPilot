import { state, runtime, hooks } from './state.js';
import { $, $$, escapeHtml, api, toast, copyToClipboard, openModal, closeModal, setupFolderBrowser, attachVerticalResizer, fileToBase64, formatBytes, formatTimeMs, getActiveProject } from './core.js';
import { invalidateHighlightsCache } from './terminal-format.js';
import { getOrderedSessions, fitAllTerminals, scheduleFitAllTerminals, renderWorkspace, renderPaneLog, sendToSession } from './terminal.js';
import { renderSessions, renderMacros, saveProjectMacros, openMacroModal, decodeMacroEol, encodeMacroEol, saveConnHistory, renderConnHistory, scanPorts, openSerialModal } from './sidebar.js';
import { getActiveChatThread, autoResizeChatInput, addQuoteToChat, quoteSessionToChat, renderChatQuotes, closeChatPickers, openChatPickerMenu, refreshChatProviders, renderChatAll, renderChatMessages, renderChatPickers, startAgyAuthFlow, sendChatMessage } from './chat.js';
import { hydrateTimeline, renderTimelineEvents, renderTimelineCorrelation } from './timeline.js';
import { loadMcpInfo, renderDshMcpSnippet, switchInspectorTab, runBuild, runFlash, runVerify, runDiagnostics, runSymbolize, loadFiles, openSettingsModal, renderControlMode, renderAuditLog, renderWorkflow, renderProfiles, renderTestRuns, renderSecurity, renderSecurityRegions, renderHighlightRules, openHighlightsModal, refreshTransferDownloads, openTransferModal } from './inspector.js';
import { wsSend, syncTimelineSubscription, connectWs } from './ws.js';

// Wire acyclic hook callbacks
hooks.renderSessions = renderSessions;
hooks.openSerialModal = openSerialModal;
hooks.syncTimelineSubscription = syncTimelineSubscription;
hooks.saveProjectMacros = saveProjectMacros;
hooks.openMacroModal = openMacroModal;
hooks.sendToSession = sendToSession;
hooks.wsSend = wsSend;
hooks.addQuoteToChat = addQuoteToChat;
hooks.switchInspectorTab = switchInspectorTab;
hooks.openHighlightsModal = openHighlightsModal;
hooks.openTransferModal = openTransferModal;
hooks.renderPaneLog = renderPaneLog;
hooks.renderWorkspace = renderWorkspace;
hooks.renderMacros = renderMacros;
hooks.refreshChatProviders = refreshChatProviders;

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

  attachVerticalResizer('#resizer-left', '#left-sidebar', 'left', 160, 440, 'bp_sidebar_width', toggleSidebar, scheduleFitAllTerminals, fitAllTerminals);
  attachVerticalResizer('#resizer-right', '#inspector-drawer', 'right', 260, 560, 'bp_inspector_width_v2', toggleInspector, scheduleFitAllTerminals, fitAllTerminals);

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


initEvents();
connectWs();
