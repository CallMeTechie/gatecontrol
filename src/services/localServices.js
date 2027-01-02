'use strict';

// guacd (remote desktop) and the virus scanner on this server listen on the server itself only (docs/feature-local-services.md). They ask
// nobody who is there. So only GateControl itself reaches them: two rules of the server's firewall, in a chain of their own (GC_LOCAL), for
// these ports and for connections from the server itself only. No other rule is touched, no policy is changed.
//
//   * Root may connect; GateControl, its web server and its connections to both services run as root (in the container, which shares the
//     network of the host).
//   * Whoever else connects gets that far, and the connection is ended with the first data. Connecting alone has to work: the health check of
//     the guacd image does just that (`nc -z`), and not as root.
//   * What cannot be set (no iptables, no xt_owner: many Synology kernels) leaves everything as it was. The log and the security page say so.
//   * The rules go when the server stops, and scripts/local-services-clear.sh takes away what a killed one left before the next start. An
//     older version would not mind them either: it runs as root as well.
//
// GC_LOCAL_SERVICES_GUARD=0 switches it off.

const fs = require('node:fs');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');

const CHAIN = 'GC_LOCAL';
const GUACD = 4822;
const CLAMD = 3310;
const AGAIN_MS = 5 * 60 * 1000;
const CLEAR = path.join(__dirname, '..', '..', 'scripts', 'local-services-clear.sh');

const logger = () => require('../utils/logger');
const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };

/** The scanner only when it is the one of GateControl (engine „ClamAV auf diesem Server“): one of the operator's own stays open to them. */
function ports() {
  let local = false;
  try { local = require('./scan').getConfig().engine === 'clamav_local'; } catch { /* not known: only guacd */ }
  return local ? [CLAMD, GUACD] : [GUACD];
}

/** How long a packet of an open connection is without data: the two headers, and the time stamps when the server uses them. */
const bare = (v6, stamps) => (v6 ? 40 : 20) + 20 + (stamps ? 12 : 0);
/** … and the first packet of a connection: its options on top, no more. Fast Open could carry data in it, where the server has it on. */
const first = (v6, stamps) => (v6 ? 40 : 20) + 20 + (stamps ? 20 : 12);
const hook = (port) => ['-o', 'lo', '-p', 'tcp', '-m', 'tcp', '--dport', String(port), '-j', CHAIN];
/** For `iptables-restore --noflush`: naming the chain empties it first, all in one step. */
function rules(v6, stamps) {
  return ['*filter', `:${CHAIN} - [0:0]`,
    `-A ${CHAIN} -m owner --uid-owner 0 -j RETURN`,
    `-A ${CHAIN} -p tcp -m tcp --tcp-flags FIN,SYN,RST,ACK SYN -m length --length 0:${first(v6, stamps)} -j RETURN`,
    `-A ${CHAIN} -p tcp -m length ! --length 0:${bare(v6, stamps)} -j REJECT --reject-with tcp-reset`,
    'COMMIT', ''].join('\n');
}

/** run(cmd, args, stdin?) → { code, stdout, stderr }; never rejects. */
function run(cmd, args, stdin) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: 10000 }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || (err && err.message) || '') }));
    child.on('error', () => { /* said by the callback */ });
    if (stdin !== undefined && child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(stdin); }
  });
}
let exec = run;
/** Is root here root of the server? Not in a user namespace: the rules would shut out GateControl itself. */
let isRoot = () => typeof process.getuid === 'function' && process.getuid() === 0 && /^\s*0\s+0\s+4294967295\s*$/.test(read('/proc/self/uid_map'));

const state = { on: false, v6: false, ports: [], error: null, off: false };
let timer = null;
let queue = Promise.resolve();

async function family(v6, want) {
  const ipt = v6 ? 'ip6tables' : 'iptables';
  const stamps = read('/proc/sys/net/ipv4/tcp_timestamps').trim() !== '0'; // one switch for both
  const made = await exec(`${ipt}-restore`, ['-w', '5', '--noflush'], rules(v6, stamps));
  if (made.code !== 0) return made.stderr.trim().split('\n')[0].slice(0, 200) || 'failed';
  const list = await exec(ipt, ['-w', '5', '-S', 'OUTPUT']);
  const now = list.stdout.split('\n').filter((l) => l.startsWith('-A OUTPUT ')).map((l) => l.slice('-A OUTPUT '.length).trim());
  const all = want.map((p) => hook(p).join(' '));
  // in front of everything: another rule there may let all of `lo` pass
  if (list.code === 0 && now.filter((l) => l.endsWith(`-j ${CHAIN}`)).length === all.length && all.every((l) => now.slice(0, all.length).includes(l))) return null;
  for (const p of [CLAMD, GUACD]) for (let i = 0; i < 8 && (await exec(ipt, ['-w', '5', '-D', 'OUTPUT', ...hook(p)])).code === 0; i++);
  for (const p of want) {
    const r = await exec(ipt, ['-w', '5', '-I', 'OUTPUT', '1', ...hook(p)]);
    if (r.code !== 0) return r.stderr.trim().split('\n')[0].slice(0, 200) || 'failed';
  }
  return null;
}

/** Set the rules, or look whether they still stand. Never throws. → status() */
function apply() {
  queue = queue.then(async () => {
    const before = state.error;
    state.off = process.env.GC_LOCAL_SERVICES_GUARD === '0';
    if (state.off) return;
    const want = ports();
    let error = isRoot() ? await family(false, want) : 'GateControl does not run as root of this server';
    if (!error) {
      const six = await family(true, want); // both listen on 127.0.0.1 today; ::1 in case one does later
      state.v6 = six === null;
      if (six && state.ports.length === 0) logger().info({ err: six }, 'local services: no rules for IPv6, they do not listen there');
    } else clear(); // also half of them, whatever stood before
    Object.assign(state, { on: !error, ports: error ? [] : want, error });
    if (error && error !== before) logger().warn({ err: error }, 'local services: guacd and the virus scanner stay reachable for every account of this server — its firewall does not take the rule (often the kernel module xt_owner is missing)');
    else if (!error && before !== null) logger().info({ ports: want }, 'local services: only GateControl reaches them');
  }).catch((err) => { Object.assign(state, { on: false, error: String(err && err.message).slice(0, 200) }); logger().warn({ err: err.message }, 'local services: not protected'); });
  return queue.then(status);
}

let clear = () => { try { execFileSync('sh', [CLEAR], { timeout: 15000, stdio: 'ignore' }); } catch (err) { logger().warn({ err: err.message }, 'local services: rules not taken away'); } };
/** { on, off: switched off by GC_LOCAL_SERVICES_GUARD, ports, error } */
function status() { return { on: state.on, off: state.off, ports: state.ports.slice(), error: state.error }; }

function start() {
  if (timer) return;
  apply();
  timer = setInterval(apply, AGAIN_MS);
  timer.unref();
}
function stop() {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  clear();
  Object.assign(state, { on: false, v6: false, ports: [], error: null });
}

module.exports = {
  start, stop, apply, status, rules, hook, ports, CHAIN,
  _setForTest(o = {}) { exec = o.exec || run; if (o.isRoot) isRoot = o.isRoot; if (o.clear) clear = o.clear; Object.assign(state, { on: false, v6: false, ports: [], error: null, off: false }); },
};
