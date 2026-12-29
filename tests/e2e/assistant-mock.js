'use strict';

// A stand-in for the server side of the AI assistant, by the contract
// (docs/feature-ki-assistent.md): state, settings, model lists, conversations,
// runs with live events (SSE with `after` and Last-Event-ID), "what was sent",
// handbook. Everything lives in this process, so a run goes on while the page
// changes and two tabs see the same conversation. No provider, no cost, no
// real data. Used by app-assistant.js; a scenario steers it with
// POST /__assistant ({ set: {…}, next: {…}, reset: true }).
//
//   next.steps    labels of the steps, one after the other (`ms` apart)
//   next.answer   the answer (contract form)      next.error  the run fails
//   next.refuse   { status, code, … } answers POST /runs itself
//   next.drop     POST /runs begins the run but the answer gets lost
//   set.fail      { '<path prefix>': status } answers with that error
//   set.watchOn, next.order, watch   the observations of stage 3, see assistant-watch-mock.js
//   set.plansOn, next.plan, plans   the plans of stage 2, see assistant-plans-mock.js

const BASE = '/api/v1/assistant';
// every page of the contract, worded like assistant.page.* of the server; the tabs of a gateway carry its name
const GATEWAY = 'Zuhause';
const PLACES = {
  dashboard: 'Dashboard', peers: 'Peers / Clients', gateways: 'Gateways', routes: 'Domains / Routen', certificates: 'Zertifikate', users: 'Benutzer', groups: 'Gruppen',
  directory: 'Verzeichnis', waf: 'Web Application Firewall', security: 'Sicherheits-Check', logs: 'Logs & Monitoring', support_bundles: 'Support-Pakete',
  notifications: 'Benachrichtigungen', settings: 'Einstellungen', settings_ai: 'Einstellungen, KI-Anbieter', settings_backup: 'Einstellungen, Backups',
  settings_updates: 'Einstellungen, Updates', settings_network: 'Einstellungen, VPN & Netzwerk', plugins: 'Plugins', profile: 'Profil', other: 'GateControl',
  gateway: GATEWAY, gateway_features: `${GATEWAY}, Funktionen`, gateway_net: `${GATEWAY}, Netzwerk`, gateway_inet: `${GATEWAY}, Internet`,
  gateway_lte: `${GATEWAY}, Notleitung & DHCP`, gateway_dns: `${GATEWAY}, DNS-Filter`, gateway_cache: `${GATEWAY}, Zwischenspeicher`, gateway_radio: `${GATEWAY}, Funk`,
  gateway_wlan: `${GATEWAY}, WLAN-Wächter`, gateway_edge: `${GATEWAY}, Edge-Plugins`, gateway_mqtt: `${GATEWAY}, MQTT`, gateway_handbook: `${GATEWAY}, Handbuch`,
};
const E5 = ['low', 'medium', 'high', 'xhigh', 'max'];
const E3 = ['low', 'medium', 'high'];
const model = (id, name, efforts, maker, extra) => ({ id, name, maker: maker || null, price: { input: 3, output: 15, estimated: false }, efforts, effortDefault: efforts.length ? 'medium' : null, contextTokens: 200000, deprecated: false, ...extra });
const MODELS = {
  anthropic: [model('beispiel-gross', 'Beispiel Groß', E5), model('beispiel-mittel', 'Beispiel Mittel', E5), model('beispiel-schnell', 'Beispiel Schnell', [], null, { deprecated: true })],
  openai: [model('beispiel-o-gross', 'Beispiel Groß', E5), model('beispiel-o-klein', 'Beispiel Klein', E3)],
  gemini: [model('beispiel-pro', 'Beispiel Pro', E3)],
  openrouter: [model('c/c1', 'Beispiel C1', E5, 'Hersteller C'), model('a/a1', 'Beispiel A1', E3, 'Hersteller A'), model('a/a2', 'Beispiel A2', [], 'Hersteller A', { price: { input: 0.5, output: 1.5, estimated: true } }), model('b/b1', 'Beispiel B1', E3, 'Hersteller B')],
};
const NAMES = { anthropic: 'Claude (Anthropic)', openai: 'ChatGPT (OpenAI)', gemini: 'Gemini (Google)', openrouter: 'OpenRouter' };
const ERRORS = {
  budget: 'Das Limit des Assistenten ist erreicht.', busy: 'Es läuft schon eine Frage.', rate_limit: 'Zu viele Fragen in dieser Stunde. Versuche es später noch einmal.', no_provider: 'Es ist kein Anbieter bereit.',
  model_gone: 'Das gewählte Modell gibt es nicht mehr.', provider_error: 'Die Modellliste ist gerade nicht abrufbar.', effort_invalid: 'Diese Stufe passt nicht zum Modell.', disabled: 'Der Assistent ist ausgeschaltet.', invalid: 'Die Eingabe stimmt nicht.', not_found: 'Nicht gefunden.',
};
const RUN_ERRORS = {
  timeout: ['Der Anbieter hat nicht rechtzeitig geantwortet.', true, 'retry'], provider_auth: ['Der Anbieter hat den Schlüssel abgelehnt.', true, 'provider'], provider_unavailable: ['Der Anbieter ist gerade nicht erreichbar.', true, 'retry'],
  budget: ['Das Limit wurde während der Antwort erreicht.', false, 'limit'], model_gone: ['Das Modell gibt es nicht mehr.', false, 'model'], refused: ['Das Modell hat die Antwort verweigert.', true, 'retry'],
  no_private_route: ['OpenRouter hat für dieses Modell keinen Anbieter ohne Datenspeicherung.', false, 'model'], canceled: ['Du hast abgebrochen.', true, 'retry'], server_restarted: ['Der Server ist neu gestartet.', true, 'retry'], answer_empty: ['Das Modell hat keine Antwort geschrieben, auch nicht auf Nachfrage.', true, 'retry'], answer_cut: ['Die Antwort war zu lang. Wähle eine kleinere Stufe.', true, 'model'],
};
const ANSWER = {
  blocks: [
    { type: 'p', spans: [{ text: 'Sehr wahrscheinlich schaltet jemand die Lampe abends am Wandschalter aus.', bold: true }] },
    { type: 'p', spans: [{ text: '„Deckenlampe Flur“ ist seit 9 Tagen jeden Tag von etwa 23 bis 6 Uhr weg und danach von selbst wieder da. ' }, { source: 1 }, { text: ' Sicher ist das nicht: Im Flur gibt es keinen zweiten Router zum Vergleich.' }] },
    { type: 'h', spans: [{ text: 'Das hilft' }] },
    { type: 'ul', items: [[{ text: 'Den Wandschalter anlassen und die Lampe per App oder Taster schalten. ' }, { source: 2 }], [{ text: 'Oder einen Zigbee-Zwischenstecker mit Dauerstrom in den Flur setzen.' }]] },
  ],
  targets: [{ id: 'gateway_radio', objectId: 1, label: 'Zur Zigbee-Diagnose', href: '/gateways#gw/1/radio' }],
  sources: [{ n: 1, kind: 'tool', title: 'Zigbee-Diagnose von „Zuhause“', at: '@now', target: { id: 'gateway_radio', objectId: 1, label: 'Zur Zigbee-Diagnose', href: '/gateways#gw/1/radio' } },
    { n: 2, kind: 'handbook', title: 'Handbuch, Kapitel 5: Zigbee-Diagnose', handbook: { book: 'guide', section: 'zigbee-diagnose' } }],
  text: 'Sehr wahrscheinlich schaltet jemand die Lampe abends am Wandschalter aus.', truncated: false,
};
const STEPS = ['Zigbee-Diagnose von „Zuhause“', 'Mitteilungen der letzten 14 Tage, Thema Zigbee-Funk', 'Handbuch: „Router täglich weg“'];

function create(emit = () => {}) {
  const plans = require('./assistant-plans-mock').create({ emit, json: (...a) => json(...a), now: () => new Date().toISOString() });
  const watch = require('./assistant-watch-mock').create({ emit, json: (...a) => json(...a), now: () => new Date().toISOString(), plans });
  let S;
  let seq = 0;
  const now = () => new Date().toISOString();
  const nid = (p) => `${p}_${(++seq).toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  function reset() {
    if (S) for (const r of S.runs.values()) clearTimeout(r.timer);
    plans.reset();
    watch.reset();
    S = { plansOn: false, watchOn: false, enabled: true, aiEnabled: true, used: 340, estimated: true, reason: null, ms: 120, next: null, fail: {}, convs: new Map(), runs: new Map(), calls: [],
      states: { anthropic: 'ok', openai: 'ok', gemini: 'no_key', openrouter: 'ok' }, choice: { anthropic: { model: 'beispiel-mittel', effort: 'medium' } },
      settings: { enabled: true, provider: 'anthropic', limitCents: 2000, replaceDeviceNames: false, areas: { gateways: true, homenet: true, domains: true, messages: true, people: false }, historyDays: 30, perHour: 30, openrouterStrict: true } };
  }
  reset();

  const chosen = () => S.choice[S.settings.provider] || { model: null, effort: null };
  const info = () => (MODELS[S.settings.provider] || []).find((m) => m.id === chosen().model) || null;
  const running = () => [...S.runs.values()].find((r) => r.view.state === 'running') || null;
  const budget = () => ({ month: now().slice(0, 7), assistant: { limitCents: S.settings.limitCents, usedCents: S.used, estimated: S.estimated, level: S.used >= S.settings.limitCents ? 'full' : (S.used >= S.settings.limitCents * 0.8 ? 'warn' : 'ok') },
    plugins: { limitCents: 1000, usedCents: 310 }, maxTotalCents: S.settings.limitCents + 1000 });
  function reason() {
    if (S.reason) return S.reason;
    if (!S.aiEnabled) return 'ai_off';
    if (!S.settings.enabled) return 'disabled';
    if (!S.settings.provider || S.states[S.settings.provider] !== 'ok') return 'no_provider';
    if (!chosen().model) return 'no_model';
    if (!info()) return 'model_gone';
    return S.used >= S.settings.limitCents ? 'budget' : null;
  }
  const stateView = () => { const m = info(); const r = reason(); return { ok: true, feature: { version: 1, stage: 1, maxSteps: 16, questionMaxChars: 4000 }, enabled: S.settings.enabled, ready: !r, reason: r, provider: S.settings.provider,
    providerName: NAMES[S.settings.provider] || null, model: chosen().model, modelName: m ? m.name : null, effort: m && m.efforts.length ? chosen().effort || m.effortDefault : null, budget: budget(), activeRunId: running() ? running().view.id : null, ...(S.plansOn ? { plans: plans.state() } : {}), ...(S.watchOn ? { watch: watch.state(S.settings.enabled) } : {}) }; };
  const settingsView = () => ({ ok: true, settings: { ...S.settings, ...chosen() }, providers: Object.keys(NAMES).map((id) => ({ id, name: NAMES[id], state: S.states[id], ...(S.choice[id] || { model: null, effort: null }) })),
    areas: [['handbook', 'Handbuch', 'Alle Kapitel, auch von Plugins'], ['gateways', 'Gateways und Funk', 'Zustand, Selbsttest, Zigbee-Diagnose'], ['homenet', 'Heimnetz', 'DHCP, Notleitung, DNS-Filter'],
      ['domains', 'Domains und Zertifikate', 'Routen, Ablaufdatum, Fehler'], ['messages', 'Meldungen und Protokoll', 'Mitteilungen, Aktivitäten, Probleme'], ['people', 'Personen und ihre Geräte', 'Wer wann im VPN war']]
      .map(([id, label, hint]) => ({ id, label, hint, locked: id === 'handbook', on: id === 'handbook' || S.settings.areas[id], tools: [] })),
    never: [['vault', 'Tresor'], ['mail', 'Mails'], ['chat', 'Chats'], ['location', 'Standorte'], ['camera', 'Kamerabilder'], ['secrets', 'Schlüssel und Tokens']].map(([id, label]) => ({ id, label })),
    limits: { limitCents: { min: 0, max: 100000000 }, historyDays: { min: 1, max: 365 }, perHour: { min: 1, max: 500 } }, budget: budget(), aiEnabled: S.aiEnabled });
  const convView = (c) => ({ id: c.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt, runs: c.runs.map((id) => S.runs.get(id).view) });

  // ── Runs ──
  function push(r, event, data) {
    r.view.lastSeq += 1;
    const e = { event, data: { seq: r.view.lastSeq, at: now(), ...data } };
    r.events.push(e);
    r.listeners.forEach((w) => w(e));
  }
  function finish(r, patch) {
    clearTimeout(r.timer);
    Object.assign(r.view, patch, { endedAt: now(), costCents: 4.2, estimated: S.estimated, lookups: r.view.steps.filter((s) => s.state === 'ok' && !/^propose_/.test(s.tool)).length });
    r.view.lastSeq += 1;
    const e = { event: 'end', data: { seq: r.view.lastSeq, at: now(), run: JSON.parse(JSON.stringify(r.view)) } };
    r.events.push(e);
    [...r.listeners].forEach((w) => w(e, true));
    r.listeners.clear();
    S.used += 4.2;
  }
  const failure = (code) => { const [message, retryable, action] = RUN_ERRORS[code] || ['Unerwarteter Fehler.', true, 'retry']; return { code, message, retryable, action }; };
  function begin(b, conversation, retryOf, session) {
    const plan = S.next || {};
    S.next = null;
    const c = conversation || { id: nid('conv'), title: b.question.slice(0, 60), createdAt: now(), updatedAt: now(), runs: [] };
    S.convs.set(c.id, c);
    c.updatedAt = now();
    const m = info() || {};
    const ctx = b.context || { page: 'other' };
    const view = { id: nid('run'), conversationId: c.id, trigger: 'chat', state: 'running', question: b.question, context: { ...ctx, label: PLACES[ctx.page] || ctx.page }, provider: S.settings.provider, providerName: NAMES[S.settings.provider],
      model: chosen().model, effort: m.efforts && m.efforts.length ? chosen().effort || 'medium' : null, steps: [], lookups: 0, changes: 0, maxSteps: 16, answer: null, error: null, costCents: 0, estimated: false, createdAt: now(), endedAt: null, lastSeq: 0, retryOf: retryOf || null, retriedBy: null, ...(S.plansOn ? { planId: null } : {}), ...(S.watchOn ? { orderId: null } : {}) };
    const r = { view, events: [], listeners: new Set(), timer: null };
    S.runs.set(view.id, r);
    c.runs.push(view.id);
    if (retryOf) S.runs.get(retryOf).view.retriedBy = view.id;
    const labels = plan.steps || STEPS;
    const ms = plan.ms || S.ms;
    push(r, 'started', {});
    push(r, 'thinking', { round: 1 });
    let i = 0;
    const tick = () => {
      if (i < labels.length) {
        const step = { n: i + 1, tool: 'zigbee_diagnosis', label: labels[i], state: 'running', foreignText: true, at: now(), durationMs: 0 };
        r.view.steps.push(step);
        push(r, 'step', { step: { ...step } });
        r.timer = setTimeout(() => { step.state = plan.stepState || 'ok'; step.durationMs = ms; push(r, 'step', { step: { ...step } }); i += 1; r.timer = setTimeout(tick, ms / 2); }, ms);
      } else if (plan.plan && !view.planId) {
        view.planId = plans.propose(plan.plan, { session, conversationId: c.id }).v.id;
        const step = { n: i + 1, tool: 'propose_plan', label: 'Plan vorlegen', state: 'ok', foreignText: false, at: now(), durationMs: 1, planId: view.planId };
        r.view.steps.push(step);
        push(r, 'step', { step: { ...step } });
        r.timer = setTimeout(tick, ms / 2);
      } else if (plan.order && !view.orderId) {
        view.orderId = watch.draft(plan.order, c.id);
        const step = { n: i + 1, tool: 'propose_order', label: 'Auftrag vorbereiten', state: 'ok', foreignText: false, at: now(), durationMs: 1, orderId: view.orderId };
        r.view.steps.push(step);
        push(r, 'step', { step: { ...step } });
        r.timer = setTimeout(tick, ms / 2);
      } else if (plan.error) finish(r, { state: 'failed', error: failure(plan.error), findings: plan.findings || null });
      else finish(r, { state: 'done', answer: JSON.parse(JSON.stringify(plan.answer || ANSWER).replace(/@now/g, now())) });
    };
    r.timer = setTimeout(tick, ms);
    return { r, drop: !!plan.drop };
  }

  // an old entry the server cannot decrypt any more
  function unreadable(r) { Object.assign(r.view, { unreadable: true, question: '', answer: null, steps: [] }); }

  // ── HTTP ──
  function control(req, res, body) {
    if (body.reset) reset();
    if (body.set) Object.entries(body.set).forEach(([k, v]) => { S[k] = v && typeof v === 'object' && !Array.isArray(v) && S[k] && !['fail'].includes(k) ? { ...S[k], ...v } : v; });
    if ('next' in body) S.next = body.next;
    if (body.say) emit(body.say, 'activity');
    if (body.unreadable) unreadable([...S.runs.values()].pop());
    json(res, 200, { plans: plans.control(body.plans || {}), watch: watch.control(body.watch || {}), asked: S.asked || null, calls: S.calls, runs: [...S.runs.values()].map((r) => ({ id: r.view.id, state: r.view.state, listeners: r.listeners.size })) });
  }
  function json(res, status, data) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); }
  const no = (res, status, code, extra) => json(res, status, { ok: false, code, error: ERRORS[code] || code, ...extra });

  function events(req, res, r, after) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    const write = (e) => res.write(`id: ${e.data.seq}\nevent: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`);
    r.events.filter((e) => e.data.seq > after).forEach(write);
    if (r.view.state !== 'running') { res.end(); return; }
    const w = (e, last) => { write(e); if (last) res.end(); };
    r.listeners.add(w);
    res.flushHeaders();
    res.on('close', () => r.listeners.delete(w));
  }

  function api(req, res, url, body) {
    const p = url.pathname.slice(BASE.length) || '/';
    const m = req.method;
    S.calls.push(`${m} ${p}`);
    if (S.calls.length > 400) S.calls.shift();
    const fail = Object.entries(S.fail).find(([k]) => (k === '/' ? p === '/' : p.startsWith(k)));
    if (fail) { if (fail[1] === 0) { req.socket.destroy(); return undefined; } return json(res, fail[1], fail[1] === 502 ? { ok: false, code: 'provider_error', error: ERRORS.provider_error } : { ok: false, error: `HTTP ${fail[1]}` }); }
    if (m !== 'GET' && !req.headers['x-csrf-token']) return json(res, 403, { ok: false, error: 'CSRF' });
    let x;
    if (S.plansOn && (p === '/plans' || p.startsWith('/plans/'))) return plans.api(req, res, p.slice(6) || '/', url, body);
    if (S.watchOn && p.startsWith('/watch/')) return watch.api(req, res, p.slice(6), url, body);
    if (m === 'GET' && p === '/') return json(res, 200, stateView());
    if (m === 'GET' && p === '/current') { const c = [...S.convs.values()].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))[0]; return json(res, 200, { ok: true, conversation: c ? convView(c) : null }); }
    if (m === 'GET' && p === '/budget') return json(res, 200, { ok: true, ...budget() });
    if (m === 'GET' && p === '/suggestions') {
      const page = url.searchParams.get('page');
      if (!PLACES[page]) return no(res, 400, 'invalid', { field: 'context' });
      const id = Number(url.searchParams.get('id')) || null;
      const q = page === 'gateway_radio' ? ['Warum meldet er den Router täglich weg?', 'Lohnt sich ein anderer Zigbee-Kanal?', 'Welche Geräte haben gerade Probleme?', 'Was ist seit gestern auf diesem Gateway passiert?']
        : ['Gibt es gerade Probleme?', 'Welche Updates stehen an?', 'Laufen Zertifikate bald ab?'];
      return json(res, 200, { ok: true, context: { page, id, label: PLACES[page] || page }, questions: q.map((text, i) => ({ id: 'q' + i, text })) });
    }
    if (m === 'GET' && p === '/settings') return json(res, 200, settingsView());
    if (m === 'PUT' && p === '/settings') {
      const { model: mo, effort, areas, ...rest } = body;
      if (rest.limitCents !== undefined && !Number.isSafeInteger(rest.limitCents)) return no(res, 400, 'invalid', { field: 'limitCents' });
      Object.assign(S.settings, rest);
      if (areas) Object.assign(S.settings.areas, areas);
      const id = S.settings.provider;
      if (id && !S.choice[id] && id !== 'openrouter') S.choice[id] = { model: MODELS[id][0].id, effort: 'medium' };
      if (mo !== undefined) S.choice[id] = { model: mo, effort: (S.choice[id] || {}).effort || null };
      if (effort !== undefined) { if (effort && !info().efforts.includes(effort)) return no(res, 409, 'effort_invalid', { field: 'effort' }); S.choice[id] = { ...S.choice[id], effort }; }
      if (rest.enabled === false) for (const r of S.runs.values()) if (r.view.state === 'running') finish(r, { state: 'failed', error: failure('canceled') });
      return json(res, 200, settingsView());
    }
    if ((x = /^\/providers\/(\w+)\/models$/.exec(p))) return S.states[x[1]] === 'ok' ? json(res, 200, { ok: true, provider: x[1], fetchedAt: now(), models: MODELS[x[1]], suggested: null, selected: (S.choice[x[1]] || {}).model || null, selectedMissing: false }) : no(res, 409, 'no_provider');
    if (m === 'GET' && p === '/conversations') return json(res, 200, { ok: true, conversations: [...S.convs.values()].reverse().map((c) => ({ id: c.id, title: c.title, runs: c.runs.length, createdAt: c.createdAt, updatedAt: c.updatedAt, running: c.runs.some((id) => S.runs.get(id).view.state === 'running') })) });
    if (m === 'DELETE' && p === '/conversations') { const n = S.convs.size; S.convs.clear(); for (const r of S.runs.values()) { clearTimeout(r.timer); } S.runs.clear(); return json(res, 200, { ok: true, deleted: n }); }
    if ((x = /^\/conversations\/(\w+)$/.exec(p))) {
      const c = S.convs.get(x[1]);
      if (!c) return no(res, 404, 'not_found');
      if (m === 'DELETE') { c.runs.forEach((id) => { clearTimeout(S.runs.get(id).timer); S.runs.delete(id); }); S.convs.delete(c.id); return json(res, 200, { ok: true }); }
      return json(res, 200, { ok: true, conversation: convView(c) });
    }
    if (m === 'POST' && p === '/runs') {
      if (S.next && S.next.refuse) { const { status, ...rest } = S.next.refuse; S.next = null; return no(res, status, rest.code, rest); }
      if (running()) return no(res, 409, 'busy', { runId: running().view.id });
      if (reason()) return no(res, reason() === 'budget' ? 402 : 409, reason());
      if (!body.question) return no(res, 400, 'invalid', { field: 'question' });
      if (body.observationId && body.conversationId) return no(res, 400, 'invalid', { field: 'observationId' });
      S.asked = body;
      const c = body.conversationId ? S.convs.get(body.conversationId) : null;
      if (body.conversationId && !c) return no(res, 404, 'not_found');
      const { r, drop } = begin(body, c, null, plans.session(req));
      if (drop) { req.socket.destroy(); return undefined; }
      return json(res, 202, { ok: true, conversationId: r.view.conversationId, run: r.view });
    }
    if ((x = /^\/runs\/(\w+)(?:\/(cancel|retry|events|sent))?$/.exec(p))) {
      const r = S.runs.get(x[1]);
      if (!r) return no(res, 404, 'not_found');
      if (!x[2]) return json(res, 200, { ok: true, run: r.view });
      if (x[2] === 'events') return events(req, res, r, Number(req.headers['last-event-id'] || url.searchParams.get('after')) || 0);
      if (x[2] === 'cancel') { if (r.view.state === 'running') finish(r, { state: 'canceled', error: failure('canceled') }); return json(res, 200, { ok: true, run: r.view }); }
      if (x[2] === 'retry') { const n = begin({ question: r.view.question, context: { page: r.view.context.page } }, S.convs.get(r.view.conversationId), r.view.id, plans.session(req)); return json(res, 202, { ok: true, conversationId: n.r.view.conversationId, run: n.r.view }); }
      const or = r.view.provider === 'openrouter';
      return json(res, 200, { ok: true, question: 'Warum ist der Laptop von Kim seit gestern nicht im VPN?',
        requests: [{ n: 1, at: r.view.createdAt, provider: r.view.provider, providerName: r.view.providerName, model: r.view.model, effort: r.view.effort, via: or ? 'Rechenzentrum Beispiel' : null, outcome: 'ok', upTo: 3 },
          { n: 2, at: r.view.createdAt, provider: r.view.provider, providerName: r.view.providerName, model: r.view.model, effort: r.view.effort, via: or ? 'Rechenzentrum Beispiel' : null, outcome: 'ok', upTo: 5, opaque: true }],
        parts: [{ n: 1, role: 'instructions', text: 'Du erklärst das Handbuch von GateControl und siehst nach …' }, { n: 2, role: 'tools', text: 'vpn_devices, handbook_search' }, { n: 3, role: 'question', text: 'Warum ist der Laptop von [Person-1] seit gestern nicht im VPN?' },
          { n: 4, role: 'tool_call', tool: 'vpn_devices', text: '{"filter":"Laptop"}' }, { n: 5, role: 'tool_result', tool: 'vpn_devices', text: 'Gerät: Laptop [Person-1]\nBesitzer: [Person-1]\nZustand: getrennt\nLetzter Kontakt: gestern 21:48\nApp-Version: veraltet\n<img src=x onerror=window.__hacked=1>' }],
        mapping: [['person', 'Kim Muster', '[Person-1]'], ['email', 'kim@example.com', '[E-Mail-1]'], ['ip_external', '198.51.100.24', '[Adresse-extern-1]'], ['ip_internal', '192.0.2.57', '[Adresse-intern-1]'], ['domain', 'vpn.example.com', '[Domain-1]']]
          .map(([kind, original, placeholder]) => ({ kind, original, placeholder })), forwarding: or ? 'openrouter' : null });
    }
    const SEC = [['zigbee-diagnose', 'Zigbee-Diagnose'], ['dns-filter', 'DNS-Filter']];
    if (p === '/handbook') return json(res, 200, { ok: true, lang: 'de', books: [{ id: 'guide', title: 'Handbuch', version: null, chapters: [{ id: 'k5', title: '5. Funktionen der Heim-Gateways', sections: SEC.map(([id, title]) => ({ id, title, level: 2 })) }] }] });
    if (p === '/handbook/search') { const q = (url.searchParams.get('q') || '').toLowerCase(); return json(res, 200, { ok: true, q, results: SEC.filter((s) => s[1].toLowerCase().includes(q)).map(([section, title]) => ({ book: 'guide', section, title, chapter: 'Kapitel 5', excerpt: 'Zeigt, wie gut das Funknetz ist …' })) }); }
    if (p === '/handbook/section') { const s = SEC.find((y) => y[0] === url.searchParams.get('section')); return s ? json(res, 200, { ok: true, section: { book: 'guide', id: s[0], title: s[1], chapter: 'Kapitel 5', html: `<h2 id="x" onclick="1">${s[1]}</h2><p>Die Diagnose zeigt <strong>Note</strong> und <a href="https://example.com/x">Befunde</a>.</p><img src="/nope.png"><ul><li>Kanal prüfen, <code>an</code> oder <code>sudo beispiel install ./paket.deb</code></li></ul><pre><code>sudo beispiel start --name test\n</code></pre>`, prev: null, next: 'dns-filter' } }) : no(res, 404, 'not_found'); }
    return no(res, 404, 'not_found');
  }

  /** Takes the assistant's requests; false = not ours. */
  function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const ctl = url.pathname === '/__assistant';
    if (!ctl && url.pathname !== BASE && !url.pathname.startsWith(BASE + '/')) return false;
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (_) { body = {}; }
      if (ctl) control(req, res, body); else api(req, res, url, body);
    });
    return true;
  }
  return { handle, pageState: () => ({ enabled: S.settings.enabled && S.aiEnabled, activeRunId: running() ? running().view.id : null, ...(S.plansOn ? { hasPlans: plans.any(), ...(S.settings.enabled ? { openPlans: plans.state().open } : {}) } : {}), ...(S.watchOn ? watch.page(S.settings.enabled) : {}) }) };
}

module.exports = { create, PLACES };
