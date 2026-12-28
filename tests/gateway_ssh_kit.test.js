'use strict';

// „Fernwartung per SSH“ in the browser (docs/feature-gateway-ssh.md): the pure rules of the cards (public/js/gateway-ssh-kit.js)
// and the pages — the section Einstellungen › Fernwartung per SSH, the card on the gateway page, the choice in step 2 of
// the Pi assistant (default „Kein SSH“, own key in #gwz-ssh as before), the texts of both languages, the terminal page of
// the core with its own texts. No secret and no address in any of them.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const K = require('../public/js/gateway-ssh-kit');
const { setup, teardown } = require('./helpers/setup');

const ROOT = path.join(__dirname, '..');
const de = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/i18n/de.json'), 'utf8'));
const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/i18n/en.json'), 'utf8'));

const base = { allowed: true, key: { fingerprint: 'SHA256:' + 'A'.repeat(43), readable: true, rotating: false }, mode: 'auto', enabled: true, online: true, user: 'gcadmin', reported: { state: 'active', listen: 'vpn', applied: ['current'] }, hostKey: { alg: 'ssh-ed25519', fingerprint: 'SHA256:' + 'B'.repeat(43), source: 'gateway' }, lastSession: null };

describe('gateway-ssh-kit: what the card says', () => {
  it('state in the order update → not allowed → no key → unreadable → manual → off → error/active/pending', () => {
    assert.equal(K.cardState(null).kind, 'loading');
    assert.equal(K.cardState({ ...base, mode: 'update', allowed: false }).kind, 'update');
    assert.equal(K.cardState({ ...base, allowed: false }).kind, 'not_allowed');
    assert.equal(K.cardState({ ...base, key: null }).kind, 'no_key');
    assert.equal(K.cardState({ ...base, key: { ...base.key, readable: false } }).kind, 'unreadable');
    assert.equal(K.cardState({ ...base, mode: 'manual' }).kind, 'manual');
    assert.equal(K.cardState({ ...base, mode: 'manual', enabled: false }).kind, 'manual_off');
    assert.equal(K.cardState({ ...base, enabled: false }).kind, 'off');
    assert.equal(K.cardState({ ...base, reported: { state: 'error' } }).kind, 'error');
    assert.equal(K.cardState(base).kind, 'active');
    assert.equal(K.cardState({ ...base, reported: null }).kind, 'pending');
  });

  it('facts: status, key, host key with its source, access (VPN only / also LAN), last session with its recording', () => {
    const f = K.facts({ ...base, lastSession: { startedAt: '2026-03-14T10:12:00Z', durationSeconds: 720, user: 'admin', recordingId: 'rr_' + 'a'.repeat(32) } });
    const by = (k) => f.find((x) => x.key === k);
    assert.equal(by('gwp.ssh.fact.status').valueKey, 'gwp.ssh.fact.status_on');
    assert.equal(by('gwp.ssh.fact.key').params.fp, base.key.fingerprint);
    assert.equal(by('gwp.ssh.fact.host_key').valueKey, 'gwp.ssh.fact.host_key_gateway');
    assert.equal(by('gwp.ssh.fact.access').valueKey, 'gwp.ssh.fact.access_tunnel');
    assert.deepEqual(by('gwp.ssh.fact.last').duration, { key: 'gwp.ssh.dur.min', params: { min: 12 } });
    assert.equal(by('gwp.ssh.fact.last').recordingId, 'rr_' + 'a'.repeat(32));
    assert.equal(K.facts({ ...base, reported: { ...base.reported, listen: 'all' } }).find((x) => x.key === 'gwp.ssh.fact.access').valueKey, 'gwp.ssh.fact.access_tunnel_lan');
    assert.equal(K.facts({ ...base, hostKey: null }).find((x) => x.key === 'gwp.ssh.fact.host_key').valueKey, 'gwp.ssh.fact.host_key_waiting');
    assert.equal(K.facts({ ...base, reported: { state: 'error', error: 'listen_missing' } })[0].valueKey, 'gwp.ssh.err_gw.listen_missing');
    assert.equal(K.facts({ ...base, reported: null, online: false })[0].valueKey, 'gwp.ssh.fact.status_offline');
    assert.deepEqual(K.durationText(3900), { key: 'gwp.ssh.dur.h_min', params: { h: 1, min: 5 } });
    assert.deepEqual(K.facts({ ...base, key: null }), []);
  });

  it('confirmation: passkey before 2FA before password; error keys; account names', () => {
    assert.equal(K.confirmMethod({ passkey: true, totp: true }), 'passkey');
    assert.equal(K.confirmMethod({ passkey: false, totp: true }), 'totp');
    assert.equal(K.confirmMethod({ passkey: false, totp: false, password: true, none: true }), 'none');
    assert.equal(K.confirmMethod({}), 'password');
    assert.equal(K.errorKey('reauth_failed'), 'gwp.ssh.err.reauth_failed');
    assert.equal(K.errorKey('<x>'), 'gwp.ssh.err.generic');
    assert.equal(K.userOk('admin'), true);
    assert.equal(K.userOk('ad min'), false);
    assert.equal(K.userOk('a;rm -rf /'), false);
    assert.equal(K.usageTone('confirmed'), 'green');
    assert.equal(K.usageTone('line_present'), 'red');
  });

  it('every text the kit and the scripts use exists in both languages', () => {
    const used = new Set();
    for (const f of ['public/js/gateway-ssh.js', 'public/js/gateway-ssh-kit.js', 'public/js/gateway-ssh-choice.js', 'public/js/settings-gateway-ssh.js',
      'templates/aurora/partials/gateway-ssh-choice.njk', 'templates/aurora/pages/settings.njk', 'templates/aurora/pages/remote-term.njk']) {
      const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
      for (const m of src.matchAll(/['"]((?:gwp\.ssh|st\.gssh|remote\.term\.gw_(?:err|exit|head))\.?[a-z0-9_.]*)['"]/g)) {
        if (!/\.$/.test(m[1])) used.add(m[1]);
      }
    }
    for (const code of K.ERRORS) used.add('gwp.ssh.err.' + code);
    for (const k of ['gwp.ssh.state.loading', 'gwp.ssh.state.update', 'gwp.ssh.state.not_allowed', 'gwp.ssh.state.no_key', 'gwp.ssh.state.unreadable', 'gwp.ssh.state.manual', 'gwp.ssh.state.off', 'gwp.ssh.state.error', 'gwp.ssh.state.active', 'gwp.ssh.state.pending']) used.add(k);
    for (const s of ['confirmed', 'waiting', 'offline', 'old', 'manual', 'update', 'line_present']) used.add('st.gssh.gw_' + s);
    // version 11: the states of every target, the groups, the reasons (settings-gateway-ssh.js)
    for (const s of ['confirmed', 'waiting', 'offline', 'old', 'missing', 'error', 'update', 'manual', 'line_present', 'pending']) used.add('st.gssh.st_' + s);
    for (const g of ['gateways', 'agents', 'devices']) used.add('st.gssh.group_' + g);
    for (const g of ['gateway', 'agent', 'device']) used.add('st.gssh.group1_' + g);
    for (const w of ['auth_failed', 'unreachable', 'timeout', 'host_key_unpinned', 'host_key_mismatch', 'key_test_failed', 'write_failed', 'not_posix', 'old_key', 'gateway_gone', 'switched_off', 'no_address', 'no_key', 'failed']) used.add('st.gssh.why.' + w);
    // prefixes the scripts complete at run time (gwp.ssh.mode.manual_<docker|synology>, st.gssh.gw_<state>, …) are no keys
    const DYNAMIC = new Set(['gwp.ssh.mode.manual_', 'gwp.ssh.fact.host_key_', 'st.gssh.gw_', 'st.gssh.err', 'gwp.ssh.err', 'gwp.ssh.err_gw', 'remote.term.gw_err', 'remote.term.gw_exit',
      'st.gssh.st_', 'st.gssh.group_', 'st.gssh.group1_']);
    const missing = [...used].filter((k) => !DYNAMIC.has(k) && (!(k in de) || !(k in en)));
    assert.deepEqual(missing, []);
    for (const m of ['docker', 'synology']) assert.ok(('gwp.ssh.mode.manual_' + m) in de);
    for (const k of Object.keys(de)) if (k.startsWith('gwp.ssh.') || k.startsWith('st.gssh.')) assert.ok(k in en, 'en: ' + k);
    // no address, no key material in the texts
    for (const [k, v] of Object.entries(de)) if (k.startsWith('gwp.ssh.') || k.startsWith('st.gssh.')) assert.ok(!/\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(v) && !/AAAA/.test(v), k);
  });
});

describe('pages', () => {
  let agent;
  before(async () => { ({ agent } = await setup()); });
  after(() => teardown());

  it('Einstellungen › Fernwartung per SSH: its own section in „Sicherheit“, off by default', async () => {
    const r = await agent.get('/settings/fernwartung').expect(200);
    assert.ok(r.text.includes('id="gssh-card"'));
    assert.ok(r.text.includes('id="gssh-enabled"'));
    assert.ok(r.text.includes('/js/settings-gateway-ssh.js'));
    assert.ok(r.text.includes('href="/settings/fernwartung"'), 'in the menu');
    assert.ok(r.text.includes('GC_ENCRYPTION_KEY'), 'the backup hint');
    assert.ok(require('../public/js/settings-ui').SECTIONS.includes('fernwartung'));
  });

  it('Gateways: the card script, the assistant\'s choice (default „Kein SSH“, own key keeps #gwz-ssh), the texts', async () => {
    const r = await agent.get('/gateways').expect(200);
    for (const s of ['/js/gateway-ssh-kit.js', '/js/gateway-ssh.js', '/js/gateway-ssh-choice.js', '/js/webauthn.js']) assert.ok(r.text.includes(s), s);
    assert.ok(/<input type="radio" name="gwz-sshc" value="none" id="gwz-sshc-none" checked>/.test(r.text), 'Kein SSH is the default');
    assert.ok(r.text.includes('value="gatecontrol"') && r.text.includes('value="own"'));
    assert.ok(r.text.includes('id="gwz-ssh"') && r.text.includes('id="gwz-ssh-err"'), 'the own key field of the assistant stays');
    const island = r.text.match(/id="gwiz-i18n"[^>]*>([^<]*)</)[1];
    assert.ok(island.includes('gwp.ssh.wiz.gc') && island.includes('gwp.ssh.open'), 'texts on the page');
    // the features tab mounts the card
    assert.ok(fs.readFileSync(path.join(ROOT, 'public/js/gateway-net.js'), 'utf8').includes('window.GCGatewaySsh.card(g)'));
  });
});
