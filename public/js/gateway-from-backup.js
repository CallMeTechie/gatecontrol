'use strict';

// Gateway detail › tab „Notleitung & DHCP“ › card „Aus der Sicherung vom …“ (services/homeFromBackup.js): address assignment, house failover
// and backup line as they were in a backup. Nothing of it holds before somebody takes it over here.
//
//   window.GCGatewayFromBackup.card(g)           → the card | null
//   window.GCGatewayFromBackup.load(id, force)   → Promise
//   window.GCGatewayFromBackup.onChange(redraw, reload)
(function () {
  const E = window.GCGatewayEdge;
  const D = window.GCDialog;
  if (!E || !E.ui || !D) return;
  const U = E.ui;
  const h = D.el;
  const t = U.t;
  const cache = {};
  let redraw = () => {};
  let reload = () => {};

  const url = (id, rest) => '/api/v1/gateways/' + encodeURIComponent(String(id)) + '/from-backup' + (rest || '');
  const has = (key) => t(key) !== key;
  const day = (iso) => (iso ? new Date(iso).toLocaleDateString(U.LANG === 'en' ? 'en-GB' : 'de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '–');
  const time = (iso) => new Date(iso).toLocaleTimeString(U.LANG === 'en' ? 'en-GB' : 'de-DE', { hour: '2-digit', minute: '2-digit' });
  const entry = (id) => (cache[id] ||= { data: undefined, trial: null, inflight: null });
  function load(id, force) {
    const e = entry(id);
    if (e.inflight) return e.inflight;
    if (!force && e.data !== undefined) return Promise.resolve();
    e.inflight = U.api('GET', url(id)).then(async (j) => {
      e.data = j.from;
      e.trial = j.from && j.from.parts.some((p) => p.trial) ? (await U.api('GET', '/api/v1/net-trial').catch(() => ({}))).trial || null : null;
    }).finally(() => { e.inflight = null; });
    return e.inflight;
  }
  const MORE = 5;
  const names = (l) => (l.length > MORE ? l.slice(0, MORE - 1).concat(t('gfb.more', { n: l.length - MORE + 1 })) : l).join(', ');
  function sentence(kind, c) {
    const p = { ...c, names: names(c.names || []), servers: (c.servers || []).join(', ') };
    if (c.key === 'range') return t(c.was ? 'gfb.dhcp.range_was' : c.is[0] ? 'gfb.dhcp.range' : 'gfb.dhcp.range_none', { from: c.is[0], to: c.is[1], was_from: c.was && c.was[0], was_to: c.was && c.was[1] });
    if (c.key === 'dns') return t('gfb.dhcp.dns_' + c.mode, p);
    if (c.was && has(`gfb.${kind}.${c.key}_was`)) return t(`gfb.${kind}.${c.key}_was`, p);
    return t(`gfb.${kind}.${c.key}`, p);
  }
  function why(kind, c) {
    const own = { dhcp: 'gdh', house: 'ghf', uplink: 'gwu' }[kind];
    if (c.code === 'refused') return has(`${own}.err.${c.reason}`) ? t(`${own}.err.${c.reason}`) : t('gfb.cannot.refused');
    return t('gfb.cannot.' + c.code, { names: names(c.names || []) });
  }
  function errText(kind, e) {
    const c = e.body && e.body.cannot;
    if (c) return why(kind, c);
    if (has('gfb.err.' + e.code)) return t('gfb.err.' + e.code);
    return why(kind, { code: 'refused', reason: e.code });
  }
  function act(g, kind, label, cls, run) {
    const b = h('button', { type: 'button', class: 'btn ' + cls, 'data-fk': `gfb-${kind}-${cls}`, text: label });
    b.addEventListener('click', async () => {
      b.disabled = true;
      try { await run(); } catch (e) { D.alert({ message: errText(kind, e), danger: true }); }
      b.disabled = false;
      await load(g.peer_id, true).catch(() => {});
      redraw();
    });
    return b;
  }
  const say = (kind, p) => p.changes.map((c) => sentence(kind, c));
  function adopt(g, p) {
    return async () => {
      const then = p.on_trial ? 'gfb.uplink.trial' : p.runs ? `gfb.${p.kind}.then_on` : `gfb.${p.kind}.then_off`;
      if (!await D.confirm({ title: t('gfb.ask', { what: t('gfb.kind.' + p.kind) }), message: [...say(p.kind, p), t(then, { h: p.hours }), ...(p.on_trial && p.changes.some((c) => ['every', 'limit', 'limit_none'].includes(c.key)) ? [t('gfb.uplink.at_once')] : [])], okLabel: t(p.on_trial ? 'gfb.take_trial' : 'gfb.take') })) return;
      const r = await U.api('POST', url(g.peer_id, '/' + p.kind), { digest: p.digest });
      if (!r.trial) U.toast(t('gfb.taken'));
      reload();
    };
  }
  function trialRow(g, p) {
    const x = entry(g.peer_id).trial;
    const mine = x && x.id === p.trial ? x : null;
    const go = (path, body) => async () => { await U.api('POST', `/api/v1/net-trial/${p.trial}/${path}`, body || {}); reload(); };
    const hint = !mine ? t('gfb.trial.runs') : mine.until ? t('gfb.trial.until', { when: time(mine.until) }) : t('gfb.trial.runs');
    const wait = mine && mine.whyNot ? t(has('gfb.trial.' + mine.whyNot) ? 'gfb.trial.' + mine.whyNot : 'gfb.trial.not_yet') : t('gfb.trial.works');
    const keep = act(g, 'trial', t('gfb.trial.keep'), 'btn-primary', go('keep'));
    keep.disabled = !mine || !mine.can || !mine.can.keep;
    return row(p.kind, [wait + ' ' + hint], null, [mine && mine.can && mine.can.return ? act(g, 'trial', t(mine.onBackupLine ? 'gfb.trial.return_anyway' : 'gfb.trial.return'), 'btn-ghost', go('return', mine.onBackupLine ? { anyway: true } : {})) : null, keep]);
  }
  function row(kind, lines, note, buttons) {
    return h('div', { class: 'gfb-row', 'data-from-backup': kind }, [
      h('div', { class: 'gfb-t' }, [h('h4', { text: t('gfb.kind.' + kind) }), ...lines.map((x) => h('p', { class: 'gwe-d', text: x })), note ? U.note('warn', [note]) : null].filter(Boolean)),
      h('div', { class: 'gfb-b' }, buttons.filter(Boolean)),
    ]);
  }
  function card(g) {
    const d = entry(g.peer_id).data;
    if (!d || !d.parts.length) return null;
    const c = U.card(t('gfb.title', { date: day(d.at) }), null, { id: 'gfb-card', cls: 'gwu-card gfb-card' });
    c.body.append(h('p', { class: 'gwe-d', text: t('gfb.lead', { name: g.name || '' }) }), ...d.parts.map((p) => {
      if (p.trial) return trialRow(g, p);
      const lines = [...say(p.kind, p), ...(p.partners ? [t('gfb.dhcp.partners', { names: p.partners.join(', ') })] : []), ...(p.was_on && !p.runs && !p.cannot ? [t('gfb.was_on')] : [])];
      return row(p.kind, lines, p.cannot ? why(p.kind, p.cannot) : null, [act(g, p.kind, t('gfb.leave'), 'btn-ghost', async () => {
        if (!await D.confirm({ title: t('gfb.leave_q', { what: t('gfb.kind.' + p.kind) }), message: t('gfb.leave_text'), okLabel: t('gfb.leave') })) return;
        await U.api('DELETE', url(g.peer_id, '/' + p.kind), { digest: p.digest });
      }), p.cannot ? null : act(g, p.kind, t(p.on_trial ? 'gfb.take_trial_dots' : 'gfb.take_dots'), 'btn-primary', adopt(g, p))]);
    }));
    return c.card;
  }
  window.GCGatewayFromBackup = { card, load, onChange: (fn, all) => { redraw = fn; reload = all; } };
})();
