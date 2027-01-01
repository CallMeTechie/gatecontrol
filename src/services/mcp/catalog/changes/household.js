'use strict';

// TVs at home (docs/feature-mcp.md „Werbefilter und Haushalt (F5a)“): a TV that belongs to nobody, and who is signed in on it.
// The other way, giving a TV to a person, opens mails and chats for whoever sits in front of it: that is for a person.

const { getDb } = require('../../../../db/connection');
const { McpError } = require('../../errors');
const names = require('../../names');
const { no, mayKnow } = require('./homekit');

const service = () => require('../../../household');
const TV = { type: 'id', say: 'Number of the TV (id) from settings.household' };
/** Every TV of the page, household or personal. */
const all = () => { const v = service().view(); return [...v.devices, ...v.personal].map((d) => { const t = getDb().prepare('SELECT peer_id, user_id FROM api_tokens WHERE id = ?').get(d.id); return { id: d.id, name: d.name, role: d.role, pinned: d.pinned, peer: t.peer_id, owner: d.owner ? t.user_id : null, ownerName: d.owner ? d.owner.name : null }; }); };
const shownAs = (d) => (d.peer ? { device: names.deviceOf(d.peer), ...(d.ownerName ? { rest: d.ownerName } : {}) } : [d.name, d.ownerName].filter(Boolean).join(', '));
/** An own device of the person whose access this is stays theirs: whose it is changes only by their own hand. */
const notTheirs = (list, ctx) => { if (list.some((d) => d.owner !== null && d.owner === ctx.userId)) throw new McpError('params', { field: 'tv', reason: 'own_device', say: 'One of these TVs belongs to the person themselves. Only they can change that, in GateControl under Settings.' }); };

module.exports = {
  'home.tv_rule': {
    route: 'PUT /settings/household', area: 'home', effect: 'change',
    de: 'Fernseher als Haushaltsgeräte: ein oder aus', en: 'TVs as household devices: on or off', params: { on: { type: 'boolean', say: 'true: every TV belongs to the household, also the ones paired already. false: a new TV belongs to whoever pairs it' } },
    state: () => ({ on: service().tvEnabled(), turn: all().filter((d) => service().personalTvTokenIds().includes(d.id)) }),
    plan(p, now, ctx) {
      if (now.on === p.on) throw new McpError('no_change');
      const turn = p.on ? now.turn : [];
      notTheirs(turn, ctx);
      return {
        target: 'household:tv', did: [p.on ? 'tv_rule_on' : 'tv_rule_off', {}], ...(turn.length ? { effect: 'hard' } : {}),
        lines: [['tv_rule', { word: p.on ? 'tv_household' : 'tv_personal' }], ...turn.map((d) => ['tv_turns', shownAs(d), 'warn'])],
        warnings: [p.on ? 'tv_new_household' : 'tv_new_personal', ...(turn.length ? ['tv_loses_person', 'tv_back_by_hand', 'no_way_back'] : [])],
        undo: turn.length ? null : { function: 'home.tv_rule', params: { on: now.on } },
      };
    },
    reached: (p, now) => now.on === p.on,
    call: (p) => ({ params: {}, body: { enabled: p.on } }), out: () => ({ changed: true }),
  },
  'home.tv_to_household': {
    route: 'POST /settings/household/devices/:id/household', area: 'home', effect: 'hard',
    de: 'Einen Fernseher zum Haushaltsgerät machen', en: 'Make a TV a household device', params: { tv: TV },
    state({ tv }) { const d = all().find((x) => x.id === tv); if (!d) throw new McpError('not_found', { field: 'tv' }); return d; },
    plan(p, now, ctx) {
      if (now.role === service().KIND) throw new McpError('no_change');
      notTheirs([now], ctx);
      return { target: `token:${p.tv}`, did: ['tv_household', { name: now.name }], lines: [['tv', shownAs(now)]], warnings: ['tv_loses_person', 'tv_back_by_hand', 'no_way_back'] };
    },
    call: (p) => ({ params: { id: p.tv } }), out: () => ({ household: true }),
  },
  'home.tv_sign_out': {
    route: 'DELETE /settings/household/sessions/:id', area: 'home', effect: 'hard', right: 'personal', clean: mayKnow,
    de: 'Anmeldung an einem Fernseher beenden', en: 'End a sign-in on a TV', params: { tv: TV },
    state({ tv }) {
      const d = all().find((x) => x.id === tv);
      if (!d) throw new McpError('not_found', { field: 'tv' });
      const live = new Set(require('../../../householdSignin').listActive().map((s) => s.id));
      const s = getDb().prepare('SELECT id, user_id FROM household_sessions WHERE token_id = ? AND ended_at IS NULL ORDER BY id DESC').all(tv).filter((x) => live.has(x.id));
      return { tv: d, sessions: s.map((x) => ({ id: x.id, user: x.user_id, name: (require('../../../users').getById(x.user_id) || {}).display_name || `#${x.user_id}` })) };
    },
    plan(p, now, ctx) {
      if (!now.sessions.length) throw new McpError('no_change');
      // the person's own sign-ins are theirs
      if (now.sessions.some((s) => s.user === ctx.userId)) throw new McpError('refused');
      if (now.sessions.length > 1) throw no('tv', 'not_possible');
      return { target: `tv-session:${p.tv}`, did: ['tv_signed_out', { name: now.tv.name, person: now.sessions[0].name }], lines: [['tv', shownAs(now.tv)], ['signed_in', now.sessions[0].name]], warnings: ['tv_session_ends'] };
    },
    call: (p, now) => ({ params: { id: now.sessions[0].id } }), out: () => ({ signed_out: true }),
  },
};
