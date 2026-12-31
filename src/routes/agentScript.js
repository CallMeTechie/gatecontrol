'use strict';

/**
 * GET /agent.sh — the set-up script of the Linux agent (services/remote/agentScript), public: a new computer has no
 * login yet. Mounted before the session (app.js): no cookie, no database.
 *
 * The answer is the same for everybody. Nothing of the request is in it, and it names nothing but the address it was
 * asked at: under any other host name of this server there is no such file (404), so a published route or the bare IP
 * address does not tell where GateControl lives. Unknown query strings are ignored; a code never belongs there.
 *
 * Fetched too often: status 200 and a fixed script of one sentence that ends with an error. A 429 would be right for a program, but
 * here it is piped into sh: wget -q says nothing about it, and an empty script ends well, as if the computer were set up.
 */

const { Router } = require('express');
const { agentScriptLimiter } = require('../middleware/rateLimit');
const agentScript = require('../services/remote/agentScript');

const TOO_OFTEN = `{
case \${LC_ALL:-\${LC_MESSAGES:-\${LANG:-}}} in
  de* | DE*) echo 'Abgebrochen: GateControl hat gerade zu viele Abrufe von dieser Adresse. Warte eine Minute und füge die Zeile noch einmal ein. Der Code gilt noch.' ;;
  *) echo 'Stopped: GateControl gets too many requests from this address right now. Wait a minute and paste the line again. The code is still good.' ;;
esac >&2
exit 1
}
`;

const router = Router();

router.get('/agent.sh', agentScriptLimiter, (req, res) => {
  const o = agentScript.origin();
  const s = o && String(req.headers.host || '').toLowerCase() === new URL(o).host ? agentScript.script() : null;
  res.type('text/plain; charset=utf-8');
  if (!s) {
    res.set('Cache-Control', 'no-store');
    return res.status(404).send('not found\n');
  }
  if (req.agentScriptLimited) {
    res.set('Cache-Control', 'no-store');
    return res.send(TOO_OFTEN);
  }
  // short: a corrected script or a new agent has to arrive soon
  res.set('Cache-Control', 'public, max-age=300');
  res.set('ETag', s.etag);
  return res.send(s.body);
});

module.exports = router;
