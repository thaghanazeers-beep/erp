// Markdown (e.g. copied from Notion) → task description blocks.
// Block shape: { id, type: 'text'|'heading'|'bullet'|'checkbox'|'quote'|'code'|'callout'|'divider', content }
// Checkbox content carries its state as a "[x] " prefix (same as the editors).

let seq = 0;
const newId = () => `${Date.now()}_${(seq++).toString(36)}`;

// Inline markdown → plain text: **bold**, __bold__, *em*, `code`, [text](url), <br>
export const stripInline = (s) => String(s)
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, url) => (alt ? `${alt} (${url})` : url))
  .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, text, url) => (text === url ? url : `${text} (${url})`))
  .replace(/\*\*(.+?)\*\*/g, '$1')
  .replace(/__(.+?)__/g, '$1')
  .replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)\*(?!\w)/g, '$1$2')
  .replace(/`([^`\n]+)`/g, '$1')
  .replace(/\\([\\`*_{}[\]()#+\-.!|>])/g, '$1');

/** Heuristic: is this multi-line text markdown worth converting? */
export function looksLikeMarkdown(text) {
  if (!text || !text.includes('\n')) return false;
  const t = String(text);
  let score = 0;
  if (/^#{1,6}\s+\S/m.test(t)) score += 2;
  if (/^\s*[-*+]\s+\[[ xX]\]\s/m.test(t)) score += 2;
  if (/^\s*[-*+]\s+\S/m.test(t)) score += 1;
  if (/^\|.*\|\s*$/m.test(t) && /^\|\s*:?-{3,}/m.test(t)) score += 2;
  if (/^<\/?(aside|details|summary)\b/m.test(t)) score += 2;
  if (/^```/m.test(t)) score += 2;
  if (/^>\s/m.test(t)) score += 1;
  if (/\*\*[^*\n]+\*\*/.test(t)) score += 1;
  return score >= 2;
}

const tableToText = (rows) => {
  const cells = rows
    .filter(r => !/^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(r)) // separator row
    .map(r => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => stripInline(c.trim())))
    .filter(r => r.some(c => c));                                            // empty rows
  if (!cells.length) return '';
  const cols = Math.max(...cells.map(r => r.length));
  const width = Array.from({ length: cols }, (_, i) => Math.max(...cells.map(r => (r[i] || '').length)));
  return cells.map(r => width.map((w, i) => (r[i] || '').padEnd(w)).join('  │  ').trimEnd()).join('\n');
};

export function markdownToBlocks(md) {
  const lines = String(md).replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let para = [];
  const push = (type, content) => blocks.push({ id: newId(), type, content });
  const flush = () => {
    const text = para.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    if (text) push('text', stripInline(text));
    para = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();

    if (/^```/.test(line)) {                       // fenced code
      flush();
      const body = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) body.push(lines[i]);
      push('code', body.join('\n'));
      continue;
    }
    if (/^<aside>/i.test(line)) {                  // Notion callout
      flush();
      const body = [];
      const rest = line.replace(/^<aside>/i, '').replace(/<\/aside>\s*$/i, '').trim();
      if (rest) body.push(rest);
      if (!/<\/aside>\s*$/i.test(line)) {
        for (i++; i < lines.length && !/^\s*<\/aside>/i.test(lines[i]); i++) body.push(lines[i].trim());
      }
      // Notion puts the callout's emoji on its own first line; the callout block has its own icon.
      while (body.length && (!body[0] || /^\p{Extended_Pictographic}[\uFE0F\u200D\p{Extended_Pictographic}]*$/u.test(body[0]))) body.shift();
      const text = stripInline(body.join('\n')).replace(/\n{3,}/g, '\n\n').trim();
      if (text) push('callout', text);
      continue;
    }
    if (/^\|.*\|$/.test(line)) {                   // table → aligned text
      flush();
      const rows = [];
      for (; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++) rows.push(lines[i]);
      i--;
      const t = tableToText(rows);
      if (t) push('code', t);
      continue;
    }
    if (/^<summary>/i.test(line)) {                // toggle title
      flush();
      const t = stripInline(line.replace(/<\/?summary>/gi, '').trim());
      if (t) push('text', `▸ ${t}`);
      continue;
    }
    if (/^<\/?[a-z][^>]*>$/i.test(line)) { flush(); continue; } // other bare tags (details, etc.)
    if (!line) { flush(); continue; }

    let m;
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) { flush(); push('heading', stripInline(m[2].replace(/\s+#+\s*$/, ''))); continue; }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) { flush(); push('divider', ''); continue; }
    if ((m = line.match(/^[-*+]\s+\[([ xX])\]\s*(.*)$/))) { flush(); push('checkbox', `${m[1].trim() ? '[x] ' : ''}${stripInline(m[2])}`); continue; }
    if ((m = line.match(/^[-*+]\s+(.*)$/))) { flush(); push('bullet', stripInline(m[1])); continue; }
    if ((m = line.match(/^(\d+)[.)]\s+(.*)$/))) { flush(); push('bullet', `${m[1]}. ${stripInline(m[2])}`); continue; }
    if ((m = line.match(/^>\s?(.*)$/))) {
      flush();
      const body = [m[1]];
      for (i++; i < lines.length && /^\s*>/.test(lines[i]); i++) body.push(lines[i].trim().replace(/^>\s?/, ''));
      i--;
      push('quote', stripInline(body.join('\n')));
      continue;
    }
    para.push(raw.replace(/^ {4}|\t/, '')); // indented toggle/list children read as text
  }
  flush();
  return blocks.length ? blocks : [{ id: newId(), type: 'text', content: '' }];
}

/**
 * Description string → blocks. Stored JSON blocks are used as-is, except a
 * lone text block holding pasted markdown, which is converted for display.
 */
export function parseDescription(description) {
  if (!description) return [{ id: newId(), type: 'text', content: '' }];
  let blocks = null;
  try { const p = JSON.parse(description); if (Array.isArray(p)) blocks = p; } catch { /* plain text */ }
  if (!blocks) blocks = [{ id: newId(), type: 'text', content: String(description) }];
  if (blocks.length === 1 && (blocks[0].type || 'text') === 'text' && looksLikeMarkdown(blocks[0].content)) {
    return markdownToBlocks(blocks[0].content);
  }
  return blocks;
}
