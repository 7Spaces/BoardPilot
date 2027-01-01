'use strict';

const { MCP_TOOLS } = require('../mcp-handler');

const CUSTOM_API_TOOL_NAMES = new Set([
  'boardpilot_snapshot',
  'boardpilot_status',
  'boardpilot_connect',
  'boardpilot_disconnect',
  'boardpilot_read',
  'boardpilot_send',
  'boardpilot_exec',
  'boardpilot_wait',
  'boardpilot_control',
  'boardpilot_trigger',
  'boardpilot_analyze_logs',
  'boardpilot_symbolize_crash',
  'boardpilot_transfer_file',
  'boardpilot_timeline_read',
  'boardpilot_workflow',
  'boardpilot_run_tests',
  'boardpilot_security_status',
  'boardpilot_request_user_action',
  'boardpilot_list_files',
  'boardpilot_read_file',
  'boardpilot_write_file',
  'boardpilot_run_command',
  'boardpilot_build_flash_verify',
]);

function buildCustomEndpointUrl(baseUrl, protocol = 'openai') {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (protocol === 'anthropic') {
    if (/\/messages$/i.test(clean)) return clean;
    if (/\/v\d+$/i.test(clean)) return `${clean}/messages`;
    return `${clean}/v1/messages`;
  }
  if (/\/chat\/completions$/i.test(clean)) return clean;
  if (/\/(?:v\d+(?:beta)?|openai)(?:\/openai)?$/i.test(clean)) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

function buildCustomModelsUrl(baseUrl) {
  let clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  clean = clean.replace(/\/(?:chat\/completions|messages)$/i, '').replace(/\/+$/, '');
  if (!clean) return '';
  if (/\/models$/i.test(clean)) return clean;
  if (/\/(?:v\d+(?:beta)?|openai)(?:\/openai)?$/i.test(clean)) return `${clean}/models`;
  return `${clean}/v1/models`;
}

function buildCustomApiTools(protocol = 'openai') {
  const selected = (MCP_TOOLS || []).filter((t) => CUSTOM_API_TOOL_NAMES.has(t.name));
  return selected.map((t) => {
    const schema = t.inputSchema || {};
    const params = {
      type: 'object',
      properties: schema.properties || {},
    };
    if (Array.isArray(schema.required) && schema.required.length > 0) {
      params.required = schema.required;
    }
    if (protocol === 'anthropic') {
      return {
        name: t.name,
        description: t.description || '',
        input_schema: params,
      };
    }
    return {
      type: 'function',
      function: {
        name: t.name,
        description: t.description || '',
        parameters: params,
      },
    };
  });
}

function buildCustomModelsList(cfg = {}) {
  const seen = new Set();
  const ids = [];
  const rawList = [cfg.model, ...(Array.isArray(cfg.models) ? cfg.models : [])];
  for (const raw of rawList) {
    const id = String(raw || '').trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  const autoLabel = cfg.model
    ? `Auto (Default: ${cfg.model})`
    : 'Auto (Custom API default)';
  return [
    { id: '', label: autoLabel },
    ...ids.map((id) => ({ id, label: id })),
  ];
}


async function fetchCustomApiModels({ baseUrl, apiKey, protocol } = {}) {
    const saved = this.getCustomApiConfig();
    const resolvedBaseUrl = String(baseUrl !== undefined && String(baseUrl).trim() ? baseUrl : saved.baseUrl)
      .trim()
      .replace(/\/+$/, '');
    const resolvedKey = String(apiKey !== undefined && String(apiKey).trim() ? apiKey : saved.apiKey).trim();
    const resolvedProtocol = protocol === 'anthropic' || protocol === 'openai' ? protocol : saved.protocol;

    if (!resolvedBaseUrl) {
      throw new Error('Base URL is required to fetch models');
    }
    if (!resolvedKey) {
      throw new Error('API Key is required to fetch models');
    }

    const url = buildCustomModelsUrl(resolvedBaseUrl);
    if (!url) {
      throw new Error('Invalid Base URL');
    }

    const headers =
      resolvedProtocol === 'anthropic'
        ? {
            'x-api-key': resolvedKey,
            'anthropic-version': '2023-06-01',
            Authorization: `Bearer ${resolvedKey}`,
          }
        : {
            Authorization: `Bearer ${resolvedKey}`,
          };

    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(10000),
    });
    const rawText = await res.text();
    if (!res.ok) {
      const snippet = rawText.slice(0, 300).split(resolvedKey).join('[redacted]');
      throw new Error(`HTTP ${res.status} from ${url}: ${snippet || res.statusText}`);
    }

    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      throw new Error(`Invalid JSON response from ${url}`);
    }

    const list = Array.isArray(data)
      ? data
      : Array.isArray(data?.data)
        ? data.data
        : Array.isArray(data?.models)
          ? data.models
          : [];
    const seen = new Set();
    const models = [];
    for (const item of list) {
      const id =
        typeof item === 'string'
          ? item.trim()
          : String(item?.id || item?.name || item?.slug || '').trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        models.push(id);
      }
    }
    models.sort((a, b) => a.localeCompare(b));
    return { ok: true, url, models };
  }


async function runCustomApiTurn({ thread, userMsg, assistantMsg, fullPrompt }) {
    const cfg = this.getCustomApiConfig();
    const effectiveModel = String(thread.model || cfg.model || '').trim();
    const missing = [];
    if (!cfg.baseUrl) missing.push('Base URL');
    if (!cfg.apiKey) missing.push('API Key');
    if (!effectiveModel) missing.push('Model ID');

    if (missing.length > 0) {
      assistantMsg.status = 'error';
      assistantMsg.text = `Custom API 尚未配置完整（缺少：${missing.join('、')}）。\n\n请点击 AI Chat 右上角设置按钮，展开 **Custom API / 公司中转站**，填写 Base URL、API Key 与 Model ID 后点击 Save。`;
      this._save({ immediate: true });
      this.eventBus.emit('chat_done', { threadId: thread.id, assistantMsg });
      this._drainQueue(thread.id);
      return;
    }

    assistantMsg.model = effectiveModel;
    const abortController = new AbortController();
    const entry = {
      proc: {
        kill: () => {
          try {
            abortController.abort();
          } catch {
            // ignore
          }
        },
      },
      assistantMsg,
      interrupted: false,
      pauseQueue: false,
      closed: false,
      killTimer: null,
      cleanup: () => {},
    };
    this.runningProcs.set(thread.id, entry);

    const emitDelta = (delta) => {
      if (!delta) return;
      assistantMsg.text += delta;
      this.eventBus.emit('chat_delta', {
        threadId: thread.id,
        messageId: assistantMsg.id,
        delta,
      });
    };

    const project = this.projectManager.getActive();
    const sessions = this.sessionManager.list();
    const systemPrompt = [
      'You are BoardPilot AI, an embedded debugging assistant integrated directly into the BoardPilot multi-serial & Telnet workbench.',
      `Active Project: ${project ? `${project.name} (${project.rootPath})` : 'none'}`,
      `Open Sessions: ${sessions.map((s) => `${s.id} (${s.name}, ${s.type}, ${s.status})`).join(', ') || 'none'}`,
      'Use the provided BoardPilot tools to read logs, analyze errors, inspect/patch project files, execute commands, or request user hardware actions.',
      'Reply concisely in the same language as the user.',
    ].join('\n');

    const priorMsgs = (thread.messages || [])
      .filter((m) => m.id !== userMsg?.id && m.id !== assistantMsg.id && (m.role === 'user' || m.role === 'assistant'))
      .filter((m) => m.status !== 'error' && String(m.text || '').trim())
      .slice(-20)
      .map((m) => ({ role: m.role, content: String(m.text) }));

    const messages = [...priorMsgs, { role: 'user', content: fullPrompt }];
    const tools = cfg.enableTools !== false && this.mcpDispatcher ? buildCustomApiTools(cfg.protocol) : [];
    const endpointUrl = buildCustomEndpointUrl(cfg.baseUrl, cfg.protocol);
    const MAX_TOOL_ROUNDS = 12;

    const { StringDecoder } = require('string_decoder');

    const readResponseEvents = async (res, onEventData) => {
      const ctype = (res.headers.get('content-type') || '').toLowerCase();
      if (!res.body || typeof res.body.getReader !== 'function') {
        const text = await res.text();
        return { isSse: false, rawText: text };
      }
      const reader = res.body.getReader();
      const decoder = new StringDecoder('utf8');
      let isSse = ctype.includes('text/event-stream');
      let decided = isSse;
      let buf = '';
      let rawText = '';

      const flushSseLines = (final = false) => {
        const lines = buf.split(/\r?\n/);
        buf = final ? '' : lines.pop() || '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || line.startsWith(':')) continue;
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          let parsed;
          try {
            parsed = JSON.parse(payload);
          } catch {
            continue;
          }
          onEventData(parsed);
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = decoder.write(Buffer.from(value));
        if (!decided) {
          rawText += chunk;
          const trimmed = rawText.trimStart();
          if (!trimmed) continue;
          if (trimmed.startsWith('data:') || trimmed.startsWith('event:')) {
            isSse = true;
            decided = true;
            buf = rawText;
            rawText = '';
            flushSseLines(false);
          } else {
            isSse = false;
            decided = true;
          }
        } else if (isSse) {
          buf += chunk;
          flushSseLines(false);
        } else {
          rawText += chunk;
        }
      }

      const tail = decoder.end();
      if (isSse) {
        buf += tail;
        flushSseLines(true);
        return { isSse: true, rawText: '' };
      }
      rawText += tail;
      return { isSse: false, rawText };
    };

    const execToolCall = async (toolName, rawArgs) => {
      const toolLabel = `mcp: ${toolName}`;
      assistantMsg.tools.push(toolLabel);
      this.eventBus.emit('chat_tool', {
        threadId: thread.id,
        messageId: assistantMsg.id,
        toolEvent: toolLabel,
      });

      let parsedArgs = {};
      if (rawArgs && typeof rawArgs === 'object') {
        parsedArgs = rawArgs;
      } else if (typeof rawArgs === 'string' && rawArgs.trim()) {
        try {
          parsedArgs = JSON.parse(rawArgs);
        } catch {
          parsedArgs = {};
        }
      }
      try {
        const result = await this.mcpDispatcher.callTool(toolName, parsedArgs);
        return JSON.stringify(result).slice(0, 24000);
      } catch (err) {
        return `Error: ${err.message || 'Tool execution failed'}`;
      }
    };

    const sanitizeErr = (text) =>
      String(text || '')
        .slice(0, 600)
        .split(cfg.apiKey)
        .join('[redacted]');

    let caughtErr = null;
    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
        if (entry.interrupted) break;
        let roundNeedSep = round > 0 && Boolean(assistantMsg.text) && !assistantMsg.text.endsWith('\n');

        const emitRoundText = (txt) => {
          if (!txt) return;
          if (roundNeedSep && !txt.startsWith('\n')) {
            emitDelta('\n\n' + txt);
          } else {
            emitDelta(txt);
          }
          roundNeedSep = false;
        };

        if (cfg.protocol === 'anthropic') {
          const body = {
            model: effectiveModel,
            max_tokens: 4096,
            system: systemPrompt,
            messages,
            stream: true,
          };
          if (tools.length > 0) body.tools = tools;

          const res = await fetch(endpointUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-api-key': cfg.apiKey,
              'anthropic-version': '2023-06-01',
            },
            body: JSON.stringify(body),
            signal: abortController.signal,
          });
          if (!res.ok) {
            const errText = await res.text().catch(() => '');
            throw new Error(`HTTP ${res.status}: ${sanitizeErr(errText) || res.statusText}`);
          }

          const blocksByIdx = new Map();
          const { isSse, rawText } = await readResponseEvents(res, (ev) => {
            if (ev.type === 'content_block_start' && typeof ev.index === 'number' && ev.content_block) {
              const blk = ev.content_block;
              if (blk.type === 'tool_use') {
                blocksByIdx.set(ev.index, {
                  type: 'tool_use',
                  id: blk.id || `toolu_${ev.index}`,
                  name: blk.name || '',
                  inputJson: '',
                });
              } else if (blk.type === 'text') {
                blocksByIdx.set(ev.index, { type: 'text', text: String(blk.text || '') });
                if (blk.text) emitRoundText(String(blk.text));
              }
            } else if (ev.type === 'content_block_delta' && typeof ev.index === 'number' && ev.delta) {
              const target = blocksByIdx.get(ev.index);
              if (ev.delta.type === 'text_delta' && ev.delta.text) {
                if (target) target.text += ev.delta.text;
                emitRoundText(ev.delta.text);
              } else if (ev.delta.type === 'input_json_delta' && ev.delta.partial_json !== undefined) {
                if (target && target.type === 'tool_use') {
                  target.inputJson += ev.delta.partial_json;
                }
              }
            } else if (ev.type === 'error' && ev.error) {
              throw new Error(sanitizeErr(ev.error.message || JSON.stringify(ev.error)));
            }
          });

          const assistantBlocks = [];
          const toolUseBlocks = [];
          if (!isSse && rawText.trim()) {
            const json = JSON.parse(rawText);
            if (json.error) {
              throw new Error(sanitizeErr(json.error.message || JSON.stringify(json.error)));
            }
            for (const blk of Array.isArray(json.content) ? json.content : []) {
              if (blk.type === 'text' && blk.text) {
                emitRoundText(blk.text);
                assistantBlocks.push({ type: 'text', text: blk.text });
              } else if (blk.type === 'tool_use') {
                assistantBlocks.push(blk);
                toolUseBlocks.push(blk);
              }
            }
          } else {
            const ordered = [...blocksByIdx.entries()].sort((a, b) => a[0] - b[0]);
            for (const [, blk] of ordered) {
              if (blk.type === 'text' && blk.text) {
                assistantBlocks.push({ type: 'text', text: blk.text });
              } else if (blk.type === 'tool_use') {
                let parsedInput = {};
                if (blk.inputJson && blk.inputJson.trim()) {
                  try {
                    parsedInput = JSON.parse(blk.inputJson);
                  } catch {
                    parsedInput = {};
                  }
                }
                const toolObj = { type: 'tool_use', id: blk.id, name: blk.name, input: parsedInput };
                assistantBlocks.push(toolObj);
                toolUseBlocks.push(toolObj);
              }
            }
          }

          if (toolUseBlocks.length > 0 && this.mcpDispatcher) {
            messages.push({ role: 'assistant', content: assistantBlocks });
            const toolResultBlocks = [];
            for (const blk of toolUseBlocks) {
              if (entry.interrupted) break;
              const resultStr = await execToolCall(blk.name, blk.input);
              toolResultBlocks.push({
                type: 'tool_result',
                tool_use_id: blk.id,
                content: resultStr,
              });
            }
            messages.push({ role: 'user', content: toolResultBlocks });
            continue;
          }
          break;
        }

        // OpenAI-compatible Chat Completions protocol
        const body = {
          model: effectiveModel,
          messages: [{ role: 'system', content: systemPrompt }, ...messages],
          stream: true,
        };
        if (tools.length > 0) {
          body.tools = tools;
          body.tool_choice = 'auto';
        }

        const res = await fetch(endpointUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${cfg.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: abortController.signal,
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          throw new Error(`HTTP ${res.status}: ${sanitizeErr(errText) || res.statusText}`);
        }

        let roundText = '';
        const toolCallsMap = new Map();
        const { isSse, rawText } = await readResponseEvents(res, (ev) => {
          if (ev.error) {
            throw new Error(sanitizeErr(ev.error.message || JSON.stringify(ev.error)));
          }
          const choice = Array.isArray(ev.choices) ? ev.choices[0] : null;
          const delta = choice?.delta || {};
          if (typeof delta.content === 'string' && delta.content) {
            roundText += delta.content;
            emitRoundText(delta.content);
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = typeof tc.index === 'number' ? tc.index : 0;
              const cur = toolCallsMap.get(idx) || {
                id: '',
                type: 'function',
                function: { name: '', arguments: '' },
              };
              if (tc.id) cur.id = tc.id;
              if (tc.function?.name) cur.function.name += tc.function.name;
              if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
              toolCallsMap.set(idx, cur);
            }
          }
        });

        let toolCalls = [];
        if (!isSse && rawText.trim()) {
          const json = JSON.parse(rawText);
          if (json.error) {
            throw new Error(sanitizeErr(json.error.message || JSON.stringify(json.error)));
          }
          const msg = json.choices?.[0]?.message || {};
          if (typeof msg.content === 'string' && msg.content) {
            roundText = msg.content;
            emitRoundText(msg.content);
          }
          if (Array.isArray(msg.tool_calls)) {
            toolCalls = msg.tool_calls.map((tc, idx) => ({
              id: tc.id || `call_${round}_${idx}`,
              type: 'function',
              function: {
                name: tc.function?.name || '',
                arguments:
                  typeof tc.function?.arguments === 'string'
                    ? tc.function.arguments
                    : JSON.stringify(tc.function?.arguments || {}),
              },
            }));
          }
        } else {
          toolCalls = [...toolCallsMap.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([idx, tc]) => ({
              id: tc.id || `call_${round}_${idx}`,
              type: 'function',
              function: {
                name: tc.function.name,
                arguments: tc.function.arguments,
              },
            }));
        }

        if (toolCalls.length > 0 && this.mcpDispatcher) {
          messages.push({ role: 'assistant', content: roundText || null, tool_calls: toolCalls });
          for (const tc of toolCalls) {
            if (entry.interrupted) break;
            const resultStr = await execToolCall(tc.function.name, tc.function.arguments);
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: resultStr,
            });
          }
          continue;
        }
        break;
      }
    } catch (err) {
      caughtErr = err;
    } finally {
      entry.closed = true;
      if (entry.killTimer) {
        clearTimeout(entry.killTimer);
        entry.killTimer = null;
      }
      if (this.runningProcs.get(thread.id) === entry) {
        this.runningProcs.delete(thread.id);
      }

      if (entry.interrupted || caughtErr?.name === 'AbortError') {
        assistantMsg.status = 'stopped';
        if (!assistantMsg.text.trim()) assistantMsg.text = '(Stopped)';
      } else if (caughtErr) {
        assistantMsg.status = 'error';
        const errLine = `[Custom API error] ${sanitizeErr(caughtErr.message || String(caughtErr))}`;
        assistantMsg.text += (assistantMsg.text ? '\n\n' : '') + errLine;
      } else {
        assistantMsg.status = 'done';
        if (!assistantMsg.text.trim()) assistantMsg.text = '(Completed with no text output.)';
      }

      thread.updatedAt = Date.now();
      this._save({ immediate: true });
      this.eventBus.emit('chat_done', { threadId: thread.id, assistantMsg });
      if (!entry.pauseQueue) {
        this._drainQueue(thread.id);
      }
    }
  }


module.exports = {
  CUSTOM_API_TOOL_NAMES,
  buildCustomEndpointUrl,
  buildCustomModelsUrl,
  buildCustomApiTools,
  buildCustomModelsList,
  fetchCustomApiModels,
  runCustomApiTurn,
};
