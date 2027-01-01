'use strict';

// GET /agent.sh and the one line that runs it (services/remote/agentScript, routes/agentScript.js), the pin of the
// agent's release (scripts/bump-linux-agent.js). The script itself runs in tests/agent-script/ (containers with
// systemd, .github/workflows/agent-script.yml); here: what is served, to whom, and what the shell makes of its arguments.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const supertest = require('supertest');
const { setup, teardown } = require('./helpers/setup');

const config = require('../config/default');
const agentScript = require('../src/services/remote/agentScript');

const CODE = '7F3A-91C2-0B5D-E448';
const HOST = 'gate.example.test';
let app;
const before0 = config.app.baseUrl;

before(async () => { ({ app } = await setup()); });
beforeEach(() => { config.app.baseUrl = `https://${HOST}`; });
after(() => { config.app.baseUrl = before0; teardown(); });

const get = (p, host = HOST) => supertest(app).get(p).set('Host', host);

describe('agent()', () => {
  it('the version of the script and the line without a code, or nothing without an https address', () => {
    const a = agentScript.agent();
    const pinned = /^version='([^']+)'$/m.exec(fs.readFileSync(agentScript.FILE, 'utf8'))[1];
    assert.deepEqual(a, { version: pinned, url: `https://${HOST}/agent.sh`, wget: `wget -qO- https://${HOST}/agent.sh | sh`, curl: `curl -fsSL https://${HOST}/agent.sh | sh` });
    config.app.baseUrl = 'http://gate.example.test';
    assert.equal(agentScript.agent(), null);
  });
});

describe('GET /agent.sh', () => {
  it('is the file with the address of the settings, without a session, briefly cached', async () => {
    const r = await get('/agent.sh').expect(200);
    assert.match(r.headers['content-type'], /^text\/plain; charset=utf-8/);
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['cache-control'], 'public, max-age=300');
    assert.equal(r.headers['set-cookie'], undefined);
    assert.equal(r.text, fs.readFileSync(agentScript.FILE, 'utf8').replace('@@SERVER@@', `https://${HOST}`));
    assert.match(r.text, /^server='https:\/\/gate\.example\.test'$/m);
    await get('/agent.sh').set('If-None-Match', r.headers.etag).expect(304);
  });

  it('nothing of the request is in the answer', async () => {
    const plain = (await get('/agent.sh')).text;
    const r = await get(`/agent.sh?server=https://evil.example.test&x='$(id)'`)
      .set('X-Forwarded-Host', 'evil.example.test').set('X-Forwarded-Proto', 'http').set('User-Agent', "';id;'").set('Accept-Language', 'de').expect(200);
    assert.equal(r.text, plain);
  });

  it('under another name it does not exist and names no address', async () => {
    for (const h of ['app.example.test', '192.0.2.10', `${HOST}:8443`, 'evil.example.test']) {
      const r = await get('/agent.sh', h).expect(404);
      assert.equal(r.text, 'not found\n');
      assert.equal(r.headers['cache-control'], 'no-store');
    }
  });

  it('without a plain https address there is no script', async () => {
    for (const u of ['http://gate.example.test', 'not a url', '', "https://gate.example.test'x"]) {
      config.app.baseUrl = u;
      assert.equal(agentScript.script(), null, u);
      assert.equal(agentScript.installer({ code: CODE }), null, u);
      await get('/agent.sh').expect(404);
    }
    config.app.baseUrl = 'https://gate.example.test:8443/';
    assert.match((await get('/agent.sh', `${HOST}:8443`).expect(200)).text, /^server='https:\/\/gate\.example\.test:8443'$/m);
  });

  it('is limited per address', async () => {
    let last;
    for (let i = 0; i < 31; i++) last = await get('/agent.sh').set('X-Forwarded-For', '198.51.100.7');
    // not a 429: `wget -qO- … | sh` would say nothing and end well
    assert.equal(last.status, 200);
    assert.equal(last.headers['cache-control'], 'no-store');
    assert.match(last.headers['content-type'], /^text\/plain/);
    assert.doesNotMatch(last.text, /gate\.example|server=/);
    for (const [LANG, want] of [['de_DE.UTF-8', /^Abgebrochen: .*zu viele Abrufe.*Warte eine Minute/], ['en_US.UTF-8', /^Stopped: .*too many requests.*Wait a minute/], ['', /^Stopped: /]]) {
      const r = require('node:child_process').spawnSync('sh', ['-s', '--', '--user', 'kim'], { input: last.text, encoding: 'utf8', env: { PATH: process.env.PATH, LANG, GC_CODE: CODE } });
      assert.deepEqual([r.status, r.stdout], [1, ''], LANG);
      assert.match(r.stderr, want);
    }
    // cut off in the middle it does nothing
    assert.notEqual(require('node:child_process').spawnSync('sh', ['-s'], { input: last.text.slice(0, 200) }).status, 0);
    // under another name there is still no such file
    assert.equal((await get('/agent.sh', 'other.example.test').set('X-Forwarded-For', '198.51.100.7')).status, 404);
    assert.equal((await get('/agent.sh').set('X-Forwarded-For', '198.51.100.8')).status, 200);
  });
});

describe('installer: the one line', () => {
  it('the code is a variable in front of sh: in no address and no argument', () => {
    assert.deepEqual(agentScript.installer({ code: CODE }), {
      url: `https://${HOST}/agent.sh`,
      wget: `wget -qO- https://${HOST}/agent.sh | GC_CODE=${CODE} sh -s --`,
      curl: `curl -fsSL https://${HOST}/agent.sh | GC_CODE=${CODE} sh -s --`,
    });
  });

  it('options', () => {
    const args = (x) => agentScript.installer({ code: CODE, ...x }).wget.split(` | GC_CODE=${CODE} sh -s -- `)[1];
    assert.equal(args({ account: 'gcwartung', name: 'appserver', open: true }), '--name appserver --open');
    assert.equal(args({ account: 'kim', tmux: false, desktop: true }), '--user kim --no-tmux --desktop');
    assert.equal(args({ ssh: false, desktop: true, account: 'kim' }), '--no-ssh --desktop');
    assert.equal(args({ name: "Kim's Büro; $(id)" }), "--name 'Kim'\\''s Büro; $(id)'");
  });

  it('refuses what does not belong into a command line', () => {
    for (const x of [{ code: '7f3a' }, { code: `${CODE};id` }, { code: `${CODE}\nid` }, {}, { code: CODE, account: 'root' }, { code: CODE, account: 'gatecontrol' },
      { code: CODE, account: 'a b' }, { code: CODE, account: '-x' }, { code: CODE, name: 'a\nb' }, { code: CODE, name: 'x'.repeat(101) }, { code: CODE, name: 5 }, { code: CODE, ssh: false }]) {
      assert.throws(() => agentScript.installer(x), { code: 'invalid' }, JSON.stringify(x));
    }
  });
});

describe('the script', () => {
  // a computer whose tools all fail loudly: nothing may be called before the arguments are fine
  const run = (args, { text, env = {}, shell = 'sh', code = CODE } = {}) => {
    const s = text === undefined ? agentScript.script().body : text;
    return spawnSync(shell, ['-s', '--', ...args], { input: s, encoding: 'utf8', env: { PATH: process.env.PATH, ...(code == null ? {} : { GC_CODE: code }), ...env }, detached: true });
  };

  it('one place is filled in, and the pin is a release', () => {
    const raw = fs.readFileSync(agentScript.FILE, 'utf8');
    assert.equal(raw.split('@@SERVER@@').length, 2);
    assert.match(raw, /^version='\d+\.\d+\.\d+'$/m);
    assert.match(raw, /^sums='[0-9a-f]{64}'$/m);
    assert.ok(raw.endsWith('\nmain "$@"\nexit\n}\n'));
  });

  it('a download that breaks off anywhere runs nothing', () => {
    const s = agentScript.script().body;
    const start = s.indexOf('\n{\n') + 3;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-agentsh-'));
    // the first command and every tool leave a trace
    const traced = s.replace('\nset -eu\n', `\n: > ${dir}/ran\nset -eu\n`);
    const cuts = [start + 1, start + 40, traced.indexOf('main() {') + 30, traced.lastIndexOf('main "$@"'), traced.lastIndexOf('main "$@"') + 4, traced.lastIndexOf('main "$@"') + 9, traced.length - 3];
    for (let i = 1; i < 12; i++) cuts.push(start + Math.floor((traced.length - start - 3) * i / 12));
    for (const n of cuts) {
      const r = run([], { text: traced.slice(0, n) });
      assert.notEqual(r.status, 0, `cut at ${n}`);
      assert.equal(fs.existsSync(`${dir}/ran`), false, `cut at ${n}`);
    }
    // the whole file does run (counter check): it stops at the wrong argument
    run(['x'], { text: traced });
    assert.equal(fs.existsSync(`${dir}/ran`), true);
  });

  it('wrong arguments stop it with a sentence, in German or English', () => {
    const cases = [[[], /Der Code fehlt/, null], [[], /unvollständig/, '7F3A-91C2'], [[], /falsche Zeichen/, '7F3A-91C2-0B5D-E44G'], [[], /falsche Zeichen/, `${CODE.slice(0, 18)}\n`],
      // the code as an argument would be in the process list
      [[CODE], /Aufruf: \[GC_CODE=/], [['--bogus'], /Aufruf/], [['--user'], /Aufruf/], [['--user', 'root'], /root kann nicht/], [['--user', 'Kim X'], /Ungültiger Kontoname/],
      [['--user', '-rf'], /Ungültiger Kontoname/], [['--user', 'a'.repeat(33)], /zu lang/], [['--name', 'a\nb'], /Ungültiger Gerätename/], [['--name', 'x'.repeat(401)], /Ungültiger Gerätename/], [['--no-ssh'], /Aufruf/]];
    for (const [args, re, code] of cases) {
      const r = run(args, { env: { LANG: 'de_DE.UTF-8' }, code });
      assert.equal(r.status, 1, JSON.stringify([args, code]));
      assert.match(r.stderr, re, JSON.stringify([args, code]));
    }
    assert.match(run([], { env: { LANG: 'C.UTF-8' }, code: null }).stderr, /The code is missing/);
    assert.match(run([], { env: { LC_ALL: 'en_GB.UTF-8', LANG: 'de_DE.UTF-8' }, code: null }).stderr, /The code is missing/);
  });

  // stops the script right after its arguments and shows what a program it starts would see
  const afterArguments = (cmd) => agentScript.script().body.replace('  if [ "$(id -u)" -ne 0 ]; then through_sudo; return; fi\n', `  ${cmd}\n  exit 0\n`);

  // what the shell knows after the arguments, in a terminal of its own (script, util-linux)
  const inTerminal = (args, { stdin = '', env = {} } = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-agentsh-'));
    fs.writeFileSync(`${dir}/s`, afterArguments('printf "console=%s code=%s\\n" "$console" "$code"'));
    return spawnSync('script', ['-qec', `cat ${dir}/s | sh -s -- ${args}`, '/dev/null'], { input: stdin, encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH, LANG: 'de_DE.UTF-8', ...env } });
  };

  it('without a code the console of the agent takes over, with one nothing changes', (t) => {
    if (spawnSync('script', ['--version']).status !== 0) return t.skip('no script');
    assert.match(inTerminal('--user kim --name Test --no-tmux --desktop').stdout, /console=yes code=\r?\n/);
    assert.match(inTerminal('--user kim', { env: { GC_CODE: CODE } }).stdout, new RegExp(`console= code=${CODE}`));
    // a code that is there but wrong is said, not passed over
    assert.match(inTerminal('', { env: { GC_CODE: '7F3A' } }).stdout, /unvollständig/);
    // what the console cannot do asks for a code as before
    for (const a of ['--open', '--no-ssh --desktop']) assert.match(inTerminal(a, { stdin: `${CODE}\n` }).stdout, new RegExp(`Code aus GateControl:[^]*console= code=${CODE}`), a);
  });

  it('the console gets every option as it was given, and an agent without one is named', () => {
    const hand = (version, help, set) => run([], { text: agentScript.script().body.replace('\nmain "$@"\n', () => `
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
printf '%s\\n' '#!/bin/sh' 'case $1 in version) echo gatecontrol-agent ${version} ;; help) echo "${help}" ;; *) for a; do printf "<%s>" "$a"; done ;; esac' >"$tmp/gatecontrol-agent"; chmod 755 "$tmp/gatecontrol-agent"; PATH=$tmp:$PATH
package='' lang=de tmux=yes user='' name='' desktop=''; ${set}
confirm_in_gatecontrol
`) });
    const help = 'sudo gatecontrol-agent setup <server> [--lan]';
    assert.equal(hand('9.0.0', help, '').stdout, `<setup><https://${HOST}><--lang><de>`);
    assert.equal(hand('9.0.0', help, "user=kim name='Kims Büro' tmux='' desktop=yes").stdout, `<setup><https://${HOST}><--lang><de><--user><kim><--name><Kims Büro><--no-tmux><--desktop>`);
    const old = hand('1.4.0', 'sudo gatecontrol-agent setup', '');
    assert.deepEqual([old.status, old.stdout], [1, '']);
    assert.match(old.stderr, /Der installierte gatecontrol-agent 1\.4\.0 kann das noch nicht, nötig ist \d+\.\d+\.\d+\. .*Fernzugriff einen Code/);
  });

  it('connected already: an older agent is updated, a new one looks for itself, and nothing else is touched', () => {
    const connected = (version, help, set) => run([], { text: agentScript.script().body.replace('\nmain "$@"\n', () => `
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
printf '%s\\n' '#!/bin/sh' 'case $1 in help) echo "${help}" ;; *) printf "<%s>" "$@"; printf "<%s>" "$LC_ALL" ;; esac' >"$tmp/gatecontrol-agent"; chmod 755 "$tmp/gatecontrol-agent"; PATH=$tmp:$PATH
systemctl() { :; }
install_packages() { printf '<install %s>' "$*"; }
package='' installed=${version} lang=de tmux=yes user='' name='' desktop=''; ${set}
update_connected
`) });
    const pin = agentScript.agent().version;
    const old = connected('1.5.1', 'setup <server>', 'package=/x.deb');
    assert.equal(old.status, 0, old.stderr);
    assert.match(old.stdout, /<install \/x\.deb>/);
    assert.ok(old.stdout.includes(`gatecontrol-agent wurde von 1.5.1 auf ${pin} aktualisiert. Anmeldung und Freigaben sind wie vorher.`), old.stdout);
    assert.equal(old.stderr, '');
    assert.equal(connected(pin, 'sudo gatecontrol-agent update [--check]', '').stdout, '<update><de>');
    assert.match(connected('9.0.0', 'setup <server>', '').stdout, /^==> gatecontrol-agent 9\.0\.0 ist aktuell/);
    assert.match(connected(pin, 'x update x', "user=kim").stderr, /schon verbunden\. Konto, Name und Desktop bleiben/);
  });

  it('no program the script starts finds the code in its environment, not even through a variable of the person', () => {
    const r = run([], { text: afterArguments('env'), env: { code: 'exported', GC_CODE: CODE } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^PATH=/m);
    assert.doesNotMatch(r.stdout, /7F3A/);
  });

  it('every name the line may carry arrives, also long ones of other scripts', () => {
    for (const name of ['漢'.repeat(100), '😀'.repeat(50), "Kim's Büro; $(id)", ' x ']) {
      const line = agentScript.installer({ code: CODE, name }).wget.split(' | ')[1];
      const r = spawnSync('sh', ['-c', line], { input: afterArguments('printf %s "$name"'), encoding: 'utf8', env: { PATH: process.env.PATH }, detached: true });
      assert.deepEqual([r.status, r.stdout], [0, name], r.stderr);
    }
  });

  it('the access was locked while it ran: it says so and gives no advice that cannot work', () => {
    const says = (answer) => run([], { text: agentScript.script().body.replace('\nmain "$@"\n', () => `
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
printf '%s\\n' '#!/bin/sh' 'echo "${answer}"; exit 1' >"$tmp/gatecontrol-agent"; chmod 755 "$tmp/gatecontrol-agent"; PATH=$tmp:$PATH
sleep() { :; }
ssh=yes user=kim tmux='' desktop='' open='' renewed='' lang=de
share_all
`) });
    const locked = says('Unauthorized (401)');
    assert.equal(locked.status, 1);
    assert.match(locked.stderr, /Zugang dieses Rechners inzwischen gesperrt/);
    assert.doesNotMatch(locked.stderr, /später/);
    assert.match(says('timeout').stderr, /Versuche es später als root mit: gatecontrol-agent share ssh --as kim/);
  });

  it('bash (sh of Fedora and Arch) reads it too', (t) => {
    if (spawnSync('bash', ['--version']).status !== 0) return t.skip('no bash');
    assert.match(run([], { shell: 'bash', code: 'x' }).stderr, /missing or incomplete/);
  });
});

describe('scripts/bump-linux-agent.js', () => {
  const { pinned, NEEDED } = require('../scripts/bump-linux-agent');
  const sums = NEEDED.map((n) => `${'a'.repeat(64)}  ${n}\n`).join('');
  it('writes the version and the SHA-256 of SHA256SUMS', () => {
    const out = pinned(fs.readFileSync(agentScript.FILE, 'utf8'), '9.8.7', sums);
    assert.match(out, /^version='9\.8\.7'$/m);
    assert.match(out, new RegExp(`^sums='${require('node:crypto').createHash('sha256').update(sums).digest('hex')}'$`, 'm'));
  });
  it('refuses a release without one of the packages', () => {
    assert.throws(() => pinned(fs.readFileSync(agentScript.FILE, 'utf8'), '9.8.7', sums.replace(/.*armhf.*\n/, '')), /armhf/);
    assert.throws(() => pinned('', '9.8', sums), /X\.Y\.Z/);
  });
});
