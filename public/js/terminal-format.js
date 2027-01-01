import { state, runtime } from './state.js';
import { formatTimeMs } from './core.js';

export const HL_ANSI_MAP = {
  red: '\x1b[91m',
  yellow: '\x1b[93m',
  green: '\x1b[92m',
  cyan: '\x1b[96m',
  blue: '\x1b[94m',
  magenta: '\x1b[95m',
  'bg-red': '\x1b[41;97m',
  'bg-yellow': '\x1b[43;30m',
  'bg-green': '\x1b[42;30m',
  'bg-cyan': '\x1b[46;30m',
};

export function invalidateHighlightsCache() {
  runtime.compiledHighlightsKey = null;
}

export function getCompiledHighlights() {
  const rules = state.settings.highlights || [];
  const key = JSON.stringify(rules);
  if (key === runtime.compiledHighlightsKey) return runtime.compiledHighlightsCache;
  const out = [];
  for (const r of rules) {
    if (!r || r.enabled === false || !r.pattern) continue;
    try {
      const re = new RegExp(r.pattern, 'gi');
      const color = HL_ANSI_MAP[r.color] || '\x1b[93m';
      const open = r.bold ? `\x1b[1m${color}` : color;
      out.push({ re, open });
    } catch {
      // skip invalid user regex gracefully
    }
  }
  runtime.compiledHighlightsKey = key;
  runtime.compiledHighlightsCache = out;
  return out;
}

export function applyKeywordHighlights(str) {
  const rules = getCompiledHighlights();
  if (rules.length === 0 || !str) return str;
  // eslint-disable-next-line no-control-regex
  const tokens = str.split(/(\x1b\[[0-9;]*[a-zA-Z])/);
  for (let i = 0; i < tokens.length; i += 2) {
    let chunk = tokens[i];
    if (!chunk) continue;
    for (const rule of rules) {
      rule.re.lastIndex = 0;
      chunk = chunk.replace(rule.re, (m) => `${rule.open}${m}\x1b[0m`);
    }
    tokens[i] = chunk;
  }
  return tokens.join('');
}

export function entryToBytes(entry) {
  if (entry.hex && /^[0-9a-fA-F]+$/.test(entry.hex) && entry.hex.length % 2 === 0) {
    const len = entry.hex.length / 2;
    const arr = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      arr[i] = parseInt(entry.hex.slice(i * 2, i * 2 + 2), 16);
    }
    return arr;
  }
  return runtime.utf8Encoder.encode(String(entry.text || ''));
}

export function formatEntryHex(entry, mode, showTs, inst) {
  const tsPrefix = showTs ? `\x1b[90m[${formatTimeMs(entry.ts, entry.tsStr)}]\x1b[0m ` : '';
  if (entry.source === 'system') {
    const raw = String(entry.text || '').replace(/\r?\n/g, '\r\n');
    const prefix = inst.atLineStart ? tsPrefix : '\r\n' + tsPrefix;
    const color = /(ERR|BLOCKED|REJECTED)/i.test(raw) ? '\x1b[91m' : '\x1b[90m';
    inst.atLineStart = raw.endsWith('\n');
    return `${prefix}${color}${raw}\x1b[0m`;
  }
  const bytes = entryToBytes(entry);
  if (bytes.length === 0) return '';
  const dirTag =
    entry.source === 'ai'
      ? '\x1b[44;97m AI \x1b[0m'
      : entry.source === 'user'
        ? '\x1b[32mTX\x1b[0m'
        : '\x1b[36mRX\x1b[0m';

  const nlPrefix = inst.atLineStart ? '' : '\r\n';
  inst.atLineStart = true;

  if (mode === 'hex') {
    const hexStr = Array.from(bytes, (b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
    const color = entry.source === 'user' ? '\x1b[32m' : entry.source === 'ai' ? '\x1b[96m' : '\x1b[97m';
    return `${nlPrefix}${tsPrefix}${dirTag} ${color}${hexStr}\x1b[0m\r\n`;
  }

  if (typeof inst.hexOffset !== 'number') inst.hexOffset = 0;
  const lines = [];
  for (let off = 0; off < bytes.length; off += 16) {
    const slice = bytes.subarray(off, Math.min(off + 16, bytes.length));
    const addr = (inst.hexOffset + off).toString(16).toUpperCase().padStart(8, '0');
    let hexLeft = '';
    let hexRight = '';
    let ascii = '';
    for (let j = 0; j < 16; j++) {
      if (j < slice.length) {
        const b = slice[j];
        const hx = b.toString(16).toUpperCase().padStart(2, '0') + ' ';
        if (j < 8) hexLeft += hx;
        else hexRight += hx;
        ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.';
      } else {
        if (j < 8) hexLeft += '   ';
        else hexRight += '   ';
        ascii += ' ';
      }
    }
    const hexColor = entry.source === 'user' ? '\x1b[32m' : entry.source === 'ai' ? '\x1b[96m' : '\x1b[36m';
    lines.push(
      `${off === 0 ? tsPrefix : showTs ? '               ' : ''}${dirTag} \x1b[90m${addr}\x1b[0m  ${hexColor}${hexLeft} ${hexRight}\x1b[0m \x1b[90m|\x1b[97m${ascii}\x1b[90m|\x1b[0m`
    );
  }
  inst.hexOffset += bytes.length;
  return `${nlPrefix}${lines.join('\r\n')}\r\n`;
}

export function formatEntryForXterm(entry, showTs, inst, sessionId) {
  const rxMode = sessionId ? state.paneRxMode.get(sessionId) || 'text' : 'text';
  if (rxMode === 'hex' || rxMode === 'dump') {
    return formatEntryHex(entry, rxMode, showTs, inst);
  }

  const tsPrefix = showTs ? `\x1b[90m[${formatTimeMs(entry.ts, entry.tsStr)}]\x1b[0m ` : '';
  let raw = String(entry.text || '').replace(/\r?\n/g, '\r\n');

  if (entry.source === 'ai') {
    const prefix = inst.atLineStart ? tsPrefix : '\r\n' + tsPrefix;
    const out = `${prefix}\x1b[44;97m AI \x1b[0m \x1b[96m${raw}\x1b[0m`;
    inst.atLineStart = raw.endsWith('\n');
    return out;
  }

  if (entry.source === 'user') {
    const prefix = inst.atLineStart ? tsPrefix : '';
    const out = `${prefix}\x1b[32m${raw}\x1b[0m`;
    inst.atLineStart = raw.endsWith('\n');
    return out;
  }

  if (entry.source === 'system') {
    const prefix = inst.atLineStart ? tsPrefix : '\r\n' + tsPrefix;
    const isErr = /(ERR|BLOCKED|REJECTED)/i.test(raw);
    const color = isErr ? '\x1b[91m' : '\x1b[90m';
    const out = `${prefix}${color}${raw}\x1b[0m`;
    inst.atLineStart = raw.endsWith('\n');
    return out;
  }

  const highlighted = applyKeywordHighlights(raw);

  if (!showTs) {
    inst.atLineStart = raw.endsWith('\n');
    return highlighted;
  }

  const withCr = highlighted.replace(/\r(?!\n)/g, `\r${tsPrefix}`);
  const parts = withCr.split('\r\n');
  let out = '';
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    const isLast = i === parts.length - 1;
    if (i === 0 && !isLast && seg.length === 0 && inst.atLineStart) {
      continue;
    }
    if (seg.length > 0) {
      if (inst.atLineStart) {
        out += tsPrefix;
        inst.atLineStart = false;
      }
      out += seg;
    }
    if (!isLast) {
      out += '\r\n';
      inst.atLineStart = true;
    }
  }
  return out;
}
