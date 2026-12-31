'use strict';

// An access list that is on and holds nobody lets nobody in (docs/groups.md): said on the dashboard, at the web address and
// before the last device of a list is deleted.

const crypto = require('node:crypto');

module.exports = (ctx) => {
  const { BASE, step, shot } = ctx;
  const [EMPTY, LAST, OFF] = ['leer.e2e-list.example.com', 'fotos.e2e-list.example.com', 'familie.e2e-list.example.com'];
  /** Is the address a word of its own in what the page says there? */
  const names = (text, address) => text.split(/[\s:,]+/).some((w) => w.replace(/\.$/, '') === address);
  const says = async (page, selector, address) => { for (let i = 0; i < 80; i++) { if (names(await page.textContent(selector), address)) return true; await page.waitForTimeout(100); } return false; };
  const withDb = (fn) => { const D = require('better-sqlite3'); const db = new D(process.env.GC_DB_PATH); db.pragma('busy_timeout = 5000'); try { return fn(db); } finally { db.close(); } };
  const seed = () => withDb((db) => {
    const device = Number(db.prepare("INSERT INTO peers (name, public_key, allowed_ips, enabled) VALUES ('e2e-tablet', ?, '10.8.0.211/32', 0)").run(crypto.randomBytes(32).toString('base64')).lastInsertRowid);
    const route = (domain) => Number(db.prepare("INSERT INTO routes (domain, target_ip, target_port, enabled, external_enabled, route_type, acl_enabled) VALUES (?, '10.8.0.211', 8080, 1, 1, 'http', 1)").run(domain).lastInsertRowid);
    const [empty, last] = [route(EMPTY), route(LAST)];
    db.prepare('INSERT INTO route_peer_acl (route_id, peer_id) VALUES (?, ?)').run(last, device);
    // one the update switched off, for it had kept nobody out
    const off = route(OFF);
    db.prepare('UPDATE routes SET acl_enabled = 0 WHERE id = ?').run(off);
    db.prepare("INSERT INTO settings (key, value) VALUES ('route_list_off', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify([off]));
    return { device, empty, last, off };
  });

  return {
    async emptylist(page) {
      await page.context().clearCookies();
      await ctx.login(page);
      const S = seed();
      try {
        await page.goto(BASE + '/dashboard');
        step('the dashboard names the address nobody reaches', await says(page, 'main.main', EMPTY) && !names(await page.textContent('main.main'), LAST));
        await shot(page, 'empty-list-dashboard');

        const row = page.locator(`[data-problem-id="list_empty:${S.off}"]`);
        await row.locator('button').click();
        step('„Ist so gewollt“ takes the one the update switched off from the list', await row.waitFor({ state: 'detached', timeout: 8000 }).then(() => true, () => false)
          && !!JSON.parse(withDb((db) => db.prepare("SELECT value FROM settings WHERE key = 'route_list_off'").get().value))[0].ok && await says(page, 'main.main', EMPTY));

        await page.goto(BASE + '/peers');
        const menu = `[data-action="menu"][data-id="${S.device}"]:visible`;
        await page.waitForSelector(menu);
        // scrolling closes the menu
        await page.locator(menu).scrollIntoViewIfNeeded();
        await page.waitForTimeout(600);
        await page.click(menu);
        await page.click('#pl-menu [role="menuitem"] >> nth=-1');
        step('deleting the last device of a list names what nobody reaches any more', await says(page, '#confirm-message', LAST));
        await shot(page, 'empty-list-delete');
        await page.click('#btn-confirm-yes');
        await page.waitForSelector(menu, { state: 'detached', timeout: 8000 });

        await page.goto(BASE + '/dashboard');
        step('… and then it stands there as well', await says(page, 'main.main', LAST));
      } finally { withDb((db) => { db.prepare('DELETE FROM routes WHERE id IN (?, ?, ?)').run(S.empty, S.last, S.off); db.prepare('DELETE FROM peers WHERE id = ?').run(S.device); }); }
    },
  };
};
