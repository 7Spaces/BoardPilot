'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');
const { ROOT_DIR } = require('../utils');
const { buildDshPatchYaml } = require('../mcp-config');
const {
  resolveSpawnCommand,
  findBinary,
  findAgyBinary,
} = require('./discovery');
const {
  stripAnsiSimple,
  isAgyAuthPromptText,
  isAgyAuthErrorText,
  extractAuthUrl,
  parseProviderJsonLine,
} = require('./parsers');

function buildAgyExecArgs({ model = '', externalThreadId = null, skipPermissions = true } = {}) {
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
  if (skipPermissions) args.push('--dangerously-skip-permissions');
  const cleanModel = String(model || '').trim();
  if (cleanModel) args.push('--model', cleanModel);
  if (externalThreadId) args.push('--conversation', String(externalThreadId));
  return args;
}

function buildDshExecArgs({ externalThreadId = null, patchPath = null } = {}) {
  // Launcher flags first (--profile, --patch), then headless app flags; never pass --model
  const args = ['--profile', 'headless'];
  if (patchPath) args.push('--patch', String(patchPath));
  args.push('--json', '--approval-policy', 'never');
  if (externalThreadId) args.push('--session-id', String(externalThreadId));
  args.push('-');
  return args;
}

function buildCodexExecArgs({ model = '', externalThreadId = null } = {}) {
  const cleanModel = String(model || '').trim();
  if (externalThreadId) {
    const args = [
      'exec',
      '--sandbox',
      'workspace-write',
      'resume',
      '--json',
      '--skip-git-repo-check',
      '-c',
      'approval_policy="never"',
    ];
    if (cleanModel) args.push('-m', cleanModel);
    args.push(String(externalThreadId), '-');
    return args;
  }

  const args = [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '--sandbox',
    'workspace-write',
    '-c',
    'approval_policy="never"',
  ];
  if (cleanModel) args.push('-m', cleanModel);
  args.push('-');
  return args;
}


function spawnCliTurn({ thread, assistantMsg, fullPrompt, cwd }) {
    const provInfo = this.providers?.[thread.provider];
    const useWsl = Boolean(thread.useWsl && process.platform === 'win32');

    if (!useWsl && (!provInfo || !provInfo.available)) {
      const cliName = thread.provider === 'codex' ? 'codex' : thread.provider === 'dsh' ? 'dsh' : 'agy';
      assistantMsg.status = 'error';
      const agyInstallCmd =
        process.platform === 'win32'
          ? 'PowerShell: `irm https://antigravity.google/cli/install.ps1 | iex` (installs to `%LOCALAPPDATA%\\agy\\bin\\agy.exe`)'
          : 'Terminal: `curl -fsSL https://antigravity.google/cli/install.sh | bash` (installs to `~/.local/bin/agy`)';
      const installHint =
        thread.provider === 'codex'
          ? 'Install Codex CLI (`npm i -g @openai/codex`) and sign in with `codex login`, or switch the provider dropdown / enable WSL mode.'
          : thread.provider === 'dsh'
            ? 'Install DeepSeek Harness (`npm i -g @deepseek-ai/dsh`) and configure your model key via `dsh web` (or `~/.dsh/.credentials.yaml`), or switch the provider dropdown / enable WSL mode.'
            : `Antigravity CLI (\`agy\`) is separate from Antigravity IDE/App.\nInstall via ${agyInstallCmd}, run \`agy\` once to sign in, then click ↻ to re-detect (or switch to Codex / DeepSeek Harness / WSL mode).`;
      assistantMsg.text =
        thread.provider === 'agy' && provInfo?.ideLauncher
          ? `Detected Antigravity IDE editor launcher (\`${provInfo.ideLauncher}\`), not the standalone Antigravity CLI (\`agy\`).\n\n${installHint}`
          : `Local CLI \`${cliName}\` was not found on this machine.\n\n${installHint}`;
      this._save({ immediate: true });
      this.eventBus.emit('chat_done', { threadId: thread.id, assistantMsg });
      this._drainQueue(thread.id);
      return;
    }

    let spawnCmd;
    let spawnArgs;
    let stdinPayload = null;
    let tempPatchPath = null;
    const cleanup = () => {
      if (tempPatchPath) {
        try {
          if (fs.existsSync(tempPatchPath)) fs.unlinkSync(tempPatchPath);
        } catch {
          // ignore
        }
        tempPatchPath = null;
      }
    };

    const parsedUnc = useWsl ? parseWslUncPath(cwd) : null;
    const effectiveDistro = thread.wslDistro || parsedUnc?.distro || '';
    const effectiveWslPath = thread.wslPath || parsedUnc?.linuxPath || '';

    if (thread.provider === 'codex') {
      const cliArgs = buildCodexExecArgs({
        model: thread.model,
        externalThreadId: thread.externalThreadId,
      });
      stdinPayload = fullPrompt;

      if (useWsl) {
        spawnCmd = 'wsl.exe';
        spawnArgs = [];
        if (effectiveDistro) spawnArgs.push('-d', effectiveDistro);
        if (effectiveWslPath) spawnArgs.push('--cd', effectiveWslPath);
        spawnArgs.push('--', 'codex', ...cliArgs);
      } else {
        spawnCmd = provInfo.binary;
        spawnArgs = cliArgs;
      }
    } else if (thread.provider === 'dsh') {
      // DeepSeek Harness (dsh) headless NDJSON mode (never pass --model; use Cordis --patch overlay instead)
      if (thread.model && !useWsl) {
        const rawModel = String(thread.model).trim();
        const sepIdx = rawModel.indexOf('::');
        const dshProvider = sepIdx > 0 ? rawModel.slice(0, sepIdx).trim() : 'deepseek-official';
        const dshModelId = sepIdx > 0 ? rawModel.slice(sepIdx + 2).trim() : rawModel;
        if (dshModelId) {
          tempPatchPath = path.join(os.tmpdir(), `bp-dsh-model-${crypto.randomBytes(6).toString('hex')}.yml`);
          const patchYaml = [
            '- id: agent-default-model',
            "  name: '@deepseek-ai/dsh-agent-default-model'",
            '  config:',
            `    provider: ${JSON.stringify(dshProvider)}`,
            `    model: ${JSON.stringify(dshModelId)}`,
            '',
          ].join('\n');
          try {
            fs.writeFileSync(tempPatchPath, patchYaml, 'utf8');
          } catch {
            tempPatchPath = null;
          }
        }
      }

      const cliArgs = buildDshExecArgs({
        externalThreadId: thread.externalThreadId,
        patchPath: tempPatchPath,
      });
      stdinPayload = fullPrompt;

      if (useWsl) {
        spawnCmd = 'wsl.exe';
        spawnArgs = [];
        if (effectiveDistro) spawnArgs.push('-d', effectiveDistro);
        if (effectiveWslPath) spawnArgs.push('--cd', effectiveWslPath);
        spawnArgs.push('--', 'dsh', ...cliArgs);
      } else {
        spawnCmd = provInfo.binary;
        spawnArgs = cliArgs;
      }
    } else {
      // Antigravity CLI (agy) streaming JSON over stdin (avoids Windows 32KB argv limits & quote issues)
      const cliArgs = buildAgyExecArgs({
        model: thread.model,
        externalThreadId: thread.externalThreadId,
      });
      stdinPayload = JSON.stringify({ event: 'user', message: { content: fullPrompt } }) + '\n';

      if (useWsl) {
        spawnCmd = 'wsl.exe';
        spawnArgs = [];
        if (effectiveDistro) spawnArgs.push('-d', effectiveDistro);
        if (effectiveWslPath) spawnArgs.push('--cd', effectiveWslPath);
        spawnArgs.push('--', 'agy', ...cliArgs);
      } else {
        spawnCmd = provInfo.binary;
        spawnArgs = cliArgs;
      }
    }

    const childEnv = {
      ...process.env,
      BOARDPILOT_URL: this.serverUrl,
      ...(thread.provider === 'agy' ? { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } : {}),
    };
    const launchSpec = useWsl
      ? { cmd: spawnCmd, args: spawnArgs, shell: false, env: childEnv }
      : resolveSpawnCommand(spawnCmd, spawnArgs, childEnv);

    let proc;
    try {
      proc = spawn(launchSpec.cmd, launchSpec.args, {
        cwd: useWsl ? undefined : cwd,
        env: launchSpec.env,
        shell: launchSpec.shell,
        windowsHide: true,
        stdio: [stdinPayload !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
      if (stdinPayload !== null && proc.stdin) {
        proc.stdin.on('error', () => {});
        proc.stdin.end(stdinPayload, 'utf8');
      }
    } catch (err) {
      cleanup();
      assistantMsg.status = 'error';
      assistantMsg.text = `Failed to launch ${launchSpec.cmd}: ${err.message}`;
      this._save({ immediate: true });
      this.eventBus.emit('chat_done', { threadId: thread.id, assistantMsg });
      this._drainQueue(thread.id);
      return;
    }

    const entry = {
      proc,
      assistantMsg,
      interrupted: false,
      pauseQueue: false,
      closed: false,
      killTimer: null,
      cleanup,
    };
    this.runningProcs.set(thread.id, entry);
    const stdoutDecoder = new StringDecoder('utf8');
    let stdoutBuf = '';
    let stderrAcc = '';
    let gotFinalText = false;
    let streamError = null;
    let receivedStdoutLines = 0;
    let receivedJsonEvents = 0;
    const rawStdoutSamples = [];
    let lastEventWasTool = false;
    const seenToolIds = new Set();
    let resultGraceTimer = null;
    let authRequiredTriggered = false;

    const handleAgyAuthRequired = (triggerSample = '') => {
      if (authRequiredTriggered || entry.closed) return;
      authRequiredTriggered = true;
      entry.pauseQueue = true;
      thread.externalThreadId = null;
      assistantMsg.authRequired = {
        provider: 'agy',
        useWsl,
        wslDistro: effectiveDistro,
      };
      this._killEntry(entry);

      const envLabel = useWsl ? `WSL${effectiveDistro ? ` (${effectiveDistro})` : ''}` : 'local environment';
      const loginCmd = useWsl
        ? `wsl${effectiveDistro ? ` -d ${effectiveDistro}` : ''} -- agy login --no-browser`
        : 'agy login --no-browser';
      const wslNote = useWsl
        ? '\n\nWSL Linux and Windows keep separate Antigravity logins, so signing in once on Windows does not sign in inside WSL.'
        : '';
      const verTag = provInfo?.version ? ` (${provInfo.version})` : '';
      const cleanTriggerLine = (
        stripAnsiSimple(triggerSample)
          .trim()
          .split(/\r?\n/)
          .find((l) => isAgyAuthPromptText(l)) || ''
      )
        .replace(/(https:\/\/accounts\.google\.com\/[^\s?]+)\?[^\s]+/gi, '$1?...')
        .slice(0, 160);
      const diagBlock = `\n\nBinary: \`${spawnCmd}\`${verTag}${cleanTriggerLine ? `\nDetected: \`${cleanTriggerLine}\`` : ''}`;
      finalize(
        'error',
        `Antigravity CLI (\`agy\`) in **${envLabel}** is not signed in yet.${wslNote}\n\nClick **Sign in to Antigravity** below to open Google Sign-In and paste the \`4/0A...\` authorization code directly without interrupting chat, or run:\n\n\`\`\`bash\n${loginCmd}\n\`\`\`${diagBlock}`
      );
    };

    const handleLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      if (thread.provider === 'agy' && receivedJsonEvents === 0 && isAgyAuthPromptText(line)) {
        handleAgyAuthRequired(line);
        return;
      }
      receivedStdoutLines += 1;
      rawStdoutSamples.push(line.slice(0, 240));
      if (rawStdoutSamples.length > 8) rawStdoutSamples.shift();
      const parsed = parseProviderJsonLine(thread.provider, line);
      if (parsed._isJson) receivedJsonEvents += 1;

      if (parsed.threadId && parsed.threadId !== thread.externalThreadId) {
        thread.externalThreadId = parsed.threadId;
        this._save();
      }
      if (parsed.toolEvent) {
        const isDupById = parsed.toolId && seenToolIds.has(parsed.toolId);
        const isDupByPhase =
          !parsed.toolId &&
          parsed.toolPhase === 'completed' &&
          assistantMsg.tools.length > 0 &&
          assistantMsg.tools[assistantMsg.tools.length - 1] === parsed.toolEvent;
        if (!isDupById && !isDupByPhase) {
          if (parsed.toolId) seenToolIds.add(parsed.toolId);
          assistantMsg.tools.push(parsed.toolEvent);
          lastEventWasTool = true;
          this.eventBus.emit('chat_tool', {
            threadId: thread.id,
            messageId: assistantMsg.id,
            toolEvent: parsed.toolEvent,
          });
        }
      }
      if (parsed.text) {
        const prefix =
          lastEventWasTool && assistantMsg.text && !assistantMsg.text.endsWith('\n') && !parsed.text.startsWith('\n')
            ? '\n\n'
            : '';
        lastEventWasTool = false;
        const delta = prefix + parsed.text;
        assistantMsg.text += delta;
        this.eventBus.emit('chat_delta', {
          threadId: thread.id,
          messageId: assistantMsg.id,
          delta,
        });
      }
      if (parsed.textBlock) {
        const block = String(parsed.textBlock);
        if (!assistantMsg.text) {
          assistantMsg.text = block;
          this.eventBus.emit('chat_delta', {
            threadId: thread.id,
            messageId: assistantMsg.id,
            delta: block,
          });
        } else if (
          assistantMsg.text.trim() !== block.trim() &&
          !assistantMsg.text.trimEnd().endsWith(block.trim())
        ) {
          const sep = assistantMsg.text.endsWith('\n\n')
            ? ''
            : assistantMsg.text.endsWith('\n')
              ? '\n'
              : '\n\n';
          const delta = sep + block;
          assistantMsg.text += delta;
          this.eventBus.emit('chat_delta', {
            threadId: thread.id,
            messageId: assistantMsg.id,
            delta,
          });
        }
        gotFinalText = true;
        lastEventWasTool = false;
      } else if (parsed.finalText) {
        const finalStr = String(parsed.finalText);
        if (!assistantMsg.text.trim()) {
          assistantMsg.text = finalStr;
          this.eventBus.emit('chat_delta', {
            threadId: thread.id,
            messageId: assistantMsg.id,
            delta: finalStr,
          });
        } else if (finalStr.trim() && !assistantMsg.text.includes(finalStr.trim())) {
          const sep = assistantMsg.text.endsWith('\n\n')
            ? ''
            : assistantMsg.text.endsWith('\n')
              ? '\n'
              : '\n\n';
          const delta = sep + finalStr;
          assistantMsg.text += delta;
          this.eventBus.emit('chat_delta', {
            threadId: thread.id,
            messageId: assistantMsg.id,
            delta,
          });
        }
        gotFinalText = true;
        lastEventWasTool = false;
      }
      if (parsed.error) {
        if (!stderrAcc.includes(parsed.error)) {
          stderrAcc += `\n${parsed.error}`;
        }
        if (!parsed.nonFatal) {
          streamError = parsed.error;
        }
      }
      if (thread.provider === 'agy' && parsed.isTerminalResult && !resultGraceTimer) {
        resultGraceTimer = setTimeout(() => {
          if (!entry.closed) {
            this._killEntry(entry);
          }
        }, 5000);
        if (typeof resultGraceTimer.unref === 'function') resultGraceTimer.unref();
      }
    };

    const finalize = (statusOverride, errMsg = null) => {
      if (entry.closed) return;
      entry.closed = true;
      if (resultGraceTimer) {
        clearTimeout(resultGraceTimer);
        resultGraceTimer = null;
      }
      if (entry.killTimer) {
        clearTimeout(entry.killTimer);
        entry.killTimer = null;
      }
      entry.cleanup?.();
      if (this.runningProcs.get(thread.id) === entry) {
        this.runningProcs.delete(thread.id);
      }

      if (entry.interrupted) {
        assistantMsg.status = 'stopped';
        if (!assistantMsg.text.trim()) {
          assistantMsg.text = '(Stopped)';
        }
      } else if (statusOverride === 'error') {
        assistantMsg.status = 'error';
        assistantMsg.text = errMsg || assistantMsg.text;
      } else if (statusOverride === 'done') {
        assistantMsg.status = 'done';
        if (!assistantMsg.text.trim()) {
          assistantMsg.text = '(Completed with no text output.)';
        }
      } else {
        assistantMsg.status = 'error';
        const errTail = stderrAcc.trim().slice(-800);
        // Reset externalThreadId if the session itself failed to start/resume or hit an unsupported model
        if (
          !assistantMsg.text.trim() ||
          /model is not supported|thread\/resume failed|not resumable/i.test(stderrAcc)
        ) {
          thread.externalThreadId = null;
        }
        assistantMsg.text += (assistantMsg.text ? '\n\n' : '') + (errMsg || `[CLI exited]${errTail ? `\n${errTail}` : ''}`);
      }

      thread.updatedAt = Date.now();
      this._save({ immediate: true });
      this.eventBus.emit('chat_done', { threadId: thread.id, assistantMsg });
      if (!entry.pauseQueue) {
        this._drainQueue(thread.id);
      }
    };

    const maybeAttachAgyAuth = () => {
      if (
        thread.provider === 'agy' &&
        !assistantMsg.authRequired &&
        (isAgyAuthErrorText(stderrAcc) || isAgyAuthErrorText(streamError || ''))
      ) {
        assistantMsg.authRequired = {
          provider: 'agy',
          useWsl,
          wslDistro: effectiveDistro,
        };
      }
    };

    proc.stdout.on('data', (chunk) => {
      const text = stdoutDecoder.write(chunk);
      const authWindow = stdoutBuf.slice(-512) + text;
      stdoutBuf += text;
      if (thread.provider === 'agy' && receivedJsonEvents === 0 && isAgyAuthPromptText(authWindow)) {
        handleAgyAuthRequired(authWindow);
        return;
      }
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const l of lines) handleLine(l);
    });

    proc.stderr.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      const authWindow = stderrAcc.slice(-512) + str;
      stderrAcc += str;
      if (stderrAcc.length > 16384) stderrAcc = stderrAcc.slice(-16384);
      if (thread.provider === 'agy' && receivedJsonEvents === 0 && isAgyAuthPromptText(authWindow)) {
        handleAgyAuthRequired(authWindow);
      }
    });

    proc.on('close', (code) => {
      stdoutBuf += stdoutDecoder.end();
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      if (entry.interrupted) {
        finalize('done');
      } else if (streamError) {
        maybeAttachAgyAuth();
        const errTail = stderrAcc.trim().slice(-800);
        const detail = errTail && !errTail.includes(streamError) ? `${streamError}\n${errTail}` : errTail || streamError;
        finalize('failed', detail);
      } else if (code === 0 || gotFinalText) {
        if (!assistantMsg.text.trim()) {
          thread.externalThreadId = null;
          maybeAttachAgyAuth();
          const errTail = stderrAcc.trim().slice(-800);
          const verTag = provInfo?.version ? ` (${provInfo.version})` : '';
          const sampleBlock =
            rawStdoutSamples.length > 0
              ? `\nRaw stdout (${receivedStdoutLines} line${receivedStdoutLines === 1 ? '' : 's'}):\n${rawStdoutSamples.join('\n')}`
              : '';
          if (errTail) {
            finalize(
              'failed',
              `[${thread.provider} exited with code ${code} and no text output]\nBinary: ${spawnCmd}${verTag}\n${errTail}${sampleBlock}`
            );
          } else if (receivedStdoutLines === 0) {
            if (thread.provider === 'agy') {
              finalize(
                'failed',
                `[agy exited with code ${code} with no output]\nBinary: ${spawnCmd}${verTag}\nPossible causes: (1) \`agy\` resolved to the Antigravity IDE launcher instead of the standalone Antigravity CLI (\`%LOCALAPPDATA%\\\\agy\\\\bin\\\\agy.exe\`); (2) CLI is not signed in (run \`agy login\` in a terminal); (3) CLI version is outdated (run \`agy update\`).`
              );
            } else {
              finalize(
                'failed',
                `[${thread.provider} exited with code ${code} with no output]\nBinary: ${spawnCmd}${verTag}`
              );
            }
          } else {
            const agyHint =
              thread.provider === 'agy'
                ? '\nHint: If `agy` is outdated or not signed in, run `agy update` and `agy` once in a terminal, then retry.'
                : '';
            finalize(
              'failed',
              `[${thread.provider} exited with code ${code} with no text output]\nBinary: ${spawnCmd}${verTag}${sampleBlock}${agyHint}`
            );
          }
        } else {
          finalize('done');
        }
      } else {
        maybeAttachAgyAuth();
        const errTail = stderrAcc.trim().slice(-800);
        finalize('failed', `[CLI exited with code ${code}]${errTail ? `\n${errTail}` : ''}`);
      }
    });

    proc.on('error', (err) => {
      finalize('error', `Process error: ${err.message}`);
    });
  }

module.exports = {
  buildAgyExecArgs,
  buildDshExecArgs,
  buildCodexExecArgs,
  spawnCliTurn,
};
