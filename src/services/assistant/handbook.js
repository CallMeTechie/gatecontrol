'use strict';

// The handbook for the assistant and its own search (docs/feature-ki-assistent.md
// "Handbuch"): every chapter of the user guide (docs/handbuch in German,
// docs/guide in English — both are part of the image, .dockerignore) and the
// handbooks of the installed plugins, cut into sections at their headings.
// Nothing is loaded from the internet, no index is stored: the texts are read
// once and kept until a file changes.
//
//   toc(lang)                 books → chapters → sections
//   search(query, lang)       ranked sections with an excerpt (word parts count, German endings are cut)
//   section(book, id, lang)   one section, as plain text for the model or as HTML of the safe renderer

const fs = require('node:fs');
const path = require('node:path');
const markdown = require('../plugins/markdown');
const gatewayHandbook = require('../gatewayHandbook');
const guide = require('../../../public/js/handbook');

const DOCS = process.env.GC_HANDBOOK_DIR || path.join(__dirname, '..', '..', '..', 'docs');
const CHAPTER_RE = /^(\d{2})-[a-z0-9-]+\.md$/;
const MAX_FILE = 1024 * 1024;
const MAX_QUERY = 200;
const EXCERPT = 220;

class HandbookError extends Error {
  constructor(code) { super(code); this.code = code; }
}

const cache = new Map(); // `${book}:${lang}` → { sig, book }

const langOf = (lang) => guide.langOf(lang);

function readFile(abs) {
  let fd;
  try { fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); } catch { return null; }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_FILE) return null;
    return { text: fs.readFileSync(fd, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'), sig: `${st.size}:${st.mtimeMs}` };
  } catch { return null; } finally { fs.closeSync(fd); }
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,99}$/;

/** "Kameras {#kameras}" → { text: "Kameras", own: "kameras" }: the anchor a heading names itself (plugins/markdown.js) is no text. own: '' when it is none. */
function headingOf(source) {
  const at = source.endsWith('}') ? source.lastIndexOf('{#') : -1;
  if (at < 0) return { text: source, own: null };
  const own = source.slice(at + 2, -1);
  return { text: source.slice(0, at).trimEnd() || source, own: SLUG_RE.test(own) ? own : '' };
}

const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/;

/** Markdown → sections: [{ id, old, title, level, lines }] (level 1–3; deeper headings stay in the text). old: the id before anchors counted. */
function cut(text, slugger) {
  const out = [];
  const ids = new Set();
  let cur = null;
  let fence = null;
  for (const line of text.split('\n')) {
    const f = FENCE_RE.exec(line);
    if (fence) { if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null; }
    else if (f) fence = f[1];
    const h = !fence && !f ? /^(#{1,6})[ \t]+(.{1,300})$/.exec(line) : null;
    if (h) {
      const source = h[2].replace(/[ \t]+#+[ \t]*$/, '').trim();
      const anchor = slugger(source);
      const { text: title, own } = headingOf(source);
      const bare = own === null ? line : `${h[1]} ${title}`;
      if (h[1].length <= 3) {
        const id = own && !ids.has(own) ? own : anchor;
        ids.add(id);
        cur = { id, old: anchor, title: plain(title), level: h[1].length, lines: [bare] };
        out.push(cur);
      } else if (cur) cur.lines.push(bare);
      continue;
    }
    if (cur) cur.lines.push(line);
  }
  return out;
}

/**
 * Text without HTML comments, cut out piece by piece: the pieces are joined by a
 * space, so no new mark can form from what is left; a comment without an end only
 * loses its mark.
 */
function dropComments(s) {
  const out = [];
  let at = 0;
  for (;;) {
    const from = s.indexOf('<!--', at);
    if (from === -1) { out.push(s.slice(at)); break; }
    out.push(s.slice(at, from));
    const to = s.indexOf('-->', from + 4);
    at = to === -1 ? from + 4 : to + 3;
  }
  return out.join(' ');
}

/** Markdown of a line or a section → readable text without links, pictures and marks. */
function plain(md) {
  return dropComments(String(md))
    .replace(/!\[([^\]\n]{0,300})\]\([^)\n]{0,1000}\)/g, '$1')
    .replace(/\[([^\]\n]{0,300})\]\([^)\n]{0,1000}\)/g, '$1')
    .replace(/\*\*|__|`/g, '');
}

function makeBook(id, title, version, files) {
  const chapters = [];
  const sections = [];
  const old = []; // [the id before headings named their own, section]
  for (const f of files) {
    const cutSections = cut(gatewayHandbook._dropNav(f.text), gatewayHandbook._githubSlugger());
    if (!cutSections.length) continue;
    const chapter = { id: f.id, title: f.title || cutSections[0].title, sections: [] };
    for (const s of cutSections) {
      const text = plain(s.lines.slice(1).join('\n')).replace(/\n{3,}/g, '\n\n').trim();
      const entry = { book: id, id: `${f.id}.${s.id}`.slice(0, 200), title: s.title, level: s.level, chapter: chapter.title, md: s.lines.join('\n'), text, file: f.file };
      if (s.old !== s.id) old.push([`${f.id}.${s.old}`.slice(0, 200), entry]);
      chapter.sections.push(entry);
      sections.push(entry);
    }
    chapters.push(chapter);
  }
  const byId = new Map();
  sections.forEach((s, i) => { s.at = i; if (!byId.has(s.id)) byId.set(s.id, s); });
  // sources of answers from before still open
  for (const [id, s] of old) if (!byId.has(id)) byId.set(id, s);
  const book = { id, title, version, chapters, sections, byId };
  index(book);
  return book;
}

function guideBook(lang) {
  const l = langOf(lang);
  const dir = path.join(DOCS, guide.DIRS[l]);
  let names;
  try { names = fs.readdirSync(dir).filter((n) => CHAPTER_RE.test(n)).sort(); } catch { return null; }
  const files = names.map((n) => ({ n, r: readFile(path.join(dir, n)) })).filter((x) => x.r);
  if (!files.length) return null;
  const key = `guide:${l}`;
  const sig = files.map((x) => `${x.n}:${x.r.sig}`).join('|');
  const hit = cache.get(key);
  if (hit && hit.sig === sig) return hit.book;
  const book = makeBook('guide', l === 'en' ? 'GateControl handbook' : 'GateControl-Handbuch', require('../../../package.json').version,
    files.map((x) => ({ id: CHAPTER_RE.exec(x.n)[1], file: x.n, text: x.r.text })));
  book.public = true;
  cache.set(key, { sig, book });
  return book;
}

/** Is the package of a plugin the same everywhere? Only one GateControl signed; anybody can write what they like into the others. */
const isPublic = (signature) => signature === 'trusted';

function pluginBook(p, lang) {
  const hb = require('../plugins/handbook');
  if (!hb.has(p)) return null;
  const { codeDir } = require('../plugins/constants');
  const { isFile, loc } = require('../plugins/manifest');
  const l = hb.pickLang(p.manifest.handbook, langOf(lang));
  const rel = p.manifest.handbook[l];
  if (!isFile(rel)) return null;
  const root = path.resolve(codeDir(p.id, p.version));
  const abs = path.resolve(root, ...rel.split('/'));
  if (!abs.startsWith(root + path.sep)) return null;
  const r = readFile(abs);
  if (!r) return null;
  const key = `plugin:${p.id}:${l}`;
  const sig = `${p.version}:${p.signature}:${r.sig}`;
  const hit = cache.get(key);
  if (hit && hit.sig === sig) return hit.book;
  const name = loc(p.manifest.name, langOf(lang)) || p.name || p.id;
  const book = makeBook(`plugin:${p.id}`, name, p.version, [{ id: 'h', file: null, title: name, text: r.text }]);
  book.foreign = true;
  book.public = isPublic(p.signature);
  cache.set(key, { sig, book });
  return book;
}

/** Every book in the language (the guide first). */
function books(lang) {
  const out = [];
  const g = guideBook(lang);
  if (g) out.push(g);
  let plugins = [];
  try { plugins = require('../plugins/registry').list(); } catch { plugins = []; }
  for (const p of plugins) {
    let b = null;
    try { b = pluginBook(p, lang); } catch { b = null; }
    if (b) out.push(b);
  }
  return out;
}

// ─── Search ─────────────────────────────────────

const STOP = new Set(('der die das den dem des ein eine einen einem einer eines und oder aber ich du er sie es wir ihr mir mich dir dich ist sind war bin hat habe haben wird werden kann koennen muss muessen soll '
  + 'was wie wo wann warum wer welche welcher welches fuer mit von vom zum zur auf aus bei nach ueber unter nicht kein keine auch nur noch schon wenn dann als am an im in ins zu um so mal bitte '
  + 'the a an and or but is are was be have has do does can must should what how where when why who which for with from to on in at of not no only if then as my your it this that please').split(' '));

function fold(s) {
  return s.normalize('NFC').toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').normalize('NFD').replace(/\p{M}/gu, '');
}

/** A light German / English stem: common endings off, at least four letters stay. */
function stem(w) {
  for (const e of ['ungen', 'ung', 'ern', 'en', 'er', 'es', 'em', 'e', 'n', 's']) if (w.length - e.length >= 4 && w.endsWith(e)) return w.slice(0, -e.length);
  return w;
}

function words(s) {
  return (fold(s).match(/[a-z0-9]{2,40}/g) || []).filter((w) => !STOP.has(w)).map(stem);
}

const NEWS_RE = /^(?:Neu in|New in|What’s new in) \d/;

function index(book) {
  const df = new Map();
  let total = 0;
  for (const s of book.sections) {
    const tf = new Map();
    const body = words(s.text);
    for (const w of body) tf.set(w, (tf.get(w) || 0) + 1);
    s.tf = tf;
    s.titleWords = new Set(words(s.title));
    s.chapterWords = new Set(words(s.chapter));
    s.news = NEWS_RE.test(s.title);
    s.len = body.length;
    total += body.length;
    for (const w of new Set([...tf.keys(), ...s.titleWords])) df.set(w, (df.get(w) || 0) + 1);
  }
  book.df = df;
  book.avg = Math.max(1, total / Math.max(1, book.sections.length));
}

const K1 = 1.4;
const B = 0.6;

/**
 * How rare a word is: { size, df(word) }. The public books count together, else a word is common in the one small book that is
 * about it and rare in the guide, which names it once. A private book counts for itself: its words change nothing for the others.
 */
function rarity(list) {
  return { size: list.reduce((n, b) => n + b.sections.length, 0), df: (w) => list.reduce((n, b) => n + (b.df.get(w) || 0), 0) };
}

function scoreSection(book, s, terms, rare) {
  let score = 0;
  let hits = 0;
  for (const t of terms) {
    let f = s.tf.get(t) || 0;
    let title = s.titleWords.has(t) ? 1 : 0;
    let weight = 1;
    let df = rare.df(t);
    // a compound: "zigbeekanal" finds "kanal", "backup" finds "backupziel"
    if (!f && !title && t.length >= 5) {
      for (const [w, n] of s.tf) if (w.length >= 5 && (w.includes(t) || t.includes(w))) { f += n; df = Math.max(df, rare.df(w) || 1); }
      for (const w of s.titleWords) if (w.length >= 5 && (w.includes(t) || t.includes(w))) title = 1;
      weight = 0.5;
    }
    // the name of the book or chapter answers a word too: „Fernzugriff“ means the handbook of that plugin
    const chapter = s.chapterWords.has(t);
    if (!f && !title && !chapter) continue;
    hits += 1;
    const idf = Math.log(1 + (rare.size - Math.min(df, rare.size) + 0.5) / (Math.min(df, rare.size) + 0.5));
    score += weight * idf * ((f * (K1 + 1)) / (f + K1 * (1 - B + (B * s.len) / book.avg)) + (title ? 2.5 : 0) + (chapter ? 0.5 : 0));
  }
  // a section that answers more of the question goes first, and what a version brought after what is there today
  return hits ? score * (hits / terms.length) * (s.news ? 0.5 : 1) : 0;
}

function excerptOf(s, terms, whole) {
  const text = s.text.replace(/\s+/g, ' ');
  if (text.length <= EXCERPT) return text;
  const list = text.split(/(?<=[.!?:]) /);
  let best = 0;
  let bestScore = -1;
  list.forEach((x, i) => {
    const w = new Set(words(x));
    const n = terms.filter((t) => w.has(t)).length;
    if (n > bestScore) { bestScore = n; best = i; }
  });
  const out = list.slice(best).join(' ');
  if (whole) return out.slice(0, 4000);
  return out.length > EXCERPT ? `${out.slice(0, EXCERPT).replace(/\s\S*$/, '')} …` : out;
}

/** A section as somebody may see it: mask() over title and text, counted anew. */
function masked(s, mask) {
  const text = mask(s.text);
  const tf = new Map();
  const body = words(text);
  for (const w of body) tf.set(w, (tf.get(w) || 0) + 1);
  return { ...s, title: mask(s.title), chapter: mask(s.chapter), text, tf, len: body.length, titleWords: new Set(words(mask(s.title))), chapterWords: new Set(words(mask(s.chapter))) };
}

const MASKED_MAX = 12;

/**
 * → [{ book, section, title, chapter, excerpt, foreign, public, at }]; whole: the excerpt not cut (the assistant replaces first, then cuts).
 * mask: replaces private values. A section that is not public counts only by what is left of it, so a search cannot
 * test a name, and its excerpt is taken from the replaced text ("Passwort:" stays with what follows it).
 */
function search(query, lang, { limit = 6, whole = false, mask = null } = {}) {
  const terms = [...new Set(words(String(query || '').slice(0, MAX_QUERY)))];
  if (!terms.length) return [];
  const all = [];
  const shelf = books(lang);
  const shared = rarity(shelf.filter((b) => b.public));
  const rareIn = (b) => (b.public ? shared : rarity([b]));
  for (const b of shelf) for (const s of b.sections) {
    const score = scoreSection(b, s, terms, rareIn(b));
    if (score > 0 && s.text.length > 20) all.push({ s, b, score });
  }
  const order = (x, y) => y.score - x.score || x.s.at - y.s.at;
  let list = all.sort(order);
  if (mask) {
    let n = 0;
    list = list.flatMap((x) => {
      if (x.b.public) return [x];
      if (n >= MASKED_MAX) return [];
      n += 1;
      const s = masked(x.s, mask);
      const score = scoreSection(x.b, s, terms, rareIn(x.b));
      return score > 0 ? [{ s, b: { ...x.b, title: mask(x.b.title) }, score }] : [];
    }).sort(order);
  }
  return list.slice(0, limit)
    .map(({ s, b }) => ({ book: b.id, section: s.id, title: s.title, chapter: chapterLabel(b, s), excerpt: excerptOf(s, terms, whole), foreign: !!b.foreign, public: !!b.public, at: s.at }));
}

function chapterLabel(b, s) { return b.id === 'guide' ? s.chapter : b.title; }

function find(book, id, lang) {
  if (typeof book !== 'string' || typeof id !== 'string') throw new HandbookError('not_found');
  const b = books(lang).find((x) => x.id === book);
  const s = b && b.byId.get(id);
  if (!s) throw new HandbookError('not_found');
  return { b, s };
}

/**
 * One section with its subsections as text (the model reads it): what follows
 * below a heading belongs to it until the next heading of the same level.
 */
function read(book, id, lang, { maxChars = 6000 } = {}) {
  const { b, s } = find(book, id, lang);
  let text = s.text;
  if (s.level >= 2) {
    for (let i = s.at + 1; i < b.sections.length && b.sections[i].level > s.level && b.sections[i].chapter === s.chapter; i++) {
      text += `\n\n${b.sections[i].title}\n${b.sections[i].text}`;
      if (text.length > maxChars) break;
    }
  }
  const cutOff = text.length > maxChars;
  return { book: b.id, section: s.id, title: s.title, chapter: chapterLabel(b, s), text: cutOff ? `${text.slice(0, maxChars)} …` : text, cut: cutOff, foreign: !!b.foreign, public: !!b.public };
}

/** One section as HTML of the safe renderer, with its neighbours. */
function section(book, id, lang) {
  const { b, s } = find(book, id, lang);
  const base = b.id === 'guide' ? guide.BASE + guide.DIRS[langOf(lang)] : null;
  // links between the chapters lead to the guide outside, like those of the gateway handbook
  const md = base ? gatewayHandbook._rewriteLinks(s.md, (target) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return target;
    try { return new URL(target.startsWith('#') ? s.file + target : target, base).href; } catch { return target; }
  }) : s.md;
  const near = (x) => (x ? { id: x.id, title: x.title } : null);
  return { book: b.id, id: s.id, title: s.title, chapter: chapterLabel(b, s), html: markdown.render(md).html, prev: near(b.sections[s.at - 1]), next: near(b.sections[s.at + 1]) };
}

/** The sections of the user guide alone (the words of GateControl itself, redact.js). */
function guideSections(lang) {
  const b = guideBook(lang);
  return b ? b.sections : [];
}

function toc(lang) {
  return books(lang).map((b) => ({ id: b.id, title: b.title, version: b.version,
    chapters: b.chapters.map((c) => ({ id: c.id, title: c.title, sections: c.sections.map((s) => ({ id: s.id, title: s.title, level: s.level })) })) }));
}

module.exports = { HandbookError, toc, search, read, section, books, guideSections, isPublic, langOf, _clear: () => cache.clear(), _plain: plain };
