'use strict';

const { spawn } = require('child_process');
const { analyzeLogs } = require('./analyzer');

class BuildFlashRunner {
  constructor(eventBus, projectManager, sessionManager) {
    this.eventBus = eventBus;
    this.projectManager = projectManager;
    this.sessionManager = sessionManager;
    this.history = [];
    this.running = false;
  }

  getHistory() {
    return this.history.slice(-20).reverse();
  }

  _runCommand(kind, cmd, cwd) {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const job = {
        id: `${kind}-${startedAt}`,
        kind,
        cmd,
        cwd,
        status: 'running',
        output: '',
        exitCode: null,
        startedAt,
        finishedAt: null,
      };
      this.running = true;
      this.eventBus.emit('job_started', { id: job.id, kind, cmd, cwd, startedAt });

      const MAX_OUTPUT = 512 * 1024;
      const shellCmd = process.platform === 'win32'
        ? { bin: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', cmd] }
        : { bin: 'bash', args: ['-lc', cmd] };
      const proc = spawn(shellCmd.bin, shellCmd.args, {
        cwd,
        env: { ...process.env, BOARDPILOT: '1' },
      });

      const push = (chunk) => {
        const text = chunk.toString('utf8');
        job.output += text;
        if (job.output.length > MAX_OUTPUT) {
          job.output = job.output.slice(-MAX_OUTPUT);
        }
        this.eventBus.emit('job_output', { id: job.id, kind, text });
      };

      const pushHistory = () => {
        this.history.push(job);
        if (this.history.length > 50) this.history.shift();
      };

      proc.stdout.on('data', push);
      proc.stderr.on('data', push);

      proc.on('close', (code) => {
        job.exitCode = code;
        job.status = code === 0 ? 'success' : 'failed';
        job.finishedAt = Date.now();
        this.running = false;
        pushHistory();
        this.eventBus.emit('job_finished', job);
        resolve(job);
      });

      proc.on('error', (err) => {
        job.output += `\n[ERROR] ${err.message}\n`;
        job.exitCode = -1;
        job.status = 'failed';
        job.finishedAt = Date.now();
        this.running = false;
        pushHistory();
        this.eventBus.emit('job_finished', job);
        resolve(job);
      });
    });
  }

  async runShell({ cmd, projectId, releaseSerial = false, kind = 'exec' } = {}) {
    const project = projectId ? this.projectManager.getById(projectId) : this.projectManager.getActive();
    if (!project) throw new Error('No active project');
    if (!cmd || !String(cmd).trim()) throw new Error('Command is required');

    let pausedIds = [];
    if (releaseSerial) {
      pausedIds = this.sessionManager.pauseSerialForFlash();
    }

    let job;
    try {
      job = await this._runCommand(kind, String(cmd), project.rootPath);
    } finally {
      if (pausedIds.length > 0) {
        await new Promise((r) => setTimeout(r, 250));
        this.sessionManager.resumeSerialAfterFlash(pausedIds);
      }
    }

    return {
      ...job,
      pausedSessions: pausedIds,
    };
  }

  async build(projectId, customCmd) {
    const project = projectId ? this.projectManager.getById(projectId) : this.projectManager.getActive();
    if (!project) throw new Error('No active project');
    const cmd = customCmd || project.buildCmd;
    if (!cmd) {
      throw new Error('No build command configured yet. Let AI inspect the codebase and run boardpilot_run_command, or set buildCmd in project settings.');
    }
    return this._runCommand('build', cmd, project.rootPath);
  }

  async flash(projectId, options = {}) {
    const project = projectId ? this.projectManager.getById(projectId) : this.projectManager.getActive();
    if (!project) throw new Error('No active project');
    const cmd = options.customCmd || project.flashCmd;
    if (!cmd) {
      throw new Error('No flash command configured yet. Let AI inspect the codebase and run boardpilot_run_command with releaseSerial=true, or set flashCmd in project settings.');
    }

    const autoRelease = options.autoReopenSerial !== undefined ? options.autoReopenSerial : project.autoReopenSerial;
    let pausedIds = [];
    if (autoRelease) {
      pausedIds = this.sessionManager.pauseSerialForFlash();
    }

    let job;
    try {
      job = await this._runCommand('flash', cmd, project.rootPath);
    } finally {
      if (pausedIds.length > 0) {
        // Small settle delay so bootloader/USB-UART re-enumerates cleanly
        await new Promise((r) => setTimeout(r, 250));
        this.sessionManager.resumeSerialAfterFlash(pausedIds);
      }
    }

    return {
      ...job,
      pausedSessions: pausedIds,
    };
  }

  async buildFlashVerify({ projectId, sessionId, verifyPattern, timeoutMs = 6000 } = {}) {
    const project = projectId ? this.projectManager.getById(projectId) : this.projectManager.getActive();
    if (!project) throw new Error('No active project');

    const buildJob = await this.build(project.id);
    if (buildJob.status !== 'success') {
      return { ok: false, stage: 'build', build: buildJob };
    }

    const flashJob = await this.flash(project.id);
    if (flashJob.status !== 'success') {
      return { ok: false, stage: 'flash', build: buildJob, flash: flashJob };
    }

    const targetSessionId = sessionId || flashJob.pausedSessions?.[0] || null;
    const pattern = verifyPattern || project.verifyPattern;
    let verification = null;
    let analysis = null;

    if (targetSessionId) {
      if (pattern) {
        verification = await this.sessionManager.waitFor(targetSessionId, pattern, timeoutMs);
      } else {
        await new Promise((r) => setTimeout(r, 1200));
      }
      const recent = this.sessionManager.read(targetSessionId, { maxEntries: 200 });
      analysis = analyzeLogs(recent.entries);
    }

    return {
      ok: verification ? verification.matched : true,
      stage: 'verify',
      build: buildJob,
      flash: flashJob,
      verification,
      analysis,
      sessionId: targetSessionId,
    };
  }
}

module.exports = { BuildFlashRunner };
