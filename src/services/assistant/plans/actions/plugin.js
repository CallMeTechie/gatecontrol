'use strict';

// An action a plugin offers (docs/feature-ki-assistent-einrichten.md "Aktionen eines Plugins"), as an entry of the
// directory: „<plugin>.<id>“. The plugin says what it is called and does its own part (hook assistantAction). All the
// rest stays here: who may, when, the confirmation, the code, the command, the look whether it was used, closing the
// access again. That also works while the plugin does not run or is gone.
//
//   params   { name, account, open }  open: administrators connect without confirming at the computer, a choice of the card
//   stand   { plugin, version, able }
//   applied  { ticket, expiresAt, at, redeemedAt?, token?, peer?, vpnAt?, modeAt?, hint?, device? } — never the code
//
// The core makes the code itself. The plugin gets the ticket, never the code, and names none.

const net = require('node:net');
const { ok, open } = require('./common');
const { make, template } = require('../text');
const { PlanError } = require('../errors');
const { getDb } = require('../../../../db/connection');

const HOOK_MS = 10000;
const NO_HANDSHAKE_MS = 120000;
const NO_SHARE_MS = 60000; // also: how long the computer may let in without agreement before that counts (the last command still runs)
const SSH_MS = 6000;
const REMOTE_VERSION = 12;
const ID_RE = /^([a-z][a-z0-9-]{1,63})\.([a-z][a-z0-9_]{1,31})$/;
const LIVE = Object.freeze(['code', 'redeemed', 'vpn', 'registered']);

const svc = {
  plugins: () => require('../../../plugins'), enrollment: () => require('../../../remote/enrollment'), installer: () => require('../../../remote/agentScript'),
  call: (id, payload) => require('../../../plugins/runtime').call(id, 'assistantAction', payload, HOOK_MS),
};

function pluginOf(id) { try { return svc.plugins().get(id) || null; } catch { return null; } }
function specOf(p, id) { return p && p.manifest && Array.isArray(p.manifest.assistantActions) ? p.manifest.assistantActions.find((a) => a.id === id) || null : null; }

/** Can it be used right now? Signed, allowed to run, running, and the core knows its mechanism. */
function able(p, id) {
  if (!p || p.signature !== 'trusted' || !specOf(p, id)) return false;
  try {
    if (!svc.plugins().evaluate(p).run || require('../../../plugins/runtime').info(p.id).state !== 'running') return false;
  } catch { return false; }
  return require('../../../remote').VERSION >= REMOTE_VERSION;
}

/** Everything offered right now → [entry]. */
function offered() {
  let list = [];
  try { list = require('../../../plugins/registry').list(); } catch { return []; }
  const out = [];
  for (const p of list) for (const a of (p.manifest && p.manifest.assistantActions) || []) if (able(pluginOf(p.id), a.id)) out.push(entry(p.id, a.id));
  return out;
}

const ownerName = (id) => { const u = getDb().prepare('SELECT display_name, username FROM users WHERE id = ?').get(id); return u ? u.display_name || u.username : null; };

/** One call of the hook. person: who asked, for the plugin's own log; it gets no rights of theirs. */
async function hook(pluginId, action, call, params, { person = null, ticket = null, reason = null, token = null, lang = 'de' } = {}) {
  const payload = { action, call, params: { ...params }, lang, user: person ? { id: person.id, ownerId: person.id, name: ownerName(person.id), role: 'admin' } : null, ...(ticket ? { ticket } : {}), ...(token ? { device: { tokenDeviceId: String(token) } } : {}), ...(reason ? { reason } : {}) };
  let r;
  try { r = await svc.call(pluginId, payload); } catch { throw new PlanError('remote_unavailable'); }
  return r && typeof r === 'object' && !Array.isArray(r) ? r : {};
}

/** Does SSH answer at the VPN address? The server itself is in the VPN. */
function sshAnswers(ip) {
  return new Promise((resolve) => {
    const s = net.connect({ host: ip, port: 22 });
    const done = (v) => { clearTimeout(t); s.destroy(); resolve(v); };
    const t = setTimeout(() => done(false), SSH_MS);
    s.once('data', (b) => done(b.subarray(0, 4).toString('latin1') === 'SSH-'));
    s.once('error', () => done(false));
    s.once('close', () => done(false));
  });
}

const cache = new Map(); // id → entry, one object per action

function entry(pluginId, actionId) {
  const id = `${pluginId}.${actionId}`;
  if (cache.has(id)) return cache.get(id);
  const spec = () => specOf(pluginOf(pluginId), actionId);
  const now = () => { const p = pluginOf(pluginId); return { plugin: pluginId, version: p ? p.version : null, able: able(p, actionId) }; };
  const need = () => { const s = spec(); if (!now().able || !s) throw new PlanError('remote_unavailable'); return s; };
  const enrollment = () => svc.enrollment();
  const status = (applied) => { if (!applied || !applied.ticket) return null; try { return enrollment().look(pluginId, applied); } catch { return null; } };

  const action = {
    id, plugin: pluginId, area: 'remote', risk: 'medium', reversible: 'yes', readArea: 'people', hint: '', input: {},
    card: true, confirm: 'always', notes: true, waits: true,
    resolve() { throw new PlanError('bad_input'); },
    async prepare(params) {
      const s = need();
      if (!svc.installer().origin()) throw new PlanError('remote_https');
      const r = await hook(pluginId, actionId, 'prepare', params);
      if (r.ok !== true) {
        const t = typeof r.code === 'string' && Object.hasOwn(s.errors, r.code) ? s.errors[r.code] : null;
        throw t ? Object.assign(new PlanError('plugin'), { text: template(t, params) }) : new PlanError('remote_unavailable');
      }
      const at = (k) => template(s.texts[k], params);
      const own = params.account === svc.installer().DEFAULT_ACCOUNT;
      return { key: id + ':' + params.name.toLowerCase(), texts: { title: at('title'), before: at('before'), after: at('after'), note: at('note'), warnings: [own ? null : ['remote_account', { account: params.account }], [params.open ? 'remote_open' : 'remote_confirm', {}]].filter(Boolean).map(([code, x]) => ({ code, ...make(`assistant.plan.warn.${code}`, x) })) } };
    },
    read: now,
    /** The access the step made, as the core sees it: a token and a VPN device that is on. */
    mark(_params, applied) {
      const st = status(applied);
      if (!st || st.state !== 'redeemed' || !st.tokenDeviceId) return { access: null };
      const p = st.peerId ? getDb().prepare('SELECT id, name, user_id, allowed_ips, enabled FROM peers WHERE id = ?').get(st.peerId) : null;
      return p && p.enabled === 1 ? { access: { token: st.tokenDeviceId, peer: p } } : { access: null };
    },
    reached: () => false,
    // nothing is done before the person asks for the command
    async apply() { return {}; },

    // ── The person's part ──
    /** „Befehl anzeigen“ → { applied, command }: a new code, checked to be the one of this step, never stored. */
    async human(params, { person, lang, still }) {
      need();
      let made;
      try { made = enrollment().issue(pluginId, { userId: person.id, name: params.name, actorId: person.id }); } catch { throw new PlanError('remote_unavailable'); }
      try {
        const r = await hook(pluginId, actionId, 'begin', params, { person, lang, ticket: made.ticket });
        if (r.ok !== true) throw new PlanError('remote_unavailable');
        still();
        // the line is GateControl's own and goes on as it is
        const line = svc.installer().installer({ code: made.code, name: params.name, account: params.account, open: params.open === true });
        if (!line) throw new PlanError('remote_https');
        return { applied: { ticket: made.ticket, expiresAt: made.expiresAt, at: Date.now() }, command: { wget: line.wget, curl: line.curl, expiresAt: made.expiresAt } };
      } catch (e) {
        // nobody has seen it, and nobody will
        this.shut(params, { ticket: made.ticket }, 'canceled');
        throw e;
      }
    },
    /** Where it stands → { applied, registered }. Asks the plugin only once the device is in the VPN. */
    async look(params, applied) {
      const a = { ...applied };
      const st = status(applied);
      const t = Date.now();
      if (!st || st.state === 'expired' || st.state === 'revoked') return { applied: { ...a, over: true }, registered: false };
      delete a.over;
      if (st.state !== 'redeemed') return { applied: a, registered: false };
      a.redeemedAt = a.redeemedAt || t;
      a.token = a.token || st.tokenDeviceId;
      a.peer = a.peer || st.peerId;
      if (!st.handshakeAt) return { applied: { ...a, hint: t - a.redeemedAt > NO_HANDSHAKE_MS ? 'no_handshake' : null }, registered: false };
      a.vpnAt = a.vpnAt || t;
      const r = await hook(pluginId, actionId, 'state', params, { ticket: a.ticket }).catch(() => ({}));
      const d = r.device && typeof r.device === 'object' ? r.device : {};
      const there = r.state === 'registered' && String(d.tokenDeviceId) === String(st.tokenDeviceId) && typeof d.open === 'boolean';
      // lets in without agreement although the plan says otherwise: a moment for the last command, then verify() says no
      if (there && d.open && params.open !== true) a.modeAt = a.modeAt || t; else delete a.modeAt;
      if (there && a.modeAt && t - a.modeAt <= NO_SHARE_MS) return { applied: { ...a, hint: null }, registered: false };
      if (there) return { applied: { ...a, hint: null, device: { name: String(d.name || '').slice(0, 100), account: String(d.account || '').slice(0, 32), os: String(d.os || '').slice(0, 40), open: d.open } }, registered: true };
      return { applied: { ...a, hint: r.state === 'conflict' ? 'conflict' : (t - a.vpnAt > NO_SHARE_MS ? 'no_share' : null) }, registered: false };
    },
    live(params, applied) {
      const a = applied || {};
      const s = spec();
      const at = a.vpnAt ? 3 : (a.redeemedAt ? 2 : (a.ticket && !a.over ? 1 : 0));
      return { phase: ['idle', 'code', 'redeemed', 'vpn'][at] === 'idle' && a.ticket ? 'expired' : ['idle', 'code', 'redeemed', 'vpn'][at], expiresAt: at === 1 ? a.expiresAt : null, hint: a.hint || null,
        steps: LIVE.map((key, i) => ({ key, state: i < at ? 'done' : (i === at && at > 0 ? 'run' : 'open'), text: key === 'registered' && s ? template(s.texts.registered, params) : make(`assistant.plan.live.${key}${i === at && at > 0 ? '_run' : ''}`) })) };
    },
    /** Used already: another code would let a second device in. */
    used: (applied) => { const st = status(applied); return !!st && (st.state === 'redeemed' || enrollment().busy(pluginId, applied.ticket)); },
    /** The access closes, whatever it is by now. Its effect is there at once; the promise is for the VPN interface. → { made, closed } */
    shut(params, applied, reason) {
      if (!applied || !applied.ticket) return { made: false, closed: Promise.resolve() };
      const st = status(applied);
      const r = enrollment().close(pluginId, applied);
      hook(pluginId, actionId, 'end', params, { ticket: applied.ticket, reason, token: applied.token || (st && st.tokenDeviceId) }).catch(() => {});
      return r;
    },

    async verify(params, applied) {
      const st = status(applied);
      if (!st || st.state !== 'redeemed' || !st.tokenDeviceId || !st.vpnIp) throw new PlanError('remote_gone');
      const d = applied.device || {};
      if (d.account !== params.account) throw new PlanError('remote_account', { account: params.account, other: d.account || '–' });
      if (params.open !== true && d.open !== false) throw new PlanError('remote_mode');
      const p = { name: d.name || params.name, os: d.os || '–', account: params.account };
      return (await svc.ssh(st.vpnIp)) ? ok(params.open === true && d.open === false ? 'remote_asks' : 'remote', p) : open('remote_ssh', p);
    },
    async recheck(params, applied) { return this.verify(params, applied); },
    async undo(params, _before, applied) {
      const r = this.shut(params, applied, 'undone');
      await r.closed;
    },
    undone(params) { const s = spec(); return s ? template(s.texts.undone, params) : make('assistant.plan.ok.undone'); },
  };
  cache.set(id, Object.freeze(action));
  return cache.get(id);
}
svc.ssh = sshAnswers;

/** The entry of an id „<plugin>.<action>“: also for a plugin that is gone, so that its access can still be closed. */
function get(id) { const m = ID_RE.exec(String(id)); return m ? entry(m[1], m[2]) : null; }

module.exports = { get, offered, svc };
