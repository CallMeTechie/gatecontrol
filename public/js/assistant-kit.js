'use strict';

// Pure rules of the AI assistant's interface (no DOM) — used by assistant.js
// (sidebar), assistant-plan.js (plans), assistant-watch.js (observations, orders), assistant-pick.js (provider / model /
// effort) and settings-assistant.js in the browser, by tests/assistant_ui_kit.test.js in
// node. Contract: docs/feature-ki-assistent.md.
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GCAssistantKit = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const BASE = '/api/v1/assistant';

  // ── Providers: the names people know, with the company behind ──
  const PROVIDERS = [
    { id: 'anthropic', name: 'Claude', by: 'Anthropic' },
    { id: 'openai', name: 'ChatGPT', by: 'OpenAI' },
    { id: 'gemini', name: 'Gemini', by: 'Google' },
    { id: 'openrouter', name: 'OpenRouter', by: null },
  ];
  function providerName(id) { const p = PROVIDERS.find((x) => x.id === id); return p ? p.name : String(id || ''); }

  // ── The open page as the contract names it (never its content) ──
  const PAGES = {
    '/dashboard': 'dashboard', '/peers': 'peers', '/gateways': 'gateways', '/routes': 'routes', '/certificates': 'certificates', '/users': 'users', '/groups': 'groups',
    '/directory': 'directory', '/waf': 'waf', '/security': 'security', '/logs': 'logs', '/support-bundles': 'support_bundles', '/notifications': 'notifications',
    '/settings': 'settings', '/settings/ki': 'settings_ai', '/settings/backup': 'settings_backup', '/settings/updates': 'settings_updates', '/settings/netzwerk': 'settings_network',
    '/settings/plugins': 'plugins', '/profile': 'profile',
  };
  const GATEWAY_TABS = { features: 'gateway_features', net: 'gateway_net', inet: 'gateway_inet', lte: 'gateway_lte', dns: 'gateway_dns', cache: 'gateway_cache', radio: 'gateway_radio',
    wlan: 'gateway_wlan', edge: 'gateway_edge', mqtt: 'gateway_mqtt', handbook: 'gateway_handbook' };
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

  /** '/gateways', '#gw/3/radio' → { page: 'gateway_radio', id: 3 }; a page the list does not know → { page: 'other' }. */
  function contextOf(pathname, hash) {
    const path = String(pathname || '').replace(/\/+$/, '') || '/';
    if (path === '/gateways') {
      const m = /^#gw\/(\d{1,9})(?:\/([a-z]+))?(?:\/|$)/.exec(String(hash || ''));
      if (m && Number(m[1]) > 0) return { page: m[2] && has(GATEWAY_TABS, m[2]) ? GATEWAY_TABS[m[2]] : 'gateway', id: Number(m[1]) };
    }
    if (has(PAGES, path)) return { page: PAGES[path] };
    if (path.startsWith('/settings/plugins/')) return { page: 'plugins' };
    if (path.startsWith('/settings/')) return { page: 'settings' };
    if (/^\/users\/\d+$/.test(path)) return { page: 'users' };
    return { page: 'other' };
  }
  function sameContext(a, b) { return !!a && !!b && a.page === b.page && (a.id || null) === (b.id || null); }

  // ── Buttons of an answer: only the fixed list, only addresses of this portal ──
  const TARGETS = ['dashboard', 'peers', 'gateways', 'routes', 'certificates', 'users', 'logs', 'notifications', 'waf', 'security', 'plugins',
    'settings_ai', 'settings_updates', 'settings_backup', 'settings_network', 'settings_assistant',
    'gateway', 'gateway_features', 'gateway_net', 'gateway_inet', 'gateway_lte', 'gateway_dns', 'gateway_radio'];
  const HREF_RE = /^\/[a-z][a-z0-9/-]{0,80}(?:#gw\/\d{1,9}(?:\/[a-z]{1,20})?)?$/;
  /** The address of a target button, null when it is not on the list or leads anywhere else. */
  function targetHref(t) {
    if (!t || !TARGETS.includes(t.id) || typeof t.href !== 'string') return null;
    return portalHref(t.href);
  }
  /** An address of this portal's own pages, else null. */
  function portalHref(href) { return typeof href === 'string' && HREF_RE.test(href) && !href.includes('//') ? href : null; }

  /** A page of a plugin the server names (its own page, or the plugins of the settings), else null. */
  function pluginHref(href) { return typeof href === 'string' && /^\/(?:settings\/plugins\/(?:catalog|manage)|plugins)\/[a-z][a-z0-9-]{1,63}$/.test(href) ? href : null; }
  /** The address of something a plan has made: https, a host name, nothing else in it. */
  function madeHref(href) { return typeof href === 'string' && href.length < 300 && /^https:\/\/(?:[a-z0-9-]{1,63}\.)+[a-z0-9-]{2,63}\/$/.test(href) ? href : null; }

  // ── Runs ──
  const ENDED = ['done', 'failed', 'canceled'];
  function isRunning(run) { return !!run && !ENDED.includes(run.state); }

  /** One live event put into a run (a new object). An event that is not newer than the run changes nothing. */
  function applyEvent(run, type, data) {
    const d = data || {};
    const seq = Number(d.seq) || 0;
    if (!run || (seq && seq <= (Number(run.lastSeq) || 0))) return run;
    if (type === 'end') return d.run ? Object.assign({}, d.run, { lastSeq: Math.max(seq, Number(d.run.lastSeq) || 0) }) : run;
    const next = Object.assign({}, run, { lastSeq: Math.max(seq, Number(run.lastSeq) || 0) });
    if (type === 'step' && d.step) next.steps = mergeStep(run.steps, d.step);
    return next;
  }
  function mergeStep(steps, step) {
    const list = Array.isArray(steps) ? steps.slice() : [];
    const i = list.findIndex((s) => s.n === step.n);
    if (i >= 0) list[i] = step; else list.push(step);
    return list.sort((a, b) => a.n - b.n);
  }
  /** Which of two states of the same run counts: the ended one, else the one that knows more. */
  function newerRun(a, b) {
    if (!a) return b;
    if (!b) return a;
    if (isRunning(a) !== isRunning(b)) return isRunning(a) ? b : a;
    return (Number(b.lastSeq) || 0) >= (Number(a.lastSeq) || 0) ? b : a;
  }
  const LAYS_OUT = ['propose_plan', 'propose_order', 'ask_setup', 'earlier'];
  function lookupsOf(run) {
    if (run && !isRunning(run) && Number.isInteger(run.lookups)) return run.lookups;
    return ((run && run.steps) || []).filter((s) => s.state === 'ok' && !LAYS_OUT.includes(s.tool)).length; // laying out a plan, an order or a card is no looking
  }

  /**
   * Whether a run's question is the one just typed: the server puts it into a plain form, makes typed
   * placeholders harmless („[Person-1]“ → „(Person 1)“) and removes keys („[entfernt]“) — only letters
   * and digits count, and around what was removed the rest has to stand in the same order.
   */
  function sameQuestion(typed, kept) {
    const bare = (s) => { let v = String(s == null ? '' : s); try { v = v.normalize('NFKC'); } catch (_) { /* old engines */ } return v.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''); };
    const parts = String(kept == null ? '' : kept).split('[entfernt]').map(bare);
    const all = bare(typed);
    if (parts.length === 1) return !!all && all === parts[0];
    if (!parts.some(Boolean) || !all.startsWith(parts[0])) return false;
    let at = 0;
    return parts.every((p) => { const i = all.indexOf(p, at); at = i + p.length; return i >= 0; });
  }

  // ── Plans (docs/feature-ki-assistent-plaene.md) ──
  /** Still going on: waits for a decision or for the person's step, or is being carried out. */
  function isPlanLive(p) { return !!p && ['open', 'running', 'waiting_human'].includes(p.state); }
  /** Which of two states of the same plan counts: the one that knows more; as much → the one read later. */
  function newerPlan(a, b) {
    if (!a) return b;
    if (!b) return a;
    return (Number(b.lastSeq) || 0) >= (Number(a.lastSeq) || 0) ? b : a;
  }
  /**
   * What can be approved now: { from, all, parts }. `from` is the first step that would run, `all` the
   * last one allowed, `parts` the earlier places to stop at. null = nothing can be approved.
   */
  function approvals(p) {
    const list = ((p && p.can && p.can.approve) || []).filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
    if (!list.length) return null;
    const next = (p.steps || []).find((s) => s.state === 'waiting');
    return { from: next ? next.n : list[0], all: list[list.length - 1], parts: list.slice(0, -1) };
  }
  // state of a plan → tone of its chip; the word is assistant.ui.plan.state.<key>
  const PLAN_TONE = { open: 'warn', running: 'info', waiting_human: 'warn', undoing: 'info', done: 'good', undone: '', partly: 'good', failed: 'crit', needs_attention: 'crit', interrupted: 'warn', canceled: '', rejected: '', replaced: '', expired: '' };
  function planMark(p) {
    let key = p.state;
    const code = p.result && p.result.code;
    if (key === 'running' && p.phase === 'undo') key = 'undoing';
    if (key === 'done' && (code === 'undone' || code === 'partly')) key = code;
    if (unconfirmed(p) && (key === 'done' || key === 'partly')) return { key, tone: '' };
    return has(PLAN_TONE, key) ? { key, tone: PLAN_TONE[key] } : { key: null, tone: '' };
  }
  /** Done, but for one step the proof is still to come (a certificate that is being issued): never shown as a full success. */
  function unconfirmed(p) { const l = p && p.result && p.result.unconfirmed; return Array.isArray(l) && l.length > 0; }
  const STEP_TONE = { waiting: '', running: 'info', human: 'warn', ok: 'good', failed: 'crit', rolled_back: 'warn', attention: 'crit', skipped: '', undone: '' };
  /** A step still waiting in a plan that can no longer go on was not carried out. */
  function stepMark(s, p) {
    const key = s.state === 'waiting' && p && !['running', 'waiting_human'].includes(p.state) && !stepOpen(p, s) ? 'skipped' : s.state;
    if (key === 'ok' && s.confirmed === false) return { key: 'unconfirmed', tone: '' };
    return has(STEP_TONE, key) ? { key, tone: STEP_TONE[key] } : { key: null, tone: '' };
  }
  /** Time left as m:ss, null when it is over. */
  function countdown(iso, now) {
    const s = Math.ceil((Date.parse(iso) - (now === undefined ? Date.now() : now)) / 1000);
    return s > 0 ? Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') : null;
  }
  const RISK_TONE = { low: 'good', medium: 'warn', high: 'crit' };
  function riskMark(r) { return has(RISK_TONE, r) ? { key: r, tone: RISK_TONE[r] } : null; }
  /** Before and after stand open at every step that can still be approved, folded away at the others. */
  function stepOpen(p, s) { return p.state === 'open' || (s.state === 'waiting' && !!approvals(p)); }
  /** A text of a plan ({ text, spans } or null) as pieces: [{ text, value }] — `value` is a real name or address, never a sentence of the plan. */
  function pieces(x) {
    if (!x) return [];
    const list = (Array.isArray(x.spans) ? x.spans : []).filter((s) => s && typeof s.text === 'string' && s.text).map((s) => ({ text: s.text, value: s.value === true }));
    if (list.length) return list;
    return typeof x.text === 'string' && x.text ? [{ text: x.text, value: false }] : [];
  }
  /** A plan and those laid out again from it, in order; `get(id)` gives a known plan or null. */
  function chainOf(id, get) {
    const out = [id];
    for (;;) {
      const p = get(out[out.length - 1]);
      if (!p || !p.renewedAs || out.includes(p.renewedAs)) return out;
      out.push(p.renewedAs);
    }
  }
  const PLAN_ID = /^[A-Za-z0-9_-]{1,80}$/;
  /** '?plan=plan_x' → 'plan_x'; anything that is no id → null. */
  function planParam(search) { const v = new URLSearchParams(String(search || '')).get('plan'); return v && PLAN_ID.test(v) ? v : null; }
  /** What a person confirms with (exactly one is asked for): 'passkey' | 'totp' | 'password'. */
  function confirmMethod(m) {
    return m && m.passkey ? 'passkey' : (m && m.totp ? 'totp' : 'password');
  }

  // ── Observations, orders, weekly reports (docs/feature-ki-assistent-beobachten.md) ──
  /** Does this server watch by itself? A server of stage 2 has no `watch`; switched off entirely it counts as one. */
  function watching(st) { return !!(st && st.watch && st.watch.enabled); }
  const OBS_TONE = { open: 'warn', done: 'good', self: 'good', mute: '' };
  function obsMark(o) { return has(OBS_TONE, o.state) ? { key: o.state, tone: OBS_TONE[o.state] } : { key: null, tone: '' }; }
  /** What stands there as the explanation: the AI's when there is one, else the fixed rule's. */
  function obsSay(o) { const x = o.explanation; const ai = o.by === 'ai' && !!x && x.state === 'done' && pieces(x.text).length > 0; return { ai, text: ai ? x.text : o.say }; }
  // modes of an area that this page offers; a further mode of the server is not shown
  const WATCH_MODES = ['off', 'watch', 'suggest'];
  /** Suggesting needs the areas of the plans on „ask“: those still off, each once; `all`: nothing can come at all. */
  function missingAsk(area) {
    const acts = area.mode === 'suggest' ? area.actions || [] : [];
    const off = acts.filter((a) => a.mode === 'off');
    const areas = [];
    off.forEach((a) => { if (!areas.some((x) => x.id === a.area)) areas.push({ id: a.area, label: a.areaLabel }); });
    return { areas, all: off.length > 0 && off.length === acts.length };
  }
  /** Where /approvals leads: { tab, observation, report }; whatever is no id or no tab is dropped. */
  function watchParams(search) {
    const q = new URLSearchParams(String(search || ''));
    const id = q.get('observation');
    const week = q.get('report');
    const out = { tab: null, observation: id && PLAN_ID.test(id) ? id : null, report: week && /^\d{4}-W\d{2}$/.test(week) ? week : null };
    out.tab = out.observation || out.report ? 'observations' : (['plans', 'observations', 'orders'].includes(q.get('tab')) ? q.get('tab') : null);
    return out;
  }

  // ── Models ──
  function norm(s) {
    let v = String(s == null ? '' : s).toLowerCase();
    try { v = v.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (_) { /* old engines */ }
    return v;
  }
  function matcher(query) {
    const words = norm(query).split(/\s+/).filter(Boolean);
    return (m) => { const hay = norm([m.name, m.id, m.maker].join(' ')); return words.every((w) => hay.includes(w)); };
  }
  /**
   * The model list for the select: [{ maker, models }]. With `byMaker` (OpenRouter)
   * grouped by maker and filtered by the search words; the chosen model always
   * stays in the list, so that the select never shows another one.
   */
  function groupModels(models, o) {
    const opt = o || {};
    const hit = matcher(opt.query);
    const list = (models || []).filter((m) => hit(m) || m.id === opt.selected);
    if (!opt.byMaker) return list.length ? [{ maker: null, models: list }] : [];
    const groups = new Map();
    list.forEach((m) => { const k = m.maker || ''; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(m); });
    return Array.from(groups.entries())
      .sort((a, b) => (!a[0] - !b[0]) || a[0].localeCompare(b[0], undefined, { sensitivity: 'base' }))
      .map(([maker, ms]) => ({ maker: maker || null, models: ms.sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id), undefined, { numeric: true })) }));
  }
  /** How many models match the search (without the chosen one that is only kept). */
  function countMatches(models, query) { return (models || []).filter(matcher(query)).length; }
  /** Position of the slider: the chosen level, else the model's default, else the middle; -1 = the model has no levels. */
  function effortIndex(model, effort) {
    const l = (model && model.efforts) || [];
    if (!l.length) return -1;
    let i = l.indexOf(effort);
    if (i < 0) i = l.indexOf(model.effortDefault);
    return i < 0 ? Math.floor((l.length - 1) / 2) : i;
  }

  // ── Money ──
  function euro(cents, lang) {
    const n = (Number(cents) || 0) / 100;
    try { return new Intl.NumberFormat(lang || undefined, { style: 'currency', currency: 'EUR' }).format(n); } catch (_) { return n.toFixed(2) + ' €'; }
  }
  /** '12,50' → 1250 cents; null when it is not an amount. */
  function centsOf(text) {
    const s = String(text == null ? '' : text).trim().replace(',', '.');
    if (!/^\d{1,9}(\.\d{1,2})?$/.test(s)) return null;
    return Math.round(Number(s) * 100);
  }
  function percent(used, limit) { return limit > 0 ? Math.min(100, Math.max(0, (used / limit) * 100)) : (used > 0 ? 100 : 0); }

  return { BASE, PROVIDERS, TARGETS, PAGES, GATEWAY_TABS, providerName, contextOf, sameContext, targetHref, portalHref, pluginHref, madeHref, isRunning, applyEvent, mergeStep, newerRun, lookupsOf, sameQuestion,
    isPlanLive, newerPlan, approvals, planMark, stepMark, riskMark, unconfirmed, stepOpen, countdown, pieces, chainOf, planParam, confirmMethod,
    watching, obsMark, obsSay, WATCH_MODES, missingAsk, watchParams,
    groupModels, countMatches, effortIndex, euro, centsOf, percent };
});
