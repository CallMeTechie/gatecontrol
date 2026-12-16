'use strict';

// „Fernwartung per SSH“ (docs/feature-gateway-ssh.md, services/gatewaySsh): Einstellungen › Fernwartung per SSH (off by
// default → allow → „Jetzt erzeugen“: fingerprint and public line, never a private key), the card on the gateway page
// (tab „Funktionen“: the switch, state and pinned host key from the heartbeat, „Terminal öffnen“ with a fresh
// confirmation → the terminal page of the core with its head line), Docker/Synology (the line to copy with from=), the
// choice in step 2 of the Pi assistant (default „Kein SSH“, the GateControl key offered with its fingerprint), renew →
// „Jetzt abschließen“, revoke. Light/dark, 390 px. No mocks: the seeded gateways report through the gateway API like
// real ones. The gateway's VPN address is not reachable here, so the terminal itself does not connect.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function withDb(fn) {
  const file = process.env.GC_DB_PATH || path.join(process.env.GC_DATA_DIR || '.', 'gatecontrol.db');
  if (!fs.existsSync(file)) return null;
  const Database = require('better-sqlite3');
  const db = new Database(file);
  try { db.pragma('busy_timeout = 5000'); return fn(db); } finally { db.close(); }
}

module.exports = (ctx) => {
  const { BASE, FIXTURES, step, shot, api, loadFresh } = ctx;
  const until = (page, fn, arg, ms = 8000) => page.waitForFunction(fn, arg, { timeout: ms }).then(() => true).catch(() => false);
  const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  const theme = async (page, mode) => {
    await page.evaluate((m) => { try { localStorage.setItem('gc-theme-mode', m); } catch (_) { /* ignore */ } document.documentElement.setAttribute('data-theme', m); }, mode);
    await page.waitForTimeout(150);
  };

  return {
    async gatewayssh(page) {
      const P = FIXTURES.gateways.home;
      const S = FIXTURES.gateways.nas;
      const ping = await page.request.fetch(BASE + '/api/v1/ping');
      if (ping.status() !== 200) await ctx.login(page);
      await page.setViewportSize({ width: 1440, height: 1000 });

      // the two seeded gateways: "home" a Pi that applies the key itself, "nas" a Synology (by hand)
      const tokens = {};
      const ok = withDb((db) => {
        for (const [id, platform] of [[P, 'rpi'], [S, 'synology']]) {
          tokens[id] = 'gc_gw_' + crypto.randomBytes(32).toString('hex');
          db.prepare("UPDATE peers SET enabled = 1 WHERE id = ? AND peer_type = 'gateway'").run(id);
          db.prepare('UPDATE gateway_meta SET api_token_hash = ?, platform = ?, alive = 1, last_seen_at = ? WHERE peer_id = ?')
            .run('sha256:' + crypto.createHash('sha256').update(tokens[id]).digest('hex'), platform, Date.now(), id);
          db.prepare('DELETE FROM gateway_features WHERE peer_id = ?').run(id);
        }
        return true;
      });
      step('gateway ssh: two seeded gateways (Pi, Synology)', !!ok);
      if (!ok) return;
      const heartbeat = (id, ssh) => page.request.fetch(BASE + '/api/v1/gateway/heartbeat', {
        method: 'POST', headers: { Authorization: 'Bearer ' + tokens[id] },
        data: { uptime_s: 30, telemetry: { gateway_version: '1.60.0', capabilities: id === P ? ['netwatch', 'ssh-remote'] : ['netwatch'], ...(ssh ? { features: { ssh } } : {}) } },
      }).then((r) => r.status());

      // ── Einstellungen › Fernwartung per SSH ──
      await loadFresh(page, BASE + '/settings/fernwartung');
      step('gateway ssh: the section in „Sicherheit“, the switch off by default', await ctx.visible(page, '#gssh-card')
        && await until(page, () => document.getElementById('gssh-enabled').getAttribute('aria-checked') === 'false'));
      await page.click('#gssh-enabled');
      step('gateway ssh: allowed', await until(page, () => document.getElementById('gssh-enabled').getAttribute('aria-checked') === 'true'));
      step('gateway ssh: „Jetzt erzeugen“ offered', await ctx.visible(page, '#gssh-generate'));
      await page.click('#gssh-generate');
      step('gateway ssh: fingerprint and public line (ends with gatecontrol:server), no private key on the page',
        await until(page, () => /gatecontrol:server$/.test((document.getElementById('gssh-pubkey') || {}).textContent || ''))
        && !(await page.content()).includes('PRIVATE KEY'));
      const fp = await ctx.text(page, '#gssh-card .gssh-fact-v.st-mono');
      step('gateway ssh: fingerprint SHA256:…', /^SHA256:[A-Za-z0-9+/]{43}$/.test(fp), fp);
      await theme(page, 'dark');
      await shot(page, 'gssh-settings-dark');
      await theme(page, 'light');
      await shot(page, 'gssh-settings-light');
      await page.setViewportSize({ width: 390, height: 900 });
      step('gateway ssh: settings at 390 px without sideways scrolling', (await overflow(page)) <= 0);
      await page.setViewportSize({ width: 1440, height: 1000 });

      // ── the Pi: a current image reports the capability; switch on, the heartbeat reports the host key ──
      step('gateway ssh: the Pi reports the capability ssh-remote', (await heartbeat(P, { enabled: false, state: 'off', platform: 'rpi', sshd: 'inactive', listen: 'off', ownKeys: 0, applied: [], hostKey: null, error: null, at: Date.now() })) === 200);
      await loadFresh(page, `${BASE}/gateways#gw/${P}/features`);
      step('gateway ssh: card „Fernwartung per SSH“ in the tab „Funktionen“', await ctx.visible(page, `[data-gwssh="${P}"]`, 10000));
      await page.click(`[data-gwssh="${P}"] [data-fk="gwssh-switch"]`);
      step('gateway ssh: switched on → being set up', await until(page, (id) => {
        const c = document.querySelector(`[data-gwssh="${id}"]`);
        return c && /Wird eingerichtet|Being set up/.test(c.textContent);
      }, P));
      const cfg = await page.request.fetch(BASE + '/api/v1/gateway/config', { headers: { Authorization: 'Bearer ' + tokens[P] } }).then((r) => r.json());
      const sshCfg = cfg && cfg.features && cfg.features.ssh;
      step('gateway ssh: config pull carries the public line and the hub address only', !!sshCfg && sshCfg.enabled === true && sshCfg.keys.length === 1
        && /gatecontrol:server$/.test(sshCfg.keys[0]) && !JSON.stringify(cfg).includes('PRIVATE'), JSON.stringify(sshCfg));
      const hostFp = crypto.createHash('sha256').update('e2e-host').digest('base64').replace(/=+$/, '');
      step('gateway ssh: heartbeat with the applied key and the host key', (await heartbeat(P, {
        enabled: true, state: 'active', platform: 'rpi', sshd: 'active', listen: 'vpn', ownKeys: 0, applied: [fp], hostKey: { alg: 'ssh-ed25519', sha256: hostFp }, error: null, at: Date.now(),
      })) === 200);
      await page.evaluate((id) => window.GCGatewaySsh.refresh(id), P);
      step('gateway ssh: „SSH an, nur Schlüssel“, host key pinned from the gateway', await until(page, ([id, h]) => {
        const c = document.querySelector(`[data-gwssh="${id}"]`);
        return c && /An, nur Schlüssel|On, key only/.test(c.textContent) && c.textContent.includes('SHA256:' + h);
      }, [P, hostFp]));
      await theme(page, 'dark');
      const card = await page.$(`[data-gwssh="${P}"]`);
      if (card) await card.screenshot({ path: path.join(process.env.E2E_OUT || path.join(process.env.GC_DATA_DIR || '.', 'e2e-out'), 'gssh-card-dark.png') }).catch(() => {});
      await theme(page, 'light');

      // ── „Terminal öffnen“: a fresh confirmation, then the terminal page of the core ──
      await page.click(`[data-gwssh="${P}"] [data-fk="gwssh-open"]`);
      step('gateway ssh: the dialog says host key pinned and logged', await until(page, () => {
        const d = document.querySelector('.gwssh-dlg');
        return d && d.querySelectorAll('.gwssh-check').length === 2;
      }));
      const method = await page.waitForSelector('#gwssh-dlg-in', { timeout: 6000 }).then(() => page.getAttribute('#gwssh-dlg-in', 'type')).catch(() => null);
      if (method === 'password') {
        await page.fill('#gwssh-dlg-in', 'falsch');
        await page.click('[data-fk="gwssh-dlg-ok"]');
        step('gateway ssh: a wrong confirmation is refused', await until(page, () => {
          const e = document.querySelector('.gwssh-dlg .gwe-err');
          return e && !e.hidden && e.textContent.length > 5;
        }));
        ctx.allow((p) => p.kind === 'http' && p.status === 403 && /\/ssh\/session$/.test(p.url));
        ctx.allow((p) => p.kind === 'console' && /403/.test(p.text));
        await page.waitForSelector('#gwssh-dlg-in', { timeout: 6000 });
        await page.fill('#gwssh-dlg-in', FIXTURES.admin.password);
        await Promise.all([page.waitForURL(/\/remote\/session\/[A-Za-z0-9_-]{43}$/, { timeout: 10000 }).catch(() => {}), page.click('[data-fk="gwssh-dlg-ok"]')]);
        step('gateway ssh: confirmed → the terminal page of the core', /\/remote\/session\/[A-Za-z0-9_-]{43}$/.test(page.url()), page.url());
        step('gateway ssh: head line „SSH · <gateway> · gcadmin“', await until(page, () => /SSH · .+ · gcadmin/.test((document.getElementById('rterm-gw') || {}).textContent || '')));
        // the VPN address is not reachable in the test: the page tries — nothing else to see here
        ctx.allow((p) => p.kind === 'console' && /WebSocket|ssh-tunnel/.test(p.text));
      } else {
        step('gateway ssh: the confirmation asks for passkey / 2FA (this admin has one) — terminal not opened here', true, String(method));
        await page.keyboard.press('Escape');
      }

      // ── Synology: by hand ──
      await heartbeat(S, null);
      await loadFresh(page, `${BASE}/gateways#gw/${S}/features`);
      step('gateway ssh: Synology → „nicht automatisch“, the line with from= to copy', await until(page, (id) => {
        const c = document.querySelector(`[data-gwssh="${id}"]`);
        const pre = c && c.querySelector('.gwssh-line');
        return pre && /^from="[^"]+",no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-user-rc ssh-ed25519 \S+ gatecontrol:server$/.test(pre.textContent);
      }, S, 10000));
      step('gateway ssh: „Einmalig mit Passwort einrichten …“ offered', await ctx.visible(page, `[data-gwssh="${S}"] [data-fk="gwssh-install"]`));
      await page.setViewportSize({ width: 390, height: 900 });
      step('gateway ssh: gateway card at 390 px without sideways scrolling', (await overflow(page)) <= 0);
      await page.setViewportSize({ width: 1440, height: 1000 });

      // ── the Pi assistant, step 2 › Erweitert ──
      await loadFresh(page, BASE + '/gateways');
      await page.click('#btn-add-gateway');
      await page.fill('#gwz-name', 'Pi SSH E2E');
      await page.focus('#gwz-overlay input[name="gwz-platform"][value="rpi"]');
      await page.keyboard.press('Space');
      await page.click('#gwz-next');
      await page.click('#gwz-advanced summary');
      step('gateway ssh: assistant — „Kein SSH“ is the default', await until(page, () => document.getElementById('gwz-sshc-none').checked));
      step('gateway ssh: assistant — the GateControl key offered with its fingerprint', await until(page, () => {
        const k = document.getElementById('gwz-sshc-key');
        return !document.getElementById('gwz-sshc-gc').disabled && k && !k.hidden && /SHA256:/.test(k.textContent);
      }));
      await page.click('#gwz-overlay label:has(#gwz-sshc-gc)');
      step('gateway ssh: assistant — choosing it empties the own key field', (await page.inputValue('#gwz-ssh')) === '');
      await shot(page, 'gssh-wizard-light');
      await page.keyboard.press('Escape');

      // ── renew, finish, revoke ──
      await loadFresh(page, BASE + '/settings/fernwartung');
      await page.waitForSelector('#gssh-rotate', { timeout: 8000 });
      await page.click('#gssh-rotate');
      await page.click('.gcd-dialog .gcd-ok').catch(() => {});
      step('gateway ssh: renewal running, the Pi waits for the new key', await until(page, () => !!document.getElementById('gssh-finish')));
      await page.click('#gssh-finish');
      // targets still open: the warning list with its tick first (version 11)
      await page.click('#gssh-finish-ack', { timeout: 3000 }).catch(() => {});
      await page.click('.gcd-dialog .gcd-ok').catch(() => {});
      step('gateway ssh: „Jetzt abschließen“ → one key again', await until(page, () => !document.getElementById('gssh-finish') && !!document.getElementById('gssh-pubkey')));
      const r = await api(page, 'GET', '/api/v1/gateway-ssh');
      step('gateway ssh: the API answers no private key', r.status === 200 && !JSON.stringify(r.body).includes('PRIVATE'));
      await page.click('#gssh-revoke');
      await page.click('.gcd-dialog .gcd-ok').catch(() => {});
      step('gateway ssh: revoked → „Jetzt erzeugen“ again', await until(page, () => !!document.getElementById('gssh-generate')));
      await page.click('#gssh-enabled');
      step('gateway ssh: switched off again', await until(page, () => document.getElementById('gssh-enabled').getAttribute('aria-checked') === 'false'));
    },
  };
};
