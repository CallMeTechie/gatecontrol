'use strict';

// Only GateControl itself reaches guacd and the virus scanner (src/services/localServices.js). Here with a made-up iptables, nothing touches the
// firewall of this computer; the real one in a network of its own: tests/live/local-services.sh.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, teardown } = require('./helpers/setup');

const ROOT = path.join(__dirname, '..');
let S, engine, output, calls, broken, cleared;
/** iptables with one chain OUTPUT for each family. */
async function exec(cmd, args, stdin) {
  calls.push([cmd, ...args]);
  if (broken(cmd, args)) return { code: 2, stdout: '', stderr: "Couldn't load match `owner'\nTry more" };
  if (cmd.endsWith('-restore')) { assert.match(stdin, /^\*filter\n:GC_LOCAL - \[0:0\]\n[\s\S]*COMMIT\n$/); return { code: 0, stdout: '', stderr: '' }; }
  const list = output[cmd];
  const [op, chain, ...rest] = args.slice(2);
  assert.equal(chain, 'OUTPUT', 'no other chain is touched');
  if (op === '-S') return { code: 0, stdout: ['-P OUTPUT ACCEPT', ...list.map((r) => `-A OUTPUT ${r}`), ''].join('\n'), stderr: '' };
  const rule = (op === '-I' ? rest.slice(1) : rest).join(' ');
  if (op === '-I') { list.unshift(rule); return { code: 0, stdout: '', stderr: '' }; }
  assert.equal(op, '-D');
  const i = list.indexOf(rule);
  if (i < 0) return { code: 1, stdout: '', stderr: 'Bad rule' };
  list.splice(i, 1);
  return { code: 0, stdout: '', stderr: '' };
}
before(async () => {
  await setup();
  require('../src/services/scan').getConfig = () => ({ engine });
  S = require('../src/services/localServices');
});
after(() => { S.stop(); teardown(); });
beforeEach(() => {
  engine = 'none'; calls = []; cleared = 0; broken = () => false; output = { iptables: ['-o lo -j ACCEPT'], ip6tables: [] };
  delete process.env.GC_LOCAL_SERVICES_GUARD;
  S._setForTest({ exec, isRoot: () => true, clear: () => { cleared++; } });
});
const G = '-o lo -p tcp -m tcp --dport 4822 -j GC_LOCAL';
const C = '-o lo -p tcp -m tcp --dport 3310 -j GC_LOCAL';

describe('only GateControl reaches the local services', () => {
  it('guacd always, the scanner only when it is the one of GateControl; in front of the other rules, which stay', async () => {
    assert.deepEqual(await S.apply(), { on: true, off: false, ports: [4822], error: null });
    assert.deepEqual(output, { iptables: [G, '-o lo -j ACCEPT'], ip6tables: [G] });
    engine = 'clamav_local';
    await S.apply();
    assert.deepEqual([output.iptables.slice(0, 2).sort(), output.iptables.slice(2)], [[C, G], ['-o lo -j ACCEPT']]);
    calls = [];
    await S.apply();
    assert.equal(calls.filter((c) => c.includes('-I') || c.includes('-D')).length, 0, 'they stand: nothing to do');
    output.iptables.unshift('-o lo -j LOG');
    await S.apply();
    assert.ok(output.iptables[0].endsWith('GC_LOCAL') && output.iptables[1].endsWith('GC_LOCAL') && output.iptables.length === 4);
    engine = 'clamav_net';
    await S.apply();
    assert.deepEqual(output.iptables, [G, '-o lo -j LOG', '-o lo -j ACCEPT'], 'one of the operator');
  });
  it('root may, the others get no data through; with and without time stamps, for both families', () => {
    for (const [v6, stamps, n, syn] of [[false, true, 52, 60], [false, false, 40, 52], [true, true, 72, 80], [true, false, 60, 72]]) {
      const r = S.rules(v6, stamps).split('\n');
      assert.equal(r[2], '-A GC_LOCAL -m owner --uid-owner 0 -j RETURN');
      assert.ok(r[3].includes(` SYN -m length --length 0:${syn} -j RETURN`), r[3]);
      assert.ok(r[4].includes(`! --length 0:${n} -j REJECT --reject-with tcp-reset`), r[4]);
    }
  });
  it('what does not work leaves nothing behind and stops nothing: no module, no IPv6, not really root, switched off', async () => {
    broken = (cmd) => cmd.startsWith('iptables');
    const s = await S.apply();
    assert.deepEqual([s.on, s.ports, s.error, cleared], [false, [], "Couldn't load match `owner'", 1]);
    assert.deepEqual(output.iptables, ['-o lo -j ACCEPT']);
    // the first goes in, the second does not: nothing stays, whatever was before
    engine = 'clamav_local';
    S._setForTest({ exec, isRoot: () => true, clear: () => { for (const k of ['iptables', 'ip6tables']) output[k] = output[k].filter((x) => !x.endsWith('GC_LOCAL')); } });
    broken = () => true;
    await S.apply();
    let in_ = 0;
    broken = (cmd, args) => args.includes('-I') && ++in_ % 2 === 0;
    for (let i = 0; i < 2; i++) { assert.equal((await S.apply()).on, false); assert.deepEqual(output.iptables, ['-o lo -j ACCEPT']); }
    engine = 'none';
    broken = (cmd) => cmd.startsWith('ip6tables');
    assert.equal((await S.apply()).on, true);
    S._setForTest({ exec, isRoot: () => false, clear: () => { cleared++; } });
    calls = [];
    assert.equal((await S.apply()).on, false);
    assert.equal(calls.length, 0);
    S._setForTest({ exec: async () => { throw new Error('weg'); }, isRoot: () => true, clear: () => {} });
    assert.deepEqual([(await S.apply()).on, (await S.apply()).error], [false, 'weg']);
    process.env.GC_LOCAL_SERVICES_GUARD = '0';
    S._setForTest({ exec, isRoot: () => true, clear: () => {} });
    calls = [];
    assert.deepEqual([(await S.apply()).off, calls.length], [true, 0]);
  });
  it('the security page says what holds', async () => {
    const { runCheck } = require('../src/services/securityCheck');
    const look = async () => { const c = (await runCheck({ userId: 1, budgetMs: 1 })).checks.find((x) => x.id === 'local_services'); return [c.status, c.severity, c.off]; };
    assert.deepEqual(await look(), ['na', 'info', false]);
    await S.apply();
    assert.equal((await look())[0], 'pass');
    broken = () => true;
    await S.apply();
    assert.deepEqual(await look(), ['fail', 'info', false]);
    process.env.GC_LOCAL_SERVICES_GUARD = '0';
    await S.apply();
    assert.deepEqual(await look(), ['fail', 'info', true]);
  });
  it('a killed one: cleared before the next start, and both connections come from the server process, which runs as root', () => {
    const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
    const e = read('entrypoint.sh');
    assert.ok(e.indexOf('local-services-clear.sh') > 0 && e.indexOf('local-services-clear.sh') < e.indexOf('exec "$@"'));
    const conf = read('supervisord.conf');
    assert.match(/\[supervisord\][^[]*/.exec(conf)[0], /^user=root$/m);
    assert.ok(!/^user=/m.test(/\[program:node\][^[]*/.exec(conf)[0]));
    assert.ok(!/setuid|child_process|worker_threads/.test(read('src/services/scan/clamd.js') + read('src/services/scan/net.js') + read('src/tunnel/guacTunnel.js')));
  });
});
