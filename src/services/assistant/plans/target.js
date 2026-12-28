'use strict';

// From what the model says to an object of GateControl. The model names things
// by the words it was given (a number, a placeholder, a device name), compared
// is the replaced form of every object: nothing it makes up can match, and a
// wrong or unclear word is refused, never guessed.

const { getDb } = require('../../../db/connection');
const { PlanError } = require('./errors');
const { clean } = require('./text');

const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * What resolve() of an action gets.
 *   redactor, areas (read areas that are on), originals (what the person wrote in this conversation), page (gateway of the open page), lang
 */
function targets({ redactor, areas, originals, page, lang }) {
  const seen = (fn) => norm(redactor.looking(() => redactor.show(fn())));
  const typed = (v) => { const w = redactor.written(v, originals); return !!w && w.typed; };
  let picked = false;
  /** Did the person name what the model chose? If not, the step says so (target_not_named). */
  const named = (yes) => { if (!yes) picked = true; };
  const shown = (v) => redactor.looking(() => redactor.show(redactor.name(v)));
  /** Its read area is off: the assistant may only know the object from the person. */
  function allowed(area, known) { if (areas[area] !== true && !known) throw new PlanError('read_area_off'); }
  /** Nobody can tell apart what reads the same (invisible characters in a name). */
  function alone(list, raw, x) { if (list.some((y) => y !== x && norm(clean(raw(y))) === norm(clean(raw(x))))) throw new PlanError('ambiguous'); return x; }
  /** The one of `list` whose replaced name is what the model said. */
  function one(list, raw, nameOf, given, missing) {
    const want = seen(() => redactor.again(String(given)));
    const hits = want ? list.filter((x) => seen(() => nameOf(x)) === want) : [];
    if (hits.length === 1) return alone(list, raw, hits[0]);
    throw new PlanError(hits.length ? 'ambiguous' : missing);
  }
  return {
    lang,
    gateway(id) {
      const rows = getDb().prepare("SELECT p.id, p.name FROM peers p JOIN gateway_meta m ON m.peer_id = p.id WHERE p.peer_type = 'gateway' AND p.enabled = 1").all();
      const g = id == null ? (rows.length === 1 ? rows[0] : null) : rows.find((x) => x.id === id);
      if (!g) throw new PlanError('gateway_unknown');
      const known = page === g.id || typed(shown(g.name));
      allowed('gateways', known);
      named(known || rows.length === 1);
      return alone(rows, (x) => x.name, g);
    },
    device(name) {
      if (!name) throw new PlanError('device_unknown');
      allowed('people', typed(name));
      named(typed(name));
      return one(getDb().prepare("SELECT id, name FROM peers WHERE peer_type <> 'gateway'").all(), (p) => p.name, (p) => redactor.name(p.name), name, 'device_unknown');
    },
    /** kind: web | tcp; without it the only one, else the web one */
    route(domain, kind) {
      if (!domain) throw new PlanError('route_unknown');
      allowed('domains', typed(domain));
      named(typed(domain));
      const all = getDb().prepare("SELECT id, domain, route_type FROM routes WHERE domain IS NOT NULL AND domain <> ''").all().filter((r) => !kind || (r.route_type === 'l4') === (kind === 'tcp'));
      const want = seen(() => redactor.again(String(domain)));
      const hits = all.filter((r) => seen(() => redactor.part(r.domain)) === want);
      const web = hits.filter((r) => r.route_type !== 'l4');
      const list = hits.length > 1 && web.length ? web : hits;
      if (list.length !== 1) throw new PlanError(list.length ? 'ambiguous' : 'route_unknown');
      return list[0];
    },
    host(domain, hosts) {
      if (!domain) throw new PlanError('cert_unknown');
      allowed('domains', typed(domain));
      named(typed(domain));
      return one(hosts, (h) => h, (h) => redactor.part(h), domain, 'cert_unknown');
    },
    profile(name, list) {
      named(list.length === 1 || typed(name));
      return one(list, (p) => p.name, (p) => redactor.name(p.name), name, 'profile_unknown');
    },
    area: (a) => allowed(a, false),
    /** The person has (not) named the target of this word. */
    named: (word) => named(typed(word)),
    picked: () => picked,
    /** A new value → { value, by: 'assistant' | undefined }. */
    value(v, bad) {
      const w = typeof v === 'string' && v.trim() ? redactor.written(v, originals) : null;
      if (!w || !w.value || /\[(?:Person|E-Mail|Adresse|MAC|Domain|Gerät)[- ]/.test(w.value)) throw new PlanError(bad);
      return w.typed ? { value: w.value } : { value: w.value, by: 'assistant' };
    },
    typedNumber: (n) => originals.some((o) => new RegExp(`(?<![\\d.,:-])${Number(n)}(?![\\d:-]|[.,]\\d)`).test(o)),
  };
}

module.exports = { targets };
