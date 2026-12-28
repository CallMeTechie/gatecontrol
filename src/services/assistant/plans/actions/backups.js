'use strict';

const path = require('node:path');
const { texts, ok, midnight } = require('./common');
const { PlanError } = require('../errors');

const service = () => require('../../../autobackup');

/** What a new backup pushes out (autobackup.surplus). */
function drops() {
  const keep = service().getSettings().retention;
  return { keep, drops: service().surplus([{ filename: null, incomplete: [] }, ...service().filesWithInfo()], keep).map((f) => f.filename) };
}

module.exports = [{
  id: 'backup_create', area: 'backups', risk: 'low', reversible: 'not_needed', readArea: null, input: {},
  hint: 'Sicherung von GateControl anlegen, höchstens eine am Tag',
  resolve: () => ({}),
  read: drops,
  prepare(_params, env) {
    // every new backup pushes an old one out: repeated plans must not replace the good ones. A file that was written counts,
    // whether it turned out complete or not
    if (require('../store').ran('backup_create', midnight(env.now), env).some((s) => (s.applied && s.applied.file) || s.state === 'ok' || s.state === 'running')) throw new PlanError('backup_today');
    const files = service().listBackupFiles();
    const d = drops();
    const gone = files.filter((f) => d.drops.includes(f.filename));
    return { key: 'backup', texts: texts('backup_create', {}, {
      before: { at: files.length ? { at: Date.parse(files[0].created) } : { t: 'assistant.plan.never' } },
      warnings: [gone.length === 1 && ['backup_drop', { at: { at: Date.parse(gone[0].created) }, keep: d.keep }], gone.length > 1 && ['backup_drops', { count: gone.length, keep: d.keep }]],
    }) };
  },
  async apply() {
    // written, and something failed afterwards: the file counts for the day all the same
    try { return { file: await service().runBackup() }; } catch (e) { if (e && e.backupFile) e.planApplied = { file: e.backupFile }; throw e; }
  },
  reached(_params, _state, { applied, since }) {
    return service().listBackupFiles().some((f) => f.size > 0 && (applied ? f.filename === applied.file : Date.parse(f.created) >= since));
  },
  async verify(_params, applied) {
    const f = service().listBackupFiles().find((x) => x.filename === applied.file);
    if (!f || !f.size) throw new PlanError('backup_missing');
    const missing = await require('../../../backup').readIncomplete(path.join(service().BACKUP_DIR, f.filename));
    if (missing && missing.length) throw new PlanError('backup_incomplete');
    return ok('backup', { mb: Math.max(1, Math.round(f.size / 1048576)) });
  },
}];
