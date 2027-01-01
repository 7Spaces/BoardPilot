// Pure ES module (zero window/document references) — directly importable from Node 22 tests.

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const TOOL_PS_RE = /^(?:["']?[^"']*?(?:powershell|pwsh)(?:\.exe)?["']?\s+)(?:-[a-z]+\s+)*-(?:command|c)\s+([\s\S]+)$/i;
const TOOL_SH_RE = /^(?:["']?(?:\/usr\/bin\/|\/bin\/)?(?:bash|sh|zsh|cmd(?:\.exe)?)["']?\s+)(?:-[a-z]+\s+|\/[cd]\s+)+([\s\S]+)$/i;

export function formatToolCallEntry(rawTool) {
  const str = String(rawTool || '').trim();
  const colonIdx = str.indexOf(':');
  const prefix = colonIdx > 0 ? str.slice(0, colonIdx).trim().toLowerCase() : '';
  const rawDetail = colonIdx > 0 ? str.slice(colonIdx + 1).trim() : str;

  let kind = 'tool';
  let badge = 'TOOL';
  if (prefix === 'cmd' || prefix === 'exec' || prefix === 'shell' || prefix === 'bash') {
    kind = 'cmd';
    badge = 'CMD';
  } else if (prefix === 'mcp') {
    kind = 'mcp';
    badge = 'MCP';
  } else if (prefix === 'edit' || prefix === 'patch' || prefix === 'write' || prefix === 'file') {
    kind = 'edit';
    badge = 'EDIT';
  }

  let display = rawDetail;
  if (kind === 'cmd') {
    const psMatch = rawDetail.match(TOOL_PS_RE);
    const shMatch = !psMatch ? rawDetail.match(TOOL_SH_RE) : null;
    const inner = psMatch ? psMatch[1] : shMatch ? shMatch[1] : rawDetail;
    let cleaned = inner.trim();
    if (
      (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2) ||
      (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2)
    ) {
      cleaned = cleaned.slice(1, -1).trim();
    }
    display = cleaned.replace(/\s+/g, ' ').trim();
  }

  return {
    kind,
    badge,
    display: display || rawDetail,
    full: rawDetail || str,
  };
}

const MD_RE = {
  inlineCode: /(`[^`]+`)/g,
  link: /\[([^\]]+)\]\((https?:\/\/[^\s<>"')]+)\)/g,
  bold: /\*\*([^*\n]+)\*\*/g,
  strike: /~~([^~\n]+)~~/g,
  italic: /(^|[^*])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?!\*)/g,
  trimLeadNl: /^\r?\n/,
  trimTrailNl: /\r?\n$/,
  tableSep: /^:?-{2,}:?$/,
  crlf: /\r?\n/,
  heading: /^\s*(#{1,4})\s+(.+)$/,
  hr: /^\s*(?:---+|\*\*\*+|___+)\s*$/,
  quote: /^\s*>\s?/,
  ul: /^(\s*)[-*•]\s+(.+)$/,
  ol: /^(\s*)(\d+)\.\s+(.+)$/,
  fence: /```([a-zA-Z0-9_+#.-]*)[ \t]*(?:\r?\n)?([\s\S]*?)```/g,
  openFence: /```([a-zA-Z0-9_+#.-]*)[ \t]*\r?\n([\s\S]*)$/,
};

function formatInline(rawStr) {
  const segments = String(rawStr || '').split(MD_RE.inlineCode);
  return segments
    .map((seg) => {
      if (seg.length >= 2 && seg.startsWith('`') && seg.endsWith('`')) {
        return `<code class="chat-inline-code">${escapeHtml(seg.slice(1, -1))}</code>`;
      }
      let s = escapeHtml(seg);
      s = s.replace(MD_RE.link, '<a class="chat-link" href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
      s = s.replace(MD_RE.bold, '<strong>$1</strong>');
      s = s.replace(MD_RE.strike, '<del>$1</del>');
      s = s.replace(MD_RE.italic, '$1<em>$2</em>');
      return s;
    })
    .join('');
}

function renderCodeBlock(lang, code) {
  const cleanLang = String(lang || '').trim();
  const cleanCode = String(code || '').replace(MD_RE.trimLeadNl, '').replace(MD_RE.trimTrailNl, '');
  return `<div class="chat-code-wrap"><div class="chat-code-header"><span class="chat-code-lang">${escapeHtml(cleanLang || 'text')}</span><button type="button" class="chat-code-copy" data-copy-code="1" title="Copy code">Copy</button></div><pre class="chat-code"><code>${escapeHtml(cleanCode)}</code></pre></div>`;
}

function splitTableCells(line) {
  let s = String(line || '').trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let idx = 0; idx < s.length; idx++) {
    if (s[idx] === '\\' && s[idx + 1] === '|') {
      cur += '|';
      idx++;
    } else if (s[idx] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += s[idx];
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSepLine(line) {
  if (!line || !line.includes('|')) return false;
  const cells = splitTableCells(line);
  return cells.length > 0 && cells.every((c) => MD_RE.tableSep.test(c));
}

function renderProse(chunk) {
  const lines = chunk.split(MD_RE.crlf);
  const blocks = [];
  let paraLines = [];

  const flushPara = () => {
    if (paraLines.length === 0) return;
    blocks.push(`<p class="chat-p">${paraLines.map(formatInline).join('<br>')}</p>`);
    paraLines = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      flushPara();
      i++;
      continue;
    }

    const hMatch = line.match(MD_RE.heading);
    if (hMatch) {
      flushPara();
      blocks.push(`<div class="chat-heading h${hMatch[1].length}">${formatInline(hMatch[2])}</div>`);
      i++;
      continue;
    }

    if (MD_RE.hr.test(line)) {
      flushPara();
      blocks.push('<hr class="chat-hr">');
      i++;
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && isTableSepLine(lines[i + 1])) {
      flushPara();
      const headers = splitTableCells(line);
      const sepCells = splitTableCells(lines[i + 1]);
      const aligns = sepCells.map((c) =>
        c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left'
      );
      const colCount = Math.max(headers.length, aligns.length);
      const alignAttr = (idx) =>
        aligns[idx] && aligns[idx] !== 'left' ? ` style="text-align:${aligns[idx]}"` : '';
      const thead = `<thead><tr>${Array.from({ length: colCount }, (_, idx) => `<th${alignAttr(idx)}>${formatInline(headers[idx] || '')}</th>`).join('')}</tr></thead>`;
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        const cells = splitTableCells(lines[i]);
        bodyRows.push(
          `<tr>${Array.from({ length: colCount }, (_, idx) => `<td${alignAttr(idx)}>${formatInline(cells[idx] || '')}</td>`).join('')}</tr>`
        );
        i++;
      }
      const tbody = bodyRows.length ? `<tbody>${bodyRows.join('')}</tbody>` : '';
      blocks.push(`<div class="chat-table-wrap"><table class="chat-table">${thead}${tbody}</table></div>`);
      continue;
    }

    if (MD_RE.quote.test(line)) {
      flushPara();
      const qLines = [];
      while (i < lines.length && MD_RE.quote.test(lines[i])) {
        qLines.push(lines[i].replace(MD_RE.quote, ''));
        i++;
      }
      blocks.push(`<blockquote class="chat-quote">${qLines.map(formatInline).join('<br>')}</blockquote>`);
      continue;
    }

    const ulMatch = line.match(MD_RE.ul);
    if (ulMatch) {
      flushPara();
      const indentPx = Math.min(36, Math.floor((ulMatch[1] || '').length / 2) * 12);
      const padStyle = indentPx ? ` style="padding-left:${indentPx + 2}px"` : '';
      blocks.push(
        `<div class="chat-bullet"${padStyle}><span class="chat-bullet-dot">•</span><span>${formatInline(ulMatch[2])}</span></div>`
      );
      i++;
      continue;
    }

    const olMatch = line.match(MD_RE.ol);
    if (olMatch) {
      flushPara();
      const indentPx = Math.min(36, Math.floor((olMatch[1] || '').length / 2) * 12);
      const padStyle = indentPx ? ` style="padding-left:${indentPx + 2}px"` : '';
      blocks.push(
        `<div class="chat-ol-item"${padStyle}><span class="chat-ol-num">${escapeHtml(olMatch[2])}.</span><span>${formatInline(olMatch[3])}</span></div>`
      );
      i++;
      continue;
    }

    paraLines.push(line);
    i++;
  }

  flushPara();
  return blocks.join('');
}

export function renderChatMarkdown(raw) {
  const text = String(raw || '');
  if (!text) return '';

  const parts = [];
  MD_RE.fence.lastIndex = 0;
  let lastIdx = 0;
  let m;

  while ((m = MD_RE.fence.exec(text)) !== null) {
    if (m.index > lastIdx) {
      parts.push(renderProse(text.slice(lastIdx, m.index)));
    }
    parts.push(renderCodeBlock(m[1], m[2]));
    lastIdx = MD_RE.fence.lastIndex;
  }

  if (lastIdx < text.length) {
    const tail = text.slice(lastIdx);
    const openFence = tail.match(MD_RE.openFence);
    if (openFence) {
      const beforeOpen = tail.slice(0, openFence.index);
      if (beforeOpen) parts.push(renderProse(beforeOpen));
      parts.push(renderCodeBlock(openFence[1], openFence[2]));
    } else {
      parts.push(renderProse(tail));
    }
  }
  return parts.join('');
}
