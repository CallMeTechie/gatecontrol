'use strict';

// Settings of the plans (docs/feature-ki-assistent-plaene.md "Einstellungen"),
// rows assistant.plans*. Everything is off after the update. No action can reach
// them: only a person changes them, through the API.

const settings = require('../../settings');
const activity = require('../../activity');
const { PlanApiError } = require('./errors');

const AREAS = Object.freeze(['checks', 'backups', 'problems', 'names', 'dns', 'routes', 'hosts', 'publish', 'remote', 'phones', 'zigbee']);
// 'auto' comes with step 4
const MODES = Object.freeze(['off', 'ask']);
const LOCKED = Object.freeze(['users', 'keys', 'vpn_firewall', 'dhcp_line', 'alarm_doors', 'own_settings']);
const PER_DAY = Object.freeze({ min: 1, max: 50, def: 10 });
const VALID_HOURS = Object.freeze([1, 12, 24]);
const K = Object.freeze({ areas: 'assistant.plans', perDay: 'assistant.plans_per_day', validHours: 'assistant.plans_valid_hours', notify: 'assistant.plans_notify', stopped: 'assistant.plans_stopped' });

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
function json(key) { try { const v = JSON.parse(settings.get(key, 'null') || 'null'); return isObj(v) ? v : null; } catch { return null; } }

function get() {
  const stored = json(K.areas) || {};
  const areas = {};
  for (const a of AREAS) areas[a] = Object.hasOwn(stored, a) && MODES.includes(stored[a]) ? stored[a] : 'off';
  const perDay = Number(settings.get(K.perDay, ''));
  const hours = Number(settings.get(K.validHours, ''));
  return {
    areas, perDay: Number.isSafeInteger(perDay) && perDay >= PER_DAY.min && perDay <= PER_DAY.max ? perDay : PER_DAY.def,
    validHours: VALID_HOURS.includes(hours) ? hours : 24, notify: settings.get(K.notify, '1') !== '0',
  };
}

/** The emergency stop: null or { by, at }. A damaged row counts as stopped. */
function stopped() {
  if (!settings.get(K.stopped, '')) return null;
  const v = json(K.stopped) || {};
  return { by: typeof v.by === 'string' ? v.by : null, at: Number.isFinite(v.at) ? v.at : null };
}
function setStopped(v) { settings.set(K.stopped, v ? JSON.stringify(v) : ''); }

/** After a restored backup. */
function allOff() { settings.set(K.areas, '{}'); }

/** PUT: only the given fields. → { before, after } */
function save(b, { ip } = {}) {
  const bad = (field) => new PlanApiError('invalid', { field });
  if (!isObj(b) || Object.keys(b).some((k) => !['areas', 'perDay', 'validHours', 'notify', '_csrf'].includes(k))) throw bad('body');
  const before = get();
  const writes = [];
  if (b.areas !== undefined) {
    if (!isObj(b.areas) || Object.keys(b.areas).some((a) => !AREAS.includes(a))) throw bad('areas');
    const next = {};
    for (const a of AREAS) {
      const v = Object.hasOwn(b.areas, a) ? b.areas[a] : before.areas[a];
      if (!MODES.includes(v)) throw bad('areas');
      next[a] = v;
    }
    writes.push([K.areas, JSON.stringify(next)]);
  }
  if (b.perDay !== undefined) {
    if (!Number.isSafeInteger(b.perDay) || b.perDay < PER_DAY.min || b.perDay > PER_DAY.max) throw bad('perDay');
    writes.push([K.perDay, String(b.perDay)]);
  }
  if (b.validHours !== undefined) {
    if (!VALID_HOURS.includes(b.validHours)) throw bad('validHours');
    writes.push([K.validHours, String(b.validHours)]);
  }
  if (b.notify !== undefined) {
    if (typeof b.notify !== 'boolean') throw bad('notify');
    writes.push([K.notify, b.notify ? '1' : '0']);
  }
  for (const [k, v] of writes) settings.set(k, v);
  const after = get();
  const changed = Object.keys(after).filter((k) => JSON.stringify(after[k]) !== JSON.stringify(before[k]));
  if (changed.length) activity.log('assistant_plans_settings_changed', `AI assistant: settings of the plans changed: ${changed.join(', ')}`, { source: 'admin', ipAddress: ip, severity: 'info', details: { changed, ...after } });
  return { before, after };
}

module.exports = { AREAS, MODES, LOCKED, PER_DAY, VALID_HOURS, K, get, save, allOff, stopped, setStopped };
