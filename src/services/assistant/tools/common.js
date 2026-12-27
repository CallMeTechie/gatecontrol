'use strict';

// Shared by the tools: the gateway a call means, times, short texts.

const { getDb } = require('../../../db/connection');
const text = require('../../notify/text');
const { dropAddresses, stripSecrets } = require('../redact');

function toolError(code, message) { return new (require('./index').ToolError)(code, message); }

const GATEWAY_INPUT = Object.freeze({ type: 'integer', minimum: 1, description: 'Nummer des Gateways aus gateways_list. Weglassen, wenn es nur eines gibt.' });

function gateways() {
  return getDb().prepare(`SELECT p.id, p.name, gm.last_seen_at, gm.last_health, gm.platform FROM peers p JOIN gateway_meta gm ON gm.peer_id = p.id
    WHERE p.peer_type = 'gateway' AND p.enabled = 1 ORDER BY p.name COLLATE NOCASE, p.id`).all();
}

/** The gateway of a call: by its number, the only one, else an error that names the choices. */
function pickGateway(id, ctx) {
  const list = gateways();
  const hit = id == null ? (list.length === 1 ? list[0] : null) : list.find((g) => g.id === id);
  if (hit) return { id: hit.id, name: ctx.name(hit.name) };
  if (!list.length) throw toolError('not_found', 'Es gibt kein Gateway.');
  throw toolError('not_found', `Gateway-Nummer angeben: ${list.slice(0, 40).map((g) => `${g.id} = ${ctx.name(g.name)}`).join(', ')}`);
}

/** Any time value of the services → '2026-12-27 14:15' in the server's time zone, null without one. */
function when(v) {
  if (v == null || v === '' || v === 0) return null;
  let d;
  if (typeof v === 'number') d = new Date(v < 1e11 ? v * 1000 : v);
  else {
    const s = String(v);
    d = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(' ', 'T')}Z` : s);
  }
  if (Number.isNaN(d.getTime())) return null;
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Text somebody else wrote: one line, short, without addresses and keys. */
function short(v, max = 160) {
  if (v == null) return null;
  const s = dropAddresses(stripSecrets([...String(v)].map((c) => (c.charCodeAt(0) < 32 ? ' ' : c)).join(''))).replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)} …` : s;
}

/** A code of a service in the words of the portal, else the code. */
function say(lang, key, fallback, params) {
  return text.has(lang, key) ? text.t(lang, key, params) : fallback;
}

/** Only known words pass; anything a device invented becomes null. */
function code(v) { return typeof v === 'string' && /^[a-z][a-z0-9_-]{0,40}$/i.test(v) ? v : null; }
function version(v) { return typeof v === 'string' && /^[0-9][0-9A-Za-z.+-]{0,40}$/.test(v) ? v : null; }

module.exports = { toolError, GATEWAY_INPUT, gateways, pickGateway, when, short, say, code, version };
