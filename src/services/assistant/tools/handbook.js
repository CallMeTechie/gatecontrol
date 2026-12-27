'use strict';

const handbook = require('../handbook');
const { toolError } = require('./common');

const source = (r) => ({ kind: 'handbook', title: r.title, chapter: r.chapter, handbook: { book: r.book, section: r.section } });

module.exports = [
  {
    name: 'handbook_search', level: 'read', risk: 'none', area: 'handbook', foreignText: false,
    description: 'Sucht im Handbuch von GateControl und in den Handbüchern der installierten Plugins. Liefert passende Abschnitte mit kurzem Auszug. Zuerst benutzen, wenn es um Bedienung, Einrichtung oder Bedeutung einer Meldung geht. Danach mit handbook_read den besten Abschnitt ganz lesen.',
    input: { type: 'object', properties: { query: { type: 'string', maxLength: 200, description: 'Suchwörter, zum Beispiel „Zigbee Kanal wechseln“' } }, required: ['query'] },
    async run({ query }, ctx) {
      const list = handbook.search(query, ctx.lang, { limit: 6 });
      return {
        data: list.length ? { Treffer: list.map((r) => ({ book: r.book, section: r.section, Titel: r.title, Kapitel: r.chapter, Auszug: r.excerpt })) } : { Treffer: 'keine. Das Handbuch sagt dazu nichts.' },
        label: { key: 'assistant.step.handbook_search', params: { q: query.slice(0, 80) } },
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
      try { r = handbook.read(book, section, ctx.lang); } catch { throw toolError('not_found', 'Diesen Abschnitt gibt es nicht. book und section aus handbook_search übernehmen.'); }
      return {
        data: { Kapitel: r.chapter, Abschnitt: r.title, Text: `\n${r.text}`, ...(r.cut ? { Hinweis: 'gekürzt' } : {}) },
        label: { key: 'assistant.step.handbook_read', params: { chapter: r.chapter, title: r.title } },
        sources: [source(r)], foreignText: r.foreign,
      };
    },
  },
];
