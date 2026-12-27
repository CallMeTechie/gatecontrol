'use strict';

const handbook = require('../handbook');
const { toolError } = require('./common');
const { cut } = require('../redact');

const EXCERPT = 240;
const SECTION = 7000;

const source = (r) => ({ kind: 'handbook', title: r.title, chapter: r.chapter, handbook: { book: r.book, section: r.section } });

// Only the guide and the handbooks of signed plugins are public text (handbook.isPublic). Any other plugin's text is somebody's
// own: replaced like a value, and its ids — made from its headings — are numbers the server turns back.
const said = (r, ctx) => (v, max) => (r.public ? ctx.fixed(v, max) : ctx.text(v, max));
const ALIAS_RE = /^buch-(\d{1,4})$/;

function idsOf(r, ctx) {
  if (r.public) return { book: ctx.plain(r.book), section: ctx.plain(r.section) };
  return { book: `buch-${handbook.books(ctx.lang).findIndex((b) => b.id === r.book)}`, section: String(r.at) };
}

function open({ book, section }, ctx) {
  const all = handbook.books(ctx.lang);
  const alias = ALIAS_RE.exec(book);
  const b = alias ? all[Number(alias[1])] : all.find((x) => x.id === book);
  // a private book opens by its number only: its name cannot be tried out
  if (!b || !!alias === !!b.public) return null;
  const s = alias ? (/^\d{1,6}$/.test(section) ? b.sections[Number(section)] : null) : b.byId.get(section);
  return s ? handbook.read(b.id, s.id, ctx.lang, { maxChars: 40000 }) : null;
}

module.exports = [
  {
    name: 'handbook_search', level: 'read', risk: 'none', area: 'handbook', foreignText: false,
    description: 'Sucht im Handbuch von GateControl und in den Handbüchern der installierten Plugins. Liefert passende Abschnitte mit kurzem Auszug. Zuerst benutzen, wenn es um Bedienung, Einrichtung oder Bedeutung einer Meldung geht. Danach mit handbook_read den besten Abschnitt ganz lesen.',
    input: { type: 'object', properties: { query: { type: 'string', maxLength: 200, description: 'Suchwörter, zum Beispiel „Zigbee Kanal wechseln“' } }, required: ['query'] },
    async run({ query }, ctx) {
      // searched for as the model wrote it: a real name put back here would show through the hits
      const list = handbook.search(query, ctx.lang, { limit: 6, whole: true, mask: (v) => ctx.text(v) });
      return {
        own: list.every((r) => r.public),
        data: list.length ? { Treffer: list.map((r) => ({ ...idsOf(r, ctx), Titel: said(r, ctx)(r.title, 200), Kapitel: said(r, ctx)(r.chapter, 200), Auszug: said(r, ctx)(r.excerpt, EXCERPT) })) } : { Treffer: 'keine. Das Handbuch sagt dazu nichts.' },
        label: { key: 'assistant.step.handbook_search', params: { q: cut(ctx.restore(query), 80) } },
        // an excerpt is no source yet: the section counts once it was read
        sources: [], foreignText: list.some((r) => r.foreign),
      };
    },
  },
  {
    name: 'handbook_read', level: 'read', risk: 'none', area: 'handbook', foreignText: false,
    description: 'Liest einen Abschnitt des Handbuchs ganz. book und section genau so angeben, wie handbook_search sie liefert.',
    input: { type: 'object', properties: { book: { type: 'string', maxLength: 100 }, section: { type: 'string', maxLength: 200 } }, required: ['book', 'section'] },
    async run({ book, section }, ctx) {
      const r = open({ book, section }, ctx);
      if (!r) throw toolError('not_found', 'Diesen Abschnitt gibt es nicht. book und section aus handbook_search übernehmen.');
      const say = said(r, ctx);
      const whole = say(r.text);
      const src = source(r);
      return {
        own: r.public,
        data: { Kapitel: say(r.chapter, 200), Abschnitt: say(r.title, 200), ...(whole.length > SECTION ? { Hinweis: 'gekürzt' } : {}) }, body: cut(whole, SECTION),
        label: { key: 'assistant.step.handbook_read', params: { chapter: r.chapter, title: r.title } },
        sources: [src], foreignText: r.foreign,
      };
    },
  },
];
