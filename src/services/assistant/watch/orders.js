'use strict';

// Orders (docs/feature-ki-assistent-beobachten.md "Aufträge"): a person says what to
// look at, the model fills one of the fixed templates into a draft, and only the
// button of that person makes an order of it. Every target is an object of
// GateControl — a gateway, a storage target, a certificate, a disk — never a
// person or their device. Looking costs nothing and asks nobody.

const crypto = require('node:crypto');
const { getDb } = require('../../../db/connection');
const logger = require('../../../utils/logger');
const eventBus = require('../../eventBus');
const schemaLib = require('../../ai/schema');
const i18n = require('../../notify/text');
const policy = require('../plans/policy');
const planSettings = require('../plans/settings');
const { PlanError } = require('../plans/errors');
const { targets } = require('../plans/target');
const { plainForm } = require('../redact');
const text = require('../plans/text');
const { WatchError } = require('./errors');
const notices = require('./notices');
const settings = require('./settings');
const sources = require('./sources');
const store = require('./store');
const { Pace } = require('./pace');
const time = require('./time');
const topics = require('./topics');
const wording = require('./wording');

const NAME = 'propose_order';
const MAX = 20;
const PER_ORDER = 3;   // notices a day
const PER_PERSON = 10;
const DRAFT_MS = time.DAY;
const LATE_MS = 12 * 3600000;
const MIN = 60000;
const ID_RE = /^order_[0-9a-f]{24}$/;

const db = () => ({ prepare: store.sql, transaction: (fn) => getDb().transaction(fn) });
const int = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const zero = (v, now) => (v == null ? now : v);

// params: what the person sees in the card; every: how often it is looked at; look() → { on, off } | null (nobody can say)
const TEMPLATES = Object.freeze({
  gateway_away: {
    area: 'gateways', input: { gateway: int(1, 1e9), minutes: int(15, 1440) }, target: 'gateway', per: 'outage', hint: 'Gateway ist länger als … Minuten nicht erreichbar. gateway, minutes (15 bis 1440)',
    look: (p, { now }) => { const away = sources.offline(); return { on: away.has(p.gateway) && now - zero(away.get(p.gateway), now) >= p.minutes * MIN, off: !away.has(p.gateway) }; },
  },
  internet_count: {
    area: 'internet', input: { gateway: int(1, 1e9), count: int(1, 20) }, target: 'gateway', per: 'day', hint: 'Internet am Ort eines Gateways fällt öfter als …-mal am Tag aus. gateway, count (1 bis 20)',
    look: (p, { now }) => { const n = sources.outagesOf(sources.homeOf(p.gateway), time.dayStart(now)).length; return { on: n > p.count, off: false }; },
  },
  storage_away: {
    area: 'backups', input: { target: { type: 'string', maxLength: 120 }, minutes: int(15, 1440) }, target: 'storage', per: 'outage', hint: 'Speicherziel (NAS) ist länger als … Minuten nicht erreichbar. target (Name), minutes (15 bis 1440)',
    look: (p, { now }) => { const t = sources.storageRows().find((x) => x.id === p.target); return { on: !!t && now - t.failing_since >= p.minutes * MIN, off: !t }; },
  },
  disk_above: {
    area: 'backups', input: { gateway: int(0, 1e9), percent: int(50, 89) }, target: 'gateway', server: true, per: 'once', every: 10 * MIN, hint: 'Laufwerk ist voller als … Prozent. gateway (0 = Server von GateControl), percent (50 bis 89)',
    look: async (p, { now }) => { const d = (await sources.disks(now)).find((x) => x.gateway === p.gateway); return d ? { on: d.percent > p.percent, off: d.percent <= p.percent - 5 } : null; },
  },
  cert_days: {
    area: 'certs', input: { route: { type: 'string', maxLength: 260 }, days: int(15, 60) }, target: 'host', per: 'once', every: 60 * MIN, hint: 'Zertifikat einer Domain gilt kürzer als … Tage. route (Domain), days (15 bis 60)',
    look: (p) => { const h = sources.certs().find((x) => x.host === p.host); return h && h.days_left != null ? { on: h.days_left < p.days, off: h.days_left >= p.days } : null; },
  },
  zigbee_score: {
    area: 'zigbee', input: { gateway: int(1, 1e9), below: int(10, 95) }, target: 'gateway', per: 'once', every: 15 * MIN, hint: 'Note der Zigbee-Diagnose fällt unter … (0 bis 100). gateway, below (10 bis 95)',
    look: (p, { now }) => { const d = sources.zigbeeOf(p.gateway); return d && now - d.at < sources.LIMITS.zigbeeStale && d.diag.score != null ? { on: d.diag.score < p.below, off: d.diag.score >= p.below + 5 } : null; },
  },
  backup_check: {
    area: 'backups', input: { day: int(0, 7), time: { type: 'string', maxLength: 5 }, days: int(1, 31) }, target: null, per: 'time', hint: 'Zu einer festen Zeit nachsehen, ob die Sicherungen der letzten … Tage da, vollständig und auf den externen Zielen sind. day (0 = Sonntag … 6 = Samstag, 7 = täglich), time (HH:MM), days (1 bis 31)',
  },
});
const FIELD = { gateway: 'Nummer des Gateways aus gateways_list', minutes: 'Minuten', count: 'Anzahl', target: 'Name des Speicherziels, wie in der Frage', percent: 'Prozent', route: 'Domain, der Platzhalter genau wie erhalten', days: 'Tage', below: 'Note', day: 'Wochentag', time: 'Uhrzeit HH:MM', night: 'auch in der Ruhezeit melden, Vorgabe ja' };

/** Is something wrong with the backups of the last days? → [codes] */
async function backupsMissing(days, now) {
  const auto = require('../../autobackup');
  const since = now - days * time.DAY;
  const files = (await auto.listBackupFilesWithInfo()).filter((f) => Date.parse(f.created) >= since);
  const out = [];
  if (!files.some((f) => f.size > 0 && !(f.incomplete && f.incomplete.length))) out.push('none');
  if (files.some((f) => f.incomplete && f.incomplete.length)) out.push('incomplete');
  for (const t of db().prepare('SELECT last_run_at, last_status FROM backup_targets WHERE enabled = 1').all()) {
    const at = sources.isoMs(t.last_run_at);
    if (!sources.BACKUP_OK.includes(String(t.last_status || '').toLowerCase()) || !at || at < since) { out.push('target'); break; }
  }
  return out;
}

// ─── Rows ───────────────────────────────────────

const JSONS = ['params', 'memory', 'picked'];
function rowOf(r) { if (!r) return null; const o = { ...r }; for (const k of JSONS) o[k] = store.parse(r[k]) || {}; return o; }
const row = (id) => (ID_RE.test(String(id || '')) ? rowOf(db().prepare('SELECT * FROM assistant_orders WHERE id = ?').get(id)) : null);
const inState = (...s) => db().prepare(`SELECT * FROM assistant_orders WHERE state IN (${s.map(() => '?').join(', ')}) ORDER BY created_at DESC, rowid DESC`).all(...s).map(rowOf);
const emit = (id, state) => eventBus.publish('assistant_order', { id, state });
const COLUMNS = new Set(['state', 'pause', 'created_by', 'created_name', 'created_at', 'checked_at', 'next_at', 'fired_at', 'fired_day', 'fired_today', 'count', 'memory', 'problem', 'conversation_id']);
function set(id, f) {
  const keys = Object.keys(f);
  for (const k of keys) if (!COLUMNS.has(k)) throw new Error(`order column ${k}`);
  db().prepare(`UPDATE assistant_orders SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => (JSONS.includes(k) ? JSON.stringify(f[k]) : f[k])), id);
}
const drop = (id) => db().prepare('DELETE FROM assistant_orders WHERE id = ?').run(id).changes;
const pickedOf = (o) => (Array.isArray(o.picked) ? o.picked : []);
/** What the button is for: exactly what the card says. */
const digestOf = (o) => crypto.createHash('sha256').update(JSON.stringify(['order', o.id, o.template, Object.entries(o.params).sort(([a], [b]) => (a < b ? -1 : 1)), o.tainted ? 1 : 0, pickedOf(o)])).digest('hex');

/** The target as it is called now; null: it is gone. After a restored backup the same number can be something else: gone as well. */
function nameOf(o) {
  const name = current(o);
  return o.pause === 'restored' && name !== null && o.memory.name && name !== o.memory.name ? null : name;
}
function current(o) {
  const p = o.params;
  switch (TEMPLATES[o.template].target) {
    case 'gateway': {
      if (p.gateway === 0) return '';
      const g = db().prepare("SELECT name FROM peers WHERE id = ? AND peer_type = 'gateway'").get(p.gateway);
      return g ? g.name : null;
    }
    case 'storage': { const t = db().prepare('SELECT label FROM storage_targets WHERE id = ? AND retired_at IS NULL').get(p.target); return t ? t.label : null; }
    case 'host': return p.host;
    default: return '';
  }
}

// ─── The tool of the model ──────────────────────

/** Orders are taken: the switch is on and nothing is stopped. */
const open = () => settings.get().orders && settings.active();

/** What the model is offered in a conversation, null while no orders are taken. */
function tool() {
  if (!open()) return null;
  const fields = {};
  for (const t of Object.values(TEMPLATES)) for (const [k, v] of Object.entries(t.input)) fields[k] = { ...v, ...(fields[k] && v.type === 'integer' ? { minimum: Math.min(v.minimum, fields[k].minimum), maximum: Math.max(v.maximum, fields[k].maximum) } : {}), description: FIELD[k] };
  // beyond that a fixed rule tells it already: the refusal says so
  fields.percent.maximum = 100;
  const input = { type: 'object', required: ['template'], properties: { template: { type: 'string', enum: Object.keys(TEMPLATES) }, ...fields, night: { type: 'boolean', description: FIELD.night } } };
  schemaLib.check(input);
  return { name: NAME, input,
    description: `Einen Auftrag „Sag mir Bescheid, wenn …“ als Entwurf vorlegen, wenn der Administrator darum bittet. Legt selbst nichts an: Der Administrator bestätigt im Portal mit einem Knopf. Personen, Anwesenheit, Kinder und ihre Geräte, Alarm, Türen, Kameras und Inhalte gehen nicht. Vorlagen:\n${Object.entries(TEMPLATES).map(([id, t]) => `- ${id}: ${t.hint}`).join('\n')}` };
}

// ─── Did the person say it? ─────────────────────
// In doubt not: then the card says that the assistant chose it.

const NUMBERS = { ein: 1, eine: 1, einen: 1, einer: 1, einem: 1, one: 1, an: 1, a: 1, zwei: 2, two: 2, drei: 3, three: 3, vier: 4, four: 4, funf: 5, five: 5, sechs: 6, six: 6, sieben: 7, seven: 7, acht: 8, eight: 8, neun: 9, nine: 9, zehn: 10, ten: 10, zwolf: 12, twelve: 12, funfzehn: 15, fifteen: 15, zwanzig: 20, twenty: 20, dreissig: 30, thirty: 30 };
const MINUTES = [[/^min(?:ute(?:n|s)?)?$/, 1], [/^(?:stunden?|std|h|hours?)$/, 60], [/^(?:tag(?:e|en)?|days?)$/, 1440]];
const DAYS = [[/^(?:tag(?:e|en)?|days?)$/, 1], [/^(?:wochen?|weeks?)$/, 7]];
const TIMES_A_DAY = /^(?:mal|x|ausfalle?n?|times|outages?)$/;
const FIXED = { halbe: 30, halben: 30, half: 30, anderthalb: 90, eineinhalb: 90, zweieinhalb: 150 };
const WEEKDAYS = [/^(?:sonntags?|sundays?)$/, /^(?:montags?|mondays?)$/, /^(?:dienstags?|tuesdays?)$/, /^(?:mittwochs?|wednesdays?)$/, /^(?:donnerstags?|thursdays?)$/, /^(?:freitags?|fridays?)$/, /^(?:samstags?|sonnabends?|saturdays?)$/];
const DAILY = / (?:taglich|jeden (?:tag|morgen|abend)|jede nacht|daily|every (?:day|night|morning|evening)) /;

/** The words of one question: { text, words, number(i) } — a number that is no time ago and no „ein paar“. */
function said(question) {
  const words = topics.plain(String(question || '').replace(/%/g, ' prozent ')).replace(/(?<![\p{L}\p{N}])(\d{1,4})(mal|x|h|min)(?![\p{L}\p{N}])/gu, '$1 $2').replace(/(?<![\p{L}\p{N}])(\p{L}+)mal(?![\p{L}\p{N}])/gu, (m, n) => (Object.hasOwn(NUMBERS, n) ? `${n} mal` : m)).split(' ');
  const number = (i) => (/^\d{1,4}$/.test(words[i] || '') ? Number(words[i]) : (Object.hasOwn(NUMBERS, words[i] || '') ? NUMBERS[words[i]] : null));
  return { text: ` ${words.join(' ')} `, words, number };
}
/** Every number that stands right before a unit, in the smallest one. „vor 8 Tagen“ and „half an hour“ are none. */
function measured({ words, number }, units) {
  const out = [];
  words.forEach((u, i) => {
    const unit = units.find(([re]) => re.test(u));
    const n = unit ? number(i - 1) : null;
    if (n !== null && !['vor', 'seit', 'half', 'of'].includes(words[i - 2]) && words[i + 1] !== 'ago') out.push(n * unit[1]);
  });
  return out;
}
const FIELDS = Object.freeze({
  minutes: (q) => {
    const out = measured(q, MINUTES);
    q.words.forEach((x, i) => { if (Object.hasOwn(FIXED, x) && (/^(?:stunden?|hours?)$/.test(q.words[i + 1] || '') || (x === 'half' && q.words[i + 2] === 'hour'))) out.push(FIXED[x]); if (x === 'viertelstunde') out.push(15); if (x === 'dreiviertelstunde') out.push(45); });
    return out;
  },
  count: (q) => q.words.flatMap((x, i) => (TIMES_A_DAY.test(x) && q.number(i - 1) !== null ? [q.number(i - 1)] : [])),
  percent: (q) => q.words.flatMap((x, i) => (/^(?:prozent|percent)$/.test(x) && q.number(i - 1) !== null ? [q.number(i - 1)] : [])),
  below: (q) => q.words.flatMap((x, i) => (/^\d{1,3}$/.test(x) && ['unter', 'als', 'below', 'under', 'than', 'kleiner'].includes(q.words[i - 1]) ? [Number(x)] : [])),
  days: (q) => measured(q, DAYS),
  day: (q) => [...WEEKDAYS.flatMap((re, n) => (q.words.some((x) => re.test(x)) ? [n] : [])), ...(DAILY.test(q.text) ? [7] : [])],
  time: (q) => {
    const late = / (?:abends?|nachmittags?|pm) /.test(q.text);
    const at = (h, m) => `${String(late && h < 12 ? h + 12 : h).padStart(2, '0')}:${m}`;
    return [...[...q.text.matchAll(/ (\d{1,2}) ([0-5]\d)(?= )/g)].map((m) => at(Number(m[1]), m[2])), ...[...q.text.matchAll(/ (\d{1,2}) (?:uhr|o clock|am|pm)(?= (?!\d))/g)].map((m) => at(Number(m[1]), '00'))];
  },
});
/** The newest question that says anything about this value has to say exactly this one. */
function saidExactly(field, value, originals) {
  for (const q of originals) { const all = [...new Set(FIELDS[field](said(q)))]; if (all.length) return all.length === 1 && all[0] === value; }
  return false;
}
/** The quiet hours: true (said so) | false (said the opposite) | null (said nothing) */
function nightSaid(originals) {
  for (const q of originals) {
    const t = said(q).text;
    if (/ (?:nicht nachts|nachts nicht|nicht in der nacht|tagsuber|erst morgens|nur am tag|nach der ruhezeit|not at night|during the day|daytime) /.test(t)) return false;
    if (/ (?:auch nachts|auch in der (?:nacht|ruhezeit)|jederzeit|rund um die uhr|any ?time|also at night|even at night|day and night) /.test(t)) return true;
  }
  return null;
}
/** What the model chose: [field]; 'night!' beside 'night' when that needs a look (against the words, or held back unasked). */
function choices(params, originals) {
  const out = Object.keys(params).filter((k) => Object.hasOwn(FIELDS, k) && !saidExactly(k, params[k], originals));
  const night = nightSaid(originals);
  if (night !== params.night) out.push('night');
  if (night !== params.night && (night !== null || params.night === false)) out.push('night!');
  return out;
}

class OrderError extends Error {
  constructor(code, extra) { super(code); this.code = code; this.extra = extra || {}; }
}

/** The same thing twice? */
function twice(template, params, except) {
  const place = placeOf(template, params);
  const o = inState('active', 'paused').find((x) => x.id !== except && x.template === template && x.place === place);
  return o || null;
}
const placeOf = (template, p) => { switch (TEMPLATES[template].target) { case 'gateway': return `gateway:${p.gateway}`; case 'storage': return `storage:${p.target}`; case 'host': return `host:${p.host}`; default: return `${p.day}:${p.time}`; } };

/**
 * One call of the model → { order } a draft; throws OrderError.
 * @param {{ args, redactor, lang, readAreas, originals: string[] (newest first), page, actor, conversationId, tainted: boolean, refused: boolean (a wish of this conversation was), over? }} o
 */
function propose(o) {
  const offer = tool();
  if (!offer || !o.actor) throw new OrderError('off');
  const topic = topics.blocked(o.originals[0]);
  if (topic) throw new OrderError(`topic_${topic}`);
  // „dann nimm dafür das Gateway“: the wish of before is still the same. Refused here before, or only by the model in its words
  if (o.refused || o.originals.slice(1).some(topics.wished)) throw new OrderError('topic_before');
  const v = schemaLib.validate(offer.input, o.args && typeof o.args === 'object' && !Array.isArray(o.args) ? o.args : {});
  if (!v.ok) throw new OrderError('bad_input');
  const template = v.value.template;
  const t = TEMPLATES[template];
  const params = {};
  const find = targets({ redactor: o.redactor, areas: o.readAreas, originals: o.originals.map(plainForm), page: o.page, lang: o.lang });
  for (const [k, s] of Object.entries(t.input)) {
    const x = v.value[k];
    if (k === 'gateway' && !(t.server && x === 0)) { params.gateway = target(() => find.gateway(x).id); continue; }
    if (k === 'route') { params.host = target(() => find.host(x, sources.certs().map((h) => h.host))); continue; }
    if (k === 'target') {
      const list = db().prepare('SELECT id, label AS name FROM storage_targets WHERE retired_at IS NULL ORDER BY id').all();
      params.target = target(() => (list.length === 1 ? list[0] : find.profile(x, list)).id);
      continue;
    }
    if (k === 'time') { if (!time.HHMM_RE.test(x || '')) throw new OrderError('bad_input'); params.time = x; continue; }
    // the covered range says so instead of „bad input“
    if (template === 'cert_days' && k === 'days' && Number.isSafeInteger(x) && x >= 1 && x < s.minimum) throw new OrderError('covered');
    if (template === 'disk_above' && k === 'percent' && Number.isSafeInteger(x) && x > s.maximum && x <= 100) throw new OrderError('covered');
    if (!Number.isSafeInteger(x) || x < s.minimum || x > s.maximum) throw new OrderError('bad_input');
    params[k] = x;
  }
  params.night = v.value.night !== false;
  const picked = [...(find.picked() ? ['target'] : []), ...(t.per === 'time' ? choices({ ...params, night: undefined }, o.originals).filter((k) => !k.startsWith('night')) : choices(params, o.originals))];
  const other = twice(template, params);
  if (other) throw new OrderError('exists');
  if (inState('active', 'paused').length >= MAX) throw new OrderError('too_many');
  if (o.over && o.over()) throw new OrderError('off');
  const id = store.newId('order');
  db().transaction(() => {
    db().prepare("DELETE FROM assistant_orders WHERE state = 'draft' AND (conversation_id = ? OR created_at < ?)").run(o.conversationId, Date.now() - DRAFT_MS);
    db().prepare("INSERT INTO assistant_orders (id, state, template, params, place, created_by, created_name, conversation_id, created_at, tainted, picked) VALUES (?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, template, JSON.stringify(params), placeOf(template, params), o.actor.id, o.actor.name, o.conversationId, Date.now(), o.tainted ? 1 : 0, JSON.stringify(picked));
  })();
  return { order: row(id) };
}
function target(fn) {
  try { return fn(); } catch (e) {
    if (!(e instanceof PlanError)) throw e;
    throw new OrderError({ gateway_unknown: 'gateway_unknown', ambiguous: 'ambiguous', read_area_off: 'read_area_off', cert_unknown: 'cert_unknown', profile_unknown: 'target_unknown' }[e.code] || 'bad_input');
  }
}
const accepted = () => 'Entwurf vorgelegt. Noch ist nichts angelegt: Der Administrator sieht die Karte des Servers mit allen Werten und bestätigt sie mit dem Knopf oder verwirft sie. Schreibe nur einen Satz dazu.';
const refused = (e) => `Nicht vorgelegt: ${i18n.t('de', `assistant.order.err.${e.code}`)}`;

// ─── Views ──────────────────────────────────────

const say = (key, p, lang) => text.render(wording(text.make(key, p)), lang);
const HOURS = (m) => (m % 60 === 0 ? { k: 'hours', n: m / 60 } : { k: 'minutes', n: m });

function view(o, who, lang) {
  const t = TEMPLATES[o.template];
  const p = o.params;
  const name = nameOf(o);
  const span = p.minutes ? HOURS(p.minutes) : null;
  const vals = { name: name || o.memory.name || '–', ...(span ? { n: span.n, unit: { t: `assistant.order.unit.${span.k}${span.n === 1 ? '_one' : ''}` } } : {}), count: p.count, percent: p.percent, days: p.days, below: p.below, time: p.time, ...(p.day != null ? { day: { t: `assistant.order.day.${p.day}` } } : {}), night: { t: `assistant.order.night.${p.night ? 'yes' : 'no'}` } };
  const base = `assistant.order.${o.template}${o.template === 'disk_above' && p.gateway === 0 ? '_server' : ''}`;
  const draft = o.state === 'draft';
  const mine = o.created_by != null && o.created_by === who.userId;
  const card = [['when', `${base}.when`], ['often', `assistant.order.per.${t.per}`], ['then', p.night || t.per === 'time' ? 'assistant.order.then.night' : 'assistant.order.then.day'], ['cost', 'assistant.order.cost'], ['ends', 'assistant.order.ends']];
  // what the person should look at before the button; an order in force is theirs
  const warnings = draft ? pickedOf(o).filter((k) => k !== 'night').map((k) => k.replace('!', '')).map((k) => ({ code: k === 'target' ? 'target_not_named' : 'assistant_value', field: k, ...say(`assistant.order.warn.${k}`, vals, lang) })) : [];
  return {
    id: o.id, digest: digestOf(o), state: o.state, pause: o.state === 'paused' ? o.pause : null, template: o.template, params: p, title: say(`${base}.title`, vals, lang),
    target: t.target ? say(`assistant.order.target.${t.target === 'gateway' && p.gateway === 0 ? 'server' : t.target}`, vals, lang) : null, values: valuesOf(o).map((k) => ({ field: k, label: i18n.t(lang, `assistant.order.field.${k}`), ...say(`assistant.order.value.${k}`, vals, lang), by: pickedOf(o).includes(k) ? 'assistant' : 'person' })),
    warnings, tainted: warnings.length > 0 && !!o.tainted, taintedText: warnings.length && o.tainted ? say('assistant.order.tainted', {}, lang) : null, often: say(`assistant.order.per.${t.per}`, vals, lang),
    card: card.map(([l, k]) => ({ label: i18n.t(lang, `assistant.order.card.${l}`), ...say(k, vals, lang) })), cost: 'none', createdBy: { name: text.clean(o.created_name || '–'), self: mine }, createdAt: iso(o.created_at), expiresAt: draft ? iso(o.created_at + DRAFT_MS) : null,
    lastCheckedAt: iso(o.checked_at), lastFiredAt: iso(o.fired_at), nextAt: o.state === 'active' ? iso(o.next_at) : null, count: o.count, problem: name === null ? { code: 'target_gone', text: say('assistant.order.problem.target_gone', {}, lang) } : null,
    can: { confirm: draft && mine && open(), pause: o.state === 'active', resume: o.state === 'paused' && mine && open(), take: !draft && !mine && open(), delete: !draft || mine }, // what would be refused is not offered
  };
}
const valuesOf = (o) => ['minutes', 'count', 'percent', 'days', 'below', 'day', 'time', 'night'].filter((k) => o.params[k] !== undefined && !(k === 'night' && TEMPLATES[o.template].per === 'time'));
const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

/** A draft belongs to the person who asked; everything else to all administrators. */
function need(id, who) {
  const o = row(id);
  if (!o || !Object.hasOwn(TEMPLATES, o.template) || (o.state === 'draft' && (o.created_by !== who.userId || Date.now() - o.created_at > DRAFT_MS))) throw new WatchError('not_found');
  return o;
}
const get = (id, who, lang) => view(need(id, who), who, lang);
const list = (who, lang) => ({ orders: inState('active', 'paused').filter((o) => Object.hasOwn(TEMPLATES, o.template)).map((o) => view(o, who, lang)), max: MAX });
const summary = (on) => ({ enabled: on, active: db().prepare("SELECT COUNT(*) AS n FROM assistant_orders WHERE state = 'active'").get().n, max: MAX });

// ─── The buttons of the people ──────────────────

function person(who) { const a = policy.admin(who.userId); if (!a) throw new WatchError('not_found'); return a; }
function mustBeOpen() {
  if (planSettings.stopped()) throw new WatchError('stopped');
  if (!open()) throw new WatchError('disabled');
}
function log(type, o, actor, who) { notices.log(type, `AI assistant: order ${type.replace('assistant_order_', '')} by ${actor.username}`, { orderId: o.id, template: o.template, params: o.params, userId: actor.id, user: actor.username }, { source: 'admin', ip: who.ip }); }

const fresh = (o, now) => ({ memory: { name: nameOf(o) || o.memory.name }, checked_at: null, next_at: o.template === 'backup_check' ? time.next(now, o.params.day, o.params.time) : null });

/** „Auftrag anlegen“ */
function confirm(id, { digest }, who) {
  const actor = person(who);
  mustBeOpen();
  const o = need(id, who);
  if (o.state !== 'draft') throw new WatchError('closed', { state: o.state });
  if (typeof digest !== 'string' || digest !== digestOf(o)) throw new WatchError('digest');
  if (nameOf(o) === null) throw new WatchError('not_found');
  const other = twice(o.template, o.params, o.id);
  if (other) throw new WatchError('exists', { orderId: other.id });
  if (inState('active', 'paused').length >= MAX) throw new WatchError('too_many');
  const now = Date.now();
  set(id, { state: 'active', pause: null, conversation_id: null, created_at: now, ...fresh(o, now) });
  log('assistant_order_created', o, actor, who);
  emit(id, 'active');
}
function pause(id, who) {
  const actor = person(who);
  const o = need(id, who);
  if (o.state !== 'active') throw new WatchError('closed', { state: o.state });
  set(id, { state: 'paused', pause: 'person' });
  log('assistant_order_paused', o, actor, who);
  emit(id, 'paused');
}
/** take: another administrator goes on with it, the notices go there. */
function resume(id, who, { take = false } = {}) {
  const actor = person(who);
  mustBeOpen();
  const o = need(id, who);
  if (o.state === 'draft' || (!take && (o.state !== 'paused' || o.created_by !== actor.id))) throw new WatchError('closed', { state: o.state });
  if (nameOf(o) === null) throw new WatchError('not_found');
  set(id, { state: 'active', pause: null, ...(take ? { created_by: actor.id, created_name: actor.name } : {}), ...fresh(o, Date.now()) });
  log(take ? 'assistant_order_taken' : 'assistant_order_resumed', o, actor, who);
  emit(id, 'active');
}
function remove(id, who) {
  const actor = person(who);
  const o = need(id, who);
  drop(id);
  if (o.state !== 'draft') log('assistant_order_deleted', o, actor, who);
  emit(id, 'deleted');
}

// ─── Looking ────────────────────────────────────

/** One notice more for this order and this person today? Counts it. */
function mayTell(o, now) {
  const day = time.local(now).date;
  const today = o.fired_day === day ? o.fired_today : 0;
  const all = db().prepare('SELECT COALESCE(SUM(fired_today), 0) AS n FROM assistant_orders WHERE created_by = ? AND fired_day = ?').get(o.created_by, day).n;
  const ok = today < PER_ORDER && all < PER_PERSON;
  set(o.id, { fired_at: now, fired_day: day, fired_today: today + (ok ? 1 : 0), count: o.count + 1 });
  return ok;
}
function fire(o, now) {
  if (mayTell(o, now)) notices.order(o, TEMPLATES[o.template].area);
  emit(o.id, 'active');
}

async function one(o, now, { alive, quiet }) {
  const t = TEMPLATES[o.template];
  if (!t) return;
  if (!policy.admin(o.created_by)) { set(o.id, { state: 'paused', pause: 'creator' }); emit(o.id, 'paused'); return; }
  if (nameOf(o) === null) { if (o.problem !== 'target_gone') { set(o.id, { problem: 'target_gone' }); emit(o.id, 'active'); } return; }
  if (t.per === 'time') {
    if (!o.next_at || now < o.next_at) return;
    const late = now - o.next_at > LATE_MS;
    set(o.id, { next_at: time.next(now, o.params.day, o.params.time), checked_at: now });
    if (late) return;
    const missing = await backupsMissing(o.params.days, now);
    if (alive() && missing.length && still(o)) fire(row(o.id), now);
    return;
  }
  if (t.every && o.checked_at && now - o.checked_at < t.every && now >= o.checked_at) return;
  const r = await t.look(o.params, { now });
  if (!alive() || !still(o)) return;
  if (!r) return;
  const day = time.local(now).date;
  const told = t.per === 'day' ? o.memory.told === day : o.memory.told === true;
  const fields = !o.checked_at || now - o.checked_at >= 10 * MIN ? { checked_at: now } : {};
  // held back at night: it is told in the morning when it still holds
  if (r.on && !told && (o.params.night || !time.within(quiet, now))) {
    set(o.id, { ...fields, memory: { ...o.memory, told: t.per === 'day' ? day : true } });
    fire(row(o.id), now);
  } else if (r.off && told) set(o.id, { ...fields, memory: { ...o.memory, told: false } });
  else if (fields.checked_at) set(o.id, fields);
}
const still = (o) => { const r = row(o.id); return !!r && r.state === 'active'; };

async function check(now, o) {
  const pace = new Pace();
  for (const x of inState('active')) {
    if (await pace.breathe() && !o.alive()) return;
    try { await one(x, now, o); } catch (e) { logger.warn({ err: e.message, template: x.template }, 'assistant order: not looked at'); }
    if (!o.alive()) return;
  }
}

function prune(now = Date.now()) { db().prepare("DELETE FROM assistant_orders WHERE state = 'draft' AND created_at < ?").run(now - DRAFT_MS); }
/** The numbers of gateways, targets and accounts are others now: nothing goes on by itself. */
function afterRestore() {
  db().prepare("DELETE FROM assistant_orders WHERE state = 'draft'").run();
  db().prepare("UPDATE assistant_orders SET state = 'paused', pause = 'restored', created_by = NULL").run();
}

module.exports = { NAME, TEMPLATES, MAX, OrderError, tool, propose, accepted, refused, get, list, summary, confirm, pause, resume, remove, check, prune, afterRestore, digestOf, _row: row };
