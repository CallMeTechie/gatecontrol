'use strict';

// Who gets in at a web address (docs/feature-mcp.md „Wer hineinkommt (F3)“): everything asks, what lets more people in from
// the internet stands alone and says who comes in, no secret goes through, and what cannot be is said before.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { world } = require('./helpers/mcp');

const HOME = '10.8.0.40';
const DAY = '2026-07-28';
const META = { 'io.modelcontextprotocol/protocolVersion': DAY, 'io.modelcontextprotocol/clientCapabilities': {} };
const ALL = { api_tokens: true, http_routes: -1, l4_routes: -1, vpn_peers: -1, route_auth: true, access_windows: true, share_links: true, peer_acl: true, waf: true, rate_limiting: true, ip_access_control: true };
let w, kim, pc, nas, tv, handy, key, gate, license, settings, share, rules, n = 0;
let held = true;
const looked = [];

const gc = async (name, args = {}) => {
  const r = await supertest(w.app).post('/mcp').set({ 'X-Forwarded-For': HOME, Authorization: `Bearer ${key}`, 'MCP-Protocol-Version': DAY, 'Mcp-Method': 'tools/call', 'Mcp-Name': name })
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: META } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return JSON.parse(r.body.result.content[0].text);
};
const steps = (list) => gc('gc_change', { steps: list.map(([f, params]) => ({ function: f, params })), request_key: `key-${String(++n).padStart(8, '0')}` });
const change = (f, params) => steps([[f, params]]);
const undo = (r) => gc('gc_undo', { request: r.request });
const seen = async (id) => {
  const r = (await kim.get(`/api/v1/mcp/requests/${id}`).expect(200)).body.request;
  for (const { texts: t } of r.steps) {
    const keys = [t.title.key, t.did.key, t.sum.key, ...t.lines.flatMap((l) => [l.key, ...(l.params.word ? [l.params.word] : [])]), ...t.warnings.map((x) => x.key)];
    for (const l of ['de', 'en']) for (const k of keys) assert.ok(require(`../src/i18n/${l}.json`)[k], `${l} ${k}`);
  }
  return r;
};
const yes = async (r) => { assert.equal(r.state, 'waiting', JSON.stringify(r)); await w.approve(kim, await seen(r.request)); await w.requests._idle(); return gc('gc_wait', { request: r.request }); };
const done = async (r) => { const x = await yes(r); assert.equal(x.state, 'done', JSON.stringify(x)); return x; };
const page = async (r) => {
  assert.equal(r.state, 'waiting', JSON.stringify(r));
  const s = (await seen(r.request)).steps[0];
  const of = (p) => (p.word ? p.word.slice(9) + (p.n === undefined ? '' : ` ${p.n}`) + (p.to === undefined ? '' : ` ${p.to}`) : [p.value, p.rest].filter(Boolean).join(' '));
  return { lines: s.texts.lines.map((l) => [l.key.slice(9), of(l.params)]), warnings: s.texts.warnings.map((x) => x.key.slice(9)), effect: s.effect };
};
const says = async (f, p) => { const r = await change(f, p); return [r.error, r.field, r.reason].filter(Boolean); };
const line = (p, ...keys) => p.lines.filter(([k]) => keys.includes(k));
const row = (id) => w.db.prepare('SELECT * FROM routes WHERE id = ?').get(id);
const auth = (id) => w.db.prepare('SELECT * FROM route_auth WHERE route_id = ?').get(id);
function route(domain, extra = {}) {
  const f = { domain, target_ip: w.db.prepare('SELECT allowed_ips FROM peers WHERE id = ?').get(nas).allowed_ips.split('/')[0], target_port: 5000, peer_id: nas, enabled: 1, external_enabled: 0, route_type: 'http', https_enabled: 1, ...extra };
  return Number(w.db.prepare(`INSERT INTO routes (${Object.keys(f).join(', ')}) VALUES (${Object.keys(f).map(() => '?').join(', ')})`).run(...Object.values(f)).lastInsertRowid);
}
const open = { external_enabled: 1 };
const signIn = (id, f = {}) => { const x = { route_id: id, auth_type: 'email_code', email: 'kim@example.com', session_max_age: 86400000, ...f }; w.db.prepare(`INSERT INTO route_auth (${Object.keys(x).join(', ')}) VALUES (${Object.keys(x).map(() => '?').join(', ')})`).run(...Object.values(x)); };

before(async () => {
  w = await world();
  require('../src/services/mcp/functions')._setForTest([]);
  license = require('../src/services/license');
  settings = require('../src/services/settings');
  [share, rules] = [require('../src/services/shareLinks'), require('../src/services/accessRules')];
  gate = require('../src/services/assistant/plans/actions/loginGate');
  gate.check = async (id, x) => { looked.push([id, x.open]); if (!held) throw new Error('open'); };
  kim = await w.person('kim');
  w.db.prepare("UPDATE users SET email = 'kim@example.com' WHERE id = ?").run(kim.id);
  for (const [k, v] of [['smtp_host', 'mail.example.com'], ['smtp_port', '25'], ['smtp_from', 'gc@example.com']]) settings.set(k, v);
  pc = w.peer('werkstatt', HOME);
  // the normal way, not a row written by hand
  const peers = require('../src/services/peers');
  [nas, tv, handy] = [(await peers.create({ name: 'nas' })).id, (await peers.create({ name: 'fernseher' })).id, (await peers.create({ name: 'handy', userId: kim.id })).id];
  await w.access(kim, pc);
  key = require('../src/services/mcp/keys').issue(pc, 'demo', HOME).token;
});
after(() => { require('../src/services/mcp').halt(); w.teardown(); });
beforeEach(() => {
  for (const { sid } of w.db.prepare('SELECT sid FROM sessions').all()) require('../src/middleware/rateLimit').mcpDecisionLimiter.resetKey(`mcp-decision:${kim.id}:${sid}`);
  for (const t of ['mcp_requests', 'mcp_actions', 'access_rules', 'routes']) w.db.prepare(`DELETE FROM ${t}`).run();
  license._overrideForTest(ALL);
  held = true;
  looked.length = 0;
});

describe('the sign-in', () => {
  it('put in front: by mail to the person, looked at, and taken back', async () => {
    const id = route('a.example.com', open);
    const r = await change('routes.set_sign_in', { id });
    const p = await page(r);
    assert.deepEqual([p.effect, p.warnings], ['change', []]);
    assert.deepEqual(p.lines, [['address', 'a.example.com'], ['sign_in_was', 'login_none'], ['sign_in', 'sign_mail kim@example.com'], ['second', 'second_none'], ['stays', 'days_1 1'], ['apps_too', 'no'], ['who', 'who_internet']]);
    const x = await done(r);
    assert.deepEqual([auth(id).auth_type, auth(id).email, auth(id).session_max_age, looked], ['email_code', 'kim@example.com', 86400000, [[id, true]]]);
    assert.ok(!JSON.stringify(x).includes('kim@example.com'), 'the model does not hear the address');
    const back = await undo(r);
    const b = await page(back);
    assert.deepEqual([b.effect, line(b, 'login'), b.warnings], ['outward', [['login', 'login_none']], ['open_to_all_now']]);
    await done(back);
    assert.equal(auth(id), undefined);
  });

  it('it does not hold: the person has to look, nobody says that it worked', async () => {
    held = false;
    const x = await yes(await change('routes.set_sign_in', { id: route('b.example.com', open) }));
    assert.deepEqual([x.state, x.steps[0].code], ['needs_attention', 'login_not_sure']);
    assert.ok(x.steps[0].why);
  });

  it('changed: what is not named stays, somebody else’s mail warns, on the internet it stands alone', async () => {
    const id = route('c.example.com', open);
    signIn(id, { session_max_age: 3600000 });
    const r = await change('routes.set_sign_in', { id, email: 'gast@example.com', apps: true });
    const p = await page(r);
    assert.deepEqual([p.effect, p.warnings], ['outward', ['sign_other_mail', 'sign_apps_all', 'sign_again']]);
    assert.deepEqual(line(p, 'sign_in_was', 'sign_in', 'stays'), [['sign_in_was', 'sign_mail kim@example.com'], ['sign_in', 'sign_mail gast@example.com'], ['stays', 'hours_1 1']]);
    assert.deepEqual(p.lines.map(([k]) => k).filter((k) => k.endsWith('_was')), ['sign_in_was', 'apps_too_was'], 'only what changes stands there twice');
    assert.equal((await steps([['routes.set_sign_in', { id, minutes: 10 }], ['routes.watch', { id: route('d.example.com'), on: true }]])).error, 'apart');
    await done(r);
    assert.deepEqual([auth(id).email, auth(id).session_max_age, auth(id).app_login], ['gast@example.com', 3600000, 1]);
    await done(await undo(r));
    assert.deepEqual([auth(id).email, auth(id).app_login], ['kim@example.com', 0]);
  });

  it('a secret can stay, but not be made: password and app only where they are', async () => {
    const id = route('e.example.com');
    for (const [p, want] of [[{ by: 'password' }, 'by'], [{ by: 'app' }, 'by'], [{ by: 'password', second: 'app' }, 'by']]) assert.deepEqual(await says('routes.set_sign_in', { id, ...p }), ['params', want, 'not_set_up']);
    signIn(id, { auth_type: 'email_password', password_hash: 'x', totp_secret_encrypted: 'y' });
    const r = await change('routes.set_sign_in', { id, by: 'mail' });
    await done(r);
    assert.deepEqual([auth(id).auth_type, auth(id).password_hash], ['email_code', 'x']);
    await done(await undo(r));
    assert.deepEqual([auth(id).auth_type, auth(id).password_hash], ['email_password', 'x']);
    await done(await change('routes.set_sign_in', { id, second: 'app' }));
    assert.deepEqual([auth(id).two_factor_enabled, auth(id).two_factor_method], [1, 'totp']);
    // without the password the second factor has to go as well, and that is said, not done quietly
    assert.deepEqual(await says('routes.set_sign_in', { id, by: 'mail' }), ['params', 'second', 'only_with_password']);
    await done(await change('routes.set_sign_in', { id, by: 'mail', second: 'none' }));
    assert.equal(auth(id).two_factor_enabled, 0);
    // a parameter for either does not exist
    for (const k of ['password', 'secret', 'totp_secret']) assert.deepEqual(await says('routes.set_sign_in', { id, [k]: 'x' }), ['params', k, 'unknown']);
  });

  it('who is signed in already, guests with a link, whom the apps sign in: all of it is said', async () => {
    const id = route('za.example.com', { ...open, user_ids: JSON.stringify([kim.id]) });
    signIn(id);
    const auths = require('../src/services/routeAuth');
    const sid = auths.createSession(id, 'kim@example.com', '203.0.113.7', 3600000).id;
    share.createShareLink(id, { expiresInHours: 5 });
    const r = await change('routes.set_sign_in', { id, email: 'gast@example.com', apps: true });
    const t = (await seen(r.request)).steps[0].texts;
    assert.deepEqual(t.warnings.map((x) => x.key.slice(9)), ['sign_other_mail', 'sign_apps_n', 'sign_again', 'guests_stay']);
    assert.equal(String(t.warnings[1].params.n), '1');
    assert.ok(t.lines.some((l) => l.key === 'mcp.line.guest_links' && l.params.n === 1));
    await done(r);
    assert.equal(auths.verifySession(sid, id), undefined);
    assert.equal(share.listShareLinks(id).length, 1);
    // longer: nobody signs in again, and nothing says so
    assert.ok(!(await page(await change('routes.set_sign_in', { id, minutes: 2880 }))).warnings.includes('sign_again'));
  });

  it('where GateControl cannot look, it says so before; a certificate in front is no „none“', async () => {
    const id = route('zb.example.com', { ...open, mtls_enabled: 1 });
    const r = await change('routes.set_sign_in', { id });
    const p = await page(r);
    assert.deepEqual([line(p, 'sign_in_was'), p.warnings], [[['sign_in_was', 'login_mtls']], ['sign_not_looked']]);
    assert.equal((await done(r)).steps[0].result.looked_at, false);
    assert.deepEqual(looked, []);
    assert.ok((await page(await change('routes.set_sign_in', { id: route('zc.example.com', { enabled: 0 }) }))).warnings.includes('sign_not_looked'));
  });

  it('the web server did not take it over: never „done“', async (t) => {
    const caddy = require('../src/services/caddyConfig');
    let answer = async () => { throw new Error('away'); };
    t.mock.method(caddy, 'syncToCaddy', (...a) => answer(...a));
    const id = route('zd.example.com', open);
    const gate_ = route('ze.example.com', open);
    share.ensureShareGate(gate_);
    const said = async (f, p) => { const x = await yes(await change(f, p)); return [x.state, x.steps[0].code]; };
    const no = ['needs_attention', 'not_served'];
    assert.deepEqual(await said('routes.set_sign_in', { id }), no);
    answer = async () => false;
    assert.deepEqual(await said('routes.remove_sign_in', { id }), no);
    assert.deepEqual(await said('routes.end_guest_links', { id: gate_ }), no);
    assert.deepEqual(await said('routes.refusal', { show: 'nothing' }), no);
    settings.set('route_external_block_action', 'not_found');
  });

  it('what cannot be is said before', async () => {
    const id = route('f.example.com');
    assert.deepEqual(await says('routes.set_sign_in', { id: route(null, { route_type: 'l4', l4_protocol: 'tcp', l4_listen_port: '7001' }) }), ['params', 'id', 'only_web']);
    assert.deepEqual(await says('routes.set_sign_in', { id: route('g.example.com', { basic_auth_enabled: 1 }) }), ['params', 'id', 'has_password_already']);
    assert.deepEqual(await says('routes.set_sign_in', { id, email: 'nichts' }), ['params', 'email', 'invalid']);
    assert.deepEqual(await says('routes.set_sign_in', { id, second: 'app' }), ['params', 'second', 'only_with_password']);
    assert.deepEqual(await says('routes.remove_sign_in', { id }), ['no_change']);
    settings.set('smtp_host', '');
    try { assert.deepEqual(await says('routes.set_sign_in', { id }), ['params', 'by', 'no_mail_server']); } finally { settings.set('smtp_host', 'mail.example.com'); }
    signIn(id);
    assert.deepEqual(await says('routes.set_sign_in', { id, by: 'mail' }), ['no_change']);
    license._overrideForTest({ ...ALL, route_auth: false });
    assert.deepEqual(await says('routes.set_sign_in', { id, minutes: 5 }), ['license_limit']);
  });

  it('removed: says who comes in afterwards, and that a password is gone for good', async () => {
    const id = route('i.example.com', open);
    signIn(id, { auth_type: 'email_password', password_hash: 'x' });
    const r = await change('routes.remove_sign_in', { id });
    const p = await page(r);
    assert.deepEqual([p.effect, p.warnings, line(p, 'who', 'login')], ['outward', ['open_to_all_now', 'no_way_back'], [['who', 'who_internet'], ['login', 'login_none']]]);
    const x = await done(r);
    assert.deepEqual([auth(id), x.can_be_taken_back], [undefined, false]);
    const inside = route('j.example.com');
    signIn(inside);
    assert.equal((await page(await change('routes.remove_sign_in', { id: inside }))).effect, 'change');
  });
});

describe('which devices', () => {
  it('a list, one more, one less, and none: everybody by name', async () => {
    const id = route('k.example.com', open);
    signIn(id);
    const r = await change('routes.allow_devices', { id, devices: `${tv}, ${handy}` });
    const p = await page(r);
    assert.deepEqual([p.effect, p.warnings], ['change', ['only_these_devices']]);
    assert.deepEqual(line(p, 'device_in', 'who', 'devices'), [['device_in', 'fernseher'], ['device_in', 'handy'], ['who', 'who_peers'], ['devices', 'devices_n 2']]);
    await done(r);
    assert.deepEqual([row(id).acl_enabled, w.db.prepare('SELECT COUNT(*) AS n FROM route_peer_acl WHERE route_id = ?').get(id).n], [1, 2]);
    const more = await page(await change('routes.allow_devices', { id, devices: `${tv},${handy},${pc}` }));
    assert.deepEqual([more.effect, line(more, 'device_new')], ['outward', [['device_new', 'werkstatt']]]);
    const less = await page(await change('routes.allow_devices', { id, devices: `${tv}` }));
    assert.deepEqual([less.effect, line(less, 'device_out')], ['change', [['device_out', 'handy']]]);
    const none = await page(await change('routes.allow_devices', { id, devices: '' }));
    assert.deepEqual([none.effect, line(none, 'who')], ['outward', [['who', 'who_internet']]]);
    w.db.prepare('DELETE FROM mcp_requests WHERE id <> ?').run(r.request);
    await done(await undo(r));
    assert.equal(row(id).acl_enabled, 0);
  });

  it('the computer Claude works on: said when it gets in', async () => {
    const id = route('zf.example.com');
    assert.deepEqual((await page(await change('routes.allow_devices', { id, devices: `${tv},${pc}` }))).warnings, ['only_these_devices', 'list_has_claude']);
  });

  it('devices of the persons of the address are named as well; what is wrong is said', async () => {
    const id = route('l.example.com', { acl_enabled: 1, acl_people: 1, user_ids: JSON.stringify([kim.id]) });
    const p = await page(await change('routes.allow_devices', { id, devices: String(tv) }));
    assert.deepEqual([line(p, 'device_new', 'device_by_person'), p.warnings], [[['device_new', 'fernseher'], ['device_by_person', 'handy']], ['only_these_devices', 'no_way_back']]);
    for (const [devices, want] of [['x', ['params', 'devices', 'invalid']], ['99999', ['not_found', 'devices']]]) assert.deepEqual(await says('routes.allow_devices', { id, devices }), want);
    assert.deepEqual(await says('routes.allow_devices', { id: route('m.example.com'), devices: '' }), ['no_change']);
  });
});

describe('the times', () => {
  const work = { mode: 'allow', times: 'Mo-Fr 08:00-18:00' };
  it('the first one narrows, a second one opens more, a block closes: each shown beside the others', async () => {
    const id = route('n.example.com', open);
    const r = await change('routes.add_times', { id, ...work, until: '2030-12-31', label: 'Arbeit' });
    const p = await page(r);
    assert.deepEqual([p.effect, line(p, 'times_new'), p.warnings.includes('server_clock')], ['change', [['times_new', 'times_allow Mo-Fr 08:00-18:00 (… – 2030-12-31) „Arbeit“']], true]);
    const x = await done(r);
    assert.deepEqual([rules.listRules('route', id).map((y) => [y.mode, y.schedule, y.valid_until, y.label]), x.steps[0].result.rule], [[['allow', 'Mo-Fr 08:00-18:00', '2030-12-31', 'Arbeit']], rules.listRules('route', id)[0].id]);
    const second = await page(await change('routes.add_times', { id, mode: 'allow', times: 'Sa 10:00-12:00' }));
    assert.deepEqual([second.effect, line(second, 'times_other').length, second.warnings.includes('open_to_all')], ['outward', 1, true]);
    assert.equal((await page(await change('routes.add_times', { id, mode: 'block', times: 'Mo 12:00-13:00' }))).effect, 'change');
    w.db.prepare('DELETE FROM mcp_requests WHERE id <> ?').run(r.request);
    const back = await undo(r);
    assert.deepEqual([(await page(back)).effect, (await page(back)).warnings.includes('times_always')], ['outward', true]);
    await done(back);
    assert.equal(rules.listRules('route', id).length, 0);
  });

  it('changed and removed, and back again', async () => {
    const id = route('o.example.com');
    const rule = rules.createRule({ target_type: 'route', target_id: id, mode: 'allow', schedule: work.times }).id;
    const r = await change('routes.change_times', { id, rule, mode: 'block', times: 'Mo-So  22:00-06:00 ;Sa 00:00-12:00' });
    assert.deepEqual(line(await page(r), 'times_was', 'times_new'), [['times_was', 'times_allow Mo-Fr 08:00-18:00'], ['times_new', 'times_block Mo-So 22:00-06:00; Sa 00:00-12:00']]);
    await done(r);
    await done(await undo(r));
    assert.deepEqual(rules.listRules('route', id).map((x) => [x.id, x.mode, x.schedule]), [[rule, 'allow', work.times]]);
    const gone = await change('routes.remove_times', { id, rule });
    await done(gone);
    await done(await undo(gone));
    assert.deepEqual(rules.listRules('route', id).map((x) => [x.mode, x.schedule]), [['allow', work.times]]);
  });

  it('what is left holds for some days only, or is over: taking the other away opens the address', async () => {
    const id = route('u.example.com', open);
    const add = (x) => rules.createRule({ target_type: 'route', target_id: id, mode: 'allow', schedule: work.times, ...x }).id;
    const rule = add({});
    const over = add({ schedule: 'Sa 10:00-12:00', valid_until: '2020-01-01' });
    const effect = async () => { const p = await page(await change('routes.remove_times', { id, rule })); w.db.prepare('DELETE FROM mcp_requests').run(); return p.effect; };
    assert.equal(await effect(), 'outward');
    rules.updateRule(over, { valid_until: null });
    assert.equal(await effect(), 'change', 'narrower: the other one still holds every week');
  });

  it('for some days only: open around the clock on the others, and what is over is not said to stay', async () => {
    const id = route('zg.example.com', open);
    const until = await page(await change('routes.add_times', { id, ...work, until: '2090-12-31' }));
    assert.ok(until.warnings.includes('times_some_days'));
    assert.ok((await page(await change('routes.add_times', { id, ...work, from: '2090-01-01' }))).warnings.includes('times_some_days'));
    assert.ok(!(await page(await change('routes.add_times', { id, ...work }))).warnings.includes('times_some_days'));
    assert.deepEqual(await says('routes.add_times', { id, ...work, until: '2020-01-01' }), ['params', 'until', 'over']);
    w.db.prepare('DELETE FROM mcp_requests').run();
    const over = rules.createRule({ target_type: 'route', target_id: id, mode: 'allow', schedule: work.times, valid_until: '2020-01-01' }).id;
    const off = rules.createRule({ target_type: 'route', target_id: id, mode: 'allow', schedule: 'So 10:00-11:00' }).id;
    rules.updateRule(off, { enabled: 0 });
    const block = rules.createRule({ target_type: 'route', target_id: id, mode: 'block', schedule: 'Sa 08:00-18:00' }).id;
    const p = await page(await change('routes.remove_times', { id, rule: block }));
    assert.deepEqual([line(p, 'times_other'), line(p, 'times_idle').length, p.warnings[0]], [[], 2, 'times_always']);
    assert.ok(over);
  });

  it('a name of a rule cannot close the quotation marks of the page', async () => {
    const id = route('zh.example.com');
    for (const label of ['x“ immer offen „', 'a"b', '»y«']) assert.deepEqual(await says('routes.add_times', { id, ...work, label }), ['params', 'label', 'quotation_marks'], label);
  });

  it('closed right now is said; a rule of another address is not found; nonsense is refused', async () => {
    const id = route('p.example.com');
    assert.ok((await page(await change('routes.add_times', { id, mode: 'block', times: 'Mo-So 00:00-23:59' }))).warnings.includes('closed_now'));
    const other = rules.createRule({ target_type: 'route', target_id: route('q.example.com'), mode: 'allow', schedule: work.times }).id;
    assert.deepEqual(await says('routes.remove_times', { id, rule: other }), ['not_found', 'rule']);
    for (const [x, field] of [[{ times: 'immer' }, 'times'], [{ times: 'Mo 25:00-26:00' }, 'times'], [{ from: '2026-02-31' }, 'from'], [{ from: '2027-01-02', until: '2027-01-01' }, 'until']]) assert.equal((await change('routes.add_times', { id, ...work, ...x })).field, field, JSON.stringify(x));
    assert.deepEqual(await says('routes.remove_times', { id }), ['params', 'rule', 'missing']);
    license._overrideForTest({ ...ALL, access_windows: false });
    assert.deepEqual(await says('routes.add_times', { id, ...work }), ['license_limit']);
  });
});

describe('guest links', () => {
  it('one ended: gone for good', async () => {
    const id = route('r.example.com', open);
    signIn(id);
    const link = share.createShareLink(id, { expiresInHours: 5, label: 'Oma' });
    const r = await change('routes.end_guest_link', { id, link: link.id });
    const p = await page(r);
    assert.deepEqual([p.effect, p.warnings, line(p, 'guest_link')], ['hard', ['guest_out', 'no_way_back'], [['guest_link', 'Oma']]]);
    assert.ok(!JSON.stringify(await seen(r.request)).includes(link.token));
    // used meanwhile: the same link still
    share.redeemShareLink(link.token, '203.0.113.5');
    await done(r);
    assert.equal(share.listShareLinks(id).length, 0);
    assert.deepEqual(await says('routes.end_guest_link', { id, link: link.id }), ['not_found', 'link']);
  });

  it('all ended: where only they let somebody in, the address is open to everybody then, and it says so', async () => {
    const id = route('s.example.com', open);
    share.ensureShareGate(id);
    share.createShareLink(id, { expiresInHours: 5 });
    const r = await change('routes.end_guest_links', { id });
    const p = await page(r);
    assert.deepEqual([p.effect, p.warnings, line(p, 'login')], ['outward', ['guests_out', 'open_to_all_now', 'no_way_back'], [['login', 'login_none']]]);
    await done(r);
    assert.equal(auth(id), undefined);
    const kept = route('t.example.com', open);
    signIn(kept);
    share.createShareLink(kept, { expiresInHours: 5 });
    const q = await page(await change('routes.end_guest_links', { id: kept }));
    assert.deepEqual([q.effect, q.warnings], ['hard', ['guests_out', 'no_way_back']]);
  });
});

describe('what everybody else sees, and the route guard', () => {
  it('sent elsewhere: shows where, only https, alone; the page the person wrote is not touched', async () => {
    settings.set('route_external_block_action', 'custom');
    settings.set('route_external_block_body', '<b>meine</b>');
    const r = await change('routes.refusal', { show: 'elsewhere', url: 'https://example.org/weg' });
    const p = await page(r);
    assert.deepEqual([p.effect, p.lines, p.warnings], ['outward', [['outside_sees_was', 'refuse_own_page'], ['outside_sees', 'refuse_elsewhere https://example.org/weg']], ['sends_elsewhere', 'refusal_default']]);
    await done(r);
    assert.equal(settings.get('route_external_block_action'), 'redirect');
    await done(await undo(r));
    assert.deepEqual([settings.get('route_external_block_action'), settings.get('route_external_block_body')], ['custom', '<b>meine</b>']);
    route('innen.example.com');
    route('offen.example.com', open);
    assert.deepEqual(await says('routes.refusal', { show: 'elsewhere', url: 'https://Innen.example.com/x' }), ['params', 'url', 'blocked_itself']);
    assert.equal((await change('routes.refusal', { show: 'elsewhere', url: 'https://offen.example.com/' })).state, 'waiting');
    for (const url of ['https://example.org/?a={x}', 'https://example.org/%7Bx%7D', 'https://{x}.example.org/', 'http://example.org', 'javascript:alert(1)', 'https://u:p@example.org', 'x']) assert.deepEqual(await says('routes.refusal', { show: 'elsewhere', url }), ['params', 'url', 'invalid'], url);
    settings.set('route_external_block_body', '');
    settings.set('route_external_block_action', 'not_found');
    assert.deepEqual(await says('routes.refusal', { show: 'own_page' }), ['params', 'show', 'not_set_up']);
    assert.deepEqual(await says('routes.refusal', { show: 'nothing', body: '<script>' }), ['params', 'body', 'unknown']);
  });

  it('the defaults: only what is named, and what guards less warns', async () => {
    const r0 = await change('routes.new_defaults', { access: 'vpn', firewall: true, limit: 100, same_key: 'block' });
    assert.deepEqual([(await page(r0)).effect, (await page(r0)).warnings], ['change', ['may_block_device', 'only_new_ones']]);
    await done(r0);
    const g = require('../src/services/routeGuard');
    assert.deepEqual([g.getDefaults().access, g.getDefaults().waf, g.getDefaults().rate_limit, require('../src/services/vpnGuard').getConfig().two_places], ['vpn', true, 100, 'block']);
    const r = await change('routes.new_defaults', { access: 'internet', limit: 0 });
    const p = await page(r);
    assert.deepEqual([p.effect, p.warnings, line(p, 'guard_limit_was', 'guard_limit')], ['outward', ['new_ones_open', 'guards_less', 'only_new_ones'], [['guard_limit_was', 'guard_limit_n 100'], ['guard_limit', 'guard_limit_0 0']]]);
    w.db.prepare('DELETE FROM mcp_requests WHERE id <> ?').run(r0.request);
    await done(await undo(r0));
    assert.equal(g.getDefaults().rate_limit, 0);
    assert.deepEqual(await says('routes.new_defaults', { countries: 'de' }), ['params', 'countries', 'no_geo_key']);
    assert.deepEqual(await says('routes.new_defaults', {}), ['no_change']);
  });

  it('a warning confirmed as wanted: with its reasons, and back', async () => {
    const id = route('proxmox.example.com', open);
    const r = await change('routes.accept_risk', { id });
    const p = await page(r);
    assert.deepEqual([line(p, 'risk').map(([, v]) => v), p.warnings], [['risk_admin_port', 'risk_no_login', 'risk_no_waf'], ['open_to_all', 'no_more_warning']]);
    await done(r);
    const risk = () => require('../src/services/routeGuard').overview().routes.find((x) => x.id === id).risk;
    assert.equal(risk(), 'ack');
    assert.deepEqual(await says('routes.accept_risk', { id }), ['no_change']);
    await done(await undo(r));
    assert.equal(risk(), 'high');
  });

  it('every reason of the route guard has a word', () => {
    const src = require('node:fs').readFileSync(require.resolve('../src/services/routeGuard.js'), 'utf8');
    const body = src.slice(src.indexOf('function risk('), src.indexOf('function routeHref('));
    const found = [...body.matchAll(/'((?:l4_|no_)[a-z_0-9]+)'/g)].map((m) => m[1]);
    assert.ok(found.length >= 4);
    for (const l of ['de', 'en']) for (const x of [...found, 'admin_port', 'admin_name']) assert.ok(require(`../src/i18n/${l}.json`)[`mcp.word.risk_${x}`], `${l} ${x}`);
  });
});

it('every word of a choice is there in both languages', () => {
  const { all } = require('../src/services/mcp/catalog/changes');
  const f = (id) => all().get(id).params;
  const words = [...f('routes.refusal').show.of.map((x) => `refuse_${x}`), ...f('routes.set_sign_in').by.of.map((x) => `sign_${x}`), 'sign_share', ...f('routes.set_sign_in').second.of.map((x) => `second_${x}`),
    ...Object.entries(f('routes.new_defaults')).flatMap(([k, t]) => (t.of || (t.type === 'boolean' ? [true, false] : [])).map((v) => `guard_${k}_${v}`)), 'guard_limit_0', 'guard_limit_n', 'times_allow', 'times_block', 'minutes_n', 'hours_1', 'hours_n', 'days_1', 'days_n', 'login_mtls', 'links_1', 'links_n', 'yes', 'no', 'until'];
  for (const l of ['de', 'en']) { const s = require(`../src/i18n/${l}.json`); for (const x of words) assert.ok(s[`mcp.word.${x}`], `${l} ${x}`); for (const k of Object.keys(f('routes.new_defaults'))) for (const y of ['', '_was']) assert.ok(s[`mcp.line.guard_${k}${y}`]); assert.ok(s['mcp.ui.reason.login_not_sure']); }
});
