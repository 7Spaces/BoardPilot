'use strict';

const crypto = require('crypto');
const { analyzeLogs } = require('./analyzer');

/**
 * Automated Hardware-in-the-Loop (HIL) Test Runner
 * Executes declarative test suites against a live Serial or Telnet session:
 *   - send: sends command, waits for `expect` regex (if given), fails on `forbid` regex
 *   - wait: waits for `expect` regex without sending
 *   - enter_uboot: uses high-speed autoboot interceptor
 *   - analyze: runs log analyzer and enforces maxCritical / maxErrors thresholds
 *   - delay: sleeps for `ms`
 */
class HilTestRunner {
  constructor({ eventBus, sessionManager, profileManager }) {
    this.eventBus = eventBus;
    this.sessionManager = sessionManager;
    this.profileManager = profileManager;
    this.runs = [];
  }

  getRuns(limit = 30) {
    return this.runs.slice(-Math.max(1, Math.min(Number(limit || 30), 100))).reverse();
  }

  _compileRegex(pattern) {
    if (!pattern) return null;
    try {
      return new RegExp(pattern, 'i');
    } catch {
      return new RegExp(String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    }
  }

  async _collectOutputSince(sessionId, startSeq, timeoutMs, expectRe, forbidRe) {
    const { stripAnsi } = require('./analyzer');
    const maxWait = Math.max(500, Math.min(Number(timeoutMs || 5000), 120000));
    const MAX_BUF = 256 * 1024;
    const capBuf = (str) => (str.length > MAX_BUF ? str.slice(-MAX_BUF) : str);

    // Seed with entries already buffered after startSeq
    const initRead = this.sessionManager.read(sessionId, { sinceSeq: startSeq, maxEntries: 2000 });
    let collectedText = capBuf(
      initRead.entries
        .filter((e) => e.source === 'device')
        .map((e) => e._clean ?? stripAnsi(e.text))
        .join('')
    );

    const checkForbidden = () => {
      if (forbidRe && forbidRe.test(collectedText)) {
        return {
          ok: false,
          forbiddenMatched: collectedText.match(forbidRe)?.[0] || String(forbidRe),
          matched: false,
          output: collectedText,
        };
      }
      return null;
    };

    const immediateForbid = checkForbidden();
    if (immediateForbid) return immediateForbid;

    if (expectRe && expectRe.test(collectedText)) {
      await new Promise((r) => setTimeout(r, 120));
      const postRead = this.sessionManager.read(sessionId, { sinceSeq: startSeq, maxEntries: 2000 });
      collectedText = capBuf(
        postRead.entries
          .filter((e) => e.source === 'device')
          .map((e) => e._clean ?? stripAnsi(e.text))
          .join('')
      );
      const postForbid = checkForbidden();
      if (postForbid) return { ...postForbid, matched: true };
      return {
        ok: true,
        matched: true,
        matchedText: collectedText.match(expectRe)?.[0] || '',
        output: collectedText,
      };
    }

    return new Promise((resolve) => {
      let settled = false;
      let settleTimer = null;
      let deadlineTimer = null;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadlineTimer);
        if (settleTimer) clearTimeout(settleTimer);
        this.eventBus.off('session_data', onData);
        resolve(result);
      };

      const onData = ({ sessionId: evSid, entry }) => {
        if (settled || evSid !== sessionId || !entry || entry.source !== 'device') return;
        collectedText = capBuf(collectedText + (entry._clean ?? stripAnsi(entry.text)));

        const hitForbid = checkForbidden();
        if (hitForbid) {
          finish({ ...hitForbid, matched: Boolean(expectRe && expectRe.test(collectedText)) });
          return;
        }

        if (expectRe && !settleTimer && expectRe.test(collectedText)) {
          const matchedText = collectedText.match(expectRe)?.[0] || '';
          // Brief settle window so trailing errors right after expected token aren't missed
          settleTimer = setTimeout(() => {
            const lateForbid = checkForbidden();
            if (lateForbid) finish({ ...lateForbid, matched: true });
            else finish({ ok: true, matched: true, matchedText, output: collectedText });
          }, 120);
        }
      };

      this.eventBus.on('session_data', onData);
      deadlineTimer = setTimeout(() => {
        const hitForbid = checkForbidden();
        if (hitForbid) {
          finish(hitForbid);
        } else if (!expectRe) {
          finish({ ok: true, matched: true, output: collectedText });
        } else {
          finish({ ok: false, matched: false, timedOut: true, output: collectedText });
        }
      }, maxWait);
    });
  }

  async runSuite({ profileId = null, suiteId = null, suite = null, sessionId = null } = {}) {
    let targetSuite = suite;
    let resolvedProfileId = profileId;

    if (!targetSuite) {
      const profile = profileId
        ? this.profileManager.get(profileId)
        : this.profileManager.get('demo-mcu');
      if (!profile) throw new Error(`Board profile not found: ${profileId}`);
      resolvedProfileId = profile.id;
      const suites = profile.testSuites || [];
      targetSuite = suiteId ? suites.find((s) => s.id === suiteId) : suites[0];
      if (!targetSuite) {
        throw new Error(`Test suite not found in profile "${profile.id}": ${suiteId || '(default)'}`);
      }
    }

    const sid = sessionId || this.sessionManager.list().find((s) => s.status === 'connected')?.id || this.sessionManager.list()[0]?.id;
    if (!sid) {
      throw new Error('No open Serial or Telnet session available to run HIL tests.');
    }

    const sessionMeta = this.sessionManager.list().find((s) => s.id === sid);
    const run = {
      id: `test-${crypto.randomBytes(4).toString('hex')}`,
      profileId: resolvedProfileId || 'custom',
      suiteId: targetSuite.id || 'custom',
      suiteName: targetSuite.name || 'Custom HIL Suite',
      sessionId: sid,
      sessionName: sessionMeta?.name || sid,
      status: 'running',
      ok: false,
      startedAt: Date.now(),
      finishedAt: null,
      durationMs: 0,
      passed: 0,
      failed: 0,
      total: (targetSuite.steps || []).length,
      steps: [],
    };

    this.runs.push(run);
    if (this.runs.length > 50) this.runs.shift();
    this.eventBus.emit('test_run_started', run);

    for (let i = 0; i < (targetSuite.steps || []).length; i++) {
      const step = targetSuite.steps[i];
      const stepStart = Date.now();
      const stepResult = {
        index: i + 1,
        name: step.name || `${step.type} #${i + 1}`,
        type: step.type || 'send',
        cmd: step.cmd || '',
        passed: false,
        durationMs: 0,
        detail: '',
        outputSnippet: '',
      };

      try {
        if (step.type === 'delay') {
          const ms = Math.max(50, Math.min(Number(step.ms || 500), 30000));
          await new Promise((r) => setTimeout(r, ms));
          stepResult.passed = true;
          stepResult.detail = `Waited ${ms}ms`;
        } else if (step.type === 'analyze') {
          const read = this.sessionManager.read(sid, { maxEntries: Number(step.maxEntries || 300) });
          const diag = analyzeLogs(read.entries);
          const maxCrit = step.maxCritical !== undefined ? Number(step.maxCritical) : 0;
          const maxErr = step.maxErrors !== undefined ? Number(step.maxErrors) : 0;
          const ok = diag.counts.critical <= maxCrit && diag.counts.error <= maxErr;
          stepResult.passed = ok;
          stepResult.detail = ok
            ? `Log health OK (critical=${diag.counts.critical}/${maxCrit}, error=${diag.counts.error}/${maxErr})`
            : `Log health FAILED (critical=${diag.counts.critical}/${maxCrit}, error=${diag.counts.error}/${maxErr}): ${diag.summary}`;
          stepResult.outputSnippet = diag.summary;
        } else if (step.type === 'enter_uboot') {
          const res = await this.sessionManager.enterUboot(sid, {
            triggerPattern: step.triggerPattern || 'Hit any key to stop autoboot',
            promptPattern: step.promptPattern || '=>|U-Boot>',
            timeoutMs: Number(step.timeoutMs || 30000),
          });
          stepResult.passed = Boolean(res.entered);
          stepResult.detail = res.entered
            ? `Entered U-Boot prompt (${res.matchedPrompt || 'matched'})`
            : `Failed to intercept U-Boot (${res.reason || 'timeout'})`;
          stepResult.outputSnippet = String(res.bufferTail || '').slice(-300);
        } else if (step.type === 'wait') {
          const pre = this.sessionManager.read(sid, { maxEntries: 1 });
          const startSeq = pre.lastSeq || 0;
          const expectRe = this._compileRegex(step.expect);
          const forbidRe = this._compileRegex(step.forbid);
          const res = await this._collectOutputSince(sid, startSeq, step.timeoutMs || 5000, expectRe, forbidRe);
          stepResult.passed = res.ok;
          stepResult.outputSnippet = String(res.output || '').trim().slice(-400);
          stepResult.detail = res.ok
            ? `Matched "${step.expect || 'output'}"`
            : res.forbiddenMatched
              ? `Forbidden pattern matched: "${res.forbiddenMatched}"`
              : `Timed out waiting for "${step.expect}"`;
        } else {
          // Default: 'send'
          const pre = this.sessionManager.read(sid, { maxEntries: 1 });
          const startSeq = pre.lastSeq || 0;
          this.sessionManager.send(sid, step.cmd || '', {
            source: 'test-runner',
            lineEnding: step.appendNewline === false ? '' : '\r\n',
          });
          const expectRe = this._compileRegex(step.expect);
          const forbidRe = this._compileRegex(step.forbid);
          // If no expect is specified, wait briefly (e.g. 1200ms) to check forbid
          const waitMs = expectRe ? (step.timeoutMs || 5000) : Math.min(Number(step.timeoutMs || 1200), 2500);
          const res = await this._collectOutputSince(sid, startSeq, waitMs, expectRe, forbidRe);
          stepResult.passed = res.ok;
          stepResult.outputSnippet = String(res.output || '').trim().slice(-400);
          stepResult.detail = res.ok
            ? (expectRe ? `Matched "${res.matchedText || step.expect}"` : 'Command sent without forbidden output')
            : res.forbiddenMatched
              ? `Forbidden output matched: "${res.forbiddenMatched}"`
              : `Timed out waiting for "${step.expect}"`;
        }
      } catch (err) {
        stepResult.passed = false;
        stepResult.detail = `Exception: ${err.message}`;
      }

      stepResult.durationMs = Date.now() - stepStart;
      if (stepResult.passed) run.passed += 1;
      else run.failed += 1;
      run.steps.push(stepResult);
      this.eventBus.emit('test_step_done', { runId: run.id, step: stepResult });
    }

    run.finishedAt = Date.now();
    run.durationMs = run.finishedAt - run.startedAt;
    run.ok = run.failed === 0 && run.total > 0;
    run.status = run.ok ? 'passed' : 'failed';
    this.eventBus.emit('test_run_finished', run);
    return run;
  }
}

module.exports = { HilTestRunner };
