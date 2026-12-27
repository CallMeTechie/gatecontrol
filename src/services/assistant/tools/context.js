'use strict';

// What a tool gets to work with. Everything it hands on that somebody else wrote
// is replaced here first — by the one Redactor of the conversation — and only then
// cut or put into the fixed text of the tool. Nothing replaces the finished result
// again: a label is public, a gap in it would tell the name behind it (docs/feature-ki-assistent.md "Ersetzen").

const { cut } = require('../redact');
const { version } = require('./common');
const { isPublic } = require('../handbook');

module.exports = function toolContext(redactor, { lang, areas, now = Date.now() }) {
  return {
    lang, areas, now,
    /** A name of a device, room or gateway. */
    name: (v) => redactor.name(v),
    /** An account by its number — whatever its name looks like. */
    person: (id) => redactor.person(id),
    /** Any other text; max: cut after the replacing. */
    text: (v, max) => { const t = redactor.part(v); return max ? cut(t, max) : t; },
    /** Public text, the same in every GateControl (its handbook, the package of a SIGNED plugin — else plugin()): it is not replaced, a gap would tell a name. */
    fixed: (v, max) => { const t = redactor.fixed(v); return max ? cut(t, max) : t; },
    /** Text of a plugin's package: public only when GateControl signed it; an unknown signature counts as none. */
    plugin: (signature, v, max) => { const t = isPublic(signature) ? redactor.fixed(v) : redactor.part(v); return max ? cut(t, max) : t; },
    /** An id the model has to give back as it is. Public ones only. */
    plain: (v) => redactor.plain(v),
    version: (v) => redactor.plain(version(v)),
    /** Does a row fit the filter of the model? Compared is what the model may see: it finds a placeholder, it cannot test a name. */
    fits: (filter, parts) => redactor.looking(() => redactor.matcher(filter)(() => parts().join(' '))),
    /** The real words, for the label of a step only: the person reads it, the model does not. */
    restore: (v) => redactor.restore(v),
  };
};
