'use strict';

// A device and the access of its app belong together (docs/feature-device-access.md): what is asked before a device is
// switched off or deleted, an access revoked, an account disabled or a person deleted — and the list of accesses whose device
// is gone. Selectors, attributes and API answers; the texts are looked at for the names and numbers only.

const crypto = require('node:crypto');

module.exports = (ctx) => {
  const { BASE, step, shot } = ctx;
  const until = (page, fn, arg) => page.waitForFunction(fn, arg, { timeout: 8000 }).then(() => true, () => false);
  const withDb = (fn) => { const D = require('better-sqlite3'); const db = new D(process.env.GC_DB_PATH); db.pragma('busy_timeout = 5000'); try { return fn(db); } finally { db.close(); } };

  function seed() {
    return withDb((db) => {
      // room for these below the number of devices the licence allows, whatever the other scenarios left on
      const rest = db.prepare('SELECT id FROM peers WHERE enabled = 1').all().map((x) => x.id);
      db.prepare('UPDATE peers SET enabled = 0').run();
      const person = Number(db.prepare("INSERT INTO users (username, password_hash, display_name, role) VALUES ('e2e-sam', '!', 'Sam Beispiel', 'user')").run().lastInsertRowid);
      const peer = (name, ip, type = 'regular') => Number(db.prepare('INSERT INTO peers (name, public_key, allowed_ips, enabled, peer_type, user_id) VALUES (?, ?, ?, 1, ?, ?)').run(name, crypto.randomBytes(32).toString('base64'), `${ip}/32`, type, person).lastInsertRowid);
      const token = (name, peerId, user = person) => Number(db.prepare("INSERT INTO api_tokens (name, token_hash, scopes, user_id, peer_id, enrolled, last_used_at) VALUES (?, ?, '[\"client\"]', ?, ?, 1, datetime('now', '-3 days'))").run(name, crypto.randomBytes(32).toString('hex'), user, peerId).lastInsertRowid);
      const [phone, laptop, home, nas] = [peer('sam-handy', '10.8.0.201'), peer('sam-laptop', '10.8.0.202'), peer('sam-zuhause', '10.8.0.204', 'gateway'), peer('sam-nas', '10.8.0.203')];
      // the licence of the test allows three at a time: the fourth is on only at the end
      db.prepare('UPDATE peers SET enabled = 0 WHERE id = ?').run(nas);
      for (const [i, d] of ['bilder', 'musik'].entries()) db.prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, route_type, peer_id) VALUES (?, '10.8.0.203', ?, 1, 'http', ?)").run(`${d}.e2e-sam.example.com`, 8000 + i, nas);
      const t = { phone: token('App: sam-handy', phone), laptop: token('App: sam-laptop', laptop), gone: token('App: altes-tablet', null), gone2: token('App: alter-laptop', null, null) };
      return { rest, person, phone, laptop, nas, home, t };
    });
  }
  const on = (id) => withDb((db) => (db.prepare('SELECT enabled FROM peers WHERE id = ?').get(id) || {}).enabled === 1);
  const left = (id) => withDb((db) => !!db.prepare('SELECT 1 FROM api_tokens WHERE id = ?').get(id));
  /** the answer of the server comes after the dialog has closed */
  const soon = async (fn) => { for (let i = 0; i < 160 && !fn(); i++) await new Promise((x) => setTimeout(x, 50)); return fn(); };
  const asks = async (page) => { await page.waitForSelector('.gcd-dialog .gcd-ok', { timeout: 5000 }); return page.textContent('.gcd-dialog'); };
  const yes = async (page) => { await page.click('.gcd-dialog .gcd-ok'); await until(page, () => !document.querySelector('.gcd-dialog')); };

  return {
    async deviceaccess(page) {
      await page.context().clearCookies();
      await ctx.login(page);
      const S = seed();
      const LOST = 'fotos.e2e-sam.example.com';

      // ── Accesses without a device, and a device that is on while its account is disabled ──
      withDb((db) => db.prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(S.person));
      await page.goto(BASE + '/users');
      step('accesses without a device are pointed out', await until(page, () => !document.getElementById('us-nodev').hidden));
      await shot(page, 'device-access-hint');
      await page.click('#us-nodev-open');
      step('… and listed', await until(page, () => document.querySelectorAll('#us-nodev-list .us-orph').length >= 2));
      await shot(page, 'device-access-list');
      const before = await page.locator('#us-nodev-list .us-orph').count();
      const row = (name) => page.locator('#us-nodev-list .us-orph', { hasText: name });
      await row('altes-tablet').locator('button').nth(0).click();
      step('"all right" takes one off the list and ends nothing', await until(page, (n) => document.querySelectorAll('#us-nodev-list .us-orph').length === n - 1, before) && left(S.t.gone));
      await row('alter-laptop').locator('button').nth(1).click();
      await asks(page);
      await yes(page);
      step('"revoke" ends the other', await until(page, (n) => document.querySelectorAll('#us-nodev-list .us-orph').length === n - 2, before) && !left(S.t.gone2));

      step('devices of the disabled account are listed, the gateway is not', await page.locator(`#us-nodev-list [data-peer-id="${S.phone}"]`).count() === 1 && await page.locator(`#us-nodev-list [data-peer-id="${S.home}"]`).count() === 0);
      await page.click(`#us-nodev-list [data-peer-id="${S.phone}"] button`);
      await asks(page);
      await shot(page, 'device-access-still-on');
      await yes(page);
      step('"switch off" takes it out of the VPN and off the list', await until(page, (id) => !document.querySelector(`#us-nodev-list [data-peer-id="${id}"]`), S.phone) && await soon(() => !on(S.phone)) && on(S.laptop));
      withDb((db) => { db.prepare('UPDATE users SET enabled = 1 WHERE id = ?').run(S.person); db.prepare('UPDATE peers SET enabled = 1, off_reason = NULL WHERE id = ?').run(S.phone); });

      // ── The access of its app ended before that ended the VPN ──
      withDb((db) => { db.prepare('UPDATE peers SET client_version = NULL').run(); db.prepare("INSERT INTO activity_log (event_type, message, details, source, severity, created_at) VALUES ('token_deleted', 'x', ?, 'admin', 'warning', datetime('now', '-9 days'))").run(JSON.stringify({ peerId: S.nas })); db.prepare('UPDATE peers SET enabled = 1 WHERE id = ?').run(S.nas); });
      await page.goto(BASE + '/users');
      await until(page, () => !document.getElementById('us-nodev').hidden);
      await page.click('#us-nodev-open');
      const ended = `#us-nodev-list [data-peer-id="${S.nas}"]`;
      step('a device whose app access ended is listed, those with an access are not', await until(page, (x) => !!document.querySelector(x), ended) && await page.locator(`#us-nodev-list [data-peer-id="${S.phone}"]`).count() === 0);
      await shot(page, 'device-access-ended');
      await page.click(`${ended} .us-btn-danger`);
      await asks(page);
      await shot(page, 'device-access-ended-ask');
      await yes(page);
      step('switched off, with new keys before it is on again', await soon(() => !on(S.nas) && withDb((db) => db.prepare('SELECT new_keys FROM peers WHERE id = ?').get(S.nas).new_keys) === 1) && await until(page, (x) => !document.querySelector(x), ended));

      // ── Switching a device off asks ──
      await page.goto(BASE + '/peers');
      await page.click('#pl-view [data-view="cards"]');
      const sw = `.pl-card[data-peer-id="${S.laptop}"] [data-action="toggle"]`;
      await until(page, (s) => !!document.querySelector(s), sw);
      await page.click(sw);
      step('switching off asks, with the name of the device', /sam-laptop/.test(await asks(page)) && on(S.laptop));
      await shot(page, 'device-access-off');
      await yes(page);
      step('… then it is off, and its access is kept', await until(page, (s) => { const x = document.querySelector(s); return !!x && x.getAttribute('aria-checked') === 'false'; }, sw) && !on(S.laptop) && left(S.t.laptop));
      await page.click(sw);
      step('switching on asks nothing', await until(page, (s) => { const x = document.querySelector(s); return !!x && x.getAttribute('aria-checked') === 'true'; }, sw) && on(S.laptop));

      // ── Account disabled and enabled ──
      await page.goto(`${BASE}/users/${S.person}`);
      await until(page, () => !document.getElementById('up-toggle').disabled);
      await page.click('#up-toggle');
      await asks(page);
      await shot(page, 'device-access-account');
      await yes(page);
      await until(page, () => !document.getElementById('up-toggle').disabled);
      step('disabled: the devices are off, the gateway stays on', await soon(() => !on(S.phone) && !on(S.laptop)) && on(S.home));
      await page.click('#up-toggle');
      await asks(page);
      await yes(page);
      step('enabled: they are on again, and only they', await soon(() => on(S.phone) && on(S.laptop)) && !on(S.nas));

      // ── Access of a device revoked ──
      await page.goto(`${BASE}/users/${S.person}?tab=access`);
      const revoke = page.locator(`.us-item[data-token-id="${S.t.phone}"] .us-btn-danger`);
      step('the devices of the person can be revoked', await revoke.waitFor({ timeout: 8000 }).then(() => true, () => false));
      await revoke.click();
      await asks(page);
      await shot(page, 'device-access-revoke');
      await yes(page);
      step('revoked: the device is off as well', await soon(() => !on(S.phone) && !left(S.t.phone)) && on(S.laptop));

      // ── On again after its access ended: new keys, and it says so ──
      const key = () => withDb((db) => db.prepare('SELECT public_key FROM peers WHERE id = ?').get(S.phone).public_key);
      const was = key();
      await page.goto(BASE + '/peers');
      await page.click('#pl-view [data-view="cards"]');
      const again = `.pl-card[data-peer-id="${S.phone}"] [data-action="toggle"]`;
      await until(page, (x) => !!document.querySelector(x), again);
      await page.click(again);
      step('switching it on again asks first, for its access had ended', /sam-handy/.test(await asks(page)) && !on(S.phone));
      await shot(page, 'device-access-new-keys');
      await yes(page);
      step('… and it is on with new keys', await until(page, (x) => { const e = document.querySelector(x); return !!e && e.getAttribute('aria-checked') === 'true'; }, again) && await soon(() => on(S.phone)) && key() !== was);

      // ── A backup: what was locked since gets in again. Only asked, not put in ──
      const rule = withDb((db) => Number(db.prepare("INSERT INTO access_rules (target_type, target_id, mode, schedule, label) VALUES ('peer', ?, 'block', 'Mo 00:00-00:01', 'e2e')").run(S.nas).lastInsertRowid));
      await page.goto(BASE + '/settings/gefahr');
      await page.setInputFiles('#st-rs-file', { name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ version: 5, created_at: '2026-01-01T00:00:00.000Z', data: { peers: [{ name: 'e2e-old', public_key: 'e2e-old-key', allowed_ips: '10.8.0.240/32', enabled: 1 }], routes: [], settings: [], webhooks: [] } })) });
      await until(page, () => !document.getElementById('st-rs-go').hidden);
      step('… and that a gateway which is not in it goes, with the settings at home', /(not in the backup and is removed|steht nicht in der Sicherung)/.test(await page.textContent('#st-rs-preview')));
      step('… whose time rules find nobody in it is named', await page.$eval('.st-rules-line', (e) => /nas/i.test(e.textContent)).catch(() => false));
      await page.locator('#st-rs-preview').scrollIntoViewIfNeeded();
      await shot(page, 'device-access-backup-preview');
      await page.click('#st-rs-go');
      step('putting in a backup says that devices locked since get in again', /(locked or deleted since|gesperrte oder gelöschte Geräte)/.test(await asks(page)));
      await shot(page, 'device-access-backup');
      await page.keyboard.press('Escape');
      withDb((db) => db.prepare('DELETE FROM access_rules WHERE id = ?').run(rule));

      // ── To another person: without what it may reach ──
      const list = withDb((db) => { const r = Number(db.prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, route_type, acl_enabled) VALUES (?, '10.8.0.203', 8010, 1, 'http', 1)").run(LOST).lastInsertRowid); db.prepare('INSERT INTO route_peer_acl (route_id, peer_id) VALUES (?, ?)').run(r, S.phone); return r; });
      const listed = () => withDb((db) => db.prepare('SELECT COUNT(*) AS n FROM route_peer_acl WHERE route_id = ?').get(list).n);
      await page.goto(BASE + '/peers');
      const edit = `[data-action="edit"][data-id="${S.phone}"]:visible`;
      await page.waitForSelector(edit);
      await page.click(edit);
      await until(page, () => document.querySelectorAll('#edit-peer-owner option').length > 2);
      const other = await page.evaluate((id) => [...document.querySelectorAll('#edit-peer-owner option')].map((o) => o.value).find((v) => v && v !== String(id)), S.person);
      await page.selectOption('#edit-peer-owner', other);
      await page.click('#btn-edit-peer-submit');
      step('to another person: names the addresses it loses', !!(await asks(page)) && (await page.textContent('.gcd-detail')) === `sam-handy: ${LOST}` && listed() === 1);
      await shot(page, 'device-access-owner');
      await yes(page);
      step('… and then it is out of the list', await soon(() => listed() === 0));
      withDb((db) => { db.prepare('UPDATE peers SET user_id = ?, last_user_id = ? WHERE id = ?').run(S.person, S.person, S.phone); db.prepare('INSERT INTO route_peer_acl (route_id, peer_id) VALUES (?, ?)').run(list, S.phone); });

      // ── … and the app of the one before is still on it ──
      const stay = withDb((db) => { db.prepare('UPDATE peers SET enabled = 1, new_keys = 0, user_id = ?, last_user_id = ? WHERE id = ?').run(S.person, S.person, S.phone); db.prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, route_type, acl_enabled, acl_people, user_ids) VALUES ('nur.e2e-sam.example.com', '10.8.0.203', 8011, 1, 'http', 1, 1, ?)").run(JSON.stringify([Number(other)])); return Number(db.prepare("INSERT INTO api_tokens (name, token_hash, scopes, user_id, peer_id, enrolled) VALUES ('App: sam-handy', ?, '[\"client\"]', ?, ?, 1)").run(crypto.randomBytes(32).toString('hex'), S.person, S.phone).lastInsertRowid); });
      await page.goto(BASE + '/peers');
      await page.waitForSelector(edit);
      await page.click(edit);
      await until(page, () => document.querySelectorAll('#edit-peer-owner option').length > 2);
      await page.selectOption('#edit-peer-owner', other);
      await page.click('#btn-edit-peer-submit');
      step('says whose app access stays on it, and offers to end it', /Sam Beispiel/.test(await asks(page)) && await page.isChecked('.gcd-tick'));
      await shot(page, 'device-access-others');
      await yes(page);
      step('… ended, and the device has to be set up anew', await soon(() => !left(stay) && !on(S.phone)));
      withDb((db) => { db.prepare('UPDATE peers SET user_id = ?, last_user_id = ? WHERE id = ?').run(S.person, S.person, S.phone); db.prepare('INSERT OR IGNORE INTO route_peer_acl (route_id, peer_id) VALUES (?, ?)').run(list, S.phone); });

      // ── Nobody knows whose it was: whoever decides may keep what it reaches ──
      withDb((db) => { db.prepare('UPDATE peers SET user_id = NULL, last_user_id = 0 WHERE id = ?').run(S.laptop); db.prepare('INSERT INTO route_peer_acl (route_id, peer_id) VALUES (?, ?)').run(list, S.laptop); });
      await page.goto(BASE + '/peers');
      const edit2 = `[data-action="edit"][data-id="${S.laptop}"]:visible`;
      await page.waitForSelector(edit2);
      await page.click(edit2);
      await until(page, () => document.querySelectorAll('#edit-peer-owner option').length > 2);
      await page.selectOption('#edit-peer-owner', String(S.person));
      await page.click('#btn-edit-peer-submit');
      await page.waitForSelector('.gcd-second');
      await shot(page, 'device-access-unknown');
      await page.click('.gcd-second');
      step('not known whose it was: „keep“ leaves it in the list', await soon(() => withDb((db) => db.prepare('SELECT user_id FROM peers WHERE id = ?').get(S.laptop).user_id) === S.person) && withDb((db) => db.prepare('SELECT COUNT(*) AS n FROM route_peer_acl WHERE route_id = ? AND peer_id = ?').get(list, S.laptop).n) === 1);

      // ── An access of nobody at a device others use ──
      const lone = withDb((db) => { const id = Number(db.prepare("INSERT INTO api_tokens (name, token_hash, scopes, user_id, peer_id, enrolled) VALUES ('App: sam-laptop 2', ?, '[\"client\"]', NULL, ?, 1)").run(crypto.randomBytes(32).toString('hex'), S.laptop).lastInsertRowid); return id; });
      await page.goto(BASE + '/users');
      await page.click('#us-orphans-assign');
      const orphan = page.locator('.us-orph', { hasText: 'App: sam-laptop 2' });
      await orphan.locator('select').selectOption(other);
      await orphan.locator('button').first().click();
      await page.waitForSelector('.gcd-second');
      await shot(page, 'device-access-shared');
      await page.click('.gcd-second');
      step('used by others as well: „only the access“ leaves the device', await soon(() => String(withDb((db) => db.prepare('SELECT user_id FROM api_tokens WHERE id = ?').get(lone).user_id)) === other) && withDb((db) => db.prepare('SELECT user_id FROM peers WHERE id = ?').get(S.laptop).user_id) === S.person);
      withDb((db) => { db.prepare('DELETE FROM api_tokens WHERE id = ?').run(lone); db.prepare('DELETE FROM route_peer_acl WHERE peer_id = ?').run(S.laptop); });

      // ── Person deleted ──
      withDb((db) => db.prepare('UPDATE peers SET enabled = 1 WHERE id = ?').run(S.nas));
      await page.goto(`${BASE}/users/${S.person}`);
      await until(page, () => !document.getElementById('up-more').disabled);
      await page.click('#up-more');
      await page.click('#up-act-delete');
      step('the dialog names devices, web addresses and the gateway', await until(page, () => { const x = document.getElementById('us-del-effects').textContent; return ['sam-handy', 'sam-laptop', 'sam-nas', 'sam-zuhause'].every((n) => x.includes(n)) && document.querySelectorAll('#us-del-effects li').length >= 4; }));
      step('… what the devices may reach, and what nobody reaches any more', await until(page, (x) => [...document.querySelectorAll('#us-del-effects li')].filter((li) => li.textContent.split(/[\s„“,]+/).some((w) => w === x || w === `${x}.`)).length === 2, LOST));
      await shot(page, 'device-access-delete');
      await page.fill('#us-del-confirm', 'e2e-sam');
      await page.click('#us-del-ok');
      await page.waitForURL(BASE + '/users');
      step('deleted: the devices are off and still there, the gateway is on, the accesses are gone', !on(S.phone) && !on(S.nas) && on(S.home) && !left(S.t.phone) && !left(S.t.laptop)
        && withDb((db) => db.prepare('SELECT COUNT(*) AS n FROM peers WHERE id IN (?, ?, ?, ?) AND user_id IS NULL').get(S.phone, S.laptop, S.nas, S.home).n) === 4);
      step('the list is there again, without the person', await until(page, (id) => document.querySelectorAll('.us-row').length > 0 && !document.querySelector(`.us-row[data-user-id="${id}"]`), S.person));
      withDb((db) => { for (const id of S.rest) db.prepare('UPDATE peers SET enabled = 1 WHERE id = ?').run(id); db.prepare('DELETE FROM peers WHERE id IN (?, ?, ?, ?)').run(S.phone, S.laptop, S.nas, S.home); db.prepare("DELETE FROM routes WHERE domain LIKE '%.e2e-sam.example.com'").run(); db.prepare('DELETE FROM api_tokens WHERE id = ?').run(S.t.gone); });
    },
  };
};
