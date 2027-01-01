'use strict';

const crypto = require('crypto');

/**
 * UserActionQueue
 * Coordinates collaborative handoffs when the AI needs the user to perform
 * a physical or interactive serial step (e.g., press BOOT+RST, toggle jumper,
 * enter password, confirm visual LED blink) and then resume automated debugging.
 */
class UserActionQueue {
  constructor(eventBus, sessionManager) {
    this.eventBus = eventBus;
    this.sessionManager = sessionManager;
    this.prompts = new Map(); // id -> promptRecord
    this.resolvers = new Map(); // id -> { resolve, timer }
  }

  list() {
    return Array.from(this.prompts.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  getPending() {
    return this.list().filter((p) => p.status === 'pending');
  }

  getById(id) {
    return this.prompts.get(id) || null;
  }

  _prune() {
    if (this.prompts.size <= 200) return;
    for (const [id, rec] of this.prompts) {
      if (this.prompts.size <= 200) break;
      if (rec.status !== 'pending') this.prompts.delete(id);
    }
  }

  dispose() {
    for (const pending of this.resolvers.values()) {
      clearTimeout(pending.timer);
    }
    this.resolvers.clear();
  }

  /**
   * Create a user prompt and optionally wait until the user responds or timeout hits.
   */
  requestAction({ sessionId = null, title, instruction, expectedAction = 'confirm', timeoutMs = 120000, wait = true }) {
    const id = `prompt-${crypto.randomBytes(4).toString('hex')}`;
    const startSeq = sessionId ? this.sessionManager.getLastSeq(sessionId) : 0;

    const record = {
      id,
      sessionId,
      title: String(title || 'AI Needs Your Assistance'),
      instruction: String(instruction || 'Please complete the requested action on the board/terminal, then click Continue.'),
      expectedAction,
      status: 'pending',
      responseNote: '',
      createdAt: Date.now(),
      resolvedAt: null,
      startSeq,
    };

    this.prompts.set(id, record);
    this._prune();
    this.eventBus.emit('user_prompt', record);

    if (sessionId) {
      try {
        this.sessionManager.appendSystem(
          sessionId,
          `[AI ALERT] ${record.title}: ${record.instruction}`
        );
      } catch {
        // session may have closed
      }
    }

    if (!wait) {
      return Promise.resolve(record);
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (record.status === 'pending') {
          record.status = 'timeout';
          record.resolvedAt = Date.now();
          this.resolvers.delete(id);
          this.eventBus.emit('user_prompt_updated', record);
          resolve({
            ...record,
            capturedOutput: this._captureSince(record.sessionId, record.startSeq),
          });
        }
      }, Math.max(1000, Math.min(timeoutMs, 600000)));

      this.resolvers.set(id, { resolve, timer });
    });
  }

  resolveAction(id, { status = 'completed', note = '', sendText = null, lineEnding = '\r\n' } = {}) {
    const record = this.prompts.get(id);
    if (!record) {
      throw new Error(`Prompt not found: ${id}`);
    }
    if (record.status !== 'pending') {
      return record;
    }

    if (sendText && record.sessionId) {
      try {
        this.sessionManager.send(record.sessionId, sendText, {
          source: 'user',
          lineEnding,
        });
      } catch {
        // ignore if session closed
      }
    }

    record.status = status === 'cancelled' ? 'cancelled' : 'completed';
    record.responseNote = String(note || '');
    record.resolvedAt = Date.now();

    if (record.sessionId) {
      try {
        const label = record.status === 'cancelled' ? 'cancelled' : 'completed';
        const suffix = record.responseNote ? ` — "${record.responseNote}"` : '';
        this.sessionManager.appendSystem(
          record.sessionId,
          `[USER ${label.toUpperCase()}] ${record.title}${suffix}`
        );
      } catch {
        // ignore
      }
    }

    const pending = this.resolvers.get(id);
    if (pending) {
      clearTimeout(pending.timer);
      this.resolvers.delete(id);
      pending.resolve({
        ...record,
        capturedOutput: this._captureSince(record.sessionId, record.startSeq),
      });
    }

    this.eventBus.emit('user_prompt_updated', record);
    return record;
  }

  _captureSince(sessionId, startSeq) {
    if (!sessionId) return '';
    try {
      const res = this.sessionManager.read(sessionId, { sinceSeq: startSeq, maxEntries: 200 });
      return res.text || '';
    } catch {
      return '';
    }
  }
}

module.exports = { UserActionQueue };
