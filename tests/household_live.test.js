'use strict';

// Live notices on a household TV while a person is signed in (services/notify/householdLive.js): the person's new
// mails and chat messages appear on that TV's push stream as `event: household_notice` (sender and subject / short
// text only), never stored or replayed, never without a session, gone with the session; the plugins' realtime events
// of Mail and the messenger follow the person onto the TV.

const crypto = require('node:crypto');
process.env.GC_ENCRYPTION_KEY = process.env.GC_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const supertest = require('supertest');
const { setup, teardown } = require('./helpers/setup');
const H = require('./helpers/notify');

const CLIENT = '/api/v1/client';
const MAIL = 'plugin:gatecontrol-mail:mail';
const CHAT = 'plugin:gatecontrol-messenger:message';

let app, server, port, stream, hub, household, signin, events;

const as = (dev, method, p, session) => {
  const r = supertest(app)[method](CLIENT + p).set('X-API-Token', dev.raw);
  return session ? r.set('X-GC-Session', session) : r;
};

function householdTv(name, setUpBy) {
  const tv = H.makeDevice(setUpBy, { name, platform: 'android-tv', scopes: ['client', 'client:dns'] });
  household.convert(tv.tokenId, { reason: 'pairing' });
  return tv;
}

function person(name) {
  const uid = H.makeUser(name);
  const phone = H.makeDevice(uid, { name: `${name}-phone`, scopes: ['client'] });
  return { uid, phone };
}

async function signInWithPhone(tv, phone) {
  const s = (await as(tv, 'post', '/household/signin/start').send({}).expect(201)).body;
  await as(phone, 'post', '/household/signin/approve').send({ signinId: s.signinId }).expect(200);
  return (await as(tv, 'post', '/household/signin/poll').send({ signinId: s.signinId, pollSecret: s.pollSecret }).expect(200)).body.session;
}

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
const sessionRow = (value) => H.db().prepare('SELECT * FROM household_sessions WHERE hash = ?').get(sha(value));

/** A plugin push to `users` as gc.notify sends it (rule-free, like a chat topic). */
function push(topic, users, { title = 'Mila', body = 'Treffen morgen', data = null } = {}) {
  return hub.publish({
    eventId: topic, eventType: 'plugin_notice', topic, source: `plugin:${topic.split(':')[1]}`, priority: 'normal',
    title, body, data: data || { mail: { messageId: 7 } }, collapseKey: null, target: { type: 'users', ids: users },
    kind: topic === CHAT ? 'message' : null,
  }, { rule: null, route: { users } });
}

async function openTv(tv) {
  const s = await H.openStream(port, tv.raw, { headers: { 'X-Client-Platform': 'android-tv' } });
  assert.equal(s.status, 200);
  await s.waitFor((e) => e.event === 'hello');
  return s;
}

const notices = (s) => s.events.filter((e) => e.event === 'household_notice');

before(async () => {
  ({ app } = await setup());
  server = app.listen(0);
  port = server.address().port;
  stream = require('../src/services/notify/stream');
  hub = require('../src/services/notify/hub');
  household = require('../src/services/household');
  signin = require('../src/services/householdSignin');
  events = require('../src/services/plugins/events');
  require('../src/services/settings').set(household.SETTING_TV, '1');
});
after(() => { stream._resetForTest(); server.close(); teardown(); });
beforeEach(() => { stream._resetForTest(); signin._resetForTest(); events._resetForTest(); });

describe('live notices on a household TV', () => {
  it('nobody signed in: no notice, the TV gets no delivery', async () => {
    const { uid, phone } = person('live-leer');
    const tv = householdTv('Live-TV-1', uid);
    const s = await openTv(tv);
    try {
      const r = push(MAIL, [uid]);
      await H.sleep(150);
      assert.deepEqual(notices(s), []);
      const to = H.deliveries(r.id).map((d) => d.token_id);
      assert.ok(to.includes(phone.tokenId));
      assert.equal(to.includes(tv.tokenId), false);
    } finally { s.close(); }
  });

  it('signed in: the person\'s new mail and chat message appear live — sender and subject only, bound to the session', async () => {
    const { uid, phone } = person('live-anna');
    const tv = householdTv('Live-TV-2', uid);
    const session = await signInWithPhone(tv, phone);
    const s = await openTv(tv);
    try {
      const r = push(MAIL, [uid], { title: 'Mila Muster', body: 'Treffen morgen' });
      const n = await s.waitFor((e) => e.event === 'household_notice');
      assert.equal(n.id, undefined, 'no SSE id: nothing to acknowledge, nothing to replay');
      assert.deepEqual(Object.keys(n.data).sort(), ['at', 'body', 'id', 'kind', 'sid', 'title']);
      assert.equal(n.data.kind, 'mail');
      assert.equal(n.data.title, 'Mila Muster');
      assert.equal(n.data.body, 'Treffen morgen');
      assert.equal(n.data.id, r.id);
      assert.equal(n.data.sid, sha(session).slice(0, 16));
      // never stored for the TV
      assert.equal(H.deliveries(r.id).some((d) => d.token_id === tv.tokenId), false);
      assert.equal(s.events.some((e) => e.event === 'notification'), false);

      push(CHAT, [uid], { title: 'Ben', body: 'Bin gleich da\nbis dann', data: { conversationId: 3, actions: [{ type: 'reply' }] } });
      const c = await s.waitFor((e) => e.event === 'household_notice' && e.data.kind === 'chat');
      assert.equal(c.data.title, 'Ben');
      assert.equal(c.data.body, 'Bin gleich da bis dann');
      assert.equal(c.data.data, undefined);
    } finally { s.close(); }
  });

  it('a long text is cut like a phone preview', async () => {
    const { uid, phone } = person('live-lang');
    const tv = householdTv('Live-TV-3', uid);
    await signInWithPhone(tv, phone);
    const s = await openTv(tv);
    try {
      push(MAIL, [uid], { body: 'x'.repeat(900) });
      const n = await s.waitFor((e) => e.event === 'household_notice');
      assert.equal(n.data.body.length, 160);
      assert.ok(n.data.body.endsWith('…'));
    } finally { s.close(); }
  });

  it('only the signed-in person, only mail and chat messages, not when the person switched the topic off', async () => {
    const { uid, phone } = person('live-dora');
    const { uid: other } = person('live-fremd');
    const tv = householdTv('Live-TV-4', uid);
    await signInWithPhone(tv, phone);
    const s = await openTv(tv);
    try {
      push(MAIL, [other]);
      push('plugin:gatecontrol-mail:calendar_reminder', [uid]);
      push('plugin:gatecontrol-messenger:status', [uid]);
      H.db().prepare('INSERT INTO notify_subscriptions (user_id, topic, enabled) VALUES (?, ?, 0)').run(uid, CHAT);
      push(CHAT, [uid]);
      await H.sleep(150);
      assert.deepEqual(notices(s), []);
    } finally {
      H.db().prepare('DELETE FROM notify_subscriptions WHERE user_id = ?').run(uid);
      s.close();
    }
  });

  it('the session ends: nothing more, and a reconnect replays nothing', async () => {
    const { uid, phone } = person('live-ende');
    const tv = householdTv('Live-TV-5', uid);
    const session = await signInWithPhone(tv, phone);
    let s = await openTv(tv);
    try {
      push(MAIL, [uid]);
      await s.waitFor((e) => e.event === 'household_notice');
      signin.end(sessionRow(session).id, 'button');
      await s.waitFor((e) => e.event === 'control' && e.data.type === 'household_session');
      push(MAIL, [uid]);
      await H.sleep(150);
      assert.equal(notices(s).length, 1);
    } finally { s.close(); }
    s = await openTv(tv);
    try {
      await H.sleep(100);
      assert.deepEqual(notices(s), []);
      assert.equal(s.events.some((e) => e.event === 'notification'), false);
    } finally { s.close(); }
  });

  it('an expired session (idle) reaches nothing', async () => {
    const { uid, phone } = person('live-idle');
    const tv = householdTv('Live-TV-6', uid);
    const session = await signInWithPhone(tv, phone);
    H.db().prepare('UPDATE household_sessions SET last_used_at = ? WHERE id = ?').run(Date.now() - signin.IDLE_MS - signin.IDLE_GRACE_MS - 1000, sessionRow(session).id);
    const s = await openTv(tv);
    try {
      push(MAIL, [uid]);
      await H.sleep(150);
      assert.deepEqual(notices(s), []);
    } finally { s.close(); }
  });
});

describe('quiet hours of the signed-in person', () => {
  // 22:30 UTC = 23:30 in Berlin = 07:30 (next day) in Tokyo
  const T = Date.parse('2026-11-29T22:30:00Z');
  const quiet = (uid, from, to, tz, criticalBypass = 1) => H.db().prepare(`INSERT INTO notify_user_prefs (user_id, quiet_from, quiet_to, tz, critical_bypass)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET quiet_from = excluded.quiet_from, quiet_to = excluded.quiet_to,
    tz = excluded.tz, critical_bypass = excluded.critical_bypass`).run(uid, from, to, tz, criticalBypass);

  async function signedIn(name, tvName) {
    const { uid, phone } = person(name);
    const tv = householdTv(tvName, uid);
    await signInWithPhone(tv, phone);
    return { uid, phone, s: await openTv(tv) };
  }

  beforeEach(() => { require('../src/services/notify/store')._setClock(() => T); });
  after(() => { require('../src/services/notify/store')._setClock(null); });

  it('inside the quiet hours: no notice on the TV, the phone still gets the push (silently)', async () => {
    const { uid, phone, s } = await signedIn('live-ruhe', 'Live-TV-8');
    try {
      quiet(uid, '22:00', '07:00', 'UTC');
      const r = push(MAIL, [uid]);
      push(CHAT, [uid]);
      await H.sleep(150);
      assert.deepEqual(notices(s), []);
      const d = H.deliveries(r.id).find((x) => x.token_id === phone.tokenId);
      assert.ok(d, 'the phone still gets it');
      assert.equal(d.silent, 1);
    } finally { s.close(); }
  });

  it('outside the quiet hours (or none set): the notice appears', async () => {
    const { uid, s } = await signedIn('live-wach', 'Live-TV-9');
    try {
      quiet(uid, '23:00', '06:00', 'UTC');
      push(MAIL, [uid], { title: 'Vor der Ruhezeit' });
      const n = await s.waitFor((e) => e.event === 'household_notice');
      assert.equal(n.data.title, 'Vor der Ruhezeit');
      quiet(uid, '22:00', '22:00', 'UTC'); // from = to never applies
      push(CHAT, [uid], { title: 'Ohne Ruhezeit' });
      await s.waitFor((e) => e.event === 'household_notice' && e.data.title === 'Ohne Ruhezeit');
    } finally { s.close(); }
  });

  it('the quiet hours count in the person\'s time zone', async () => {
    const { uid, s } = await signedIn('live-zone', 'Live-TV-10');
    try {
      // 06:00–08:00 in Tokyo covers 22:30 UTC — suppressed
      quiet(uid, '06:00', '08:00', 'Asia/Tokyo');
      push(MAIL, [uid], { title: 'Tokio' });
      await H.sleep(150);
      assert.deepEqual(notices(s), []);
      // the same hours in UTC do not — shown
      quiet(uid, '06:00', '08:00', 'UTC');
      push(MAIL, [uid], { title: 'UTC' });
      const n = await s.waitFor((e) => e.event === 'household_notice');
      assert.equal(n.data.title, 'UTC');
      // 23:00–23:59 in Berlin covers 23:30 local — suppressed again
      quiet(uid, '23:00', '23:59', 'Europe/Berlin');
      push(MAIL, [uid], { title: 'Berlin' });
      await H.sleep(150);
      assert.deepEqual(notices(s).map((e) => e.data.title), ['UTC']);
    } finally { s.close(); }
  });

  const critical = (uid, title) => hub.publish({
    eventId: MAIL, eventType: 'plugin_notice', topic: MAIL, source: 'plugin:gatecontrol-mail', priority: 'critical',
    title, body: 'x', data: null, collapseKey: null, target: { type: 'users', ids: [uid] }, kind: null,
  }, { rule: null, route: { users: [uid] } });

  it('a critical push stays off the TV in the quiet hours, even with "critical anyway" on; the phone rings as before', async () => {
    const { uid, phone, s } = await signedIn('live-krit', 'Live-TV-11');
    try {
      for (const bypass of [0, 1]) {
        quiet(uid, '22:00', '07:00', 'UTC', bypass);
        const r = critical(uid, `Kritisch ${bypass}`);
        const d = H.deliveries(r.id).find((x) => x.token_id === phone.tokenId);
        assert.ok(d, 'the phone still gets it');
        assert.equal(d.silent, bypass ? 0 : 1, 'the phone rings through only with critical_bypass on');
      }
      events.emit('gatecontrol-mail', { users: [uid], type: 'mail', data: { kind: 'changed' } });
      await s.waitFor((e) => e.event === 'plugin' && e.data.plugin === 'gatecontrol-mail');
      await H.sleep(150);
      assert.deepEqual(notices(s), []);
    } finally { s.close(); }
  });

  it('outside the quiet hours a critical push shows on the TV as before', async () => {
    const { uid, s } = await signedIn('live-krit-wach', 'Live-TV-12');
    try {
      quiet(uid, '23:00', '06:00', 'UTC', 1);
      critical(uid, 'Kritisch wach');
      const n = await s.waitFor((e) => e.event === 'household_notice');
      assert.equal(n.data.title, 'Kritisch wach');
    } finally { s.close(); }
  });
});

describe('realtime events of Mail and the messenger', () => {
  it('reach the TV only while the person is signed in, and only of those two plugins', async () => {
    const { uid, phone } = person('live-ev');
    const tv = householdTv('Live-TV-7', uid);
    let s = await openTv(tv);
    try {
      events.emit('gatecontrol-messenger', { users: [uid], type: 'message.new', data: { conversationId: 1 } });
      await H.sleep(100);
      assert.equal(s.events.some((e) => e.event === 'plugin'), false);
    } finally { s.close(); }

    const session = await signInWithPhone(tv, phone);
    s = await openTv(tv);
    try {
      events.emit('gatecontrol-messenger', { users: [uid], type: 'message.new', data: { conversationId: 1 } });
      events.emit('gatecontrol-mail', { users: [uid], type: 'mail', data: { kind: 'changed' } });
      events.emit('gatecontrol-notizen', { users: [uid], type: 'changed', data: null });
      await s.waitFor((e) => e.event === 'plugin' && e.data.plugin === 'gatecontrol-mail');
      const got = s.events.filter((e) => e.event === 'plugin').map((e) => `${e.data.plugin}/${e.data.type}`);
      assert.deepEqual(got, ['gatecontrol-messenger/message.new', 'gatecontrol-mail/mail']);

      signin.end(sessionRow(session).id, 'idle');
      events.emit('gatecontrol-messenger', { users: [uid], type: 'message.new', data: { conversationId: 2 } });
      await H.sleep(100);
      assert.equal(s.events.filter((e) => e.event === 'plugin').length, 2);
    } finally { s.close(); }
  });
});
