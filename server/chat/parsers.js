'use strict';

const { stripAnsi } = require('../utils');

function stripAnsiSimple(str) {
  return stripAnsi(str);
}

function parseWslUncPath(winPath) {
  const m = String(winPath || '').trim().match(/^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(?:\\(.*))?$/i);
  if (!m) return null;
  const rel = (m[2] || '').replace(/\\/g, '/').replace(/^\/+/, '');
  return {
    distro: m[1],
    linuxPath: '/' + rel,
  };
}

function isAgyAuthPromptText(str) {
  const clean = stripAnsiSimple(str);
  return (
    /waiting for authentication\s*\(timeout/i.test(clean) ||
    /paste the authorization code here/i.test(clean) ||
    (/accounts\.google\.com\/o\/oauth2/i.test(clean) && /antigravity\.google\/oauth-callback/i.test(clean))
  );
}

function isAgyAuthErrorText(str) {
  const clean = stripAnsiSimple(str);
  return /authentication (?:required|failed|timed out)|not logged into antigravity|auth expired|sign in required|please (?:log|sign) in/i.test(
    clean
  );
}

function extractAuthUrl(str) {
  const clean = stripAnsiSimple(str);
  const m =
    clean.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/i) ||
    clean.match(/https:\/\/[^\s"'<>]*oauth[^\s"'<>]*/i) ||
    clean.match(/https:\/\/antigravity\.google\/[^\s"'<>]+/i);
  if (!m) return '';
  return m[0].replace(/[.,;)\]]+$/, '');
}

function parseAgyModelsOutput(raw) {
  const cleaned = stripAnsiSimple(raw).trim();
  if (!cleaned) return [];

  // 1. JSON format (e.g. `agy models --json`)
  try {
    const parsed = JSON.parse(cleaned);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.models) ? parsed.models : [];
    if (list.length > 0) {
      const seen = new Set();
      const mapped = [];
      for (const m of list) {
        if (!m) continue;
        const id = typeof m === 'string' ? m.trim() : String(m.id || m.name || m.slug || '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const label = typeof m === 'string'
          ? id
          : String(m.displayName || m.display_name || m.label || m.name || id).trim();
        mapped.push({ id, label });
      }
      if (mapped.length > 0) return mapped;
    }
  } catch {
    // Fall through to plain-text table parsing
  }

  // 2. Plain-text table/list format (e.g. `agy models`)
  const seen = new Set();
  const mapped = [];
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^[-*•]\s+/, '');
    if (!line) continue;
    if (/^(model|id|slug|available(\s+models)?|name)\b(\s+(label|display|description|name|status|plan))*\s*:?$/i.test(line) || /^[-=─━\s|+]+$/.test(line)) {
      continue;
    }
    const m = line.match(/^([a-z0-9][a-z0-9._:/-]{2,})(?:\s{2,}|\t+|\s+[|—–-]\s+|\s+)(.+)?$/i);
    if (!m) {
      if (/^[a-z0-9][a-z0-9._:/-]{2,}$/i.test(line) && !seen.has(line)) {
        seen.add(line);
        mapped.push({ id: line, label: line });
      }
      continue;
    }
    const id = m[1].trim();
    if (!id || seen.has(id)) continue;
    // Skip column headers accidentally matching slug pattern
    if (/^(model|id|slug|name|status|default)$/i.test(id)) continue;
    seen.add(id);
    const rest = (m[2] || '').trim().replace(/\s+\|\s+.*$/, '').trim();
    mapped.push({ id, label: rest || id });
  }
  return mapped;
}


function parseProviderJsonLine(provider, line) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return { text: line + '\n', _isJson: false };
  }

  if (provider === 'codex') {
    if (obj.type === 'thread.started' && obj.thread_id) {
      return { threadId: obj.thread_id, _isJson: true };
    }
    // Codex JSONL events: item.completed / item.updated / agent_message / delta
    const item = obj.item || obj;
    if (obj.type === 'item.completed' && item.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
      return { textBlock: item.text, finalText: item.text, _isJson: true };
    }
    if (item.type === 'command_execution' && item.command) {
      return {
        toolEvent: `cmd: ${item.command}`,
        toolId: item.id || null,
        toolPhase: obj.type === 'item.completed' ? 'completed' : obj.type === 'item.started' ? 'started' : '',
        _isJson: true,
      };
    }
    if (item.type === 'mcp_tool_call' && (item.tool || item.name)) {
      return {
        toolEvent: `mcp: ${item.tool || item.name}`,
        toolId: item.id || null,
        toolPhase: obj.type === 'item.completed' ? 'completed' : obj.type === 'item.started' ? 'started' : '',
        _isJson: true,
      };
    }
    if (obj.type === 'item.completed' && item.type === 'file_change' && Array.isArray(item.changes) && item.changes.length > 0) {
      const paths = item.changes.map((c) => c?.path).filter(Boolean).slice(0, 3).join(', ');
      if (paths) {
        return {
          toolEvent: `edit: ${paths}`,
          toolId: item.id || null,
          toolPhase: 'completed',
          _isJson: true,
        };
      }
    }
    if (obj.type === 'item.completed' && item.type === 'error' && item.message) {
      return { error: String(item.message), nonFatal: true, _isJson: true };
    }
    if (obj.delta && typeof obj.delta === 'string') {
      return { text: obj.delta, _isJson: true };
    }
    if (obj.type === 'turn.failed' || obj.type === 'error') {
      const errMsg =
        typeof obj.error === 'string'
          ? obj.error
          : obj.error?.message || obj.message || 'Codex turn failed';
      const nonFatal = obj.type === 'error' && /^reconnecting\b/i.test(String(errMsg).trim());
      return { error: errMsg, nonFatal, _isJson: true };
    }
    return { _isJson: true };
  }

  if (provider === 'dsh') {
    const ev = obj.type || obj.event || '';
    const sessionId =
      obj.sessionId || obj.session_id || obj.session?.id || obj.data?.sessionId || null;

    if (ev === 'session' || ev === 'session.started' || ev === 'session_started') {
      return { threadId: sessionId, _isJson: true };
    }
    if (
      ev === 'tool_call' ||
      ev === 'tool_use' ||
      ev === 'tool_start' ||
      ev === 'tool.started' ||
      ev === 'tool.call'
    ) {
      const tName = obj.name || obj.tool || obj.toolName || obj.tool_name || obj.data?.name || 'tool';
      return { toolEvent: `tool: ${tName}`, threadId: sessionId, _isJson: true };
    }
    if (
      ev === 'text_delta' ||
      ev === 'assistant_delta' ||
      ev === 'content_block_delta' ||
      ev === 'delta'
    ) {
      const delta =
        typeof obj.delta === 'string'
          ? obj.delta
          : obj.delta?.text ?? obj.text ?? obj.content ?? obj.data?.text ?? '';
      return { text: String(delta), threadId: sessionId, _isJson: true };
    }
    if (
      ev === 'result' ||
      ev === 'done' ||
      ev === 'completed' ||
      ev === 'final' ||
      ev === 'assistant_message' ||
      ev === 'turn.completed'
    ) {
      const resp =
        obj.text ??
        obj.answer ??
        obj.output ??
        obj.response ??
        obj.result?.text ??
        obj.message?.content ??
        obj.content ??
        '';
      const reasonErr =
        ev === 'final' && obj.reason && obj.reason.kind && obj.reason.kind !== 'completed'
          ? obj.reason.message || obj.reason.code || obj.reason.kind
          : null;
      const out = {
        finalText: typeof resp === 'string' ? resp : '',
        threadId: sessionId,
        error:
          reasonErr ||
          (obj.status === 'error' || obj.ok === false ? obj.error || obj.message || 'DSH error' : null),
        _isJson: true,
      };
      if (ev === 'assistant_message' && typeof resp === 'string' && resp) {
        out.textBlock = resp;
      }
      return out;
    }
    if (ev === 'error' || obj.error) {
      return {
        error:
          typeof obj.error === 'string'
            ? obj.error
            : obj.error?.message || obj.message || 'DSH error',
        threadId: sessionId,
        _isJson: true,
      };
    }
    if (typeof obj.text === 'string') {
      return { text: obj.text, threadId: sessionId, _isJson: true };
    }
    return { threadId: sessionId, _isJson: true };
  }

  // Antigravity (agy --input-format stream-json --output-format stream-json)
  const extractContentText = (val) => {
    if (typeof val === 'string') return val;
    if (Array.isArray(val)) {
      return val
        .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
        .join('');
    }
    return '';
  };

  const ev = obj.event || obj.type || '';
  if (ev === 'init') {
    return { threadId: obj.conversation_id || obj.init?.conversation_id || null, _isJson: true };
  }

  const su =
    ev === 'step_update' && obj.step_update && typeof obj.step_update === 'object'
      ? obj.step_update
      : obj;
  const stepType = su.step_type || '';
  const sessionId =
    su.conversation_id ||
    obj.conversation_id ||
    obj.result?.conversation_id ||
    obj.session_id ||
    obj.conversationId ||
    obj.thread_id ||
    null;

  if (stepType === 'tool' || ev === 'tool_use' || ev === 'tool_call' || ev === 'tool_start') {
    // Skip duplicate ACTIVE step_update notifications; emit when DONE (or flat events with no state)
    if (ev === 'step_update' && su.state === 'ACTIVE') {
      return { threadId: sessionId, _isJson: true };
    }
    const tName = su.tool_name || su.tool_info?.name || su.name || su.tool || 'tool';
    return { toolEvent: `tool: ${tName}`, threadId: sessionId, _isJson: true };
  }
  if (stepType === 'agent_response') {
    if (typeof su.text_delta === 'string' && su.text_delta) {
      return { text: su.text_delta, threadId: sessionId, _isJson: true };
    }
    if (su.state === 'DONE') {
      const doneText = extractContentText(su.text ?? su.content ?? su.message?.content);
      if (doneText) {
        return { textBlock: doneText, finalText: doneText, threadId: sessionId, _isJson: true };
      }
    }
  }
  if (ev === 'text_delta' || ev === 'content_block_delta') {
    const delta = su.delta?.text ?? su.text_delta ?? su.text ?? su.content ?? '';
    return { text: String(delta), threadId: sessionId, _isJson: true };
  }
  if (ev === 'result' || ev === 'turn_complete' || ev === 'completed') {
    const resObj = obj.result && typeof obj.result === 'object' ? obj.result : obj;
    const resp = extractContentText(
      resObj.response ?? resObj.text ?? resObj.output ?? obj.response ?? obj.message?.content ?? ''
    );
    const isErr = resObj.status && !/^(success|ok|completed)$/i.test(String(resObj.status));
    const deniedActions = Array.isArray(resObj.denied_actions)
      ? resObj.denied_actions
      : Array.isArray(obj.denied_actions)
        ? obj.denied_actions
        : [];
    const deniedErr =
      !isErr && !String(resp || '').trim() && deniedActions.length > 0
        ? `Tool permission denied in headless mode: ${deniedActions
            .map((a) => (typeof a === 'string' ? a : a?.tool || a?.action || JSON.stringify(a)))
            .join(', ')}`
        : null;
    const rawErr = resObj.error ?? obj.error;
    const normErr =
      rawErr === undefined || rawErr === null || rawErr === ''
        ? ''
        : typeof rawErr === 'string'
          ? rawErr
          : rawErr?.message || JSON.stringify(rawErr);
    const errStr = isErr
      ? normErr || `Antigravity ended with status: ${resObj.status}`
      : deniedErr || null;
    return {
      finalText: resp,
      threadId: sessionId,
      error: errStr,
      isTerminalResult: ev === 'result',
      _isJson: true,
    };
  }
  if (ev === 'error' || obj.error || su.error) {
    const errVal = obj.error || su.error;
    return {
      error: typeof errVal === 'string' ? errVal : errVal?.message || obj.message || 'CLI error',
      threadId: sessionId,
      _isJson: true,
    };
  }
  if (typeof su.text === 'string' && su.text) {
    return { text: su.text, threadId: sessionId, _isJson: true };
  }
  return { threadId: sessionId, _isJson: true };
}


module.exports = {
  stripAnsiSimple,
  parseWslUncPath,
  isAgyAuthPromptText,
  isAgyAuthErrorText,
  extractAuthUrl,
  parseAgyModelsOutput,
  parseProviderJsonLine,
};
