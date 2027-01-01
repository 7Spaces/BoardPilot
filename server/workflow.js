'use strict';

const crypto = require('crypto');
const { analyzeLogs } = require('./analyzer');
const { symbolizeCrash } = require('./symbolizer');

const WORKFLOW_STATES = [
  'IDLE',
  'OBSERVE',
  'DIAGNOSE',
  'PATCH',
  'BUILD',
  'FLASH',
  'VERIFY',
  'NEED_HUMAN',
  'PASSED',
  'FAILED',
  'ABORTED',
];

const TERMINAL_STATES = new Set(['PASSED', 'FAILED', 'ABORTED']);

/**
 * AI Closed-Loop Debugging State Machine
 * Tracks structured debug loops:
 *   OBSERVE -> DIAGNOSE -> PATCH -> BUILD -> FLASH -> VERIFY -> (PASSED | loop | NEED_HUMAN | FAILED)
 * Enforces maxIterations guardrail so automated loops never flash endlessly.
 */
class DebugWorkflowEngine {
  constructor({ eventBus, projectManager, sessionManager, builder }) {
    this.eventBus = eventBus;
    this.projectManager = projectManager;
    this.sessionManager = sessionManager;
    this.builder = builder;
    this.current = null;
    this.history = [];
  }

  getStatus() {
    return {
      states: WORKFLOW_STATES,
      current: this.current,
      history: this.history.slice(-15).reverse(),
    };
  }

  _pushHistory(wf) {
    this.history.push(wf);
    if (this.history.length > 30) this.history.shift();
  }

  start({ goal = 'Closed-loop embedded debug & verify', sessionId = null, maxIterations = 3, verifyPattern = '' } = {}) {
    if (this.current && !TERMINAL_STATES.has(this.current.state)) {
      this.current.state = 'ABORTED';
      this.current.finishedAt = Date.now();
      this._pushHistory(this.current);
    }

    const proj = this.projectManager.getActive();
    const sid = sessionId || this.sessionManager.list()[0]?.id || null;
    const now = Date.now();

    this.current = {
      id: `wf-${crypto.randomBytes(4).toString('hex')}`,
      goal: String(goal),
      projectId: proj?.id || null,
      projectName: proj?.name || 'Active Project',
      sessionId: sid,
      verifyPattern: String(verifyPattern || proj?.verifyPattern || '').trim(),
      state: 'OBSERVE',
      iteration: 1,
      maxIterations: Math.max(1, Math.min(Number(maxIterations || 3), 10)),
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
      lastNote: 'Workflow started in OBSERVE state',
      artifacts: {
        diagnostics: null,
        crashFrames: [],
        patchedFiles: [],
        lastBuildOk: null,
        lastFlashOk: null,
        lastVerifyOk: null,
      },
      transitions: [
        { ts: now, from: 'IDLE', to: 'OBSERVE', iteration: 1, note: 'Started workflow' },
      ],
    };

    this.eventBus.emit('workflow_updated', this.current);
    return this.current;
  }

  transition({ toState, note = '', nextIteration = false, artifacts = null } = {}) {
    if (!this.current) {
      throw new Error('No active debug workflow. Call start() first.');
    }
    if (TERMINAL_STATES.has(this.current.state)) {
      throw new Error(`Workflow is already in terminal state "${this.current.state}". Call start() to begin a new loop.`);
    }
    const target = String(toState || '').toUpperCase();
    if (!WORKFLOW_STATES.includes(target)) {
      throw new Error(`Invalid workflow state: ${toState}. Allowed: ${WORKFLOW_STATES.join(', ')}`);
    }

    const from = this.current.state;
    if (nextIteration) {
      if (this.current.iteration >= this.current.maxIterations) {
        this.current.state = 'FAILED';
        this.current.finishedAt = Date.now();
        this.current.lastNote = `Reached maxIterations (${this.current.maxIterations}) without passing verification.`;
        this.current.transitions.push({
          ts: Date.now(),
          from,
          to: 'FAILED',
          iteration: this.current.iteration,
          note: this.current.lastNote,
        });
        this._pushHistory(this.current);
        this.eventBus.emit('workflow_updated', this.current);
        return this.current;
      }
      this.current.iteration += 1;
    }

    const now = Date.now();
    this.current.state = target;
    this.current.updatedAt = now;
    this.current.lastNote = String(note || `Moved to ${target}`);
    if (artifacts && typeof artifacts === 'object') {
      this.current.artifacts = { ...this.current.artifacts, ...artifacts };
    }
    this.current.transitions.push({
      ts: now,
      from,
      to: target,
      iteration: this.current.iteration,
      note: this.current.lastNote,
    });

    if (TERMINAL_STATES.has(target)) {
      this.current.finishedAt = now;
      this._pushHistory(this.current);
    }

    this.eventBus.emit('workflow_updated', this.current);
    return this.current;
  }

  stop(reason = 'Aborted by user') {
    if (!this.current || TERMINAL_STATES.has(this.current.state)) {
      return this.current;
    }
    return this.transition({ toState: 'ABORTED', note: reason });
  }

  /**
   * Execute an automated Observe -> Diagnose -> Build -> Flash -> Verify cycle
   * directly on the active project/session (useful for 1-click UI regression checks).
   */
  async runAutoCycle({ sessionId, verifyPattern, skipBuildFlash = false, maxIterations = 3 } = {}) {
    const wf = this.start({
      goal: skipBuildFlash ? 'Observe & Diagnose active target' : 'Auto Build -> Flash -> Verify closed loop',
      sessionId,
      verifyPattern,
      maxIterations,
    });

    const sid = wf.sessionId;
    if (!sid) {
      return this.transition({ toState: 'FAILED', note: 'No open serial/Telnet session to observe.' });
    }

    // 1. OBSERVE + DIAGNOSE
    const read = this.sessionManager.read(sid, { maxEntries: 400 });
    const diag = analyzeLogs(read.entries);
    const proj = this.projectManager.getActive();
    const sym = await symbolizeCrash({ logText: read.text, projectRoot: proj?.rootPath || '' });
    this.transition({
      toState: 'DIAGNOSE',
      note: diag.summary,
      artifacts: { diagnostics: diag, crashFrames: sym.frames || [] },
    });

    if (skipBuildFlash) {
      return this.transition({
        toState: diag.health === 'healthy' ? 'PASSED' : 'NEED_HUMAN',
        note: diag.health === 'healthy' ? 'Target logs healthy.' : `Issues found: ${diag.summary}`,
      });
    }

    // 2. BUILD
    this.transition({ toState: 'BUILD', note: 'Running project build command…' });
    let buildJob;
    try {
      buildJob = await this.builder.build(proj?.id);
    } catch (err) {
      return this.transition({ toState: 'FAILED', note: `Build error: ${err.message}`, artifacts: { lastBuildOk: false } });
    }
    if (buildJob.status !== 'success') {
      return this.transition({ toState: 'FAILED', note: `Build failed (exit ${buildJob.exitCode})`, artifacts: { lastBuildOk: false } });
    }

    // 3. FLASH
    this.transition({ toState: 'FLASH', note: 'Flashing firmware (auto-releasing serial)…', artifacts: { lastBuildOk: true } });
    let flashJob;
    try {
      flashJob = await this.builder.flash(proj?.id);
    } catch (err) {
      return this.transition({ toState: 'FAILED', note: `Flash error: ${err.message}`, artifacts: { lastFlashOk: false } });
    }
    if (flashJob.status !== 'success') {
      return this.transition({ toState: 'FAILED', note: `Flash failed (exit ${flashJob.exitCode})`, artifacts: { lastFlashOk: false } });
    }

    // 4. VERIFY
    this.transition({ toState: 'VERIFY', note: `Waiting for "${wf.verifyPattern || 'boot logs'}"…`, artifacts: { lastFlashOk: true } });
    let matched = true;
    if (wf.verifyPattern) {
      const waitRes = await this.sessionManager.waitFor(sid, wf.verifyPattern, 8000);
      matched = Boolean(waitRes.matched);
    } else {
      await new Promise((r) => setTimeout(r, 1000));
    }

    const postRead = this.sessionManager.read(sid, { maxEntries: 300 });
    const postDiag = analyzeLogs(postRead.entries);
    const passed = matched && postDiag.counts.critical === 0 && postDiag.counts.error === 0;

    return this.transition({
      toState: passed ? 'PASSED' : 'FAILED',
      note: passed
        ? `Verification PASSED (${wf.verifyPattern || 'zero errors'}).`
        : `Verification failed (matched=${matched}, health=${postDiag.health}).`,
      artifacts: { lastVerifyOk: passed, diagnostics: postDiag },
    });
  }
}

module.exports = { DebugWorkflowEngine, WORKFLOW_STATES };
