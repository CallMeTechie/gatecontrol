'use strict';

// Making and checking a backup, and the update of GateControl (docs/feature-mcp.md „Sicherung und Updates (F7)“). Putting one in and
// deleting backups or logs stay with the person (../exceptions.js by_hand).

const { McpError } = require('../../errors');
const { no } = require('./homekit');

const auto = () => require('../../../autobackup');
const offsite = () => require('../../../offsite');
const licensed = () => { if (!require('../../../license').hasFeature('scheduled_backups')) throw new McpError('license_limit'); };
const at = (x) => ({ word: 'at', at: new Date(x).toISOString() });
const size = (n) => ({ word: n >= 1048576 ? 'mb' : 'kb', n: Math.max(1, Math.round(n / (n >= 1048576 ? 1048576 : 1024))) });
const MINUTE = 60000;
/** A storage target that does not answer must not hold up the page. */
const LOOK_MS = 15000;
/** It took longer than that, or the place cannot be reached: what the endpoint says → a word of ours. */
const WHY = { NO_SPACE: 'no_space', TRANSPORT_FAILED: 'target_silent' };
const plainly = async (fn) => { try { return await fn(); } catch (e) { const w = e instanceof McpError && !e.finished && WHY[e.extra.reason]; throw w ? new McpError(w) : e; } };

const soon = (p) => { let t; return Promise.race([p, new Promise((r, no_) => { t = setTimeout(() => no_(new Error('timeout')), LOOK_MS); })]).finally(() => clearTimeout(t)); };
/** The newest archive at a target, asked there. → { name, size } | null none | false it does not answer */
async function newest(id) {
  try { const [f] = await soon(offsite().listRemoteFiles(id)); return f ? { name: f.name, size: Number(f.size) || 0 } : null; } catch { return false; }
}
const target = (id) => { const t = offsite().listTargets().find((x) => x.id === id); if (!t) throw new McpError('not_found', { field: 'target' }); return t; };
/** An archive is named after the clock of the server (autobackup.js formatTimestamp). */
const timeOf = (name) => { const [y, m, d, h, i, s] = name.match(/\d\d/g).reduce((l, x, n) => (n === 1 ? [l[0] + x] : [...l, x]), []).map(Number); return new Date(y, m - 1, d, h, i, s); };

module.exports = {
  'backups.run': {
    route: 'POST /settings/autobackup/run', area: 'maintenance', effect: 'change', patience: 30 * MINUTE, slow: () => true,
    de: 'Sicherung starten', en: 'Start a backup', params: {},
    async state() {
      const b = await auto().latestBackupInfo();
      const { retention } = auto().getSettings();
      const ready = offsite().getOffsiteSettings().passphrase_set;
      return { last: b ? { file: b.filename, created: b.created } : null, keep: retention, goes: auto().goesWithNext().map((f) => f.filename), also: ready ? offsite().listTargets().filter((t) => t.enabled).map((t) => t.name) : [] };
    },
    plan(p, now) {
      licensed();
      return {
        target: 'backup:run', did: ['backup_run', {}],
        lines: [['backup_last', now.last ? at(now.last.created) : { word: 'backup_none' }], ['backup_where', { word: 'backup_here' }], ...now.also.map((x) => ['backup_also', x]), ['backup_keeps', { word: now.keep === 1 ? 'backups_1' : 'backups_n', n: now.keep }]],
        warnings: [...(now.goes.length ? [now.keep === 1 ? 'backup_only_newest' : [now.goes.length === 1 ? 'backup_oldest' : 'backup_oldest_n', { n: now.goes.length, keep: now.keep }]] : []), 'backup_time'],
      };
    },
    async run(p, now, ctx) {
      const b = await plainly(() => ctx.call('POST /settings/autobackup/run', {}));
      return { file: b.filename, missing: (b.incomplete || []).map((x) => String(x.name || x.id).slice(0, 100)) };
    },
    outcome: (r) => ((r.missing || []).length ? { did: 'backup_partly' } : {}),
    facts: (r) => [['backup_file', r.file], ['backup_missing', (r.missing || []).length ? r.missing.join(', ') : { word: 'backup_nothing' }, ...((r.missing || []).length ? ['warn'] : [])]],
  },
  'backups.verify': {
    route: 'POST /settings/backup/targets/:id/verify', area: 'maintenance', effect: 'change', patience: 60 * MINUTE, slow: () => true,
    de: 'Neueste Sicherung auf einem Speicherziel prüfen', en: 'Check the newest backup at a storage target',
    params: { target: { type: 'id', say: 'Number of the storage target from backups.targets. Backups that lie only on the server cannot be checked' } },
    async state(p) { const t = target(p.target); return { name: t.name, newest: await newest(p.target) }; },
    plan(p, now) {
      licensed();
      if (!offsite().getOffsiteSettings().passphrase_set) throw no('target', 'no_passphrase');
      if (now.newest === false) throw no('target', 'unreachable');
      if (!now.newest) throw no('target', 'no_backup');
      return {
        target: `backup_target:${p.target}`, did: ['backup_verified', { name: now.name }],
        lines: [['backup_place', now.name], ['backup_newest', at(timeOf(now.newest.name))], ['backup_size', size(now.newest.size)]], warnings: ['backup_only_reads'],
      };
    },
    async run(p, now, ctx) {
      try {
        const b = await plainly(() => ctx.call('POST /settings/backup/targets/:id/verify', { params: { id: p.target } }));
        return { readable: true, place: now.name, file: b.file, version: b.gc_version || null, devices: b.counts.peers, addresses: b.counts.routes, people: b.counts.users, missing: (b.plugins_incomplete || []).map((x) => String(x.name || x.id).slice(0, 100)), key: !!b.include_key };
      } catch (e) {
        // that it cannot be read is what the check found out
        if (e instanceof McpError && ['CORRUPT', 'DECRYPT_FAILED'].includes(e.extra.reason)) return { readable: false, place: now.name, file: now.newest.name, why: e.extra.reason === 'CORRUPT' ? 'damaged' : 'passphrase' };
        throw e;
      }
    },
    outcome: (r) => (!r.readable ? { did: 'backup_bad' } : r.missing.length ? { did: 'backup_verified_partly' } : {}),
    facts(r) {
      const head = [['backup_place', r.place], ['backup_from', at(timeOf(r.file))]];
      if (!r.readable) return [...head, ['backup_state', { word: `backup_${r.why}` }, 'warn']];
      return [...head, ...(r.version ? [['backup_version', r.version]] : []), ['backup_state', { word: r.missing.length ? 'backup_partly' : 'backup_readable' }, ...(r.missing.length ? ['warn'] : [])],
        ['backup_holds', { word: 'backup_counts', counts: { devices: r.devices, addresses: r.addresses, people: r.people } }], ['backup_missing', r.missing.length ? r.missing.join(', ') : { word: 'backup_nothing' }, ...(r.missing.length ? ['warn'] : [])],
        ['backup_key', { word: r.key ? 'backup_key_in' : 'backup_key_out' }]];
    },
  },
  'server.update': {
    route: 'POST /system/auto-update/trigger', area: 'maintenance', effect: 'hard',
    de: 'GateControl aktualisieren', en: 'Update GateControl', params: {},
    async state() {
      const u = require('../../../autoUpdate').getStatus();
      const b = await require('../../../lastBackup').last();
      return { version: u.running_version, to: require('../../../releaseWatch').latestVersion('server'), updater: u.status, by_itself: u.mode !== 'manual' && !u.window.enabled, window: u.mode !== 'manual' && u.window.enabled, went_wrong: u.bad_version || null, backup: b && { file: b.file, created: b.created, state: b.state, missing: b.missing } };
    },
    plan(p, now) {
      if (now.updater !== 'active') throw new McpError('no_updater');
      if (now.by_itself) throw new McpError('updates_itself');
      if (!now.to) throw new McpError('version_unknown');
      if (require('../../../../utils/version').compareSemver(now.version, now.to) >= 0) throw new McpError('no_change');
      const b = now.backup;
      const { ageOf, OLD_MS } = require('../../../lastBackup');
      const days = b ? Math.floor(ageOf(b) / 86400000) : 0;
      const old = !b || ageOf(b) >= OLD_MS;
      return {
        target: 'server:update', single: true, did: ['server_update', { to: now.to }],
        lines: [['version_was', now.version], ['version_is', now.to], ['backup_last', b ? at(b.created) : { word: 'backup_none' }, ...(old ? ['warn'] : [])], ...(b ? [['backup_state', { word: `backup_is_${b.state}` }, ...(['unchecked', 'partly'].includes(b.state) ? ['warn'] : [])]] : [])],
        warnings: [...(!b ? ['server_no_backup'] : old ? [days === 1 ? 'server_old_backup_1' : ['server_old_backup', { n: days }]] : []), ...(b && b.missing.length ? [['server_backup_partly', { names: b.missing.join(', ') }]] : []), ...(now.went_wrong === now.to ? ['server_went_wrong'] : []), 'server_away', 'server_sessions', now.window ? 'server_minutes_window' : 'server_minutes'],
      };
    },
    async run(p, now, ctx) {
      const b = await ctx.call('POST /system/auto-update/trigger', {});
      if (b.queued !== true) throw new McpError(b.reason === 'cooldown' ? 'update_cooldown' : 'no_updater');
      return { started: true, to: now.to, next: 'It begins within about 5 minutes. GateControl and these tools are away for some minutes then. Afterwards look at system.auto_update.' };
    },
  },
};
