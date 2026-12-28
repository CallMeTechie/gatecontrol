'use strict';

// A stand-in for the plans of the AI assistant (contract
// docs/feature-ki-assistent-plaene.md), part of assistant-mock.js: plans,
// approval with checksum and fresh confirmation, progress as live events,
// stopping, undoing, laying out again, settings, emergency stop. Nothing is
// changed anywhere; what a step "does" is a timer.
//
// Off by default: then the stand-in is a server of stage 1. A scenario steers
// it through POST /__assistant:
//   set.plansOn            the server knows plans
//   next.plan              the question's run lays out this template (PLANS)
//   plans.make             lays out a plan: { of, by, session: 'other', mins }
//   plans.change           { id, … } changes fields of a plan (new number, new checksum when `digest`)
//   plans.set              { ms, method: 'password'|'totp'|'passkey', credential, … }

const crypto = require('node:crypto');

const X = (parts, ...values) => {
  const spans = [];
  parts.forEach((p, i) => { if (p) spans.push({ text: p }); if (i < values.length) spans.push({ text: String(values[i]), value: true }); });
  return { text: spans.map((s) => s.text).join(''), spans };
};
const step = (action, area, risk, title, before, after, note, more) => ({ action, area, risk, reversible: 'yes', title, before, after, note, warnings: [], ok: X`Geprüft.`, ...more });
const BLOCK = () => step('dns_block', 'dns', 'low', X`Im DNS-Profil „${'Kinder'}“ eine Seite sperren: ${'video.example.com'}`, X`12 gesperrte Seiten`, X`13 gesperrte Seiten, neu: ${'video.example.com'}`, X`Lässt sich zurücknehmen.`,
  { ok: X`Geprüft: Das Gateway „${'Zuhause'}“ sperrt die Seite.` });
const ROUTE = () => step('route_off', 'routes', 'medium', X`Route ${'fotos.example.com'} ausschalten`, X`An, zeigt auf „${'Zuhause'}“`, X`Aus. Die Seite ist nicht mehr erreichbar.`, X`Lässt sich zurücknehmen. Einstellungen und Zertifikat bleiben.`,
  { ok: X`Geprüft: Die Seite antwortet nicht mehr.`, warnings: [{ code: 'public', ...X`${'fotos.example.com'} ist aus dem Internet erreichbar.` }] });
const RENAME = (from, to) => step('device_rename', 'names', 'low', X`Gerät „${from}“ umbenennen`, X`${from}`, X`${to}`, X`Lässt sich zurücknehmen.`, { warnings: [{ code: 'assistant_value', ...X`Den Namen ${to} hat der Assistent vorgeschlagen.` }], ok: X`Geprüft: Der neue Name gilt.` });
const SELFTEST = () => step('selftest_run', 'checks', 'low', X`Selbsttest von „${'Werkstatt'}“ starten`, X`Zuletzt bestanden, gestern`, X`Neuer Test`, X`Ändert nichts.`, { reversible: 'not_needed', ok: X`Geprüft: bestanden.` });
const CERT = () => step('cert_retry', 'routes', 'low', X`Zertifikat für ${'cloud.example.com'} neu anfordern`, X`Läuft in 9 Tagen ab`, X`Neues Zertifikat`, X`Das alte bleibt, bis das neue da ist.`,
  { reversible: 'no', fail: 'failed', why: X`Der DNS-Eintrag zeigt nicht hierher.`, help: X`Prüfe den DNS-Eintrag und versuche es dann noch einmal.` });
const EVIL = '</b><img src=x onerror=window.__hacked=1><script>window.__hacked=1</script>“ ausführen? Risiko niedrig';
const PLANS = {
  two: () => [BLOCK(), ROUTE()],
  one: () => [BLOCK()],
  five: () => [SELFTEST(), BLOCK(), ROUTE(), RENAME('Laptop alt', 'Laptop Büro'), CERT()],
  fails: () => [SELFTEST(), CERT(), BLOCK()],
  rename: () => [RENAME('Laptop alt', 'Laptop Büro')],
  picked: () => [{ ...ROUTE(), warnings: [{ code: 'target_not_named', ...X`Dieses Ziel hat der Assistent ausgesucht, du hast es nicht genannt.` }] }],
  cert: () => [{ ...CERT(), fail: null, ok: X`Geprüft: Neues Zertifikat, gültig bis 28. März.` }],
  selftest: () => [SELFTEST()],
  pending: () => [BLOCK(), { ...CERT(), fail: null, open: true, ok: X`Angefordert. Die Ausstellung für ${'cloud.example.com'} dauert noch.` }],
  hostile: () => [RENAME(EVIL, 'x'.repeat(200))],
};
const AREAS = [['checks', 'Prüfen', 'Selbsttest und Diagnose neu starten'], ['backups', 'Sicherungen', 'Anlegen, nie löschen oder einspielen'], ['problems', 'Meldungen', '7 Tage stumm, nie Sicherheit und Alarm'], ['names', 'Namen', 'Geräte und Gateways umbenennen'],
  ['dns', 'DNS-Filter', 'Seiten sperren und erlauben'], ['routes', 'Routen und Zertifikate', 'An, aus, neu anfordern'], ['zigbee', 'Zigbee-Funk', 'Kanal wechseln']];
const LOCKED = [['users', 'Benutzer und Rechte'], ['keys', 'Schlüssel und Tresor'], ['vpn_firewall', 'VPN und Firewall'], ['dhcp_line', 'DHCP und Notleitung'], ['alarm_doors', 'Alarm und Türen'], ['own_settings', 'Seine eigenen Einstellungen']];
const ERRORS = { invalid: 'Die Eingabe stimmt nicht.', not_found: 'Diesen Plan gibt es nicht.', closed: 'Über diesen Plan wurde schon entschieden.', expired: 'Der Plan ist abgelaufen.', digest: 'Der Plan hat sich geändert.', other_running: 'Ein anderer Plan läuft gerade.',
  stopped: 'Der Not-Aus ist an.', area_off: 'Der Bereich ist ausgeschaltet.', daily_limit: 'So viele Schritte sind heute nicht mehr erlaubt.', undo_changed: 'Jemand hat Schritt 1 seitdem geändert. Es wurde nichts zurückgenommen.', undo_none: 'Es gibt nichts zurückzunehmen.', not_renewable: 'Dieser Plan lässt sich nicht neu vorlegen.',
  would_replace: 'In diesem Gespräch ist schon ein anderer Plan offen. Er würde dadurch ersetzt.', confirm_unavailable: 'Für dein Konto gibt es nichts, womit du dich hier bestätigen kannst. Richte zuerst im Profil einen Passkey ein.',
  confirm_required: 'Bitte bestätige zuerst, dass du es bist.', confirm_failed: 'Die Bestätigung hat nicht geklappt. Bitte noch einmal.', confirm_expired: 'Die Bestätigung ist abgelaufen. Bitte noch einmal.', confirm_locked: 'Zu viele Fehlversuche. Warte zehn Minuten.' };
const STATUS = { invalid: 400, not_found: 404, daily_limit: 429, confirm_locked: 429, confirm_required: 403, confirm_failed: 403 };

function create({ emit, json, now }) {
  let S;
  function reset() {
    if (S) S.all.forEach((p) => clearTimeout(p.timer));
    S = { all: [], ms: 150, used: 2, method: 'password', credential: null, tries: 0, pending: null, planned: [], sending: [], methods: {}, calledOff: 0, unavailable: false, stopped: null, approvals: [], confirmed: [],
      settings: { areas: Object.fromEntries(AREAS.map(([id]) => [id, 'ask'])), perDay: 10, validHours: 24, notify: true } };
  }
  reset();
  const sid = (req) => String(req.headers.cookie || '');
  const find = (id) => S.all.find((p) => p.v.id === id);
  const live = (p) => p.v.state === 'open' || p.v.state === 'running';
  const runs = () => S.all.find((p) => p.v.state === 'running');
  const digest = () => crypto.randomBytes(32).toString('hex');

  function view(p, req) {
    const v = JSON.parse(JSON.stringify(p.v));
    const waiting = v.steps.filter((s) => s.state === 'waiting').map((s) => s.n);
    const free = !S.stopped && Date.parse(v.expiresAt) > Date.now();
    v.can = {
      approve: free && (v.state === 'open' || ((v.state === 'done' || v.state === 'interrupted') && waiting.length)) ? waiting : [],
      reject: v.state === 'open', stop: v.state === 'running' && v.phase === 'apply' && !v.stopRequested && v.steps.some((s) => s.state === 'waiting' && s.n <= v.approvedUpTo),
      undo: !live(p) && v.steps.some((s) => s.state === 'ok' && s.reversible === 'yes'),
      renew: !live(p) && !v.renewedAs && !v.replacedBy && v.steps.some((s) => !['ok', 'undone'].includes(s.state)),
    };
    v.needsConfirm = p.session !== sid(req);
    if (p.session !== sid(req) && p.by !== 'Alex Muster') v.conversationId = null;
    v.requestedBy = { name: p.by, self: p.by === 'Alex Muster', ...(p.by === 'KI-Assistent' ? { assistant: true } : {}) };
    return v;
  }
  function make(of, { by, session, conversationId, mins, renewedFrom, steps, trigger, origin } = {}) {
    const list = steps || PLANS[of]();
    const id = `plan_${crypto.randomBytes(12).toString('hex')}`;
    const p = { by: by || 'Alex Muster', session, timer: null, events: [], listeners: new Set(), hidden: list.map((s) => ({ ok: s.ok, open: s.open, fail: s.fail, why: s.why, help: s.help })),
      v: { id, state: 'open', phase: null, trigger: trigger || 'chat', ...(origin ? { origin } : {}), risk: list.some((s) => s.risk === 'medium') ? 'medium' : 'low', digest: digest(), tainted: list.some((s) => s.warnings.some((x) => ['assistant_value', 'target_not_named'].includes(x.code))), createdAt: now(), expiresAt: new Date(Date.now() + (mins || S.settings.validHours * 60) * 60000).toISOString(), startedAt: null, endedAt: null,
        decision: null, approvedUpTo: 0, stopRequested: false, result: null, replacedBy: null, renewedFrom: renewedFrom || null, renewedAs: null, conversationId: conversationId || null, lastSeq: 0,
        steps: list.map(({ ok: _o, fail: _f, why: _w, help: _h, open: _p, ...s }, i) => ({ n: i + 1, ...s, state: 'waiting', result: null, confirmed: null, approvedBy: null, startedAt: null, endedAt: null })) } };
    if (conversationId) S.all.filter((x) => x.v.conversationId === conversationId && x.v.state === 'open').forEach((x) => { x.v.replacedBy = id; end(x, 'replaced', null); });
    S.all.unshift(p);
    push(p, 'created');
    return p;
  }
  function push(p, type, n) {
    p.v.lastSeq += 1;
    const e = { seq: p.v.lastSeq, at: now(), type, ...(n ? { n } : {}) };
    p.events.push(e);
    [...p.listeners].forEach((w) => w(e));
    if (type !== 'step') emit({ id: p.v.id, state: p.v.state });
  }
  const RESULT = { done_open: X`Erledigt, eine Bestätigung steht noch aus.`, done: X`Alles erledigt und geprüft.`, partly: X`Der freigegebene Teil ist erledigt und geprüft.`, undone: X`Rückgängig gemacht und geprüft.`, failed: X`Ein Schritt hat nicht geklappt.`, stopped: X`Abgebrochen durch den Not-Aus.`, rejected: X`Abgelehnt. Es wurde nichts geändert.`, resolved: X`Zurückgezogen. Das Problem ist vorbei.`, replaced: X`Ein neuer Plan hat diesen ersetzt. Es wurde nichts geändert.`, expired: X`Abgelaufen. Niemand hat entschieden, es wurde nichts geändert.` };
  function end(p, state, code, text, help) {
    clearTimeout(p.timer);
    code = code || state; // as the server: the state itself
    if (state !== 'done') p.v.steps.filter((x) => x.state === 'waiting').forEach((x) => { x.state = 'skipped'; });
    Object.assign(p.v, { state, phase: null, endedAt: now(), stopRequested: false, result: { code, unconfirmed: p.v.steps.filter((x) => x.state === 'ok' && x.confirmed === false).map((x) => x.n), title: (p.v.steps.some((x) => x.confirmed === false) && RESULT[`${code}_open`]) || RESULT[code], text: text || null, help: help || null } });
    push(p, 'ended');
    p.listeners.clear();
  }
  function run(p) {
    const s = p.v.steps.find((x) => x.state === 'waiting' && x.n <= p.v.approvedUpTo);
    if (!s || p.v.stopRequested) { const rest = p.v.steps.some((x) => x.state === 'waiting'); end(p, 'done', rest ? 'partly' : 'done'); return; }
    s.state = 'running';
    push(p, 'step', s.n);
    p.timer = setTimeout(() => {
      const h = p.hidden[s.n - 1];
      S.used += 1;
      if (h.fail) {
        Object.assign(s, { state: h.fail, result: h.why });
        push(p, 'step', s.n);
        p.v.steps.filter((x) => x.state === 'waiting').forEach((x) => { x.state = 'skipped'; });
        end(p, 'failed', 'failed', h.why, h.help);
        return;
      }
      Object.assign(s, { state: 'ok', confirmed: !h.open, result: h.ok, approvedBy: p.v.decision.by });
      push(p, 'step', s.n);
      if (S.stopped) { end(p, 'canceled', 'stopped'); return; }
      p.timer = setTimeout(() => run(p), S.ms / 3);
    }, S.ms);
  }

  // ── HTTP ──
  const no = (res, c, more) => { const { code, ...extra } = typeof c === 'string' ? { code: c, ...more } : { ...c, ...more }; return json(res, STATUS[code] || 409, { ok: false, code, error: ERRORS[code] || code, ...extra }); };
  function begin(req, res, purpose) {
    if (S.tries >= 5) return no(res, 'confirm_locked');
    if (S.unavailable) return no(res, 'confirm_unavailable', S.unavailable);
    S.pending = { purpose, sid: sid(req) };
    const methods = { passkey: S.method === 'passkey', totp: S.method === 'totp', password: S.method === 'password', ...S.methods };
    return json(res, 200, { ok: true, methods, ...(methods.passkey ? { passkeyOptions: { challenge: 'AAAAAAAAAAAAAAAAAAAAAA', timeout: 60000, rpId: 'localhost', userVerification: 'required', allowCredentials: S.credential ? [{ id: S.credential, type: 'public-key' }] : [] } } : {}) });
  }
  /** null = confirmed, else the code of the refusal. Every try uses the confirmation up. */
  function check(req, body, purpose) {
    if (!body.confirmation) return 'confirm_required';
    const was = S.pending;
    S.pending = null;
    if (S.tries >= 5) return 'confirm_locked';
    if (!was || was.purpose !== purpose || was.sid !== sid(req)) return 'confirm_expired';
    const c = body.confirmation;
    const good = S.method === 'passkey' ? !!(c.passkey && c.passkey.response && c.passkey.response.signature) : (S.method === 'totp' ? c.code === '123456' : c.password === 'richtig');
    if (!good) { S.tries += 1; return S.why || 'confirm_failed'; }
    S.confirmed.push(purpose.split(' ')[0]);
    return null;
  }
  const settingsView = () => ({ ok: true, settings: S.settings, areas: AREAS.map(([id, label, hint]) => ({ id, label, hint, mode: S.settings.areas[id], modes: ['off', 'ask'], actions: [] })), locked: LOCKED.map(([id, label]) => ({ id, label })),
    limits: { perDay: { min: 1, max: 50 }, validHours: [1, 12, 24] }, today: { used: S.used, limit: S.settings.perDay }, stopped: S.stopped, planned: S.planned, sending: S.sending, stats: [] });
  function events(req, res, p, after) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    const write = (e) => res.write(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify({ ...e, plan: view(p, req) })}\n\n`);
    p.events.filter((e) => e.seq > after).forEach(write);
    if (!live(p)) { res.end(); return; }
    const w = (e) => { write(e); if (!live(p)) res.end(); };
    p.listeners.add(w);
    res.flushHeaders();
    res.on('close', () => p.listeners.delete(w));
  }
  /** Takes /plans…; `path` without the prefix. */
  function api(req, res, path, url, body) {
    const m = req.method;
    if (m === 'GET' && path === '/') {
      const g = url.searchParams.get('state') || 'open';
      const is = { open: live, expired: (p) => p.v.state === 'expired', done: (p) => !live(p) && p.v.state !== 'expired' };
      return json(res, 200, { ok: true, plans: S.all.filter(is[g]).slice(0, Number(url.searchParams.get('limit')) || 50).map((p) => view(p, req)), counts: Object.fromEntries(Object.entries(is).map(([k, f]) => [k, S.all.filter(f).length])) });
    }
    if (path === '/settings') {
      if (m === 'PUT') {
        const { areas, ...rest } = body;
        if (rest.perDay !== undefined && !(rest.perDay >= 1 && rest.perDay <= 50)) return no(res, 'invalid', { field: 'perDay' });
        Object.assign(S.settings, rest);
        Object.assign(S.settings.areas, areas || {});
      }
      return json(res, 200, settingsView());
    }
    if (path === '/stop-all') { S.stopped = { by: 'Alex Muster', at: now() }; S.all.filter((p) => p.v.state === 'open').forEach((p) => end(p, 'canceled', 'stopped')); return json(res, 200, { ...settingsView(), calledOff: S.calledOff }); }
    if (path === '/resume/confirm') return begin(req, res, 'resume');
    if (path === '/resume') { const bad = check(req, body, 'resume'); if (bad) return no(res, bad); S.stopped = null; return json(res, 200, settingsView()); }
    const x = /^\/(plan_\w+)(?:\/(\w+))?$/.exec(path);
    const p = x && find(x[1]);
    if (!p) return no(res, 'not_found');
    if (p.v.state === 'open' && Date.parse(p.v.expiresAt) <= Date.now()) end(p, 'expired', null);
    const what = x[2];
    if (!what) return json(res, 200, { ok: true, plan: view(p, req) });
    if (what === 'events') return events(req, res, p, Number(req.headers['last-event-id'] || url.searchParams.get('after')) || 0);
    const v = view(p, req);
    if (what === 'confirm') return body.digest === v.digest ? begin(req, res, `${body.for} ${v.id} ${body.digest}`) : no(res, 'digest');
    if (what === 'approve' || what === 'undo') {
      if (S.refuse) { const r = S.refuse; S.refuse = null; return no(res, r.code, r); }
      if (v.needsConfirm) { const bad = check(req, body, `${what} ${v.id} ${body.digest}`); if (bad) return no(res, bad); }
      if (body.digest !== v.digest) return no(res, 'digest');
      if (runs()) return no(res, 'other_running', { planId: runs().v.id });
    }
    if (what === 'approve') {
      if (S.stopped) return no(res, 'stopped');
      if (!v.can.approve.length) return no(res, 'closed', { state: v.state });
      if (!v.can.approve.includes(body.upTo)) return no(res, 'invalid', { field: 'upTo' });
      S.approvals.push({ id: v.id, upTo: body.upTo, digest: body.digest });
      Object.assign(p.v, { state: 'running', phase: 'apply', approvedUpTo: body.upTo, startedAt: now(), result: null, decision: { kind: 'approved', by: 'Alex Muster', at: now(), via: 'portal' } });
      push(p, 'approved', body.upTo);
      p.timer = setTimeout(() => run(p), 20);
      if (S.drop) { S.drop = false; req.socket.destroy(); return undefined; }
      return json(res, 202, { ok: true, plan: view(p, req) });
    }
    if (what === 'undo') {
      if (!v.can.undo) return no(res, 'undo_none');
      Object.assign(p.v, { state: 'running', phase: 'undo' });
      push(p, 'undo');
      p.timer = setTimeout(() => { p.v.steps.filter((s) => s.state === 'ok' && s.reversible === 'yes').reverse().forEach((s) => { s.state = 'undone'; push(p, 'step', s.n); }); end(p, 'done', 'undone'); }, S.ms);
      return json(res, 202, { ok: true, plan: view(p, req) });
    }
    if (what === 'reject') {
      if (p.v.state !== 'open') return no(res, 'closed', { state: v.state });
      p.v.decision = { kind: 'rejected', by: 'Alex Muster', at: now(), via: 'portal' };
      end(p, 'rejected', null);
      return json(res, 200, { ok: true, plan: view(p, req) });
    }
    if (what === 'stop') { p.v.stopRequested = true; push(p, 'stop'); return json(res, 200, { ok: true, plan: view(p, req) }); }
    if (what === 'renew') {
      if (!v.can.renew) return no(res, 'not_renewable');
      const rival = S.all.find((y) => y.v.state === 'open' && y.v.conversationId && y.v.conversationId === p.v.conversationId);
      if (rival && body.replace !== true) return no(res, 'would_replace', { planId: rival.v.id });
      const left = p.v.steps.map((s, i) => ({ s, h: p.hidden[i] })).filter(({ s }) => !['ok', 'undone'].includes(s.state));
      const n = make(null, { by: p.by, trigger: p.v.trigger, origin: p.v.origin, session: p.session, conversationId: p.v.conversationId, renewedFrom: p.v.id, steps: left.map(({ s, h }) => ({ action: s.action, area: s.area, risk: s.risk, reversible: s.reversible, title: s.title, before: s.before, after: s.after, note: s.note, warnings: s.warnings, ...h })) });
      p.v.renewedAs = n.v.id;
      return json(res, 201, { ok: true, plan: view(n, req) });
    }
    return no(res, 'not_found');
  }
  function control(body) {
    if (body.set) Object.assign(S, body.set);
    let id = null;
    if (body.make) id = make(body.make.of, { ...body.make, session: body.make.session || 'other' }).v.id;
    if (body.change) { const { id: which, ...rest } = body.change; const p = find(which); Object.assign(p.v, rest); push(p, 'step'); }
    return { id, approvals: S.approvals, confirmed: S.confirmed, list: S.all.map((p) => ({ id: p.v.id, state: p.v.state, listeners: p.listeners.size })) };
  }
  return { reset, api, control, find, withdraw: (id) => { const p = find(id); if (p && p.v.state === 'open') end(p, 'canceled', 'resolved'); }, stopped: () => S.stopped, modeOf: (area) => S.settings.areas[area], any: () => S.all.length > 0, propose: (of, o) => make(of, o), session: sid, state: () => ({ version: 1, maxSteps: 5, enabled: Object.values(S.settings.areas).includes('ask'), stopped: !!S.stopped, open: S.all.filter(live).length, runningId: runs() ? runs().v.id : null }) };
}

module.exports = { create };
