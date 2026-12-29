'use strict';

/**
 * GET /agent.sh — the set-up script of the Linux agent (services/remote/agentScript), public: a new computer has no
 * login yet. Mounted before the session (app.js): no cookie, no database.
 *
 * The answer is the same for everybody. Nothing of the request is in it, and it names nothing but the address it was
 * asked at: under any other host name of this server there is no such file (404), so a published route or the bare IP
 * address does not tell where GateControl lives. Unknown query strings are ignored; a code never belongs there.
 */

const { Router } = require('express');
const { agentScriptLimiter } = require('../middleware/rateLimit');
const agentScript = require('../services/remote/agentScript');

const router = Router();

router.get('/agent.sh', agentScriptLimiter, (req, res) => {
  const o = agentScript.origin();
  const s = o && String(req.headers.host || '').toLowerCase() === new URL(o).host ? agentScript.script() : null;
  res.type('text/plain; charset=utf-8');
  if (!s) {
    res.set('Cache-Control', 'no-store');
    return res.status(404).send('not found\n');
  }
  // short: a corrected script or a new agent has to arrive soon
  res.set('Cache-Control', 'public, max-age=300');
  res.set('ETag', s.etag);
  return res.send(s.body);
});

module.exports = router;
