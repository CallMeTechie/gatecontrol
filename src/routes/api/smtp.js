'use strict';

const { Router } = require('express');
const logger = require('../../utils/logger');
const { getSmtpSettings, saveSmtpSettings, sendTestEmail } = require('../../services/email');

const router = Router();

// GET /api/smtp/settings — return SMTP settings (never expose encrypted password)
router.get('/settings', (req, res) => {
  (async () => {
    const settings = getSmtpSettings();
    res.json({
      ok: true,
      data: {
        host: settings.host,
        port: settings.port,
        user: settings.user,
        from: settings.from,
        secure: settings.secure,
        hasPassword: !!settings.passwordEncrypted,
      },
    });
  })().catch((err) => { logger.error({ err: err.message }, 'smtp handler failed'); res.status(500).json({ ok: false, error: req.t('common.error') }); });
});

// PUT /api/smtp/settings — save SMTP settings; another host, port, encryption or user needs the password again
// (400 SECRET_AGAIN), with an API token as well
router.put('/settings', (req, res) => {
  (async () => {
    const { host, port, user, password, from, secure, clear_password } = req.body;

    if (!host) {
      return res.status(400).json({ ok: false, error: req.t('smtp.error.host_required'), fields: { host: req.t('smtp.error.host_required') } });
    }
    if (!port) {
      return res.status(400).json({ ok: false, error: req.t('smtp.error.port_required'), fields: { port: req.t('smtp.error.port_required') } });
    }
    if (!from) {
      return res.status(400).json({ ok: false, error: req.t('smtp.error.from_required'), fields: { from: req.t('smtp.error.from_required') } });
    }

    const portNum = parseInt(port, 10);
    if (isNaN(portNum) || portNum < 1 || portNum > 65535) {
      return res.status(400).json({ ok: false, error: req.t('smtp.error.port_invalid'), fields: { port: req.t('smtp.error.port_invalid') } });
    }

    try {
      saveSmtpSettings({ host, port: portNum, user, password, from, secure, clear_password });
    } catch (err) {
      if (err.code !== 'SECRET_AGAIN') throw err;
      const error = req.t('smtp.error.secret_again');
      return res.status(400).json({ ok: false, code: err.code, error, fields: { password: error } });
    }
    return res.json({ ok: true });
  })().catch((err) => { logger.error({ err: err.message }, 'smtp handler failed'); res.status(500).json({ ok: false, error: req.t('common.error') }); });
});

// POST /api/smtp/test — send a test email
router.post('/test', (req, res) => {
  (async () => {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({ ok: false, error: req.t('smtp.error.email_required') });
    }

    await sendTestEmail(email);
    res.json({ ok: true });
  })().catch((err) => { logger.error({ err: err.message }, 'smtp handler failed'); res.status(500).json({ ok: false, error: req.t('common.error') }); });
});

module.exports = router;
