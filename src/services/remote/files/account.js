'use strict';

// A channel with the rights of one account, started by root (docs/feature-ssh-files.md „Mit den Rechten des Kontos ändern“).
// Who gets one, and when, is decided in way.js (wayFor).
//
//   openReserve(client, { password | direct }) a process of root that waits for one line → reserve
//   become(reserve, who, root)                 it becomes the account `who`, for ever → Sftp
//
// Which account it is by then is not asked of the process: it says its number while it is still root, the number stays, and
// root reads /proc/<number>/status over its own channel. Only when all of that is right the first byte of SFTP is sent.
//
// The numbers are looked at here and in the script: setpriv takes 4294967295 and 4294967296 for "leave it as it is", which is
// root with everything it may do.

const { Sftp, SftpError } = require('./sftp');
const open = require('./open');

const ID_MAX = 4294967294;
const NOBODY = 65534;
const GROUPS_MAX = 2;
const WAIT_MS = 5000;
/**
 * What says plainly that this device gives no such channel: our own mark, a channel refused, a refusal of sudo. Only then somebody
 * else does it. Everything else (too slow, an end without a mark, a sudo that fails for a reason of its own) says nothing.
 */
const CANNOT = new Set(['no_sftp', 'exec_refused', 'no_sudo', 'sudo_limited', 'sudo_tty', 'account_locked', 'password_wrong', 'second_factor']);
const ANSWER_MS = 20000;
const ONCE_MS = 60000;
const ACCOUNTS_MAX = 2;
const SPARE_MS = 10000;
const BREAK_MS = 500;
const RESERVE_MS = 10 * 60 * 1000; // one that nobody needed
/** Who is in one of these can become root, or read what lies on the drives and in the logs. */
const NEVER = new Set(['root', 'docker', 'lxd', 'incus', 'incus-admin', 'libvirt', 'kvm', 'disk', 'sudo', 'wheel', 'admin', 'adm', 'shadow', 'systemd-journal']);

const isId = (n) => Number.isInteger(n) && n >= 1 && n <= ID_MAX && n !== NOBODY;

const PRIVILEGES = '--no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all';

/**
 * What runs as root until it is somebody else: fixed text, nothing of a person or a device is in it. Nothing of root goes
 * along: open files, folder, environment, umask, limits. Whether this setpriv knows all of it is tried before it says that it is
 * ready (`start`, then its number). `none` only when something is missing, root lacks the right to change who it is or to give
 * rights up (CAP_SETGID 6, CAP_SETUID 7, CAP_SETPCAP 8 in CapBnd, some containers), or setpriv itself says no (1): one that could not even
 * be started, for want of memory or processes, ends without a mark. Then one line: uid gid group[,group].
 */
function script(start, none) {
  const paths = open._paths || open.SERVER_PATHS;
  return [
    'cd / || exit 3; umask 022; ulimit -c 0; ulimit -n 1024; ulimit -u unlimited 2>/dev/null || ulimit -p unlimited 2>/dev/null',
    'for i in 3 4 5 6 7 8 9; do eval "exec $i>&-"; done',
    `S=; for p in ${paths.join(' ')}; do if [ -x "$p" ]; then S=$p; break; fi; done`,
    `P=/usr/bin/setpriv; E=/usr/bin/env; [ -n "$S" ] && [ -x $P ] && [ -x $E ] || { echo ${none}; exit 0; }`,
    'B=; while read -r k v; do [ "$k" = CapBnd: ] && B=$v; done 2>/dev/null </proc/self/status',
    `case "$B" in *[!0-9a-f]*|""|?|??) ;; *[13579bdf][cdef]?) ;; *) echo ${none}; exit 0;; esac`,
    `$E -i $P --reuid=1 --regid=1 --groups=1 ${PRIVILEGES} /bin/true 2>/dev/null; r=$?; [ $r != 1 ] || { echo ${none}; exit 0; }; [ $r = 0 ] || exit 4`,
    `echo ${start}; echo $$`,
    'IFS= read -r x || exit 0',
    'case "$x" in *[!0-9,\\ ]*|"") exit 3;; esac',
    'set -f; set -- $x; [ $# = 3 ] || exit 3',
    'case "$3" in ,*|*,|*,,*) exit 3;; esac',
    `for n in "$1" "$2" $(IFS=,; echo $3); do case "$n" in 0*|${NOBODY}|???????????*) exit 3;; esac; [ "$n" -ge 1 ] && [ "$n" -le ${ID_MAX} ] || exit 3; done`,
    `exec $E -i PATH=/usr/bin:/bin $P --reuid="$1" --regid="$2" --groups="$3" ${PRIVILEGES} "$S"`,
  ].join('; ');
}

/** who: { uid, gid, groups: [gid, …] } → the line for the script; "invalid": one of the numbers is none of an account */
function lineOf({ uid, gid, groups }) {
  if (!Array.isArray(groups) || !groups.length || groups.length > GROUPS_MAX || new Set(groups).size !== groups.length || groups[0] !== gid) throw new SftpError('invalid');
  if (![uid, gid, ...groups].every(isId)) throw new SftpError('invalid');
  return `${uid} ${gid} ${groups.join(',')}\n`;
}

/**
 * As few groups as possible: that of the account, and that of the folder when it is a member there. groups: the lines of
 * /etc/group as [{ name, gid, members: [name] }] → [gid] | null: its own group is one that nobody gets.
 */
function groupsFor({ name, gid }, folderGid, groups) {
  const allowed = (g) => isId(g) && !groups.some((x) => x.gid === g && NEVER.has(x.name));
  if (!allowed(gid)) return null;
  const member = groups.some((x) => x.gid === folderGid && x.members.includes(name));
  return folderGid !== gid && member && allowed(folderGid) ? [gid, folderGid] : [gid];
}

/** Does /proc/<pid>/status say that this is sftp-server with exactly the rights of `who`? */
function proves(text, { uid, gid, groups }) {
  const get = (k) => { const m = new RegExp(`^${k}:[ \\t]*(.*)$`, 'm').exec(text); return m ? m[1].trim().split(/\s+/).filter(Boolean) : []; };
  const four = (k, n) => { const v = get(k); return v.length === 4 && v.every((x) => x === String(n)); };
  const none = (k) => { const v = get(k); return v.length === 1 && /^0+$/.test(v[0]); };
  return get('Name').join(' ') === 'sftp-server' && /^[RSD]$/.test(get('State')[0] || '') && four('Uid', uid) && four('Gid', gid)
    && get('Groups').map(Number).sort((a, b) => a - b).join() === groups.slice().sort((a, b) => a - b).join()
    && ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb'].every(none) && get('NoNewPrivs').join() === '1';
}

/** The number it says after the mark: → { ch, pid, close } */
function ready(ch, timeoutMs, head) {
  return new Promise((resolve, reject) => {
    let got = head || Buffer.alloc(0);
    const close = () => { try { ch.close(); } catch { /* closed */ } };
    const end = (e, r) => {
      clearTimeout(timer);
      ch.removeListener('data', on); ch.removeListener('close', gone);
      if (e) { close(); reject(e); } else resolve(r);
    };
    const look = () => {
      const m = /^([1-9]\d{0,9})\n$/.exec(got.toString('latin1'));
      if (m) end(null, { ch, pid: Number(m[1]), used: false, close });
      else if (got.length > 11 || got.includes(10)) end(new SftpError('protocol'));
    };
    const on = (d) => { got = Buffer.concat([got, d]); look(); };
    const gone = () => end(new SftpError('closed'));
    const timer = setTimeout(() => end(new SftpError('timeout')), timeoutMs);
    ch.on('error', () => {}); // for as long as it lives
    ch.on('data', on); ch.on('close', gone);
    look();
  });
}

/**
 * direct: the connection itself is root's, no sudo. Errors as in open.js; "no_sftp": this device cannot do it (no sftp-server,
 * no setpriv, or one that does not know what is needed).
 */
async function openReserve(client, { password = null, direct = false, timeoutMs } = {}) {
  const o = { password, ...(timeoutMs ? { timeoutMs } : {}) };
  return (await (direct ? open._direct(client, o, script, ready) : open._throughSudo(client, o, script, ready))).result;
}

/**
 * → Sftp with the rights of `who`. root: the Sftp of root, that looks. Anything else than the whole proof: the channel is
 * closed, nothing was said to it, and the error is "account_lost" (or "invalid", before anything was sent).
 */
async function become(reserve, who, root, { timeoutMs = WAIT_MS } = {}) {
  const line = lineOf(who);
  if (reserve.used) throw new SftpError('invalid');
  reserve.used = true;
  let gone = false;
  let early = false;
  const onClose = () => { gone = true; };
  const onData = () => { early = true; }; // sftp-server says nothing before it is asked
  reserve.ch.on('close', onClose); reserve.ch.on('data', onData);
  try {
    reserve.ch.write(line);
    const until = performance.now() + timeoutMs;
    for (;;) {
      const text = await statusOf(root, reserve.pid);
      if (gone || early || text === null) break;
      if (proves(text, who)) {
        if (gone || early) break;
        reserve.ch.removeListener('close', onClose); reserve.ch.removeListener('data', onData);
        const s = await Sftp.open(reserve.ch, { timeoutMs });
        s.timeoutMs = ANSWER_MS; // from here on as long as root has
        s.onceMs = ONCE_MS; // its sftp-server is the account's: one that only drips does not hold a request for minutes
        return s;
      }
      // it is sftp-server already, with other rights: waiting changes nothing
      if (/^Name:\s*sftp-server$/m.test(text) || performance.now() > until) break;
      await new Promise((r) => { setTimeout(r, 10); });
    }
  } catch (e) {
    reserve.close();
    if (root.closed) throw e;
    throw new SftpError('account_lost');
  } finally { reserve.ch.removeListener('close', onClose); reserve.ch.removeListener('data', onData); }
  reserve.close();
  throw new SftpError('account_lost');
}

/** /proc/<pid>/status as root sees it | null: there is no such process any more */
async function statusOf(root, pid) {
  let h;
  try { h = await root.openFile(`/proc/${pid}/status`, 'read'); } catch (e) { if (root.closed) throw e; return null; }
  try { return ((await root.read(h, 0, 16 * 1024)) || Buffer.alloc(0)).toString('latin1'); } catch (e) { if (root.closed) throw e; return null; } finally { await root.closeHandle(h).catch(() => {}); }
}

/**
 * The channels of one „Als Administrator“: at most two accounts at a time, each with its own for ever. An account whose change
 * went wrong or whose channel ended is lost until all of it ends: it could have done that itself, and must not get root instead.
 *
 * spare(password): with a password of sudo, right after root has its channel. One after the other, the first that fails is the
 * last: a wrong password counts once on the device. Without: a channel is opened when it is needed.
 */
class Accounts {
  constructor(client, root, { direct = false, reserveMs = RESERVE_MS, spareMs = SPARE_MS, gone = new Set(), onLost = () => {} } = {}) {
    Object.assign(this, { client, root, direct, reserveMs, spareMs, onLost, spares: [], of: new Map(), gone, onNeed: false, usable: false, late: false, ended: false });
  }

  /** Can root read /proc? Else nobody could prove who a channel is, and there is none. On its own connection it needs no more. */
  able(yes) { this.usable = yes; this.onNeed = yes && this.direct; }

  /** password: a Buffer, or null (sudo asks for none, or the connection is root's own). */
  async spare(password) {
    if (!this.usable || this.ended) return 0;
    if (!password) { this.onNeed = true; return 0; }
    while (this.spares.length < ACCOUNTS_MAX && !this.ended) {
      let r;
      try { r = await openReserve(this.client, { password, timeoutMs: this.spareMs }); } catch (e) {
        // the device says it cannot, or allows no more: then there are fewer. Anything else: then nobody does it instead
        if (!CANNOT.has(e.code)) this.late = true;
        break;
      }
      if (this.ended) { r.close(); break; }
      this.spares.push(r);
      r.ch.on('close', () => { if (this.spares.includes(r)) this.late = true; this.spares = this.spares.filter((x) => x !== r); });
    }
    if (this.spares.length) { this.timer = setTimeout(() => this._drop(), this.reserveMs); this.timer.unref(); }
    return this.spares.length;
  }

  _drop() { clearTimeout(this.timer); for (const r of this.spares.splice(0)) r.close(); }

  can(uid) { return !this.ended && (this.of.has(uid) || (this.of.size + this.gone.size < ACCOUNTS_MAX && (this.onNeed || this.spares.length > 0))); }
  /** Or there should have been a channel, and it did not start in time or ended by itself. */
  lost(uid) { return this.gone.has(uid) || (this.late && !this.ended && !this.of.has(uid) && !this.spares.length && this.of.size + this.gone.size < ACCOUNTS_MAX); }

  /** → Sftp with the rights of `who` (way.js). "account_lost": not in this session any more; "account_none": there is none for it. */
  async get(who) {
    if (this.ended) throw new SftpError('ended');
    if (this.lost(who.uid)) throw new SftpError('account_lost');
    if (!this.of.has(who.uid)) {
      if (!this.can(who.uid)) throw new SftpError('account_none');
      const p = this._begin(who);
      p.catch(() => {});
      this.of.set(who.uid, p);
    }
    return this.of.get(who.uid);
  }

  async _begin(who) {
    let r = this.spares.shift();
    // what fails before the account is named is the device, not the account: then there is none, for nobody
    if (!r) {
      try { r = await openReserve(this.client, { direct: this.direct, timeoutMs: this.spareMs }); } catch (e) {
        this.of.delete(who.uid);
        if (!CANNOT.has(e.code)) throw e.code === 'closed' ? e : new SftpError('account_unclear'); // it may work the next time
        this.onNeed = false;
        throw new SftpError('account_none');
      }
    }
    if (this.ended) { r.close(); throw new SftpError('ended'); }
    try {
      const s = await become(r, who, this.root);
      if (this.ended) { s.close('ended'); throw new SftpError('ended'); }
      s.onClosed(() => this._lose(who));
      return s;
    } catch (e) {
      r.close();
      if (!this.ended && !this.root.closed) { this._lose(who); throw new SftpError('account_lost'); }
      throw e;
    }
  }

  _lose(who) {
    if (this.ended || this.gone.has(who.uid)) return;
    this.of.delete(who.uid);
    this.gone.add(who.uid);
    // did the whole connection break, all channels end, and it was not the account: then it is not lost for the next one
    let off = () => {};
    const timer = setTimeout(() => { off(); if (!this.ended) this.onLost(who); }, BREAK_MS);
    timer.unref();
    off = this.root.onClosed(() => { clearTimeout(timer); this.gone.delete(who.uid); });
  }

  end(reason = 'ended') {
    if (this.ended) return;
    this.ended = true;
    this._drop();
    for (const p of this.of.values()) p.then((s) => s.close(reason), () => {});
    this.of.clear();
  }
}

module.exports = { Accounts, openReserve, become, groupsFor, isId, NEVER, _script: script, _lineOf: lineOf, _proves: proves };
