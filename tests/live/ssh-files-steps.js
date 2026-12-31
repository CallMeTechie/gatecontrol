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
    const rights = async () => {
      const f = a.frameLocator('iframe');
      for (let n = 1; ; n++) {
        await a.goto(BASE + '/plugins/' + ID + '/rights');
        // now and then the frame is faster than the script of the page that answers it (plugin-bridge.js): it stays empty
        if (await f.locator('#rm-files-on').waitFor({ timeout: 5000 }).then(() => true, () => false)) return f;
        console.log('note the page of the plugin stayed empty');
        if (n === 3) throw new Error('the page of the plugin stays empty');
      }
    };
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
    const row = (p, name) => p.locator('.rf-row', { has: p.locator('.rf-nm b').and(p.getByText(name, { exact: true })) });
    const fetchFile = async (q, name) => { await row(q, name).getByRole('button', { name: /Mehr/ }).click(); await q.getByRole('menuitem', { name: 'Herunterladen' }).click(); };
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
    const [d] = await Promise.all([t.waitForEvent('download'), fetchFile(t, 'notiz.txt')]);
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
    const [e] = await Promise.all([s.waitForEvent('download'), fetchFile(s, 'gc-live.conf')]);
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

    // ─── a gateway: off until allowed, the confirmation of its terminal ───
    const crypto = require('node:crypto');
    const token = 'gc_gw_' + crypto.randomBytes(32).toString('hex');
    const sha = real.replace('SHA256:', '');
    {
      const db = new (require(path.join(h.ROOT, 'node_modules/better-sqlite3')))(server.env.GC_DB_PATH);
      const id = db.prepare("INSERT INTO peers (name, public_key, allowed_ips, enabled, peer_type) VALUES ('Keller', ?, '10.8.0.9/32', 1, 'gateway')").run(crypto.randomBytes(32).toString('base64')).lastInsertRowid;
      db.prepare("INSERT INTO gateway_meta (peer_id, api_port, api_token_hash, push_token_encrypted, created_at, last_health, alive, platform, last_seen_at) VALUES (?, 9876, ?, 'e', ?, '{}', 1, 'rpi', ?)")
        .run(id, 'sha256:' + crypto.createHash('sha256').update(token).digest('hex'), Date.now(), Date.now());
      db.close();
      server.gw = Number(id);
    }
    const beat = async (ssh) => { const x = await a.request.fetch(BASE + '/api/v1/gateway/heartbeat', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, data: { uptime_s: 30, telemetry: { gateway_version: '1.60.0', capabilities: ['ssh-remote'], features: { ssh } } } }); if (!x.ok()) throw new Error('heartbeat ' + x.status()); };
    await beat({ enabled: false, state: 'off', platform: 'rpi', sshd: 'inactive', listen: 'off', ownKeys: 0, applied: [], hostKey: null, error: null, at: Date.now() });
    const settings = async () => { await a.goto(BASE + '/settings/fernwartung'); await a.waitForFunction(() => !document.getElementById('gssh-enabled').disabled); await wait(600); };
    const checked = (q) => a.waitForFunction((x) => document.querySelector(x).getAttribute('aria-checked') === 'true', q);
    await settings();
    await a.click('#gssh-enabled'); await checked('#gssh-enabled');
    await a.click('#gssh-generate');
    await a.waitForFunction(() => /gatecontrol:server$/.test((document.getElementById('gssh-pubkey') || {}).textContent || ''));
    // what the gateway does with the key it is sent
    fs.mkdirSync('/home/gcadmin/.ssh', { mode: 0o700 });
    const line = (await a.locator('#gssh-pubkey').textContent()).trim();
    fs.writeFileSync('/home/gcadmin/.ssh/authorized_keys', line + '\n', { mode: 0o600 });
    h.execFileSync('chown', ['-R', 'gcadmin:gcadmin', '/home/gcadmin/.ssh']);
    const fp = h.execFileSync('ssh-keygen', ['-lf', '/home/gcadmin/.ssh/authorized_keys'], { encoding: 'utf8' }).split(' ')[1];
    await api('PUT', `/gateways/${server.gw}/ssh`, { enabled: true });
    await beat({ enabled: true, state: 'active', platform: 'rpi', sshd: 'active', listen: 'vpn', ownKeys: 0, applied: [fp], hostKey: { alg: 'ssh-ed25519', sha256: sha }, error: null, at: Date.now() });
    const card = a.locator(`[data-gwssh="${server.gw}"]`);
    const features = async () => { await a.goto('about:blank'); await a.goto(`${BASE}/gateways#gw/${server.gw}/features`); await card.locator('[data-fk="gwssh-open"]').waitFor(); };
    await features();
    step('gateway: allowed is only the terminal, no button „Dateien“', !(await card.locator('[data-fk="gwssh-files"]').count()));
    const phone = { width: 390, height: 844 };
    const pc = { width: 1280, height: 860 };
    await settings();
    await a.click('#gssh-files'); await checked('#gssh-files');
    for (const [size, n] of [[pc, 'pc'], [phone, 'handy']]) {
      await a.setViewportSize(size);
      await settings();
      await a.locator('[data-st-row="gssh-files"]').scrollIntoViewIfNeeded();
      await a.evaluate(() => document.querySelector('[data-st-row="gssh-files"]').scrollIntoView({ block: 'center' }));
      await wait(300);
      await shot(a, `05-schalter-gateways-${n}`);
      await features();
      await a.evaluate((x) => document.querySelector(x).scrollIntoView({ block: 'center' }), '[data-fk="gwssh-files"]');
      await wait(300);
      await shot(a, `06-knopf-dateien-${n}`);
    }
    await a.setViewportSize(pc);
    await features();
    await card.locator('[data-fk="gwssh-files"]').click();
    await a.fill('#gwssh-dlg-in', 'falsch');
    await a.click('[data-fk="gwssh-dlg-ok"]');
    await a.waitForFunction(() => { const x = document.querySelector('.gwssh-dlg .gwe-err'); return x && !x.hidden && x.textContent.length > 5; });
    await a.waitForSelector('#gwssh-dlg-in');
    await a.fill('#gwssh-dlg-in', ADMIN.password);
    await a.click('[data-fk="gwssh-dlg-ok"]');
    await a.waitForURL(/\/remote\/session\//);
    await a.locator('.rf-gate').waitFor();
    await a.locator('input[type=file]').first().setInputFiles([{ name: 'gateway.txt', mimeType: 'text/plain', buffer: Buffer.from('vom PC') }]);
    await row(a, 'gateway.txt').waitFor();
    await shot(a, '07-dateien-auf-dem-gateway');
    await a.locator('.rf-head').getByRole('button', { name: 'Mehr' }).click();
    await a.getByRole('menuitem', { name: 'Als Administrator öffnen' }).click();
    await a.locator('.rf-root').waitFor();
    step('gateway: after the confirmation the files, upload, administrator without a password (as its sudo allows)', fs.readFileSync('/home/gcadmin/gateway.txt', 'utf8') === 'vom PC' && servers('root').length === 1);
    const b = await a.context().newPage(); // the settings in a second tab, while the files are open
    b.setDefaultTimeout(15000);
    await b.goto(BASE + '/settings/fernwartung');
    await b.waitForFunction(() => document.getElementById('gssh-files').getAttribute('aria-checked') === 'true');
    await b.click('#gssh-files');
    await b.waitForFunction(() => document.getElementById('gssh-files').getAttribute('aria-checked') === 'false');
    await wait(1500);
    step('gateway: switched off → over, no sftp-server is left', servers().length === 0, servers().join(' | '));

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
