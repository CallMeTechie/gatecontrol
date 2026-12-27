'use strict';

const handbook = require('../handbook');
const { toolError } = require('./common');
const { cut } = require('../redact');

const OWN = Object.freeze({ own: true });
const EXCERPT = 240;
const SECTION = 7000;

const source = (r, ctx) => ({ kind: 'handbook', title: ctx.text(r.title, 200, OWN), chapter: ctx.text(r.chapter, 200, OWN), handbook: { book: r.book, section: r.section } });

module.exports = [
  {
    name: 'handbook_search', level: 'read', risk: 'none', area: 'handbook', foreignText: false,
    description: 'Sucht im Handbuch von GateControl und in den Handbüchern der installierten Plugins. Liefert passende Abschnitte mit kurzem Auszug. Zuerst benutzen, wenn es um Bedienung, Einrichtung oder Bedeutung einer Meldung geht. Danach mit handbook_read den besten Abschnitt ganz lesen.',
    input: { type: 'object', properties: { query: { type: 'string', maxLength: 200, description: 'Suchwörter, zum Beispiel „Zigbee Kanal wechseln“' } }, required: ['query'] },
    async run({ query }, ctx) {
      // searched for as the model wrote it: a real name put back here would show through the hits
      const list = handbook.search(query, ctx.lang, { limit: 6, whole: true });
      return {
        own: true,
        data: list.length ? { Treffer: list.map((r) => ({ book: r.book, section: r.section, Titel: ctx.text(r.title, 200, OWN), Kapitel: ctx.text(r.chapter, 200, OWN), Auszug: ctx.text(r.excerpt, EXCERPT, OWN) })) } : { Treffer: 'keine. Das Handbuch sagt dazu nichts.' },
        label: { key: 'assistant.step.handbook_search', params: { q: ctx.text(ctx.restore(query), 80) } },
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
      let r;
      try { r = handbook.read(book, section, ctx.lang, { maxChars: 40000 }); } catch { throw toolError('not_found', 'Diesen Abschnitt gibt es nicht. book und section aus handbook_search übernehmen.'); }
      const src = source(r, ctx);
      const whole = ctx.text(r.text, null, OWN);
      return {
        own: true,
        data: { Kapitel: src.chapter, Abschnitt: src.title, ...(whole.length > SECTION ? { Hinweis: 'gekürzt' } : {}) }, body: cut(whole, SECTION),
        label: { key: 'assistant.step.handbook_read', params: { chapter: src.chapter, title: src.title } },
        sources: [src], foreignText: r.foreign,
      };
    },
  },
];
