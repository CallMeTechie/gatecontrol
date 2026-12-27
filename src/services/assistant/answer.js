'use strict';

// The text of the model → what the page shows (docs/feature-ki-assistent.md
// "Antwort"). The model writes a small markup (prompt.js); only what is known
// here becomes structure: paragraphs, headings, lists, a note, bold text, source
// marks and target ids. Links and pictures never survive: every web address in
// the text is replaced, targets come from the fixed list, sources only from
// results this run really got. The result is data — no HTML anywhere.
//
//   ## Heading   - item   1. item   > note   **bold**   [Q2]   ZIEL: gateway_radio 3

const targets = require('./targets');

const MAX_TEXT = 24000;
const MAX_BLOCKS = 80;
const MAX_TARGETS = 3;

const PICTURE_RE = /!\[([^\]\n]{0,300})\]\([^)\n]{0,2000}\)/g;
const LINK_RE = /\[([^\]\n]{1,300})\]\([^)\n]{0,2000}\)/g;
const REF_DEF_RE = /^[ \t]{0,3}\[[^\]\n]{1,100}\]:[ \t]*\S.*$/gm;
// with a scheme, www., or a domain with a path or query: the shapes that can carry data out
const URL_RE = /(?:\b[a-z][a-z0-9+.-]{1,20}:\/\/|\bwww\.|(?<![\p{L}\p{N}/.@-])\/\/(?=[\p{L}\p{N}]))[^\s<>"'`)\]]{1,2000}/giu;
const DOMAIN_PATH_RE = /(?<![\p{L}\p{N}@/._-])(?:[\p{L}\p{N}-]{1,63}\.){1,8}\p{L}{2,24}(?::\d{1,5})?[/?#][^\s<>"'`)\]]{0,2000}/giu;
const DATA_RE = /\b(?:data|javascript|vbscript|mailto|tel):[^\s]{1,2000}/gi;

/** No link and no picture: their text stays, every address goes. */
function dropLinks(s, removed) {
  return s.replace(REF_DEF_RE, '')
    .replace(PICTURE_RE, '$1').replace(LINK_RE, '$1')
    .replace(URL_RE, removed).replace(DATA_RE, removed).replace(DOMAIN_PATH_RE, removed);
}

const TARGET_RE = /^[ \t]*ZIEL:[ \t]*([a-z_]{1,40})(?:[ \t]+(?:gateway=)?(\d{1,9}))?[ \t.]*$/i;
const TARGET_LINE_RE = /^[ \t]*ZIEL:/i;
const MARK_RE = /\[Q(\d{1,3})(?:\s*,\s*Q?(\d{1,3}))?(?:\s*,\s*Q?(\d{1,3}))?\]/g;

/** Inline text → spans: { text, bold? } and { source: n }. */
function spans(line, useSource) {
  const out = [];
  const push = (t, bold) => { if (t) out.push(bold ? { text: t, bold: true } : { text: t }); };
  line.split(/(\*\*[^*\n]{1,2000}\*\*)/).forEach((part) => {
    const bold = part.length > 4 && part.startsWith('**') && part.endsWith('**');
    const t = (bold ? part.slice(2, -2) : part).replace(/`([^`\n]*)`/g, '$1').replace(/\*\*/g, '');
    let last = 0;
    for (const m of t.matchAll(MARK_RE)) {
      push(t.slice(last, m.index).trimEnd(), bold);
      for (const g of m.slice(1)) { const n = g ? useSource(Number(g)) : null; if (n) out.push({ source: n }); }
      last = m.index + m[0].length;
    }
    push(t.slice(last), bold);
  });
  return out;
}

/**
 * @param {string} raw        the model's text (placeholders still in it)
 * @param {{ refs: Map<number, object>, restore: (s) => string, lang: string, linkRemoved: string, truncated?: boolean }} o
 *   refs: the sources of this run by the number the model was given
 * → { blocks, targets, sources: ref objects with n, text, truncated } — texts with the real values (restore)
 */
function parse(raw, { refs, restore, lang, linkRemoved, truncated = false }) {
  // addresses go before the real values come back: the server's own domains stay readable
  const clean = dropLinks([...String(raw || '').slice(0, MAX_TEXT)].filter((c) => c === '\n' || c === '\t' || c.charCodeAt(0) >= 32).join(''), linkRemoved);
  const used = [];
  const useSource = (n) => {
    if (!refs.has(n)) return null;
    // one source, one number — also when two calls brought the same section
    const key = refs.get(n).key;
    let i = used.findIndex((u) => u.key === key);
    if (i < 0) { used.push(refs.get(n)); i = used.length - 1; }
    return i + 1;
  };
  const inline = (s) => spans(s, useSource).map((x) => (x.text === undefined ? x : { ...x, text: restore(x.text) }));
  const blocks = [];
  const wanted = [];
  let para = [];
  const flush = () => { if (para.length) { blocks.push({ type: 'p', spans: inline(para.join(' ')) }); para = []; } };
  const list = (type, item) => {
    flush();
    const last = blocks[blocks.length - 1];
    if (last && last.type === type && !last.closed) last.items.push(inline(item));
    else blocks.push({ type, items: [inline(item)] });
  };
  const close = () => { flush(); const last = blocks[blocks.length - 1]; if (last) last.closed = true; };
  let gap = false;
  for (const line of clean.split('\n')) {
    let m;
    if (!line.trim()) { flush(); gap = true; continue; }
    if ((m = TARGET_RE.exec(line))) { close(); wanted.push([m[1].toLowerCase(), m[2] ? Number(m[2]) : null]); continue; }
    if (TARGET_LINE_RE.test(line)) { close(); continue; }
    if ((m = /^\s{0,3}#{1,6}[ \t]+(.+)$/.exec(line))) { close(); blocks.push({ type: 'h', spans: inline(m[1].replace(/\*\*/g, '')), closed: true }); continue; }
    if (/^\s*(?:---+|\*\*\*+|```.*)\s*$/.test(line)) { close(); continue; }
    if ((m = /^\s*>[ \t]?(.*)$/.exec(line))) {
      flush();
      const last = blocks[blocks.length - 1];
      if (last && last.type === 'note' && !gap) last.raw += ` ${m[1]}`; else blocks.push({ type: 'note', raw: m[1] });
      gap = false;
      continue;
    }
    if ((m = /^\s*[-*•][ \t]+(.+)$/.exec(line))) { list('ul', m[1]); gap = false; continue; }
    if ((m = /^\s*\d{1,2}[.)][ \t]+(.+)$/.exec(line))) { list('ol', m[1]); gap = false; continue; }
    // a line that goes on below a list item belongs to it
    const last = blocks[blocks.length - 1];
    if (!para.length && last && last.items && !last.closed && !gap && /^\s{2,}/.test(line)) { last.items[last.items.length - 1].push({ text: ' ' }, ...inline(line.trim())); continue; }
    if (!para.length && last && last.items) last.closed = true;
    para.push(line.trim());
    gap = false;
  }
  flush();
  const done = blocks.slice(0, MAX_BLOCKS).map((b) => {
    if (b.type !== 'note') { const { closed, ...rest } = b; return rest; }
    // "**Vorher wissen** Manche Geräte …" → the bold start is the title of the box
    const t = /^\s*\*\*([^*\n]{1,80})\*\*[:.]?\s*(.*)$/.exec(b.raw);
    return { type: 'note', title: t ? restore(t[1]) : null, spans: inline(t ? t[2] : b.raw) };
  }).filter((b) => (b.items ? b.items.some((i) => i.length) : b.spans.length));
  const buttons = [];
  for (const [id, objectId] of wanted) {
    const t = targets.resolve(id, objectId, lang);
    if (t && buttons.length < MAX_TARGETS && !buttons.some((x) => x.href === t.href)) buttons.push(t);
  }
  return { blocks: done, targets: buttons, sources: used.map((u, i) => ({ ...u, n: i + 1 })), text: plainText(done), truncated: truncated || blocks.length > MAX_BLOCKS };
}

function plainText(blocks) {
  const line = (list) => list.map((s) => (s.text === undefined ? '' : s.text)).join('').replace(/[ \t]+/g, ' ').trim();
  return blocks.map((b) => {
    if (b.type === 'ul') return b.items.map((i) => `- ${line(i)}`).join('\n');
    if (b.type === 'ol') return b.items.map((i, n) => `${n + 1}. ${line(i)}`).join('\n');
    return (b.title ? `${b.title}: ` : '') + line(b.spans);
  }).join('\n\n');
}

/** An answer as the next question carries it: without source marks and target lines. */
function forHistory(raw) {
  return String(raw || '').split('\n').filter((l) => !TARGET_LINE_RE.test(l)).map((l) => l.replace(MARK_RE, '\u0000').split('\u0000').map((x, i, a) => (i < a.length - 1 ? x.trimEnd() : x)).join('')).join('\n').trim();
}

module.exports = { parse, dropLinks, forHistory, plainText };
