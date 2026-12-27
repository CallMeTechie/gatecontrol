'use strict';

// What a tool gets to work with. Everything it hands on that somebody else wrote
// is replaced here first — by the one Redactor of the conversation — and only then
// cut or put together (docs/feature-ki-assistent.md "Ersetzen").

const { cut } = require('../redact');

module.exports = function toolContext(redactor, { lang, areas, now = Date.now() }) {
  return {
    lang, areas, now,
    /** A name of a device, room or gateway. */
    name: (v) => redactor.name(v),
    /** An account by its number — whatever its name looks like. */
    person: (id) => redactor.person(id),
    /** Any other text; max: cut after the replacing. */
    text: (v, max, opts) => { const t = redactor.part(v, opts); return max ? cut(t, max) : t; },
    /** Does a row fit the filter of the model? Compared is what the model may see: it finds a placeholder, it cannot test a name. */
    fits: (filter, parts) => redactor.looking(() => redactor.matcher(filter)(() => parts().join(' '))),
    /** The real words, for the label of a step only: the person reads it, the model does not. */
    restore: (v) => redactor.restore(v),
    /** The whole result once more, before it is cut to its length. */
    mask: (v, own) => redactor.text(v, { own }),
  };
};
