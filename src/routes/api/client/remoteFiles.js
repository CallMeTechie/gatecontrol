'use strict';

/**
 * /api/v1/client/remote/files — the files of an SSH device in the GateControl apps (docs/feature-ssh-files.md „In den Apps“;
 * gc.remote version 16). The same requests and answers as on the page (routes/remoteFiles.js):
 *
 *   POST /do                 { op, … }
 *   PUT  /upload/:id?at=     one part of an upload
 *   GET  /download/:key      one file or a ZIP
 *
 * The ticket comes from the plugin „Fernzugriff“ (POST devices/<id>/files, or devices/<id>/connect with files: true). Its ref
 * stands in the header X-GC-Remote-Ref, never in an address. It was made for this app: only the token it names opens it,
 * never a browser nor another device, and one made for a browser is none here ("ended", like everything that is not there).
 *
 * App token only (scope client, machine binding), not on a household device. A browser login is no token: 403 token_required,
 * so a request from a page never gets here and there is no CSRF token to check.
 */

const { Router } = require('express');
const { requireClientToken, tokenViewer, isHousehold } = require('./helpers');

const REF = 'X-GC-Remote-Ref';
const people = new WeakMap(); // request → id of its person

function gate(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (isHousehold(req)) return res.status(403).json(require('../../../services/household').NOT_ALLOWED);
  if (!requireClientToken(req, res)) return undefined;
  const v = tokenViewer(req);
  if (!v) return res.status(403).json({ ok: false, error: 'no_user' });
  people.set(req, v.user.id);
  return next();
}

const personOf = (req) => (people.has(req) ? people.get(req) : null);

function workspaceOf(req) {
  const t = require('../../../services/remote/sessions').claimAppFiles(req.get(REF), personOf(req), req.tokenId);
  return require('../../../services/remote/files/areas').forRequest(t, req);
}

/** In place of the CSRF check: nothing a browser sends along by itself lets a request in, only the token of the app. */
function csrf(req, res, next) {
  if (req.tokenAuth === true && people.has(req)) return next();
  return res.status(403).json({ ok: false, error: 'token_required' });
}

const files = require('../../remoteFiles').handlers({ workspaceOf, personOf, csrf });

const router = Router();
router.use(gate);
router.post('/do', files.act);
router.put('/upload/:id', files.part);
router.get('/download/:key', files.download);

module.exports = router;
