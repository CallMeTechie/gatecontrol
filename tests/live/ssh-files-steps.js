'use strict';

async function run(h) {
  const { BASE, ADMIN, KIM, ID, step, wait, fs, path, OUT } = h;
  const server = await h.startServer();
  const browser = await h.chromium.launch({ args: ['--no-sandbox'] });
  const shot = (p, n) => p.screenshot({ path: path.join(OUT, n + '.png') });
  async function login(who, opts = {}) {
    const c = await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: 'de-DE', ...opts });
    const p = await c.newPage();
    p.setDefaultTimeout(15000);
    await p.goto(BASE + '/login');
    await p.fill('input[name="username"]', who.username);
    await p.fill('input[name="password"]', who.password);
    await Promise.all([p.waitForNavigation(), p.click('button[type="submit"]')]);
    return p;
  }
  try {
    const a = await login(ADMIN);
    const csrf = () => a.evaluate(() => window.GC.csrfToken);
    const api = async (method, url, data, type) => { const r = await a.request.fetch(BASE + '/api/v1' + url, { method, headers: { 'X-CSRF-Token': await csrf(), ...(type ? { 'Content-Type': type } : {}) }, data }); const b = await r.json().catch(() => ({})); if (!r.ok()) throw new Error(`${method} ${url}: ${r.status()} ${JSON.stringify(b).slice(0, 300)}`); return b; };
    const pkg = h.plugin(server.keys);
    const seen = await api('POST', '/plugins/inspect', pkg.buffer, 'application/octet-stream');
    await api('POST', '/plugins/install', { token: seen.token, accept: true });
    step(`plugin ${pkg.manifest.version} installed`, true);
    await wait(2500);
    // somebody who is no administrator (made directly: how accounts are made is not what is tested here)
    {
      const db = new (require(path.join(h.ROOT, 'node_modules/better-sqlite3')))(server.env.GC_DB_PATH);
      const hash = await require(path.join(h.ROOT, 'node_modules/argon2')).hash(KIM.password);
      db.prepare("INSERT INTO users (username, display_name, password_hash, role, enabled, self_service_enabled, language) VALUES (?, 'Kim', ?, 'user', 1, 1, 'de')").run(KIM.username, hash);
      db.close();
    }
    const plug = (method, url, data) => api(method, `/plugins/${ID}/api/admin/${url}`, data);
    const made = await plug('POST', 'devices', { name: 'Debian-Server', protocol: 'ssh', config: { host: '10.8.0.50', port: 22, browser_enabled: true, ssh_engine: 'term', tmux_enabled: false }, credentials: { username: 'demo', password: h.DEVICE_PASSWORD } });
    step('device made', made.ok === true, JSON.stringify(made));
    const HOME = '/home/demo';
    const on = (...x) => path.join(HOME, ...x);
    const asDemo = (f) => h.execFileSync('chown', ['demo:demo', f]);
    fs.writeFileSync(on('notiz.txt'), 'hallo'); asDemo(on('notiz.txt'));
    fs.writeFileSync('/etc/gc-live.conf', 'geheim', { mode: 0o600 });

    // ─── rights: off after the update ───
    const rights = async () => { await a.goto(BASE + '/plugins/' + ID + '/rights'); const f = a.frameLocator('iframe'); await f.locator('#rm-files-on').waitFor(); return f; };
    let r = await rights();
    const pick = async (label, value) => { await Promise.all([a.waitForResponse((x) => /rights\/user/.test(x.url()) && x.request().method() === 'PUT'), r.getByLabel(label, { exact: true }).selectOption({ label: value })]); await wait(400); };
    step('files are off after the installation', !(await r.locator('#rm-files-on').isChecked()));
    await pick('Kim – SSH nutzen', 'ja');


    // ─── the person ───
    let k = await login(KIM);
    const portal = async () => {
      await k.goto(BASE + '/portal?lang=de');
      await k.locator('#tab-plg-' + ID).click();
      const f = k.frameLocator('iframe[src*="' + ID + '"]:visible');
      await f.getByText('Debian-Server').first().waitFor();
      return f;
    };
    /** A button of the plugin → the session page it opens (a tab of its own). */
    const opened = async (p, click) => { const [n] = await Promise.all([p.context().waitForEvent('page'), click()]); n.setDefaultTimeout(15000); await n.waitForLoadState('domcontentloaded'); return n; };
    const row = (p, name) => p.locator('.rf-row', { has: p.locator('.rf-nm b', { hasText: new RegExp('^' + name.replace(/[.()]/g, '\\$&') + '$') }) });
    const dlg = (p) => p.locator('dialog.rf-dlg');
    const menu = async (p, name, item) => { await row(p, name).getByRole('button', { name: 'Mehr zu' }).click(); await p.getByRole('menuitem', { name: item, exact: true }).click(); };
    /** The sftp-server programs that run on the device, of everybody or of one account (sudo itself not counted). */
    const servers = (who) => h.execFileSync('ps', ['-eo', 'user:20,args'], { encoding: 'utf8' }).split('\n').filter((x) => /^\S+\s+\S*sftp-server$/.test(x) && (!who || x.startsWith(who + ' ')));
    let f = await portal();
    const FILES = 'button:has-text("Dateien")';
    step('„SSH nutzen“ alone: no button „Dateien“', !(await f.locator(FILES).count()));

    // the main switch alone changes nothing, the right alone neither; both do
    await r.locator('#rm-files-on').click();
    await r.getByLabel('Kim – Dateien', { exact: true }).waitFor();
    f = await portal();
    step('main switch on, no right: still no button', !(await f.locator(FILES).count()));
    await pick('Kim – Dateien', 'Nur lesen');
    await shot(a, '01-rechte');
    f = await portal();
    await f.locator(FILES).waitFor();
    await shot(k, '02-portal');
    step('switch and right: the button is there', true);

    // the host key: nothing is sent to a device nobody confirmed
    let s = await opened(k, () => f.locator(FILES).click());
    await s.getByText('bestätige den Host-Schlüssel').waitFor();
    step('files before the host key was confirmed: refused with what to do', true);
    await s.close();
    let t = await opened(k, () => f.locator('button:has-text("Verbinden")').first().click());
    await t.locator('#rterm-trust').waitFor();
    const shown = await t.locator('#rterm-fp').innerText();
    const real = h.execFileSync('ssh-keygen', ['-lf', process.env.HOSTKEY], { encoding: 'utf8' }).split(' ')[1];
    step('the terminal shows the fingerprint of this device', shown.includes(real), shown + ' ≠ ' + real);
    await t.click('#rterm-trust');
    await t.waitForSelector('#rterm-pill.rdp-pill--connected');

    // ─── only looking, beside the terminal ───
    await t.click('#rterm-btn-files');
    await row(t, 'notiz.txt').waitFor();
    await shot(t, '03-neben-dem-terminal');
    step('beside the terminal, „Nur lesen“: the list, no „Hochladen“', !(await t.getByRole('button', { name: 'Hochladen' }).count()) && await t.locator('.rf').getByText('Angemeldet als').count() === 1);
    const [d] = await Promise.all([t.waitForEvent('download'), row(t, 'notiz.txt').locator('.rf-open').click()]);
    step('download: the bytes of the device', fs.readFileSync(await d.path(), 'utf8') === 'hallo');

    // less or more right: an open area ends, the terminal stays
    await pick('Kim – Dateien', 'Lesen und ändern');
    await pick('Kim – Darf sudo in Dateien', 'ja');
    f = await portal();
    s = await opened(k, () => f.locator(FILES).click());
    await row(s, 'notiz.txt').waitFor();

    // ─── upload, new folder, bin ───
    const big = Buffer.alloc(9 * 1024 * 1024, 'gc');
    await s.locator('input[type=file]').first().setInputFiles([{ name: 'groß.bin', mimeType: 'application/octet-stream', buffer: big }, { name: 'klein.txt', mimeType: 'text/plain', buffer: Buffer.from('klein') }]);
    await row(s, 'groß.bin').waitFor({ timeout: 60000 });
    await row(s, 'klein.txt').waitFor();
    const st = fs.statSync(on('groß.bin'));
    step('upload in parts: whole, of the account, no part left', fs.readFileSync(on('groß.bin')).equals(big) && h.execFileSync('id', ['-u', 'demo'], { encoding: 'utf8' }).trim() === String(st.uid) && !fs.readdirSync(HOME).some((x) => x.endsWith('.part')));
    await s.getByRole('button', { name: 'Neuer Ordner' }).click();
    await dlg(s).locator('input').fill('Fotos 2026');
    await s.keyboard.press('Enter');
    await row(s, 'Fotos 2026').waitFor();
    await menu(s, 'klein.txt', 'Löschen');
    await dlg(s).getByRole('button', { name: 'Löschen' }).click();
    await row(s, 'klein.txt').waitFor({ state: 'detached' });
    const inBin = fs.readdirSync(on('.local/share/Trash/files'));
    await s.locator('.rf-head').getByRole('button', { name: 'Mehr' }).click();
    await s.getByRole('menuitem', { name: 'Papierkorb' }).click();
    await s.getByRole('button', { name: 'klein.txt zurückholen' }).click();
    await s.getByRole('button', { name: 'klein.txt zurückholen' }).waitFor({ state: 'detached' });
    step('into the bin and back', inBin.length === 1 && fs.readFileSync(on('klein.txt'), 'utf8') === 'klein', JSON.stringify(inBin));

    // ─── as administrator ───
    await s.goto(s.url());
    await row(s, 'notiz.txt').waitFor();
    await s.locator('.rf-head').getByRole('button', { name: 'Mehr' }).click();
    await s.getByRole('menuitem', { name: 'Als Administrator öffnen' }).click();
    await dlg(s).getByLabel('sudo-Passwort').fill('falsch');
    await s.keyboard.press('Enter');
    await s.getByText('Noch 1 Versuch').waitFor();
    await dlg(s).getByLabel('sudo-Passwort').fill(h.DEVICE_PASSWORD);
    await s.keyboard.press('Enter');
    await s.locator('.rf-root').waitFor();
    await s.locator('.rf-crumbs button').first().click();
    await row(s, 'etc').locator('.rf-open').click();
    await row(s, 'gc-live.conf').waitFor();
    await shot(s, '04-administrator');
    const [e] = await Promise.all([s.waitForEvent('download'), row(s, 'gc-live.conf').locator('.rf-open').click()]);
    const secret = fs.readFileSync(await e.path(), 'utf8');
    await menu(s, 'gc-live.conf', 'Löschen');
    await dlg(s).getByRole('button', { name: 'Löschen' }).click();
    await dlg(s).getByText('Tippe zum Bestätigen').waitFor();
    await dlg(s).getByRole('button', { name: 'Abbrechen' }).click();
    step('real sudo: a wrong password is said, a file of root can be read, what lies in /etc asks for its name', secret === 'geheim' && fs.existsSync('/etc/gc-live.conf'));
    const before = servers('root').length; // the search finds one while there is one
    await s.locator('.rf-root').getByRole('button', { name: 'Beenden' }).click();
    await s.locator('.rf-root').waitFor({ state: 'hidden' });
    await wait(500);
    const roots = servers('root');
    step('„Beenden“: no sftp-server of root is left', before === 1 && roots.length === 0, before + ' → ' + roots.join(' | '));

    // ─── withdrawn ───
    await pick('Kim – Dateien', 'Nur lesen');
    await s.locator('.rf-head').getByRole('button', { name: 'Neu laden' }).click();
    await s.getByText('Der Zugang wurde beendet').waitFor();
    step('less right: the open area ends at once, the terminal stays', await t.locator('#rterm-pill.rdp-pill--connected').count() === 1);
    f = await portal();
    s = await opened(k, () => f.locator(FILES).click());
    await row(s, 'notiz.txt').waitFor();
    await r.locator('#rm-files-on').click();
    await r.getByRole('button', { name: /Ausschalten|Beenden|ausschalten/ }).first().click();
    await wait(1500);
    await s.locator('.rf-head').getByRole('button', { name: 'Neu laden' }).click();
    await s.getByText('Der Zugang wurde beendet').waitFor();
    await wait(500);
    const left = servers();
    step('main switch off: the area ends, no sftp-server is left, the terminal stays', left.length === 0 && await t.locator('#rterm-pill.rdp-pill--connected').count() === 1, left.join(' | '));

    // ─── the log ───
    const db = new (require(path.join(h.ROOT, 'node_modules/better-sqlite3')))(server.env.GC_DB_PATH, { readonly: true });
    const log = db.prepare("SELECT event_type, message, details FROM activity_log WHERE event_type LIKE 'remote_file_%' ORDER BY id").all();
    const all = JSON.stringify(db.prepare('SELECT * FROM activity_log').all()) + fs.readFileSync(path.join(OUT, 'server.log'), 'utf8');
    db.close();
    const kinds = new Set(log.map((x) => x.event_type.replace('remote_file_', '')));
    step('the log: every action, as root where it was, never a password or contents', ['download', 'upload', 'mkdir', 'trash', 'restore', 'sudo_on', 'sudo_off', 'sudo_refused'].every((x) => kinds.has(x)) && log.some((x) => /as root/.test(x.message)) && !all.includes(h.DEVICE_PASSWORD) && !all.includes('geheim'), [...kinds].join(' '));
  } catch (e) {
    // what every page showed when it stopped
    let n = 0;
    for (const c of browser.contexts()) for (const p of c.pages()) await shot(p, `crash-${++n}`).catch(() => {});
    throw e;
  } finally { await browser.close(); server.child.kill(); }
}
module.exports = { run };
