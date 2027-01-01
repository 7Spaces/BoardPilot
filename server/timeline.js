'use strict';

const { stripAnsi } = require('./analyzer');
const { RingBuffer } = require('./ring-buffer');

const MAX_TIMELINE_EVENTS = 20000;
const CORE_PALETTE = ['#2ea8a0', '#4aa3f0', '#f5b942', '#d18ce0', '#34d399', '#fb923c', '#f472b6'];

function pad2(n) {
  return String(n).padStart(2, '0');
}
function pad3(n) {
  return String(n).padStart(3, '0');
}
function formatMs(ts) {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
}

function classifyLevel(source, cleanText) {
  if (source === 'ai') return 'ai';
  if (source === 'user') return 'user';
  if (/(CRITICAL|HardFault|Guru Meditation|Kernel panic|Oops:|BLOCKED|REJECTED|ASSERT|WDT[_ ]?RESET)/i.test(cleanText)) {
    return 'critical';
  }
  if (/(\[ERR(OR)?\]|\bERROR\b|\bFAIL(ED)?\b|NACK|TIMEOUT|ERR_)/i.test(cleanText)) {
    return 'error';
  }
  if (/(\[WARN\]|\bWARN(ING)?\b)/i.test(cleanText)) {
    return 'warn';
  }
  return 'info';
}

function lowerBoundTs(arr, targetTs) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].ts < targetTs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Multi-Core / Multi-Session Unified Timeline Aggregator
 * Merges real-time logs from all open Serial & Telnet sessions plus workflow/guard
 * events onto a single millisecond-accurate timeline with per-core clock offset
 * calibration and cross-core error correlation.
 */
class TimelineAggregator {
  constructor(eventBus, sessionManager) {
    this.eventBus = eventBus;
    this.sessionManager = sessionManager;
    this.events = new RingBuffer(MAX_TIMELINE_EVENTS);
    this.seq = 0;
    this.offsets = new Map(); // sessionId -> offsetMs
    this.colorMap = new Map(); // sessionId -> hex color
    this._colorIdx = 0;

    this._bindEvents();
  }

  _colorFor(sessionId) {
    if (!sessionId) return '#9aa4b6';
    if (!this.colorMap.has(sessionId)) {
      this.colorMap.set(sessionId, CORE_PALETTE[this._colorIdx % CORE_PALETTE.length]);
      this._colorIdx += 1;
    }
    return this.colorMap.get(sessionId);
  }

  _bindEvents() {
    this.eventBus.on('session_data', ({ sessionId, entry }) => {
      const s = this.sessionManager.get(sessionId);
      const coreName = s ? s.name : sessionId;
      const offsetMs = this.offsets.get(sessionId) || 0;
      const rawTs = entry.ts || Date.now();
      const alignedTs = rawTs + offsetMs;
      const clean = entry._clean !== undefined ? entry._clean : stripAnsi(entry.text || '');
      const lines = clean.split(/\r?\n/);

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) continue;
        this._push({
          ts: alignedTs,
          rawTs,
          offsetMs,
          tsStr: formatMs(alignedTs),
          sessionId,
          coreName,
          color: this._colorFor(sessionId),
          source: entry.source,
          level: classifyLevel(entry.source, line),
          text: line,
        });
      }
    });

    this.eventBus.on('session_closed', ({ sessionId }) => {
      this.offsets.delete(sessionId);
      this.colorMap.delete(sessionId);
    });

    this.eventBus.on('workflow_updated', (wf) => {
      if (!wf) return;
      const now = Date.now();
      this._push({
        ts: now,
        rawTs: now,
        offsetMs: 0,
        tsStr: formatMs(now),
        sessionId: '__workflow__',
        coreName: 'AI-LOOP',
        color: '#a78bfa',
        source: 'system',
        level: wf.state === 'FAILED' ? 'error' : 'info',
        text: `[WORKFLOW] State -> ${wf.state} (iter ${wf.iteration}/${wf.maxIterations})${wf.lastNote ? `: ${wf.lastNote}` : ''}`,
      });
    });

    this.eventBus.on('guard_approval', (rec) => {
      const ts = rec.createdAt || Date.now();
      this._push({
        ts,
        rawTs: ts,
        offsetMs: 0,
        tsStr: formatMs(ts),
        sessionId: rec.sessionId || '__guard__',
        coreName: 'GUARD',
        color: '#f26d6d',
        source: 'system',
        level: 'critical',
        text: `[GUARD] Blocked "${rec.command}" — ${rec.reason}`,
      });
    });
  }

  _push(ev) {
    this.seq += 1;
    const item = { id: this.seq, ...ev };
    // O(1) push via RingBuffer
    this.events.push(item);
    this.eventBus.emit('timeline_event', item);
    return item;
  }

  setOffset(sessionId, offsetMs) {
    const val = Number(offsetMs || 0);
    if (!Number.isFinite(val)) throw new Error('Invalid offsetMs');
    const rounded = Math.round(val);
    const prev = this.offsets.get(sessionId) || 0;
    this.offsets.set(sessionId, rounded);

    if (rounded !== prev) {
      const all = this.events.toArray();
      for (const ev of all) {
        if (ev.sessionId === sessionId) {
          ev.offsetMs = rounded;
          ev.ts = ev.rawTs + rounded;
          ev.tsStr = formatMs(ev.ts);
        }
      }
      all.sort((a, b) => a.ts - b.ts || a.id - b.id);
      this.events.clear();
      for (const ev of all) this.events.push(ev);
    }

    return { sessionId, offsetMs: rounded, offsets: Object.fromEntries(this.offsets) };
  }

  getOffsets() {
    return Object.fromEntries(this.offsets);
  }

  clear() {
    this.events.clear();
    return { ok: true };
  }

  query({ sessionIds = [], level = 'all', q = '', sinceId = 0, limit = 300 } = {}) {
    let list = this.events.toArray();
    if (sinceId > 0) {
      list = list.filter((e) => e.id > sinceId);
    }
    if (Array.isArray(sessionIds) && sessionIds.length > 0) {
      const set = new Set(sessionIds);
      list = list.filter((e) => set.has(e.sessionId));
    }
    if (level && level !== 'all') {
      if (level === 'error') {
        list = list.filter((e) => e.level === 'critical' || e.level === 'error');
      } else if (level === 'warn') {
        list = list.filter((e) => e.level === 'critical' || e.level === 'error' || e.level === 'warn');
      } else {
        list = list.filter((e) => e.level === level);
      }
    }
    if (q) {
      let re;
      try {
        re = new RegExp(q, 'i');
      } catch {
        re = new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      }
      list = list.filter((e) => re.test(e.text) || re.test(e.coreName));
    }

    const max = Math.max(1, Math.min(Number(limit || 300), 5000));
    const sliced = list.slice(-max);
    return {
      total: this.events.length,
      lastId: this.seq,
      offsets: this.getOffsets(),
      cores: this._listCores(),
      events: sliced,
    };
  }

  _listCores() {
    const map = new Map();
    for (const s of this.sessionManager.list()) {
      map.set(s.id, {
        sessionId: s.id,
        name: s.name,
        color: this._colorFor(s.id),
        offsetMs: this.offsets.get(s.id) || 0,
      });
    }
    return Array.from(map.values());
  }

  /**
   * Cross-core anomaly correlation: finds error/critical events and gathers surrounding
   * events from OTHER cores/sessions within +/- windowMs so AI can pinpoint root cause across CPUs.
   */
  correlate({ windowMs = 500, maxClusters = 10 } = {}) {
    const win = Math.max(50, Math.min(Number(windowMs || 500), 30000));
    const all = this.events.toArray();
    const sorted = this.offsets.size > 0
      ? all.slice().sort((a, b) => a.ts - b.ts || a.id - b.id)
      : all;
    const errors = sorted.filter((e) => e.level === 'critical' || e.level === 'error');
    const clusters = [];
    let lastAnchorTs = -Infinity;

    for (let i = errors.length - 1; i >= 0 && clusters.length < maxClusters; i--) {
      const anchor = errors[i];
      if (Math.abs(anchor.ts - lastAnchorTs) < win / 2) continue;
      lastAnchorTs = anchor.ts;

      const lo = lowerBoundTs(sorted, anchor.ts - win);
      const hi = lowerBoundTs(sorted, anchor.ts + win + 1);
      const nearby = sorted
        .slice(lo, hi)
        .map((e) => ({
          deltaMs: e.ts - anchor.ts,
          tsStr: e.tsStr,
          coreName: e.coreName,
          sessionId: e.sessionId,
          level: e.level,
          text: e.text,
        }));

      const involvedCores = Array.from(new Set(nearby.map((e) => e.coreName)));
      const closest = nearby
        .slice()
        .sort((a, b) => Math.abs(a.deltaMs) - Math.abs(b.deltaMs))
        .slice(0, 40)
        .sort((a, b) => a.deltaMs - b.deltaMs);

      clusters.push({
        anchor: {
          ts: anchor.ts,
          tsStr: anchor.tsStr,
          coreName: anchor.coreName,
          sessionId: anchor.sessionId,
          level: anchor.level,
          text: anchor.text,
        },
        windowMs: win,
        multiCore: involvedCores.length > 1,
        involvedCores,
        events: closest,
      });
    }

    return {
      windowMs: win,
      totalErrors: errors.length,
      clusters,
    };
  }
}

module.exports = { TimelineAggregator };
