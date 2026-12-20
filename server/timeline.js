'use strict';

const { stripAnsi } = require('./analyzer');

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
    this.events = [];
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
      const alignedTs = (entry.ts || Date.now()) + offsetMs;
      const clean = stripAnsi(entry.text || '');
      const lines = clean.split(/\r?\n/);

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) continue;
        this._push({
          ts: alignedTs,
          rawTs: entry.ts || Date.now(),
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

    this.eventBus.on('workflow_updated', (wf) => {
      if (!wf) return;
      this._push({
        ts: Date.now(),
        rawTs: Date.now(),
        offsetMs: 0,
        tsStr: formatMs(Date.now()),
        sessionId: '__workflow__',
        coreName: 'AI-LOOP',
        color: '#a78bfa',
        source: 'system',
        level: wf.state === 'FAILED' ? 'error' : 'info',
        text: `[WORKFLOW] State -> ${wf.state} (iter ${wf.iteration}/${wf.maxIterations})${wf.lastNote ? `: ${wf.lastNote}` : ''}`,
      });
    });

    this.eventBus.on('guard_approval', (rec) => {
      this._push({
        ts: rec.createdAt || Date.now(),
        rawTs: rec.createdAt || Date.now(),
        offsetMs: 0,
        tsStr: formatMs(rec.createdAt || Date.now()),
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
    // Insert maintaining timestamp order (fast path: append at end)
    if (this.events.length === 0 || this.events[this.events.length - 1].ts <= item.ts) {
      this.events.push(item);
    } else {
      let idx = this.events.length - 1;
      while (idx > 0 && this.events[idx - 1].ts > item.ts) idx--;
      this.events.splice(idx, 0, item);
    }
    if (this.events.length > MAX_TIMELINE_EVENTS) {
      this.events.splice(0, this.events.length - MAX_TIMELINE_EVENTS);
    }
    this.eventBus.emit('timeline_event', item);
    return item;
  }

  setOffset(sessionId, offsetMs) {
    const val = Number(offsetMs || 0);
    if (!Number.isFinite(val)) throw new Error('Invalid offsetMs');
    const prev = this.offsets.get(sessionId) || 0;
    const delta = Math.round(val) - prev;
    this.offsets.set(sessionId, Math.round(val));

    // Re-align existing events for this session
    if (delta !== 0) {
      for (const ev of this.events) {
        if (ev.sessionId === sessionId) {
          ev.offsetMs = Math.round(val);
          ev.ts = ev.rawTs + ev.offsetMs;
          ev.tsStr = formatMs(ev.ts);
        }
      }
      this.events.sort((a, b) => a.ts - b.ts || a.id - b.id);
    }

    return { sessionId, offsetMs: Math.round(val), offsets: Object.fromEntries(this.offsets) };
  }

  getOffsets() {
    return Object.fromEntries(this.offsets);
  }

  clear() {
    this.events = [];
    return { ok: true };
  }

  query({ sessionIds = [], level = 'all', q = '', sinceId = 0, limit = 300 } = {}) {
    let list = this.events;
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
    const errors = this.events.filter((e) => e.level === 'critical' || e.level === 'error');
    const clusters = [];
    let lastAnchorTs = -Infinity;

    for (let i = errors.length - 1; i >= 0 && clusters.length < maxClusters; i--) {
      const anchor = errors[i];
      if (Math.abs(anchor.ts - lastAnchorTs) < win / 2) continue;
      lastAnchorTs = anchor.ts;

      const nearby = this.events
        .filter((e) => Math.abs(e.ts - anchor.ts) <= win)
        .map((e) => ({
          deltaMs: e.ts - anchor.ts,
          tsStr: e.tsStr,
          coreName: e.coreName,
          sessionId: e.sessionId,
          level: e.level,
          text: e.text,
        }));

      const involvedCores = Array.from(new Set(nearby.map((e) => e.coreName)));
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
        events: nearby.slice(0, 40),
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
