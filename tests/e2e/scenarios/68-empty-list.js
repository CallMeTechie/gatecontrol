'use strict';

// An access list that is on and holds nobody lets nobody in (docs/groups.md): said on the dashboard, at the web address and
// before the last device of a list is deleted.

const crypto = require('node:crypto');

module.exports = (ctx) => {
  const { BASE, step, shot } = ctx;
  const until = (page, fn, arg) => page.waitForFunction(fn, arg, { timeout: 8000 }).then(() => true, () => false);
  const withDb = (fn) => { const D = require('better-sqlite3'); const db = new D(process.env.GC_DB_PATH); db.pragma('busy_timeout = 5000'); try { return fn(db); } finally { db.close(); } };
  const seed = () => withDb((db) => {
    const device = Number(db.prepare("INSERT INTO peers (name, public_key, allowed_ips, enabled) VALUES ('e2e-tablet', ?, '10.8.0.211/32', 0)").run(crypto.randomBytes(32).toString('base64')).lastInsertRowid);
    const route = (domain) => Number(db.prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, external_enabled, route_type, acl_enabled) VALUES (?, '10.8.0.211', 8080, 1, 1, 'http', 1)").run(domain).lastInsertRowid);
    const [empty, last] = [route('leer.e2e-list.example.com'), route('fotos.e2e-list.example.com')];
    db.prepare('INSERT INTO route_peer_acl (route_id, peer_id) VALUES (?, ?)').run(last, device);
    return { device, empty, last };
  });

  return {
    async emptylist(page) {
      await page.context().clearCookies();
      await ctx.login(page);
      const S = seed();
      try {
        await page.goto(BASE + '/dashboard');
        step('the dashboard names the address nobody reaches', await until(page, () => document.body.textContent.includes('leer.e2e-list.example.com')) && !(await page.textContent('body')).includes('fotos.e2e-list.example.com'));
        await shot(page, 'empty-list-dashboard');

        await page.goto(BASE + '/peers');
        const menu = `[data-action="menu"][data-id="${S.device}"]:visible`;
        await page.waitForSelector(menu);
        // scrolling closes the menu
        await page.locator(menu).scrollIntoViewIfNeeded();
        await page.waitForTimeout(600);
        await page.click(menu);
        await page.click('#pl-menu [role="menuitem"] >> nth=-1');
        step('deleting the last device of a list names what nobody reaches any more', await until(page, () => /fotos\.e2e-list\.example\.com/.test(document.getElementById('confirm-message').textContent)));
        await shot(page, 'empty-list-delete');
        await page.click('#btn-confirm-yes');
        await until(page, (x) => !document.querySelector(x), menu);

        await page.goto(BASE + '/dashboard');
        step('… and then it stands there as well', await until(page, () => document.body.textContent.includes('fotos.e2e-list.example.com')));
      } finally { withDb((db) => { db.prepare('DELETE FROM routes WHERE id IN (?, ?)').run(S.empty, S.last); db.prepare('DELETE FROM peers WHERE id = ?').run(S.device); }); }
    },
  };
};
