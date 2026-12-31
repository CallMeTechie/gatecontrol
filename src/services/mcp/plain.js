'use strict';

// Texts on a page that asks for a confirmation: nothing in them may be there without being seen, or look like something
// else. Letters of every script stay, also with one or two marks.

// control and direction characters, line separators, nothing-to-see and unassigned ones, the two blanks that pass as letters
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}\u2800\u3164]/gu;
const PILED = /(\p{M}{2})\p{M}+/gu; // marks on top of marks reach into the lines around them

const has = (s) => s.search(UNSEEN) >= 0 || s.normalize('NFC').search(/\p{M}{3}/u) >= 0;
/** What a person reads: stored values, in which anything may stand. */
const shown = (v) => String(v ?? '').toWellFormed().normalize('NFC').replace(UNSEEN, '\ufffd').replace(PILED, '$1');
/** What the model writes: one line, and no quotation marks — the page puts it into its own, and nothing in it can close them. */
const said = (v, max) => [...v.toWellFormed().normalize('NFC').replace(/\s+/g, ' ').replace(UNSEEN, '').replace(PILED, '$1').replace(/[\u201c-\u201f\u00ab\u00bb"\u300c-\u300f\u301d-\u301f\uff02\u275d\u275e]/g, "'").trim()].slice(0, max).join('').trim();

module.exports = { has, shown, said };
