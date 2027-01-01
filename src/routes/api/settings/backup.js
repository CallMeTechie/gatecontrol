'use strict';

// Backup, restore, autobackup and activity-log housekeeping endpoints.
// Carved out of the legacy 863-LOC settings.js — semantics unchanged.

const { Router } = require('express');
const multer = require('multer');
const { rotateCsrfToken } = require('../../../middleware/csrf');
const activity = require('../../../services/activity');
const backup = require('../../../services/backup');
const logger = require('../../../utils/logger');
const { withTask } = require('../../../utils/loopStall');
const { requireFeature } = require('../../../middleware/license');
const { checkRanges, hasErrors, sendFieldErrors } = require('../../../utils/settingsValidate');
const { uploadLimiter } = require('../../../middleware/rateLimit');
const { requireConfirmation } = require('../../../middleware/confirmIdentity');
const gcbk = require('../../../services/offsite/gcbk');

// Backups carry plugin code and data since format 5 (≤ 512 MB raw, see
// services/plugins/backup.js) — base64 in JSON needs a third more — and,
// with "Plugin-Medien im Backup", up to 128 MB of plugin media (raw): about
// 860 MB of JSON at most. The upload goes to a private folder on the backup
// disk (never into memory) and is read in pieces (backup.readBackupFile).
const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024;
const { storage: uploadStorage, readUpload, removeUpload } = require('../../../services/backupUpload');
const { actorId } = require('../../../utils/principal');
const upload = multer({ storage: uploadStorage(), limits: { fileSize: MAX_UPLOAD_BYTES } });

const router = Router();

/**
 * POST /api/settings/clear-logs — Clear activity log
 */
router.post('/clear-logs', async (req, res) => {
  try {
    const deleted = activity.cleanup(0);
    activity.log('logs_cleared', 'Activity log cleared', {
      source: 'admin',
      ipAddress: req.ip,
      severity: 'warning',
    });
    res.json({ ok: true, deleted });
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to clear logs');
    res.status(500).json({ ok: false, error: req.t('error.settings.logs_clear') });
  }
});

/**
 * Chunks to an HTTP response with backpressure; rejects when the client went
 * away (a 'drain' would never come).
 */
function responseSink(res) {
  return (chunk) => {
    if (res.destroyed || res.writableEnded) return Promise.reject(new Error('client closed the connection'));
    if (res.write(chunk)) return undefined;
    return new Promise((resolve, reject) => {
      const done = (err) => { res.off('drain', onDrain); res.off('close', onClose); if (err) reject(err); else resolve(); };
      const onDrain = () => done();
      const onClose = () => done(new Error('client closed the connection'));
      res.on('drain', onDrain);
      res.on('close', onClose);
    });
  };
}

// A backup carries every account with its password hash: administrator session and a fresh confirmation for every way
// to take one out of the server (header X-GC-Confirm, never in the address). Level 'strong', not 'admin': right after
// the own last factor was removed the password still does — nobody may be left without a backup of the server.
const confirmDownload = [requireAdminSession, requireConfirmation({ level: 'strong' })];

/**
 * GET /api/settings/backup — Download backup as JSON (confirmed)
 *
 * Collected asynchronously and streamed (compact JSON, as res.json sent it):
 * with plugin data a backup has up to a few hundred MB — building and
 * stringifying it in one go blocked the event loop for many seconds.
 */
router.get('/backup', confirmDownload, async (req, res) => {
  let data;
  try {
    data = await withTask('backup.download', () => backup.collectBackup());
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to create backup');
    return res.status(500).json({ ok: false, error: req.t('error.backup.create') });
  }
  const filename = `gatecontrol-backup-${new Date().toISOString().slice(0, 10)}.json`;

  activity.log('backup_created', 'Backup downloaded', {
    source: 'admin',
    ipAddress: req.ip,
    severity: 'info',
  });

  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  // plugins of which a part is missing (the page says so after the download)
  const incomplete = data.plugins_incomplete || [];
  res.setHeader('X-GC-Backup-Incomplete', String(incomplete.length));
  if (incomplete.length) {
    logger.warn({ plugins: incomplete.map((p) => p.id) }, `Backup download incomplete: ${require('../../../services/autobackup').incompleteLine(incomplete)}`);
  }
  try {
    await withTask('backup.download', () => backup.writeBackup(responseSink(res), data));
  } catch (err) {
    // headers are out: a half-sent body can only be cut off (the client sees an incomplete download)
    logger.error({ error: err.message }, 'Failed to send backup');
    await data.release();
    res.destroy();
    return;
  }
  await data.release(); // the snapshots of the plugin data
  res.end();
});


// ── Encrypted archives (.gcbk, docs/feature-release-b.md §7) ──────────────
function passphraseOf(req) {
  const given = req.body && typeof req.body.passphrase === 'string' && req.body.passphrase !== '' ? req.body.passphrase : null;
  return given || require('../../../services/offsite').getPassphrase();
}
function sendArchiveError(res, err) {
  if (err instanceof gcbk.GcbkError) return res.status(400).json({ ok: false, error: err.message, code: err.code });
  logger.error({ error: err.message }, 'Failed to open encrypted backup');
  return res.status(500).json({ ok: false, error: 'could not open the encrypted backup', code: 'DECRYPT_FAILED' });
}

/** What there is to choose for the home networks, in sentences (services/backupHome.js) */
function homeChoice(req, data) {
  const { sentence } = require('../../../services/homeChoiceText');
  const c = require('../../../services/backupHome').look(data.data);
  // what opens, and whose a device is then, is to be seen
  const QUIET = ['allow', 'provider', 'log_on', 'log_off', 'names_on', 'names_off', 'on'];
  const lines = (l) => l.map((x) => ({ text: sentence(x, req.t), warn: !QUIET.includes(x.key) }));
  return { ...c, homes: c.homes.map((h) => ({ ...h, filter: lines(h.filter), devices: lines(h.devices) })) };
}
/** The homes a person chose the backup for: field `homes`, [{ key, digest }] as the preview said them. null: not that */
function homesOf(req) {
  const raw = (req.body || {}).homes;
  if (raw === undefined || raw === '') return [];
  try { const l = JSON.parse(String(raw)); return Array.isArray(l) && l.length <= 64 && l.every((x) => x && typeof x.key === 'string' && x.key.length <= 4000 && typeof x.digest === 'string' && x.digest.length <= 64) ? l.map(({ key, digest }) => ({ key, digest })) : null; } catch { return null; }
}

/**
 * POST /api/settings/restore/preview — Validate and preview backup
 */
router.post('/restore/preview', uploadLimiter, upload.single('backup'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: req.t('error.backup.no_file') });
    }

    let up;
    try {
      up = await readUpload(req.file.filename, passphraseOf(req));
    } catch (err) {
      if (err && err.code === 'INVALID_JSON') return res.status(400).json({ ok: false, error: req.t('error.backup.invalid_json') });
      return sendArchiveError(res, err);
    }
    const { data, archive } = up;
    const errors = backup.validateBackup(data);
    if (errors.length > 0) {
      return res.status(400).json({ ok: false, error: req.t('error.backup.invalid'), errors });
    }

    const summary = backup.getBackupSummary(data);
    summary.home_choice = homeChoice(req, data);
    res.json({ ok: true, summary, ...(archive ? { encrypted: true, include_key: !!archive.payload.encryption_key, gc_version: archive.header.gc_version || null } : {}) });
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to preview backup');
    res.status(500).json({ ok: false, error: req.t('error.backup.preview') });
  } finally {
    await removeUpload(req.file && req.file.filename);
  }
});

// What became of the last restore: for the page whose connection is cut while it runs. It names the restore by a word of its own (field
// `run`); nobody else asks for it.
const KEEP_RUN_MS = 3600000;
let lastRun = null;
const RUN_RE = /^[0-9a-f]{32}$/;
function noteRun(req, res) {
  const id = req.body && typeof req.body.run === 'string' && RUN_RE.test(req.body.run) ? req.body.run : null;
  if (!id) return;
  const mine = { id, at: Date.now(), answer: null };
  // a second one is refused while one is being put in: the first one stays the one to ask for
  if (lastRun && !lastRun.answer) return;
  lastRun = mine;
  const send = res.json.bind(res);
  res.json = (body) => { const { csrfToken: _, ...answer } = body; mine.answer = answer; mine.at = Date.now(); return send(body); };
}

/**
 * GET /api/settings/restore/run/:id — What became of it: { state: 'running' | 'done' | 'unknown', answer }
 */
router.get('/restore/run/:id', requireAdminSession, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const r = lastRun && lastRun.id === req.params.id && (!lastRun.answer || Date.now() - lastRun.at < KEEP_RUN_MS) ? lastRun : null;
  res.json({ ok: true, state: !r ? 'unknown' : r.answer ? 'done' : 'running', ...(r && r.answer ? { answer: r.answer } : {}) });
});

/**
 * POST /api/settings/restore — Restore from backup file. A backup brings every account with its password and factors:
 * administrator session and a fresh confirmation (header X-GC-Confirm), asked before the file is taken.
 */
router.post('/restore', requireAdminSession, uploadLimiter, requireConfirmation({ level: 'admin' }), upload.single('backup'), async (req, res) => {
  noteRun(req, res);
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: req.t('error.backup.no_file') });
    }

    const homes = homesOf(req);
    if (!homes) return res.status(400).json({ ok: false, code: 'invalid', error: req.t('error.settings.invalid_input') });
    let up;
    try {
      up = await readUpload(req.file.filename, passphraseOf(req));
    } catch (err) {
      if (err && err.code === 'INVALID_JSON') return res.status(400).json({ ok: false, error: req.t('error.backup.invalid_json') });
      return sendArchiveError(res, err);
    }
    let { data } = up;
    const { archive } = up;
    if (archive) {
      // Encrypted off-site archive (.gcbk): passphrase from the form field, else
      // the configured one (restore on the same installation). With an archived
      // GC_ENCRYPTION_KEY the secrets are re-encrypted to this installation's key.
      const current = require('../../../../config/default').encryption.key;
      if (archive.payload.encryption_key && current && archive.payload.encryption_key.toLowerCase() !== current.toLowerCase()) {
        const { rekeyBackup } = require('../../../services/offsite/rekey');
        const r = rekeyBackup(data, archive.payload.encryption_key, current);
        data = r.backup;
        logger.info({ converted: r.converted }, 'Restore: secrets re-encrypted from the archived key');
      }
    }

    const { getDb: getDbForRestore } = require('../../../db/connection');
    const actor = req.session && req.session.userId
      ? getDbForRestore().prepare('SELECT username FROM users WHERE id = ?').get(req.session.userId)
      : null;

    // without_backup: the person was told that the whole backup before it is not possible, and goes on with the copy of the database
    const autobackup = require('../../../services/autobackup');
    const result = await backup.restoreBackup(data, { homes, file: String(req.file.originalname || ''), before: String((req.body || {}).without_backup || '') === '1' ? null : autobackup.runBeforeRestore });

    // A backup with users replaces the users table and the rows get new ids.
    // Sessions only store the numeric userId, so every other session could now
    // point at a different account: drop them. The restoring admin keeps the
    // session when the backup contains the same username as an enabled admin
    // (re-mapped to the new id); otherwise requireAuth ends it on the next
    // request and the operator logs in with the restored credentials.
    if (result && result.users > 0) {
      const db = getDbForRestore();
      if (req.sessionID) db.prepare('DELETE FROM sessions WHERE sid != ?').run(req.sessionID);
      const same = actor
        ? db.prepare("SELECT id FROM users WHERE username = ? AND enabled = 1 AND role = 'admin'").get(actor.username)
        : null;
      if (same) req.session.userId = same.id;
      require('../../../services/remote/revoke').everything('backup_restored');
    }

    activity.log('backup_restored', `Backup restored: ${result.peers} peers, ${result.routes} routes`, {
      source: 'admin',
      ipAddress: req.ip,
      severity: 'warning',
    });

    const newToken = rotateCsrfToken(req);
    res.json({ ok: true, restored: result, csrfToken: newToken });
  } catch (err) {
    if (err.code === 'trial_running') return res.status(409).json({ ok: false, code: err.code, error: req.t('net_trial.err.restore') });
    if (err.code === 'backup_before' && !err.applied) return res.status(409).json({ ok: false, code: err.code, reason: err.reason, error: req.t(`st.bk.before_${err.reason}`), ...(err.incomplete ? { incomplete: err.incomplete } : {}) });
    if (err.code === 'home_changed' && !err.applied) return res.status(409).json({ ok: false, code: err.code, error: req.t('st.bk.hm.changed') });
    if (err.code === 'no_admin') return res.status(409).json({ ok: false, code: err.code, error: req.t('st.bk.no_admin') });
    logger.error({ error: err.message, applied: !!err.applied }, 'Failed to restore backup');
    if (err.code === 'part' && !err.applied) return res.status(409).json({ ok: false, code: 'part', part: err.part, error: req.t('st.bk.fail_part', { part: `${req.t('st.bk.part.' + err.part)}${err.name ? ` (${err.name})` : ''}` }) });
    const why = { running: [409, 'st.bk.fail_running'], invalid: [400, 'st.bk.fail_invalid'], other_key: [400, 'st.bk.fail_key'], no_space: [507, 'st.bk.fail_space'], copy_failed: [500, 'st.bk.fail_copy'] }[err.code];
    if (why && !err.applied) return res.status(why[0]).json({ ok: false, code: err.code, error: req.t(why[1]), ...(err.errors ? { errors: err.errors } : {}) });
    res.status(500).json({ ok: false, code: err.applied ? 'half' : 'failed', error: req.t(err.applied ? 'st.bk.fail_half' : 'st.bk.fail_other') });
  } finally {
    await removeUpload(req.file && req.file.filename);
  }
});

/**
 * GET /api/settings/autobackup — Get auto-backup settings
 */
router.get('/autobackup', (req, res) => {
  try {
    const autobackup = require('../../../services/autobackup');
    const cfg = autobackup.getSettings();
    res.json({ ok: true, data: cfg });
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to get auto-backup settings');
    res.status(500).json({ ok: false, error: req.t('error.autobackup.get') });
  }
});

/**
 * PUT /api/settings/autobackup — Update auto-backup settings
 */
router.put('/autobackup', requireFeature('scheduled_backups'), (req, res) => {
  try {
    const autobackup = require('../../../services/autobackup');
    const { enabled, schedule } = req.body || {};
    const { values, fields } = checkRanges(req, req.body || {}, { retention: [1, 100] });
    if (schedule !== undefined && !autobackup.VALID_SCHEDULES.includes(schedule)) fields.schedule = req.t('error.settings.invalid_input');
    if (hasErrors(fields)) return sendFieldErrors(req, res, fields);
    autobackup.updateSettings({ enabled, schedule, retention: values.retention });

    autobackup.restartScheduler();

    activity.log('autobackup_settings_updated', 'Auto-backup settings updated', {
      source: 'admin',
      ipAddress: req.ip,
      severity: 'info',
    });

    res.json({ ok: true });
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to update auto-backup settings');
    res.status(500).json({ ok: false, error: req.t('error.autobackup.save') });
  }
});

/**
 * POST /api/settings/autobackup/run — Trigger immediate backup
 */
router.post('/autobackup/run', requireFeature('scheduled_backups'), async (req, res) => {
  try {
    const autobackup = require('../../../services/autobackup');
    const filename = await autobackup.runBackup();
    const file = (await autobackup.listBackupFilesWithInfo()).find((f) => f.filename === filename);
    res.json({ ok: true, filename, incomplete: (file && file.incomplete) || [] });
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to run auto-backup');
    if (err && err.code === 'NO_SPACE') {
      const mb = (n) => Math.ceil(n / 1048576);
      return res.status(507).json({ ok: false, code: 'NO_SPACE', error: req.t('error.autobackup.no_space', { need: mb(err.need), free: mb(err.free) }) });
    }
    res.status(500).json({ ok: false, error: req.t('error.autobackup.run') });
  }
});

/**
 * GET /api/settings/autobackup/list — List existing backup files
 */
router.get('/autobackup/list', async (req, res) => {
  try {
    const autobackup = require('../../../services/autobackup');
    const files = await autobackup.listBackupFilesWithInfo({ all: true });
    res.json({ ok: true, files });
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to list backup files');
    res.status(500).json({ ok: false, error: req.t('error.autobackup.list') });
  }
});

/**
 * GET /api/settings/autobackup/download/:filename — Download a backup file (confirmed)
 */
router.get('/autobackup/download/:filename', confirmDownload, (req, res) => {
  try {
    const autobackup = require('../../../services/autobackup');
    const filepath = autobackup.getBackupFilePath(req.params.filename);
    if (!filepath) {
      return res.status(404).json({ ok: false, error: req.t('error.autobackup.not_found') });
    }
    activity.log('backup_downloaded', `Backup file downloaded: ${req.params.filename}`, {
      source: 'admin', ipAddress: req.ip, severity: 'warning',
    });
    res.setHeader('Content-Disposition', `attachment; filename="${req.params.filename}"`);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(filepath);
  } catch (err) {
    logger.error({ error: err.message }, 'Failed to download backup file');
    res.status(500).json({ ok: false, error: req.t('error.autobackup.download') });
  }
});

/**
 * DELETE /api/settings/autobackup/:filename — Delete a backup file
 */
router.delete('/autobackup/:filename', (req, res) => {
  try {
    const autobackup = require('../../../services/autobackup');
    autobackup.deleteBackupFile(req.params.filename);

    activity.log('autobackup_file_deleted', `Backup file deleted: ${req.params.filename}`, {
      source: 'admin',
      ipAddress: req.ip,
      severity: 'info',
    });

    res.json({ ok: true });
  } catch (err) {
    if (err.message === 'Invalid filename') {
      return res.status(400).json({ ok: false, error: req.t('error.autobackup.invalid_filename') });
    }
    if (err.message === 'File not found') {
      return res.status(404).json({ ok: false, error: req.t('error.autobackup.not_found') });
    }
    logger.error({ error: err.message }, 'Failed to delete backup file');
    res.status(500).json({ ok: false, error: req.t('error.autobackup.delete') });
  }
});

// ═══ Release B: pre-migration snapshots + off-site backups ═══════════════
// docs/feature-release-b.md §4 / §7. All paths live under /backup/…, which the
// settings aggregator already refuses for token auth (session only); on top
// of that the admin role is required. Off-site changes/transfers need the
// `scheduled_backups` license feature (like autobackup).

function requireAdminSession(req, res, next) {
  if (actorId(req) === null) {
    return res.status(403).json({ ok: false, error: 'session required', code: 'SESSION_REQUIRED' });
  }
  const user = require('../../../services/users').getById(actorId(req));
  if (!user || user.role !== 'admin') return res.status(403).json({ ok: false, error: 'admin required', code: 'ADMIN_REQUIRED' });
  next();
}

/**
 * hint 'self_address': the address points at this server itself (storageTargets/via.js selfHint);
 * 'cert_untrusted' / 'cert_changed' / 'cert_name' / …: the NAS's certificate, `tls` the page's card
 * (services/offsite withTrust); 'smb_no_encryption': the share cannot encrypt.
 */
function extras(err) {
  return { ...(err.hint ? { hint: err.hint } : {}), ...(err.tls ? { tls: err.tls } : {}), ...(err.trusted ? { trusted: err.trusted } : {}), ...(err.reason ? { reason: err.reason } : {}) };
}

function sendOffsiteError(res, err, fallback) {
  if (err && err.code === 'TRANSPORT') return res.status(502).json({ ok: false, error: err.message, code: 'TRANSPORT_FAILED', ...extras(err) });
  if (err instanceof offsite().OffsiteError) {
    return res.status(err.status).json({ ok: false, error: err.message, code: err.code, ...(err.field ? { field: err.field } : {}), ...extras(err) });
  }
  if (err instanceof gcbk.GcbkError) return res.status(400).json({ ok: false, error: err.message, code: err.code });
  logger.error({ error: err && err.message }, fallback);
  return res.status(500).json({ ok: false, error: fallback, code: 'INTERNAL' });
}

const offsite = () => require('../../../services/offsite');
const licensed = requireFeature('scheduled_backups');

/**
 * GET /api/settings/backup/pre-migration — snapshots taken before migrations
 */
router.get('/backup/pre-migration', requireAdminSession, (req, res) => {
  try {
    const { listSnapshots } = require('../../../db/preMigrationBackup');
    const dbPath = require('../../../db/connection').getDb().name;
    res.json({ ok: true, files: listSnapshots(dbPath) });
  } catch (err) {
    sendOffsiteError(res, err, 'could not list pre-migration backups');
  }
});

/** DELETE /api/settings/backup/pre-migration/:name — remove one of these copies (confirmed): they may be what takes the space */
router.delete('/backup/pre-migration/:name', requireAdminSession, requireConfirmation({ level: 'admin' }), (req, res) => {
  try {
    const { removeSnapshot, parseName } = require('../../../db/preMigrationBackup');
    const name = req.params.name;
    if (!parseName(name)) return res.status(400).json({ ok: false, error: 'invalid file name', code: 'INVALID_NAME' });
    if (!removeSnapshot(require('../../../db/connection').getDb().name, name)) return res.status(404).json({ ok: false, error: 'not found', code: 'NOT_FOUND' });
    activity.log('pre_migration_backup_deleted', `Database copy deleted: ${name}`, { source: 'admin', ipAddress: req.ip, severity: 'warning' });
    res.json({ ok: true });
  } catch (err) {
    sendOffsiteError(res, err, 'could not delete the database copy');
  }
});

/**
 * GET /api/settings/backup/pre-migration/:name — download one snapshot (confirmed)
 */
router.get('/backup/pre-migration/:name', confirmDownload, (req, res) => {
  try {
    const { snapshotPath, parseName } = require('../../../db/preMigrationBackup');
    const name = req.params.name;
    if (!parseName(name)) return res.status(400).json({ ok: false, error: 'invalid file name', code: 'INVALID_NAME' });
    const p = snapshotPath(require('../../../db/connection').getDb().name, name);
    if (!p) return res.status(404).json({ ok: false, error: 'not found', code: 'NOT_FOUND' });
    activity.log('pre_migration_backup_downloaded', `Pre-migration backup downloaded: ${name}`, {
      source: 'admin', ipAddress: req.ip, severity: 'warning',
    });
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('Content-Type', 'application/vnd.sqlite3');
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(p);
  } catch (err) {
    sendOffsiteError(res, err, 'download failed');
  }
});

/**
 * GET/PUT /api/settings/backup/offsite — { passphrase?, include_key } → { passphrase_set, include_key }. The change is
 * confirmed: whoever knows the passphrase reads the archives (.gcbk) of every external target.
 */
router.get('/backup/offsite', requireAdminSession, (req, res) => {
  try { res.json({ ok: true, ...offsite().getOffsiteSettings() }); }
  catch (err) { sendOffsiteError(res, err, 'could not read off-site settings'); }
});

router.put('/backup/offsite', requireAdminSession, licensed, requireConfirmation({ level: 'strong' }), (req, res) => {
  try {
    const r = offsite().updateOffsiteSettings(req.body || {});
    activity.log('offsite_settings_updated', 'Off-site backup settings updated', { source: 'admin', ipAddress: req.ip, severity: 'info' });
    res.json({ ok: true, ...r });
  } catch (err) {
    sendOffsiteError(res, err, 'could not save off-site settings');
  }
});

/**
 * GET/POST /api/settings/backup/ssh-key(/rotate) — public key for SFTP targets
 */
router.get('/backup/ssh-key', requireAdminSession, licensed, (req, res) => {
  try { res.json({ ok: true, public_key: offsite().ensureSshKey() }); }
  catch (err) { sendOffsiteError(res, err, 'could not read the SSH key'); }
});

router.post('/backup/ssh-key/rotate', requireAdminSession, licensed, (req, res) => {
  try {
    const pub = offsite().rotateSshKey();
    activity.log('offsite_ssh_key_rotated', 'Off-site backup SSH key rotated', { source: 'admin', ipAddress: req.ip, severity: 'warning' });
    res.json({ ok: true, public_key: pub });
  } catch (err) {
    sendOffsiteError(res, err, 'could not rotate the SSH key');
  }
});

/**
 * Targets
 */
router.get('/backup/targets', requireAdminSession, (req, res) => {
  try { res.json({ ok: true, targets: offsite().listTargets() }); }
  catch (err) { sendOffsiteError(res, err, 'could not list targets'); }
});

router.get('/backup/targets/l4-candidates', requireAdminSession, (req, res) => {
  try { res.json({ ok: true, routes: offsite().l4Candidates() }); }
  catch (err) { sendOffsiteError(res, err, 'could not list L4 routes'); }
});

/**
 * GET /backup/targets/storage-sources — the WebDAV / SMB storage targets the
 * form can take URL, user, "Verbindung" and certificate from (never a
 * secret; saving with `password_from_storage_target` copies the password).
 */
router.get('/backup/targets/storage-sources', requireAdminSession, (req, res) => {
  try { res.json({ ok: true, sources: offsite().storageSources() }); }
  catch (err) { sendOffsiteError(res, err, 'could not list storage targets'); }
});

/** " (password taken from storage target …)" for the activity log, when the form copied one. */
function copiedFrom(body) {
  const id = body && body.config && body.config.password_from_storage_target;
  if (id === undefined || id === null || id === '' || (body.config.password && body.config.password !== '')) return '';
  const t = require('../../../services/storageTargets').brief(id);
  return t ? ` (password taken from storage target "${t.label}")` : '';
}

router.post('/backup/targets', requireAdminSession, licensed, (req, res) => {
  try {
    const target = offsite().createTarget(req.body || {});
    activity.log('offsite_target_created', `Off-site backup target created: ${target.name} (${target.type})${copiedFrom(req.body)}`, { source: 'admin', ipAddress: req.ip, severity: 'info' });
    res.status(201).json({ ok: true, target });
  } catch (err) {
    sendOffsiteError(res, err, 'could not create target');
  }
});

function targetId(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) { res.status(400).json({ ok: false, error: 'invalid id', code: 'INVALID_ID' }); return null; }
  return id;
}

router.put('/backup/targets/:id', requireAdminSession, licensed, async (req, res) => {
  const id = targetId(req, res); if (id === null) return;
  try {
    const target = await offsite().updateTarget(id, req.body || {});
    activity.log('offsite_target_updated', `Off-site backup target updated: ${target.name}${copiedFrom(req.body)}`, { source: 'admin', ipAddress: req.ip, severity: 'info' });
    res.json({ ok: true, target });
  } catch (err) {
    sendOffsiteError(res, err, 'could not update target');
  }
});

router.delete('/backup/targets/:id', requireAdminSession, licensed, async (req, res) => {
  const id = targetId(req, res); if (id === null) return;
  try {
    const t = offsite().getTarget(id);
    await offsite().deleteTarget(id);
    activity.log('offsite_target_deleted', `Off-site backup target deleted: ${t ? t.name : id}`, { source: 'admin', ipAddress: req.ip, severity: 'warning' });
    res.json({ ok: true });
  } catch (err) {
    sendOffsiteError(res, err, 'could not delete target');
  }
});

router.post('/backup/targets/:id/test', requireAdminSession, licensed, async (req, res) => {
  const id = targetId(req, res); if (id === null) return;
  try {
    const r = await offsite().testTarget(id);
    res.json({ ok: true, detail: r.detail, ...(r.trusted ? { trusted: r.trusted } : {}) });
  } catch (err) {
    if (err && err.code === 'TRANSPORT') return res.status(502).json({ ok: false, error: err.message, code: 'TRANSPORT_FAILED', detail: err.message, ...extras(err) });
    sendOffsiteError(res, err, 'test failed');
  }
});

/**
 * POST /api/settings/backup/targets/:id/trust { fingerprint } — "Diesem
 * Gerät vertrauen" / "Neues Zertifikat vertrauen" (WebDAV, S3): stores the
 * certificate the NAS presents now, only when it is the one the page showed.
 * 200 { ok, cert, replaced } · 409 CERT_MISMATCH / NOT_TRUSTABLE · 400 INVALID_FINGERPRINT
 */
router.post('/backup/targets/:id/trust', requireAdminSession, licensed, async (req, res) => {
  const id = targetId(req, res); if (id === null) return;
  try {
    const r = await offsite().trustTarget(id, (req.body || {}).fingerprint);
    const t = offsite().getTarget(id);
    if (!r.already) {
      activity.log('offsite_target_cert_trusted', `Off-site backup target "${t ? t.name : id}": ${r.replaced ? 'new ' : ''}certificate of the NAS trusted (SHA-256 ${r.cert.fingerprint})`,
        { source: 'admin', ipAddress: req.ip, severity: r.replaced ? 'warning' : 'info' });
    }
    res.json({ ok: true, cert: r.cert, replaced: r.replaced, target: t });
  } catch (err) {
    sendOffsiteError(res, err, 'could not trust the certificate');
  }
});

router.post('/backup/targets/:id/run', requireAdminSession, licensed, async (req, res) => {
  const id = targetId(req, res); if (id === null) return;
  try {
    const r = await offsite().runTarget(id);
    res.json({ ok: true, ...r });
  } catch (err) {
    sendOffsiteError(res, err, 'upload failed');
  }
});

/**
 * POST /api/settings/backup/targets/:id/verify — restore test
 * (docs/feature-next-package.md §S2.1). Fetches the newest archive from the
 * target, decrypts it with the stored passphrase and validates it. Nothing is
 * changed — not on the target, not in this installation.
 * 200 { ok, file, size, created_at, gc_version, include_key, counts, warnings }
 * 409 PASSPHRASE_NOT_SET / NO_REMOTE_BACKUP · 400 DECRYPT_FAILED / CORRUPT
 * 502 TRANSPORT_FAILED · 404 NOT_FOUND · 409 CONFIG_UNREADABLE
 */
router.post('/backup/targets/:id/verify', requireAdminSession, licensed, async (req, res) => {
  const id = targetId(req, res); if (id === null) return;
  try {
    const r = await offsite().verifyTarget(id);
    activity.log('offsite_restore_tested', `Restore test passed for off-site target ${id}: ${r.file}`, {
      source: 'admin', ipAddress: req.ip, severity: 'info',
    });
    res.json({ ok: true, ...r });
  } catch (err) {
    sendOffsiteError(res, err, 'restore test failed');
  }
});

router.get('/backup/targets/:id/files', requireAdminSession, licensed, async (req, res) => {
  const id = targetId(req, res); if (id === null) return;
  try {
    res.json({ ok: true, files: await offsite().listRemoteFiles(id) });
  } catch (err) {
    sendOffsiteError(res, err, 'could not list files');
  }
});

module.exports = router;
