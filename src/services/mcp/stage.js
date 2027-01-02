'use strict';

// What an access may do with a function: 'alone', 'ask' or 'refuse' (docs/feature-mcp.md „Stufe einer Funktion“).
// Pure: no database, no settings. Every rule can only make it stricter; access for a while (`full`, grants.js) lifts 'ask'
// at the very end, and only for everyday changes that stay in the VPN.

const { McpError } = require('./errors');

const MODES = Object.freeze(['alone', 'ask', 'off']);
const ASK_ONLY = Object.freeze(['ask', 'off']);
/** area → [selectable, default]. Areas without 'alone' are never done without a person. */
const AREAS = Object.freeze({
  read: [MODES, 'alone'],
  vpn_own: [MODES, 'alone'],
  outward: [ASK_ONLY, 'ask'], // what everybody can reach is confirmed, always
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
const USABLE = Object.freeze({ read: ['alone', 'off'], vpn_own: ['alone', 'ask', 'off'], outward: ['ask', 'off'], devices: ['alone', 'ask', 'off'], home: ['alone', 'ask', 'off'], maintenance: ['ask', 'off'], server: ['ask', 'off'], personal: ['ask', 'off'] });
/**
 * What an access without a computer may be set to (docs/feature-mcp-cloud.md): every change is asked, nothing runs for a
 * while without asking, and what is not named here does not exist for it, whatever is stored. Reading comes with its sections.
 */
const CLOUD = Object.freeze({ web: ASK_ONLY, outward: ASK_ONLY, devices: ASK_ONLY, home: ASK_ONLY });
// `web` exists only there: web addresses apart from opening one to the internet, which stays `outward`
const EFFECTS = Object.freeze(['read', 'vpn_own', 'change', 'outward', 'hard', 'identity', 'personal', 'unknown']);
// whatever the area says: these need a person, also with access for a while
const NEVER_ALONE = Object.freeze(['identity', 'personal', 'unknown']);
/** The effect decides over the area the entry names: an entry cannot be filed under a milder one. */
const AREA_OF = Object.freeze({ read: 'read', vpn_own: 'vpn_own', outward: 'outward', identity: 'people', personal: 'personal' });
/** The effect „alone“ of an area is about; everywhere else 'change'. */
const OWN = Object.freeze({ read: 'read', vpn_own: 'vpn_own' });
/** What access for a while lifts: these effects, and never in these areas. */
const TIMED = Object.freeze(['vpn_own', 'change']);
const NEVER_TIMED = Object.freeze(['people', 'personal', 'server', 'maintenance']);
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

/**
 * The areas of an access without a computer, as they count: anything it cannot have is off, „alone“ is asked. It changes only what
 * it may look up as well (sees, cloud.js), and it opens to the internet only when it may change web addresses at all.
 */
const SEEN = Object.freeze({ web: 'addresses', outward: 'addresses', devices: 'devices', home: 'home' });
function cloudAreas(areas, sees) {
  const on = (a) => Object.hasOwn(CLOUD, a) && ['alone', 'ask'].includes(areas[a]) && sees.includes(SEEN[a]) && (a !== 'outward' || on('web'));
  return Object.fromEntries([...Object.keys(AREAS), 'web'].map((a) => [a, on(a) ? 'ask' : 'off']));
}
/** … as stored: what cannot be read is off. */
function readCloud(json, sees) {
  let v = null;
  try { v = JSON.parse(json); } catch { v = null; }
  return cloudAreas(v && typeof v === 'object' && !Array.isArray(v) ? v : {}, sees);
}

/** Does `after` allow more than `before` anywhere? */
const looser = (before, after) => Object.keys(after).some((a) => RANK[after[a]] < RANK[before[a]]);

/**
 * One call. fn: { effect, area?, always?, timed?, deletes?, locked? } — null for a function nobody has classified. A changing
 * function is always asked until its entry says `always: false` (and why).
 * areas: of the access. full: it has access for a while. What is `always: false` runs then, and what the plan of an entry says
 * is fine for this one case (`timed`); nothing that opens to the internet, deletes, or is hard to undo.
 */
function stageOf(fn, areas, full = false) {
  if (fn && fn.locked) return 'refuse';
  const effect = fn && EFFECTS.includes(fn.effect) ? fn.effect : 'unknown';
  // 'change' and 'hard' belong to the area of the entry; without a known one nobody has classified it
  const area = AREA_OF[effect] || (fn && Object.hasOwn(AREAS, fn.area) && fn.area !== 'read' ? fn.area : null);
  const mode = area ? areas[area === 'outward' && effect !== 'outward' && Object.hasOwn(areas, 'web') ? 'web' : area] : 'ask';
  if (mode !== 'alone' && mode !== 'ask') return 'refuse';
  if (NEVER_ALONE.includes(effect) || !area || ['people', 'personal'].includes(area)) return 'ask';
  if (effect === 'read') return !fn.always && (mode === 'alone' || full) ? 'alone' : 'ask';
  if (fn.always === true) return 'ask';
  // 'alone' of an area is meant for its own effect: a web address that leads to another computer is a 'change', and the
  // switch of vpn_own says nothing about it. Hard to undo: asked, also in an area that is set to 'alone'
  if (fn.always === false && mode === 'alone' && (OWN[area] || 'change') === effect) return 'alone';
  return full && (fn.always === false || fn.timed === true) && TIMED.includes(effect) && !NEVER_TIMED.includes(area) && !fn.deletes ? 'alone' : 'ask';
}

/** Several steps together: the strictest holds for all. No steps: nothing to allow. */
function stageOfAll(fns, areas, full = false) {
  const all = fns.map((f) => stageOf(f, areas, full));
  if (!all.length || all.includes('refuse')) return 'refuse';
  return all.includes('ask') ? 'ask' : 'alone';
}

/** How much a step weighs on the page of a confirmation. */
const severity = (effect) => ['read', 'vpn_own', 'change', 'hard', 'outward', 'personal', 'identity', 'unknown'].indexOf(effect);

module.exports = { CLOUD, SEEN, cloudAreas, readCloud, USABLE, severity, AREAS, MODES, EFFECTS, NEVER_ALONE, defaults, mergeAreas, readAreas, looser, stageOf, stageOfAll };
