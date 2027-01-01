'use strict';

/**
 * Portal pages (the VPN landing portal on its own host, Caddy rewrites / to
 * /portal there). Identity comes from portalIdentity (device by VPN source
 * address) and portalOwner (who is looking: web session, portal session,
 * anonymous mode, device trust).
 *
 *   GET  /portal                 the portal (redesign "variant A": tabs)
 *   GET  /auto?t=<ticket>[&next=<tab>]  one-time login link of the apps
 *                                (next: portalTickets.portalNext, else /portal)
 *   GET  /portal/observation/<id>, /portal/observations, /portal/orders, /portal/report/<week>   the same for what it noticed
 *   GET  /portal/plan/<id>       „Ansehen“ on a plan of the assistant: to the sign-in of the administration
 *   GET  /portal/claude/<id>     the same for a request of Claude Code
 *   GET  /portal/who             "Wer bist du?" on a shared device
 *   POST /portal/who             pick a person + portal PIN
 *   POST /portal/switch          "Person wechseln" (shared device)
 *   POST /portal/anonymous       "nur die Dienste für alle anzeigen"
 *   POST /portal/identify        leave the anonymous mode again
 *   GET  /portal/kiosk[?code=]   pair this browser as a kiosk device
 *   POST /portal/kiosk           redeem the pairing code (sets gc_kiosk)
 *   POST /portal/kiosk/logout    "Abmelden" on a kiosk device (revokes it)
 *
 * Portal sessions are separate from the web UI: session.portalOnly with
 * session.portalUserId (never session.userId), so requireAuth — and with it
 * every admin page and admin API — treats them as logged out. Every
 * login-like step regenerates the session (fixation). Redirect targets are
 * fixed paths only. Ticket values are never logged.
 *
 * Kiosk devices (docs/feature-kiosk-devices.md): middleware/kioskSession.js
 * resolves the gc_kiosk cookie for every /portal… request and enforces the
 * kiosk allow-list; pairing codes and device tokens are never logged.
 */

const { Router } = require('express');
const config = require('../../config/default');
const portalConfig = require('../services/portalConfig');
const portalIdentity = require('../middleware/portalIdentity');
const portalOwner = require('../middleware/portalOwner');
const portalTickets = require('../services/portalTickets');
const portalDevices = require('../services/portalDevices');
const portalPin = require('../services/portalPin');
const users = require('../services/users');
const avatars = require('../services/avatars');
const license = require('../services/license');
const activity = require('../services/activity');
const logger = require('../utils/logger');
const { csrfProtection, ensureCsrfToken } = require('../middleware/csrf');
const { stringsWithPrefix } = require('../middleware/i18n');
const { portalPageLimiter, portalPinLimiter, kioskPairLimiter } = require('../middleware/rateLimit');
const kiosk = require('../services/kiosk');
const kioskSession = require('../middleware/kioskSession');

const router = Router();

/** Lifetime of a portal session (login link or picker). */
const PORTAL_SESSION_MS = 8 * 60 * 60 * 1000;

function enabled(req, res, next) {
  if (!portalConfig().enabled) return res.sendStatus(404);
  return next();
}

function noStore(res) {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
}

/**
 * Regenerate the session (fixation) and fill it; `done(err)` afterwards. `userId`: who is signed in from now on
 * (false: nobody, null: not known yet) — the
 * remote sessions of the login before end when it was somebody else's (services/remote/revoke.js).
 */
function freshSession(req, fill, done, userId = null) {
  require('../services/remote/revoke').regenerate(req, userId, (err) => {
    if (err) return done(err);
    fill(req.session);
    req.session.save(done);
  });
}

/** Signed out on purpose: the remote sessions this login opened end with it. */
function leave(req) { require('../services/remote/revoke').signOut(req); }

function startPortalSession(req, { userId, peerId, via, remember }, done) {
  const user = users.getById(userId);
  freshSession(req, (s) => {
    s.portalOnly = true;
    s.portalUserId = userId;
    s.portalPeerId = peerId;
    s.portalVia = via;
    s.portalAt = Date.now();
    if (user && user.language) s.language = user.language;
    if (remember === false) s.cookie.expires = false; // browser-session cookie
    else s.cookie.maxAge = PORTAL_SESSION_MS;
  }, done, userId);
}

/** Web origin of the admin UI for "Konto & Sicherheit" (server config, never request data). */
function accountUrl() {
  try { return new URL('/profile', config.app.baseUrl).href; } catch { return '/profile'; }
}

function notifyEnabled() {
  try { return !!require('../services/notify/config').value('enabled'); } catch { return false; }
}

/** Which tabs have something to show (unlicensed or empty areas stay hidden). */
function tabsFor(req, plg) {
  const sections = (plg && plg.sections) || { home: [], car: [], profile: [] };
  const profile = sections.profile || [];
  const w = portalConfig().widgets;
  const identified = req.portalPeerId != null;
  return {
    start: true,
    services: identified && w.services,
    home: sections.home.length > 0,
    plugins: ((plg && plg.tabs) || []).length + sections.home.length + sections.car.length + profile.length > 0,
    car: sections.car.length > 0,
    net: identified && (w.device || w.traffic),
    device: identified && w.device,
    traffic: identified && w.traffic,
    // A kiosk device never manages devices or notification settings.
    devices: !!req.portalLoggedIn && !isKiosk(req),
    // "Mein Profil" (docs/feature-user-profile.md): a page without a tab, behind the own picture — signed in, no kiosk.
    profile: !!req.portalLoggedIn && !isKiosk(req),
    // Notification center: bell, inbox, own settings (signed in, push on).
    notify: !!req.portalLoggedIn && !isKiosk(req) && notifyEnabled(),
    // "Meine Gruppen" (docs/groups.md "Portal"): signed in, no kiosk, member of at least one group.
    groups: !!req.portalLoggedIn && !isKiosk(req) && hasGroups(req.portalOwnerId),
  };
}

function hasGroups(userId) {
  if (userId == null) return false;
  try { return require('../services/groups').groupsOfUser(userId, { includeInherited: true }).length > 0; } catch { return false; }
}

/** True when the viewer is a kiosk device (portalOwner source 'kiosk'). */
function isKiosk(req) { return req.portalOwnerSource === 'kiosk' && !!req.portalKiosk; }

/** The portal viewer as plugins see it ({ id, name, role, portal: true, loggedIn, kiosk? }) or null. */
function portalViewer(req) {
  if (req.portalOwnerId == null) return null;
  const u = users.getById(req.portalOwnerId);
  if (!u || u.enabled !== 1) return null;
  const v = { id: u.id, name: u.display_name || u.username, role: u.role, portal: true, loggedIn: !!req.portalLoggedIn };
  if (isKiosk(req)) v.kiosk = true;
  return v;
}

/**
 * What running plugins add for this viewer (docs/plugins.md "Portal"): own
 * tabs and sections in "Zuhause"/"Fahrzeug" — only for an identified viewer,
 * only those whose plugin has something for this person (portalVisible).
 */
async function pluginContributions(req, lang) {
  const none = { tabs: [], sections: { home: [], car: [], profile: [] } };
  const user = portalViewer(req);
  if (!user) return none;
  try { return await require('../services/plugins/portal').contributions(user, lang === 'en' ? 'en' : 'de'); } catch { return none; }
}

/** Profile picture and favourite colour of the viewer (docs/feature-avatars.md). */
function lookOf(u) {
  const f = avatars.info(u.id) || avatars.fieldsOf(u, null);
  return { avatarUrl: f.avatarUrl, color: f.color, colorHex: f.colorHex };
}

/** Who the header shows. */
function viewerFor(req) {
  const deviceName = req.portalPeerName || '';
  if (req.portalOwnerId != null) {
    const u = users.getById(req.portalOwnerId);
    if (u) {
      let via = 'login';
      if (isKiosk(req)) {
        const name = portalDevices.displayName(u);
        return {
          kind: 'person', via: 'kiosk', name, first: portalDevices.firstName(u), initials: portalDevices.initials(name),
          deviceName: req.portalKiosk.name, canWebLogin: false, canEnroll: false, ...lookOf(u),
        };
      }
      if (req.portalOwnerSource === 'device') via = 'device';
      else if (req.portalOwnerSource === 'portal') via = req.session.portalVia === 'pin' ? 'pin' : 'link';
      const name = portalDevices.displayName(u);
      return {
        kind: 'person', via, name, first: portalDevices.firstName(u), initials: portalDevices.initials(name), deviceName,
        canWebLogin: users.canWebLogin(u),
        canEnroll: users.mayEnroll(u),
        ...lookOf(u),
      };
    }
  }
  if (req.portalAnonymous) return { kind: 'anonymous', deviceName };
  return { kind: 'guest', deviceName };
}

// ─── GET /portal ───────────────────────────────────────────────────────────
router.get('/portal', portalPageLimiter, enabled, portalIdentity, portalOwner, async (req, res, next) => {
  // Bare portal address on a kiosk tablet ("/" → /portal by Caddy): the
  // Path=/portal cookie did not come along — once to /portal?kiosk=1.
  if (!req.portalKiosk && !req.portalKioskPaused && req.cookies && req.cookies[kioskSession.HINT_COOKIE] && !(req.cookies[kioskSession.COOKIE])) {
    if (req.query.kiosk !== '1') return res.redirect('/portal?kiosk=1');
    kioskSession.clearKioskCookies(req, res);
  }
  // A shared device asks first — never IP trust there.
  if (req.portalSharedDevice && req.portalOwnerId == null && !req.portalAnonymous) {
    return res.redirect('/portal/who');
  }
  noStore(res);
  let note = null;
  if (req.session && req.session.portalNote) {
    note = ['link_invalid', 'kiosk_logged_out'].includes(req.session.portalNote) ? req.session.portalNote : null;
    delete req.session.portalNote;
  }
  // State-changing portal requests need the session's CSRF token.
  if (req.portalLoggedIn || req.portalAnonymous || req.portalSharedDevice) ensureCsrfToken(req, res);
  if (!note && req.portalKioskPaused) note = 'kiosk_paused';
  const viewer = viewerFor(req);
  const lang0 = req.language || res.locals.language;
  let plg;
  try { plg = await pluginContributions(req, lang0); } catch (e) { return next(e); }
  const tabs = tabsFor(req, plg);
  const lang = req.language || res.locals.language;
  const island = (obj) => JSON.stringify(obj).replace(/</g, '\\u003c');
  res.render('portal/portal.njk', {
    portalI18n: island(stringsWithPrefix(lang, ['portal.', 'avatar.', 'grp.role.', 'grp.kind.', 'myprofile.'])),
    portalCtx: island({
      csrf: res.locals.csrfToken || '',
      lang,
      loggedIn: !!req.portalLoggedIn,
      identified: req.portalPeerId != null,
      person: viewer.kind === 'person',
      firstName: viewer.kind === 'person' ? viewer.first : '',
      canEnroll: viewer.kind === 'person' && !!req.portalLoggedIn && !!viewer.canEnroll,
      // Own profile picture and colour on "Mein Profil" (never on a kiosk device).
      canEditLook: viewer.kind === 'person' && !!req.portalLoggedIn && !isKiosk(req),
      // "Meine Orte" (#orte): the map's tiles through the server's relay (services/plugins/tiles.js)
      tiles: tabs.profile ? require('../services/plugins/tiles').template() : null,
      kiosk: isKiosk(req),
      tabs,
    }),
    widgets: portalConfig().widgets,
    tabs,
    pluginTabs: plg.tabs,
    // profile sections (since 1.188.0) only on "Mein Profil": a signed-in person, no kiosk
    pluginSections: { ...plg.sections, profile: tabs.profile ? (plg.sections.profile || []) : [] },
    // Start tiles / search of plugins (public/js/portal.js asks /api/v1/portal/plugins/start|search)
    viewer,
    note,
    deviceName: req.portalPeerName,   // null → generic welcome
    identified: req.portalPeerId != null,
    sharedDevice: req.portalSharedDevice,
    portalSession: req.portalOwnerSource === 'portal',
    // Reflect the (host-scoped) web session so the header shows Login vs Logout.
    loggedIn: !!(req.session && req.session.userId),
    portalLoggedIn: !!req.portalLoggedIn,
    kiosk: isKiosk(req),
    accountUrl: viewer.kind === 'person' && viewer.canWebLogin ? accountUrl() : null,
  });
});

// ─── GET /auto?t=… — one-time login link of the apps ───────────────────────
router.get('/auto', portalPageLimiter, enabled, portalIdentity, (req, res, next) => {
  noStore(res);
  const raw = typeof req.query.t === 'string' ? req.query.t : '';
  const ticket = portalTickets.consume(raw);
  // Deep link of the app: a validated portal tab, or the portal itself.
  const rawNext = typeof req.query.next === 'string' ? req.query.next : (typeof req.query.path === 'string' ? req.query.path : '');
  const target = portalTickets.portalNext(rawNext) || '/portal';
  // Same device as the one the ticket was issued for (when the device is known).
  const valid = !!ticket && (req.portalPeerId == null || req.portalPeerId === ticket.peerId);
  const info = valid ? portalDevices.usageForPeer(ticket.peerId) : null;
  const fail = (err) => (err ? next(err) : res.redirect('/portal'));
  if (!valid || !info) {
    if (ticket) logger.warn({ ticketPeer: ticket.peerId, requestPeer: req.portalPeerId }, 'portal login link used from another device');
    return freshSession(req, (s) => { s.portalAnonymous = true; s.portalNote = 'link_invalid'; }, fail, false);
  }
  const toTarget = (err) => (err ? next(err) : res.redirect(target));
  if (info.mode === 'multi') {
    // Shared device: the picker first; the target follows the PIN.
    return freshSession(req, (s) => { if (target !== '/portal') s.portalNext = target; }, (err) => (err ? next(err) : res.redirect('/portal/who')));
  }
  if (!portalOwner.trustEnabled() || ticket.userId == null || !portalDevices.userMayUseDevice(ticket.userId, ticket.peerId)) {
    // Automatic recognition switched off (or nobody to sign in): the portal
    // as it is without the link.
    return freshSession(req, () => {}, toTarget, false);
  }
  return startPortalSession(req, { userId: ticket.userId, peerId: ticket.peerId, via: 'link' }, (err) => {
    if (err) return next(err);
    logger.info({ userId: ticket.userId, peerId: ticket.peerId }, 'portal: signed in with the login link of the app');
    return toTarget();
  });
});

// „Ansehen“ on „Ein Plan wartet“ (docs/feature-ki-assistent-plaene.md): on to the sign-in of the administration, at its own
// address (passkeys belong to it). A portal session counts for nothing there and nothing about the plan is said here.
router.get('/portal/plan/:id', portalPageLimiter, (req, res) => {
  noStore(res);
  const m = /^plan_([0-9a-f]{24})$/.exec(String(req.params.id));
  if (!m) return res.redirect('/portal');
  return res.redirect(`${String(config.app.baseUrl).replace(/\/+$/, '')}/login?returnTo=${encodeURIComponent(`/approvals?plan=plan_${m[1]}`)}`);
});

// „Ansehen“ on a request of Claude Code (docs/feature-mcp.md „Oberfläche“): the same way as a plan
router.get('/portal/claude/:id', portalPageLimiter, (req, res) => {
  noStore(res);
  const m = /^req_([0-9a-f]{24})$/.exec(String(req.params.id));
  if (!m) return res.redirect('/portal');
  return res.redirect(`${String(config.app.baseUrl).replace(/\/+$/, '')}/login?returnTo=${encodeURIComponent(`/settings/mcp/requests/req_${m[1]}`)}`);
});

// „Anmeldung ansehen“ on the notice about a new passkey or 2FA (services/mcp/factors.js): the own account
router.get('/portal/sign-in-settings', portalPageLimiter, (req, res) => {
  noStore(res);
  return res.redirect(`${String(config.app.baseUrl).replace(/\/+$/, '')}/login?returnTo=${encodeURIComponent('/profile')}`);
});

// The same for what the assistant noticed by itself (docs/feature-ki-assistent-beobachten.md)
const toApprovals = (res, query) => res.redirect(`${String(config.app.baseUrl).replace(/\/+$/, '')}/login?returnTo=${encodeURIComponent(`/approvals?${query}`)}`);
router.get('/portal/observation/:id', portalPageLimiter, (req, res) => {
  noStore(res);
  const m = /^obs_([0-9a-f]{24})$/.exec(String(req.params.id));
  return m ? toApprovals(res, `observation=obs_${m[1]}`) : res.redirect('/portal');
});
router.get('/portal/report/:id', portalPageLimiter, (req, res) => {
  noStore(res);
  const m = /^(\d{4})-W(\d{2})$/.exec(String(req.params.id));
  return m ? toApprovals(res, `report=${Number(m[1])}-W${m[2]}`) : res.redirect('/portal');
});
router.get('/portal/observations', portalPageLimiter, (req, res) => { noStore(res); return toApprovals(res, 'tab=observations'); });
router.get('/portal/orders', portalPageLimiter, (req, res) => { noStore(res); return toApprovals(res, 'tab=orders'); });

// ─── "Wer bist du?" ────────────────────────────────────────────────────────
function renderWho(req, res, { status = 200, error = null, selected = null } = {}) {
  ensureCsrfToken(req, res);
  noStore(res);
  const info = portalDevices.usageForPeer(req.portalPeerId);
  res.status(status).render('portal/who.njk', {
    deviceName: (info && info.name) || req.portalPeerName || '',
    people: portalDevices.peopleForPicker(req.portalPeerId),
    selected,
    error,
  });
}

router.get('/portal/who', portalPageLimiter, enabled, portalIdentity, portalOwner, (req, res) => {
  if (!req.portalSharedDevice) return res.redirect('/portal');
  return renderWho(req, res);
});

router.post('/portal/who', portalPinLimiter, enabled, csrfProtection, portalIdentity, portalOwner, async (req, res, next) => {
  if (!req.portalSharedDevice) return res.redirect('/portal');
  const t = res.locals.t;
  const people = portalDevices.peopleForPicker(req.portalPeerId);
  const userId = Number.parseInt(String((req.body && req.body.user) || ''), 10);
  const person = people.find((p) => p.id === userId);
  if (!person) return renderWho(req, res, { status: 400, error: t('portal.who.err_pick') });
  const pin = typeof req.body.pin === 'string' ? req.body.pin.trim() : '';
  let result;
  try {
    result = await portalPin.verify(person.id, req.portalPeerId, pin, { ip: req.ip });
  } catch (err) {
    logger.error({ err: err.message }, 'portal: PIN check failed');
    return renderWho(req, res, { status: 500, error: t('portal.who.err_generic'), selected: person.id });
  }
  if (!result.ok) {
    if (result.reason === 'locked') {
      return renderWho(req, res, { status: 429, selected: person.id,
        error: t('portal.who.err_locked', { name: person.name, minutes: Math.max(1, Math.ceil(result.retryAfter / 60)) }) });
    }
    if (result.reason === 'no_pin') {
      return renderWho(req, res, { status: 400, selected: person.id, error: t('portal.who.err_no_pin', { name: person.name }) });
    }
    return renderWho(req, res, { status: 400, selected: person.id,
      error: result.attemptsLeft === 1 ? t('portal.who.err_wrong_last') : t('portal.who.err_wrong', { count: result.attemptsLeft }) });
  }
  const remember = req.body.remember === '1' || req.body.remember === 'on';
  const peerId = req.portalPeerId;
  // The app's deep link (GET /auto on a shared device), validated again.
  const target = portalTickets.portalNext(req.session && req.session.portalNext) || '/portal';
  return startPortalSession(req, { userId: person.id, peerId, via: 'pin', remember }, (err) => {
    if (err) return next(err);
    activity.log('portal_person_picked', `Portal: a person signed in with the PIN on shared device #${peerId}`, {
      source: 'user', ipAddress: req.ip, severity: 'info', details: { userId: person.id, peerId, remember },
    });
    return res.redirect(target);
  });
});

// "Person wechseln": end the portal session on a shared device.
router.post('/portal/switch', portalPageLimiter, enabled, csrfProtection, portalIdentity, portalOwner, (req, res, next) => {
  const target = req.portalSharedDevice ? '/portal/who' : '/portal';
  leave(req);
  freshSession(req, () => {}, (err) => (err ? next(err) : res.redirect(target)));
});

// "nur die Dienste für alle anzeigen" — nobody is shown, nothing personal.
router.post('/portal/anonymous', portalPageLimiter, enabled, csrfProtection, (req, res, next) => {
  leave(req);
  freshSession(req, (s) => { s.portalAnonymous = true; }, (err) => (err ? next(err) : res.redirect('/portal')));
});

// Leave the anonymous mode (back to automatic recognition / the picker).
router.post('/portal/identify', portalPageLimiter, enabled, csrfProtection, (req, res, next) => {
  leave(req);
  freshSession(req, () => {}, (err) => (err ? next(err) : res.redirect('/portal')));
});

// ─── Kiosk devices (docs/feature-kiosk-devices.md) ─────────────────────────
// Pairing page on the portal host, reachable without a portal login: the
// one-time code of the administrator (user profile → "Kiosk-Gerät koppeln")
// makes this browser a kiosk device of that user (cookie gc_kiosk, 90 days,
// rolling). Wrong, expired, used codes and users no longer eligible all get
// the same answer.

const CODE_INPUT_MAX = 32;

function kioskNext(req) {
  const raw = req.body && typeof req.body.next === 'string' ? req.body.next : (typeof req.query.next === 'string' ? req.query.next : '');
  return portalTickets.portalNext(raw);
}

function renderKiosk(req, res, { status = 200, error = null, code = '' } = {}) {
  ensureCsrfToken(req, res);
  noStore(res);
  const next = kioskNext(req);
  res.status(status).render('portal/kiosk.njk', {
    code: String(code || '').slice(0, CODE_INPUT_MAX),
    next: next || '',
    error,
    pairedAs: req.portalKiosk ? req.portalKiosk.name : null,
  });
}

function kioskHostOnly(req, res, next) {
  if (!kioskSession.onPortalHost(req)) return res.sendStatus(404);
  return next();
}

router.get('/portal/kiosk', portalPageLimiter, enabled, kioskHostOnly, (req, res) => {
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  return renderKiosk(req, res, { code });
});

router.post('/portal/kiosk', kioskPairLimiter, enabled, kioskHostOnly, csrfProtection, (req, res, next) => {
  const t = res.locals.t;
  const raw = req.body && typeof req.body.code === 'string' ? req.body.code.slice(0, CODE_INPUT_MAX) : '';
  let result;
  try {
    result = kiosk.redeem(raw, { ip: req.ip, userAgent: req.get('User-Agent'), replaceDeviceId: req.portalKiosk ? req.portalKiosk.deviceId : null });
  } catch (err) {
    logger.error({ err: err.message }, 'kiosk: pairing failed');
    return renderKiosk(req, res, { status: 500, error: t('portal.kiosk.err_generic'), code: raw });
  }
  if (!result.ok) {
    if (result.reason === 'locked') return renderKiosk(req, res, { status: 429, error: t('portal.kiosk.err_locked') });
    return renderKiosk(req, res, { status: 400, error: t('portal.kiosk.err_invalid'), code: raw });
  }
  const target = kioskNext(req) || '/portal';
  return freshSession(req, () => {}, (err) => {
    if (err) return next(err);
    kioskSession.setKioskCookies(req, res, result.token);
    return res.redirect(303, target);
  });
});

// "Abmelden" on a kiosk device: revokes the device and removes the cookie.
router.post('/portal/kiosk/logout', portalPageLimiter, enabled, csrfProtection, (req, res, next) => {
  if (req.portalKiosk) kiosk.revoke(req.portalKiosk.deviceId, { reason: 'logout', ip: req.ip });
  kioskSession.clearKioskCookies(req, res);
  return freshSession(req, (s) => { s.portalAnonymous = true; s.portalNote = 'kiosk_logged_out'; }, (err) => (err ? next(err) : res.redirect(303, '/portal')));
});

module.exports = router;
module.exports.PORTAL_SESSION_MS = PORTAL_SESSION_MS;
