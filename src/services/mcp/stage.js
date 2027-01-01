'use strict';

// What an access may do with a function: 'alone', 'ask' or 'refuse' (docs/feature-mcp.md „Stufe einer Funktion“).
// Pure: no database, no settings. Every rule can only make it stricter; full access lifts 'ask' at the very end, and
// never for what is always asked.

const { McpError } = require('./errors');

const MODES = Object.freeze(['alone', 'ask', 'off']);
const ASK_ONLY = Object.freeze(['ask', 'off']);
/** area → [selectable, default]. Areas without 'alone' are never done without a person. */
const AREAS = Object.freeze({
  read: [MODES, 'alone'],
  vpn_own: [MODES, 'alone'],
  outward: [ASK_ONLY, 'ask'], // what everybody can reach is confirmed; without a question only in full access
  devices: [MODES, 'ask'],
  home: [MODES, 'ask'],
  plugins: [MODES, 'ask'],
  maintenance: [ASK_ONLY, 'ask'],
  people: [ASK_ONLY, 'ask'],
  personal: [ASK_ONLY, 'off'],
  server: [ASK_ONLY, 'off'], // network, protection: off until somebody wants it
});
/**
 * What of it can be used so far: areas with functions (catalog/). A reading function is not asked for yet.
 * The page shows nothing else and stores the rest as „off“, so that nothing starts to count later that nobody saw.
 */
const USABLE = Object.freeze({ read: ['alone', 'off'], vpn_own: ['alone', 'ask', 'off'], outward: ['ask', 'off'], devices: ['alone', 'ask', 'off'], home: ['alone', 'ask', 'off'], server: ['ask', 'off'] });
const EFFECTS = Object.freeze(['read', 'vpn_own', 'change', 'outward', 'hard', 'identity', 'personal', 'unknown']);
// whatever the area says: these need a person, also with full access
const NEVER_ALONE = Object.freeze(['identity', 'personal', 'unknown']);
/** The effect decides over the area the entry names: an entry cannot be filed under a milder one. */
const AREA_OF = Object.freeze({ read: 'read', vpn_own: 'vpn_own', outward: 'outward', identity: 'people', personal: 'personal' });
/** The effect „alone“ of an area is about; everywhere else 'change'. */
const OWN = Object.freeze({ read: 'read', vpn_own: 'vpn_own' });
const RANK = Object.freeze({ alone: 0, ask: 1, off: 2 });

const defaults = () => Object.fromEntries(Object.entries(AREAS).map(([a, [, d]]) => [a, d]));

/** Stored or sent areas on top of `base`; an unknown area or a mode that does not exist there is refused. */
function mergeAreas(base, given) {
  if (!given || typeof given !== 'object' || Array.isArray(given)) throw new McpError('invalid', { field: 'areas' });
  const out = { ...base };
  for (const [a, m] of Object.entries(given)) {
    if (!Object.hasOwn(AREAS, a) || !AREAS[a][0].includes(m)) throw new McpError('invalid', { field: 'areas' });
    out[a] = m;
  }
  return out;
}

/** As stored: what cannot be read is off. */
function readAreas(json) {
  let v = null;
  try { v = JSON.parse(json); } catch { v = null; }
  const ok = v && typeof v === 'object' && !Array.isArray(v);
  return Object.fromEntries(Object.entries(AREAS).map(([a, [modes]]) => [a, ok && Object.hasOwn(v, a) && modes.includes(v[a]) ? v[a] : 'off']));
}

/** Does `after` allow more than `before` anywhere? */
const looser = (before, after) => Object.keys(AREAS).some((a) => RANK[after[a]] < RANK[before[a]]);

/**
 * One call. fn: { effect, area?, always?, locked? } — null for a function nobody has classified. A changing function is
 * always asked until its entry says `always: false` (and why).
 * areas: of the access. full: full access is on.
 */
function stageOf(fn, areas, full = false) {
  if (fn && fn.locked) return 'refuse';
  const effect = fn && EFFECTS.includes(fn.effect) ? fn.effect : 'unknown';
  // 'change' and 'hard' belong to the area of the entry; without a known one nobody has classified it
  const area = AREA_OF[effect] || (fn && Object.hasOwn(AREAS, fn.area) && fn.area !== 'read' ? fn.area : null);
  const mode = area ? areas[area] : 'ask';
  if (mode !== 'alone' && mode !== 'ask') return 'refuse';
  if (NEVER_ALONE.includes(effect) || !area || ['people', 'personal'].includes(area)) return 'ask';
  if (effect === 'read' ? fn.always : fn.always !== false) return 'ask';
  if (full) return 'alone';
  // 'alone' of an area is meant for its own effect: a web address that leads to another computer is a 'change', and the
  // switch of vpn_own says nothing about it. Hard to undo: asked, also in an area that is set to 'alone'
  return mode === 'alone' && (OWN[area] || 'change') === effect ? 'alone' : 'ask';
}

/** Several steps together: the strictest holds for all. No steps: nothing to allow. */
function stageOfAll(fns, areas, full = false) {
  const all = fns.map((f) => stageOf(f, areas, full));
  if (!all.length || all.includes('refuse')) return 'refuse';
  return all.includes('ask') ? 'ask' : 'alone';
}

/** How much a step weighs on the page of a confirmation. */
const severity = (effect) => ['read', 'vpn_own', 'change', 'hard', 'outward', 'personal', 'identity', 'unknown'].indexOf(effect);

module.exports = { USABLE, severity, AREAS, MODES, EFFECTS, NEVER_ALONE, defaults, mergeAreas, readAreas, looser, stageOf, stageOfAll };
