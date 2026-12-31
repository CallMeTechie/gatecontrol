'use strict';

// Einstellungen › Sicherheit › Fernwartung per SSH (settings.njk section "fernwartung", docs/feature-gateway-ssh.md):
// the card „GateControl-SSH-Schlüssel“ — „SSH-Fernwartung für Gateways erlauben“ (off by default), „Auch im
// Fernzugriff verwenden“ (on by default), „Gateways im Fernzugriff freigeben“ (off by default), „Jetzt erzeugen“,
// fingerprint and public line (copy), „Wird verwendet von“ (gateways, agent computers, devices — with a list),
// „Schlüssel wechseln …“ with its progress per target, „Jetzt abschließen …“ (a warning list and a tick when targets
// are still open), „Widerrufen …“ (optionally the lines out everywhere first). Every action is immediate (no save bar).
// API /api/v1/gateway-ssh (routes/api/gatewaySsh.js). The private key is never shown — there is nothing to show.
// Never an address. DOM with GCDialog.el / textContent only — never innerHTML.
(function () {
  if (!document.getElementById('gssh-card')) return;
  const D = window.GCDialog;
  const K = window.GCGatewaySshKit;
  if (!D || !K) return;
  const el = D.el;
  const $ = (id) => document.getElementById(id);
  const API = '/api/v1/gateway-ssh';
  const lang = (window.GC && window.GC.language) || undefined;
  let view = null;
  let listOpen = false;

  function t(key, params) {
    const s = window.GC && window.GC.t && window.GC.t[key] != null ? window.GC.t[key] : key;
    return window.GCSettingsUI ? window.GCSettingsUI.fmt(s, params) : s;
  }
  function toast(msg, type) { if (window.showToast) window.showToast(msg, type || 'success'); }
  function when(iso) {
    if (!iso) return '—';
    try { return new Date(iso).toLocaleString(lang, { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }); } catch (_) { return iso; }
  }
  function errOf(e) {
    const code = e && ((e.data && e.data.code) || e.code);
    const k = 'st.gssh.err.' + (code || 'generic');
    const s = t(k);
    return s === k ? t('st.gssh.err.generic') : s;
  }
  function showErr(msg) { const n = $('gssh-err'); n.textContent = msg || ''; n.hidden = !msg; }
  function call(method, path, body) {
    const fn = method === 'GET' ? window.api.get : (method === 'PUT' ? window.api.put : window.api.post);
    return Promise.resolve(fn(API + (path || ''), body)).then((r) => {
      if (!r || r.ok === false) { const e = new Error('failed'); e.data = r; throw e; }
      return r;
    });
  }

  function copy(text, btn) {
    const done = () => { const old = btn.textContent; btn.textContent = t('st.gssh.copied'); setTimeout(() => { btn.textContent = old; }, 1600); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, () => {});
  }

  function row(label, value, mono) {
    return el('div', { class: 'gssh-fact' }, [el('span', { class: 'gssh-fact-l', text: label }), el('span', { class: 'gssh-fact-v' + (mono ? ' st-mono' : ''), text: value })]);
  }

  function setSwitch(id, on, disabled) {
    const sw = $(id);
    if (!sw) return;
    sw.setAttribute('aria-checked', on ? 'true' : 'false');
    sw.disabled = !!disabled;
  }

  // ─── one target of the lists (gateway, agent computer, device) — name, kind, state; never an address ───
  function detailOf(x) {
    if (x.kind === 'gateway') {
      if (x.mode === 'manual') return t('st.gssh.d_manual', { account: x.account || '—' });
      return t(x.online ? 'st.gssh.d_pull_online' : 'st.gssh.d_pull_offline');
    }
    if (x.kind === 'agent') return t(x.helper ? 'st.gssh.d_agent_helper' : 'st.gssh.d_agent_old', { account: x.account || '—' });
    return t('st.gssh.d_device', { account: x.account || '—' });
  }

  function why(code) {
    const k = 'st.gssh.why.' + code;
    const s = t(k);
    return s === k ? t('st.gssh.why.failed') : s;
  }

  function targetRow(x) {
    const acts = [];
    if (x.lineId && ['missing', 'error', 'offline', 'old'].includes(x.state)) {
      acts.push(el('button', { type: 'button', class: 'pgx-btn pgx-btn-sm', 'data-gssh-retry': String(x.lineId), text: t('st.gssh.retry'), on: { click: () => lineAct(x.lineId, 'retry') } }));
    }
    if (x.lineId && x.state === 'line_present') {
      acts.push(el('button', { type: 'button', class: 'pgx-btn pgx-btn-sm', 'data-gssh-remove': String(x.lineId), text: t('st.gssh.line_remove'), on: { click: () => lineAct(x.lineId, 'remove') } }));
      acts.push(el('button', { type: 'button', class: 'pgx-btn pgx-btn-sm', 'data-gssh-forget': String(x.lineId), text: t('st.gssh.line_forget'), on: { click: () => lineAct(x.lineId, 'forget') } }));
    }
    const nameNode = x.kind === 'gateway' && x.peerId
      ? el('a', { href: '/gateways#gw/' + encodeURIComponent(String(x.peerId)) + '/features', text: x.name })
      : el('strong', { text: x.name });
    return el('li', { class: 'gssh-row', 'data-gssh-target': x.id }, [
      el('div', { class: 'gssh-row-t' }, [nameNode, el('span', { class: 'gssh-row-d', text: detailOf(x) + (x.error && x.state !== 'confirmed' ? ' · ' + why(x.error) : '') })]),
      el('div', { class: 'gssh-row-a' }, [el('span', { class: 'tag tag-' + K.usageTone(x.state), text: t('st.gssh.st_' + x.state) }), ...acts]),
    ]);
  }

  function groups(sum) {
    return el('div', { class: 'gssh-groups', id: 'gssh-list' }, sum.groups.map((g) => el('section', { class: 'gssh-group', 'aria-label': t('st.gssh.group_' + g.kind) }, [
      el('p', { class: 'gssh-group-h', text: t('st.gssh.group_' + g.kind) }),
      el('ul', { class: 'stx-rows' }, g.items.map(targetRow)),
    ])));
  }

  function render() {
    const v = view;
    const body = $('gssh-body');
    const stTag = $('gssh-state');
    const nodes = [];
    if (!v) { body.replaceChildren(el('p', { class: 'st-empty', text: t('common.loading') })); return; }
    setSwitch('gssh-enabled', v.enabled, false);
    setSwitch('gssh-remote', v.enabled && v.remote, !v.enabled);
    setSwitch('gssh-share', v.enabled && v.share, !v.enabled);
    setSwitch('gssh-files', v.enabled && v.files, !v.enabled);
    stTag.hidden = false;
    stTag.className = 'tag ' + (v.enabled && v.key ? 'tag-green' : 'tag-grey');
    stTag.textContent = t(v.enabled && v.key ? 'st.gssh.state_on' : 'st.gssh.state_off');
    if (!v.key) {
      nodes.push(el('div', { class: 'gssh-new' }, [
        el('p', { class: 'st-hint', text: t('st.gssh.none') }),
        el('button', { type: 'button', class: 'pgx-btn pgx-btn-pri', id: 'gssh-generate', text: t('st.gssh.generate'), on: { click: generate } }),
        el('p', { class: 'st-hint', text: t('st.gssh.generate_hint') }),
      ]));
      const sum0 = K.usageSummary(v);
      if (sum0.groups.length) nodes.push(el('p', { class: 'st-label gssh-used', text: t('st.gssh.leftover') }), groups(sum0));
      body.replaceChildren(...nodes);
      return;
    }
    const k = v.key;
    if (!k.readable) {
      nodes.push(el('div', { class: 'stx-box', 'data-tone': 'warn' }, [
        el('b', { text: t('st.gssh.unreadable_t') }), ' ', t('st.gssh.unreadable'), ' ',
        el('button', { type: 'button', class: 'pgx-btn pgx-btn-sm', id: 'gssh-regenerate', text: t('st.gssh.regenerate'), on: { click: generate } }),
      ]));
    }
    if (k.remind && !v.next) nodes.push(el('p', { class: 'stx-box', 'data-tone': 'info', text: t('st.gssh.remind', { days: k.ageDays }) }));
    const facts = el('div', { class: 'gssh-facts' }, [
      row(t('st.gssh.type'), 'ed25519'),
      row(t('st.gssh.fingerprint'), k.fingerprint, true),
      row(t('st.gssh.created'), t('st.gssh.created_value', { at: when(k.createdAt), by: k.createdBy || '—' })),
    ]);
    const pub = el('div', { class: 'gssh-pub' }, [
      el('span', { class: 'gssh-fact-l', text: t('st.gssh.public') }),
      el('code', { class: 'gssh-pubkey st-mono', id: 'gssh-pubkey', text: k.publicKey }),
    ]);
    const cp = el('button', { type: 'button', class: 'pgx-btn pgx-btn-sm', id: 'gssh-copy', text: t('st.gssh.copy') });
    cp.addEventListener('click', () => copy(k.publicKey, cp));
    pub.appendChild(cp);
    nodes.push(facts, pub, el('p', { class: 'st-hint gssh-private', text: t('st.gssh.private_note') }));
    const sum = K.usageSummary(v);
    if (v.next) {
      // the renewal: progress per target, both keys valid until every target has the new one
      const pct = sum.total ? Math.round((sum.done / sum.total) * 100) : 100;
      const box = el('div', { class: 'stx-box gssh-rot', 'data-tone': 'info', id: 'gssh-rot' }, [
        el('div', { class: 'gssh-rot-h' }, [el('b', { text: t('st.gssh.rotating_t') }), el('span', { class: 'tag tag-blue', id: 'gssh-rot-count', text: t('st.gssh.rot_count', { done: sum.done, total: sum.total }) })]),
        el('div', { class: 'gssh-progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(sum.total), 'aria-valuenow': String(sum.done), 'aria-label': t('st.gssh.rotating_t') }, [el('span', { style: 'width:' + pct + '%' })]),
        el('p', { class: 'st-hint', text: t('st.gssh.rotating', { fp: v.next.fingerprint, old: k.fingerprint }) }),
      ]);
      if (v.next.note) box.appendChild(el('p', { class: 'stx-box', 'data-tone': 'warn', id: 'gssh-rot-note', text: t('st.gssh.rot_note', { days: v.next.ageDays }) }));
      nodes.push(box);
      if (sum.groups.length) nodes.push(groups(sum));
      nodes.push(el('div', { class: 'gssh-acts' }, [
        el('button', { type: 'button', class: 'pgx-btn', id: 'gssh-retry-all', disabled: !sum.open, text: t('st.gssh.retry_all'), on: { click: retryAll } }),
        el('button', { type: 'button', class: 'pgx-btn pgx-btn-pri', id: 'gssh-finish', text: t('st.gssh.finish'), on: { click: finish } }),
      ]));
    } else {
      const c = sum.counts;
      const total = c.gateways + c.agents + c.devices;
      const listBtn = el('button', { type: 'button', class: 'pgx-btn pgx-btn-sm', id: 'gssh-list-btn', 'aria-expanded': listOpen ? 'true' : 'false', 'aria-controls': 'gssh-list',
        disabled: !sum.groups.length, text: t('st.gssh.list'), on: { click: () => { listOpen = !listOpen; render(); } } });
      nodes.push(el('div', { class: 'gssh-usage' }, [
        el('span', { class: 'gssh-fact-l', text: t('st.gssh.used_by_t') }),
        el('span', { class: 'gssh-usage-v', id: 'gssh-used', text: total ? t('st.gssh.used_counts', { gw: c.gateways, ag: c.agents, dev: c.devices }) : t('st.gssh.used_none') }),
        listBtn,
      ]));
      if (listOpen && sum.groups.length) nodes.push(groups(sum));
    }
    nodes.push(el('div', { class: 'gssh-acts' }, [
      el('button', { type: 'button', class: 'pgx-btn', id: 'gssh-rotate', disabled: !!v.next || !k.readable, text: t('st.gssh.rotate'), on: { click: rotate } }),
      el('button', { type: 'button', class: 'pgx-btn pgx-btn-danger', id: 'gssh-revoke', text: t('st.gssh.revoke'), on: { click: revoke } }),
    ]));
    nodes.push(el('p', { class: 'st-hint', text: t('st.gssh.acts_hint') }));
    body.replaceChildren(...nodes);
  }

  function apply(r) { view = r.ssh; render(); return r; }
  function reload() { return call('GET').then(apply, (e) => { showErr(errOf(e)); }); }
  function act(p) { showErr(''); return p.then(apply).catch((e) => { showErr(errOf(e)); throw e; }); }
  const quiet = (p) => p.catch(() => {});

  function generate() { return quiet(act(call('POST', '/key', {})).then(() => toast(t('st.gssh.generated')))); }
  async function rotate() {
    const ok = await D.confirm({ title: t('st.gssh.rotate_title'), message: t('st.gssh.rotate_msg'), okLabel: t('st.gssh.rotate_ok') });
    if (ok) quiet(act(call('POST', '/key/rotate', {})));
  }
  function retryAll() { return quiet(act(call('POST', '/key/lines/retry', {}))); }
  function lineAct(id, what) {
    return quiet(act(call('POST', '/key/lines/' + encodeURIComponent(String(id)) + '/' + what, {})).then((r) => {
      if (what === 'remove' && r && r.result && !r.result.removed) toast(t('st.gssh.line_remove_failed'), 'warning');
    }));
  }

  // „Jetzt abschließen …“: nothing open → a plain question; targets open → the warning list and a tick
  async function finish() {
    const open = (view && view.pending) || [];
    if (!open.length) {
      const ok = await D.confirm({ title: t('st.gssh.finish_title'), message: t('st.gssh.finish_msg_done'), okLabel: t('st.gssh.finish_ok') });
      if (ok) quiet(act(call('POST', '/key/rotate/finish', { force: true, acknowledged: [] })));
      return;
    }
    const d = D.dialog({ title: t('st.gssh.finish_title') });
    d.body.appendChild(el('p', { class: 'zn-dialog-msg gcd-msg', text: t('st.gssh.finish_msg', { n: open.length }) }));
    d.body.appendChild(el('ul', { class: 'gssh-warnlist', id: 'gssh-warnlist' }, open.map((o) => el('li', {}, [
      el('span', {}, [el('strong', { text: o.name }), ' ', el('span', { class: 'gssh-row-d', text: t('st.gssh.group1_' + o.kind) + ' · ' + t('st.gssh.st_' + o.state) })]),
      el('span', { class: 'tag tag-' + (o.comesLater ? 'amber' : 'red'), text: t(o.comesLater ? 'st.gssh.comes_later' : 'st.gssh.locked_out') }),
    ]))));
    const ack = el('input', { type: 'checkbox', id: 'gssh-finish-ack' });
    d.body.appendChild(el('label', { class: 'gssh-ack', for: 'gssh-finish-ack' }, [ack, el('span', {}, [el('strong', { text: t('st.gssh.finish_ack') }), ' ', t('st.gssh.finish_ack_d')])]));
    const ok = el('button', { type: 'button', class: 'btn btn-danger gcd-ok', disabled: true, text: t('st.gssh.finish_ok'), on: { click: () => d.close(true) } });
    ack.addEventListener('change', () => { ok.disabled = !ack.checked; });
    d.foot.append(el('button', { type: 'button', class: 'btn btn-ghost gcd-cancel', text: t('common.cancel'), on: { click: () => d.close(false) } }), ok);
    ack.focus();
    if (await d.promise === true) quiet(act(call('POST', '/key/rotate/finish', { force: true, acknowledged: open.map((o) => o.id) })));
  }

  // „Widerrufen …“: on request the lines out everywhere first (a try), then the private key is deleted at once
  async function revoke() {
    const d = D.dialog({ title: t('st.gssh.revoke_title') });
    d.body.appendChild(el('p', { class: 'zn-dialog-msg gcd-msg', text: t('st.gssh.revoke_msg') }));
    const rm = el('input', { type: 'checkbox', id: 'gssh-revoke-lines' });
    d.body.appendChild(el('label', { class: 'gssh-ack', for: 'gssh-revoke-lines' }, [rm, el('span', {}, [el('strong', { text: t('st.gssh.revoke_lines') }), ' ', t('st.gssh.revoke_lines_d')])]));
    d.foot.append(el('button', { type: 'button', class: 'btn btn-ghost gcd-cancel', text: t('common.cancel'), on: { click: () => d.close(false) } }),
      el('button', { type: 'button', class: 'btn btn-danger gcd-ok', text: t('st.gssh.revoke_ok'), on: { click: () => d.close(true) } }));
    if (await d.promise !== true) return;
    quiet(act(call('POST', '/key/revoke', { removeLines: rm.checked })).then((r) => {
      const failed = r && r.removed && r.removed.failed ? r.removed.failed.length : 0;
      toast(failed ? t('st.gssh.revoked_left', { n: failed }) : t('st.gssh.revoked'), failed ? 'warning' : 'success');
    }));
  }

  function toggle(id, field) {
    $(id).addEventListener('click', () => {
      const sw = $(id);
      const next = sw.getAttribute('aria-checked') !== 'true';
      sw.disabled = true;
      quiet(act(call('PUT', '', { [field]: next })).finally(() => { if (view) render(); else sw.disabled = false; }));
    });
  }
  toggle('gssh-enabled', 'enabled');
  toggle('gssh-remote', 'remote');
  toggle('gssh-share', 'share');
  toggle('gssh-files', 'files');

  window.GCSettingsExt = window.GCSettingsExt || {};
  window.GCSettingsExt.fernwartung = { load() { return reload(); } };
}());
