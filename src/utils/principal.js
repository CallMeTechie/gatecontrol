'use strict';

// Who is calling (docs/feature-mcp.md, „Wer ruft an“). The one place that answers it for the guards of the admin API;
// before, every router looked at req.tokenAuth and req.session itself.
//
//   principal(req)   { kind: 'person', userId }                         a signed-in browser session
//                    { kind: 'token', tokenId, userId, peerId, scopes }  an API or device token (userId: its owner)
//                    { kind: 'none' }                                    neither — nobody, or requireAuth did not run
//   personId(req)    the id of the signed-in person, null for everybody else. „Only a browser session“ is
//                    `personId(req) === null` → refuse
//   isToken(req)     „not with an API token“, where a caller without either never gets that far (requireAuth)
//
// It only reads what middleware/auth.js (requireAuth) has already checked and decides nothing itself: whether the
// account is still active, its role and the scopes stay there. requireAuth sets one of the two, never both: with a
// session it does not look at a token at all. Should both be there anyway, this says token, the one that may less.

const NOBODY = Object.freeze({ kind: 'none' });

function principal(req) {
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

function isToken(req) { return principal(req).kind === 'token'; }

module.exports = { principal, personId, isToken };
