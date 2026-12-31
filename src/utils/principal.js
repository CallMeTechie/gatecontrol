'use strict';

// Who is calling (docs/feature-mcp.md, „Wer ruft an“). The one place that answers it for the guards of the admin API;
// before, every router looked at req.tokenAuth and req.session itself.
//
//   principal(req)   { kind: 'person', userId }                         a signed-in browser session
//                    { kind: 'token', tokenId, userId, peerId, scopes }  an API or device token (userId: its owner)
//                    { kind: 'claude', accessId, userId, requestId }     Claude Code, through the dispatcher of its access
//                                                                        (services/mcp/dispatch.js); userId: the person it acts for
//                    { kind: 'none' }                                    neither — nobody, or requireAuth did not run
//   personId(req)    the id of the signed-in person, null for everybody else. „Only a browser session“ is
//                    `personId(req) === null` → refuse
//   actorId(req)     in whose name something is done: the person, or the one Claude acts for; null for a token. For
//                    handlers that need an account, and for the guards an access may pass. Whatever only a person may
//                    do asks personId: it is null for Claude, a forgotten place refuses
//   isToken(req)     „not with an API token“, where a caller without either never gets that far (requireAuth)
//
// It only reads what middleware/auth.js (requireAuth) has already checked and decides nothing itself: whether the
// account is still active, its role and the scopes stay there. requireAuth sets one of the two, never both: with a
// session it does not look at a token at all. Should both be there anyway, this says token, the one that may less.

const NOBODY = Object.freeze({ kind: 'none' });

// Requests the dispatcher made itself. Not a field of req: nothing a caller sends, and no middleware that copies
// something onto req, can put a request in here.
const acting = new WeakMap();
/** Only for services/mcp/dispatch.js (tests/principal.test.js keeps it that way). */
function actAsClaude(req, { accessId, userId, requestId = null }) {
  acting.set(req, Object.freeze({ kind: 'claude', accessId, userId, requestId }));
}

function principal(req) {
  const claude = acting.get(req);
  if (claude) return claude;
  if (req.tokenAuth) {
    return Object.freeze({
      kind: 'token', tokenId: req.tokenId ?? null, userId: req.tokenUserId ?? null, peerId: req.tokenPeerId ?? null, scopes: req.tokenScopes ?? null,
    });
  }
  if (req.session && req.session.userId) return Object.freeze({ kind: 'person', userId: req.session.userId });
  return NOBODY;
}

function personId(req) {
  const p = principal(req);
  return p.kind === 'person' ? p.userId : null;
}

function actorId(req) {
  const p = principal(req);
  return p.kind === 'person' || p.kind === 'claude' ? p.userId : null;
}

function isToken(req) { return principal(req).kind === 'token'; }

module.exports = { principal, personId, actorId, isToken, actAsClaude };
