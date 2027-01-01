import { state } from './state.js';
import { escapeHtml } from './chat-markdown.js';

export { escapeHtml };

export const $ = (sel) => document.querySelector(sel);
export const $$ = (sel) => Array.from(document.querySelectorAll(sel));

export function toast(msg, isErr = false) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = msg;
  el.style.borderColor = isErr ? 'var(--err-color)' : 'var(--accent)';
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 2800);
}

let sharedAudioCtx = null;
export function playAlertTone(urgent = false) {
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
    // autoplay may be blocked until first click
  }
}

export async function api(path, options = {}) {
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

export async function apiAction(fn, okMsg = '') {
  try {
    const res = await fn();
    if (okMsg) toast(okMsg);
    return res;
  } catch (err) {
    toast(err.message || 'Request failed', true);
    return null;
  }
}

export async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      return true;
    } catch {
      return false;
    }
  }
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

export function stripAnsi(str) {
  return String(str || '').replace(ANSI_RE, '');
}

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function pad3(n) {
  return String(n).padStart(3, '0');
}

export function formatTimeMs(ts, fallback) {
  if (fallback) return fallback;
  const d = new Date(ts || Date.now());
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
}

export function formatBytes(n) {
  if (!n) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function getActiveProject() {
  return state.projects.find((p) => p.id === state.activeProjectId) || null;
}

export function isShowTs(sessionId) {
  if (state.paneTimestamps.has(sessionId)) return Boolean(state.paneTimestamps.get(sessionId));
  return Boolean(state.settings.showTimestamps);
}

export function openModal(id) {
  document.getElementById(id)?.classList.remove('hidden');
}

export function closeModal(id) {
  document.getElementById(id)?.classList.add('hidden');
}

export function fileToBase64(file) {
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

export function setupFolderBrowser({ btnId, boxId, homeId, upId, pathId, selectId, listId, inputId, onSelect }) {
  const btn = document.getElementById(btnId);
  const box = document.getElementById(boxId);
  if (!btn || !box) return;

  let currentPath = '';
  let parentPath = null;

  async function load(dirPath = '') {
    try {
      const q = dirPath ? `?path=${encodeURIComponent(dirPath)}` : '';
      const res = await api(`/api/fs/browse${q}`);
      currentPath = res.current;
      parentPath = res.parent;
      document.getElementById(pathId).textContent = res.current;
      const list = document.getElementById(listId);
      if (!res.dirs || res.dirs.length === 0) {
        list.innerHTML = '<div class="muted" style="padding:4px 6px;">(No subfolders)</div>';
      } else {
        list.innerHTML = res.dirs
          .map((d) => `<div class="fb-item" data-fb-path="${escapeHtml(d.path)}">📁 ${escapeHtml(d.name)}</div>`)
          .join('');
        list.querySelectorAll('.fb-item').forEach((el) => {
          el.addEventListener('click', () => load(el.dataset.fbPath));
        });
      }
    } catch (err) {
      toast(err.message, true);
    }
  }

  btn.addEventListener('click', () => {
    box.classList.toggle('hidden');
    if (!box.classList.contains('hidden')) {
      const start = document.getElementById(inputId)?.value.trim() || '';
      load(start);
    }
  });
  document.getElementById(homeId)?.addEventListener('click', () => load(''));
  document.getElementById(upId)?.addEventListener('click', () => {
    if (parentPath) load(parentPath);
  });
  document.getElementById(selectId)?.addEventListener('click', () => {
    if (currentPath && document.getElementById(inputId)) {
      document.getElementById(inputId).value = currentPath;
      if (onSelect) onSelect(currentPath);
    }
    box.classList.add('hidden');
  });
}

export function attachVerticalResizer(handleId, targetId, side, minW, maxW, storageKey, onDblClick, onResize, onResizeEnd) {
  const handle = $(handleId);
  const target = $(targetId);
  if (!handle || !target) return;
  if (onDblClick) handle.addEventListener('dblclick', onDblClick);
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
      if (onResize) onResize();
    };

    const onUp = () => {
      handle.classList.remove('dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      localStorage.setItem(storageKey, String(Math.round(target.getBoundingClientRect().width)));
      if (onResizeEnd) onResizeEnd();
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
}
