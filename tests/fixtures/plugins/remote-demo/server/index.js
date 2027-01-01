'use strict';

// Server part of the remote access test plugin (tests/remote_host_api.test.js): gc.remote through its
// admin API (/api/v1/plugins/gatecontrol-remote/api/…), the hooks remoteSession, legacyImport and
// clientFacade (its answer is set through /facade and kept in gc.storage).

const CALLS = {
  session: (gc, a) => gc.remote.session(a),
  end: (gc, a) => gc.remote.end(a),
  sessions: (gc, a) => gc.remote.sessions(a),
  'vault.put': (gc, a) => gc.remote.vault.put(a),
  'vault.remove': (gc, a) => gc.remote.vault.remove(a.handle),
  'vault.info': (gc, a) => gc.remote.vault.info(a.handle),
  'vault.list': (gc) => gc.remote.vault.list(),
  probe: (gc, a) => gc.remote.probe(a),
  wake: (gc, a) => (a.user != null ? gc.remote.wake(a.target, { user: a.user }) : gc.remote.wake(a)),
  listener: (gc, a) => gc.remote.listener(a),
  'listener.remove': (gc, a) => gc.remote.listener.remove(a.key),
  listeners: (gc) => gc.remote.listeners(),
  gateways: (gc) => gc.remote.gateways(),
  hubAddress: (gc) => gc.remote.hubAddress(),
  peerAddress: (gc, a) => gc.remote.peerAddress(a.userId, a.deviceId),
  notify: (gc, a) => gc.notify(a),
  'recordings.available': (gc) => gc.remote.recordings.available(),
  'recordings.list': (gc, a) => gc.remote.recordings.list(a),
  'recordings.stream': (gc, a) => gc.remote.recordings.stream(a.id, { user: a.user }),
  // version 3 (stage 3)
  'vault.generate': (gc, a) => gc.remote.vault.generate(a),
  'tmux.list': (gc, a) => gc.remote.tmux.list(a.target, { credential: a.credential }),
  'hostKeys.pin': (gc, a) => gc.remote.hostKeys.pin(a),
  'hostKeys.list': (gc) => gc.remote.hostKeys.list(),
  'hostKeys.remove': (gc, a) => gc.remote.hostKeys.remove(a.targetId),
  'recordings.remove': (gc, a) => gc.remote.recordings.remove(a.id),
  // version 4 (stage 5)
  screen: (gc, a) => gc.remote.screen(a),
  // version 7 (Gerät hinzufügen)
  candidates: (gc, a) => gc.remote.candidates(a),
  scan: (gc, a) => gc.remote.scan(a.target, a.ports),
  // version 9 (Schlüssel automatisch einrichten, tmux windows / kill, codes of the Linux agent)
  'tmux.listWindows': (gc, a) => gc.remote.tmux.list(a.target, { credential: a.credential, windows: true }),
  'tmux.kill': (gc, a) => gc.remote.tmux.kill(a.target, { credential: a.credential, session: a.session, window: a.window }),
  'hostKeys.scan': (gc, a) => gc.remote.hostKeys.scan(a.target),
  installKey: (gc, a) => gc.remote.installKey(a.target, a.opts),
  testKey: (gc, a) => gc.remote.testKey(a.target, { credential: a.credential }),
  removeKey: (gc, a) => gc.remote.removeKey(a.target, { credential: a.credential }),
  'enrollment.create': (gc, a) => gc.remote.enrollment.create(a),
  'enrollment.status': (gc, a) => gc.remote.enrollment.status(a.ticket),
  'enrollment.revoke': (gc, a) => gc.remote.enrollment.revoke(a.ticket),
  'enrollment.installer': (gc, a) => gc.remote.enrollment.installer(a),
  'enrollment.agent': (gc) => gc.remote.enrollment.agent(),
  // version 11 (the GateControl SSH key of the core, gateways with „Fernwartung per SSH“)
  'coreKey.info': (gc) => gc.remote.coreKey.info(),
  'coreKey.lineFor': (gc, a) => gc.remote.coreKey.lineFor(a.target, a.opts),
  'coreKey.adopt': (gc, a) => gc.remote.coreKey.adopt(a.target, a.opts),
  'coreKey.update': (gc, a) => gc.remote.coreKey.update(a.target),
  'coreKey.agentKeys': (gc) => gc.remote.coreKey.agentKeys(),
  'coreKey.report': (gc, a) => gc.remote.coreKey.report(a.target, a.opts),
  'coreKey.forget': (gc, a) => gc.remote.coreKey.forget(a.targetId),
  'gatewaySsh.list': (gc) => gc.remote.gatewaySsh.list(),
  'gatewaySsh.open': (gc, a) => gc.remote.gatewaySsh.open(a),
  'gatewaySsh.end': (gc, a) => gc.remote.gatewaySsh.end(a),
};

let chain = Promise.resolve();
const keep = (gc, key, v) => { chain = chain.then(async () => { const l = (await gc.storage.get(key)) || []; l.push(v); await gc.storage.set(key, l); }); return chain; };

module.exports = {
  async start(gc) {
    if (gc.remote) gc.remote.on('session', (ev) => keep(gc, 'events', ev));
    // version 11: the hooks gatewaySshChanged / coreKeyChanged
    if (gc.remote && gc.remote.version >= 11) {
      gc.remote.on('gatewaySsh', (ev) => keep(gc, 'gatewayEvents', ev));
      gc.remote.on('coreKey', (ev) => keep(gc, 'keyEvents', ev));
    }
  },
  async request(req, gc) {
    const b = req.body || {};
    // the app API (version 2): the asking device with its VPN address, and peerAddress inside the person's request
    if (req.path === '/me') return { json: { ok: true, user: req.user } };
    if (req.path === '/myAddress') {
      try { return { json: { ok: true, result: await gc.remote.peerAddress(req.user.id, req.user.device && req.user.device.id) } }; } catch (e) { return { json: { ok: false, code: e.code || null } }; }
    }
    if (req.path === '/has') return { json: { ok: true, remote: !!gc.remote, version: gc.remote ? gc.remote.version : null } };
    if (req.path === '/events') return { json: { ok: true, result: (await gc.storage.get('events')) || [] } };
    if (req.path === '/gatewayEvents') return { json: { ok: true, result: (await gc.storage.get('gatewayEvents')) || [] } };
    if (req.path === '/keyEvents') return { json: { ok: true, result: (await gc.storage.get('keyEvents')) || [] } };
    if (req.path === '/snapshot') return { json: { ok: true, result: (await gc.storage.get('snapshot')) || null } };
    if (req.path === '/facade') { await gc.storage.set('facade', b.answer === undefined ? null : b.answer); return { json: { ok: true } }; }
    if (req.path === '/assistant') { await gc.storage.set('assistant', b.set || {}); await gc.storage.set('assistantCalls', []); return { json: { ok: true } }; }
    if (req.path === '/assistantCalls') return { json: { ok: true, result: (await gc.storage.get('assistantCalls')) || [] } };
    if (req.path === '/facadeCalls') return { json: { ok: true, result: (await gc.storage.get('facadeCalls')) || [] } };
    if (req.path === '/call') {
      const fn = CALLS[b.api];
      if (!fn) return { status: 404, json: { ok: false } };
      try { return { json: { ok: true, result: await fn(gc, b.args || {}) } }; } catch (e) { return { json: { ok: false, code: e.code || null, message: e.message } }; }
    }
    return { status: 404, json: { ok: false } };
  },
  async legacyImport(snapshot, gc) {
    await gc.storage.set('snapshot', snapshot);
    return { ok: true };
  },
  // the action linux_device of the KI-Assistent; POST /assistant { set: { prepare?, begin?, state?, hold? } } bends the answers (hold: „end“ hangs until it is taken away)
  async assistantAction(a, gc) {
    const set = (await gc.storage.get('assistant')) || {};
    while (a.call === 'end' && ((await gc.storage.get('assistant')) || {}).hold) await new Promise((r) => { setTimeout(r, 20); });
    await keep(gc, 'assistantCalls', { ...a, at: Date.now() });
    if (a.call === 'prepare') return set.prepare || { ok: true };
    if (a.call === 'begin') {
      if (set.begin === 'nothing') return {};
      // a code of its own: it acts for nobody here, so the core says no
      if (set.begin === 'create') { try { await gc.remote.enrollment.create({ actorId: a.user.id, userId: a.user.id, name: a.params.name }); } catch { /* forbidden */ } }
      return { ok: true };
    }
    if (a.call === 'state') {
      if (set.state !== 'registered') return { state: set.state || 'waiting' };
      const st = await gc.remote.enrollment.status(a.ticket);
      return { state: 'registered', device: { name: a.params.name, account: a.params.account, os: 'debian', tokenDeviceId: st.tokenDeviceId, open: a.params.open === true, ...(set.device || {}) } };
    }
    return {};
  },
  async clientFacade(payload, gc) {
    await keep(gc, 'facadeCalls', { op: payload.op, id: payload.id, query: payload.query, user: payload.user, server: payload.server || null });
    const a = await gc.storage.get('facade');
    return a || { handled: false };
  },
};
