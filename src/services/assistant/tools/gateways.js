'use strict';

const { GATEWAY_INPUT, gateways, pickGateway, when, say, version, toolError } = require('./common');

const STATES = { online: 'online', offline: 'offline', updating: 'wird aktualisiert', restarting: 'startet neu', unknown: 'unbekannt' };
const CHECK_STATE = { ok: 'geht', no: 'geht nicht', untestable: 'nicht prüfbar', unknown: 'noch nicht geprüft' };
const PLATFORMS = { rpi: 'Raspberry Pi', synology: 'Synology', proxmox: 'Proxmox', linux: 'Linux' };
const SEVERITY = { bad: 'schlecht', warn: 'Warnung', info: 'Hinweis' };
const GRADE = { good: 'gut', fair: 'mäßig', poor: 'schlecht' };
const REACH = { true: 'ja', false: 'nein' };
const MAX_DEVICES = 25;

function telemetry(row) {
  try { const h = JSON.parse(row.last_health || '{}'); return h && h.telemetry && typeof h.telemetry === 'object' ? h.telemetry : {}; } catch { return {}; }
}

// the values of a finding the texts of the portal use — names go through name(), the rest are numbers and clock times
const PARAM_TEXT = ['from', 'to'];
const PARAM_NUM = ['days', 'minutes', 'hours', 'count', 'battery', 'wifi', 'zigbee', 'best', 'channel'];
const PARAM_NAME = ['room', 'chain'];

function findingText(f, names, ctx) {
  const params = { devices: names.join(', ') || '–' };
  const p = f.params || {};
  for (const k of PARAM_NUM) if (Number.isFinite(p[k])) params[k] = p[k];
  for (const k of PARAM_TEXT) if (typeof p[k] === 'string' && /^\d{1,2}:\d{2}$/.test(p[k])) params[k] = p[k];
  for (const k of PARAM_NAME) if (typeof p[k] === 'string') params[k] = ctx.name(p[k]);
  const known = say(ctx.lang, `gwr.diag.f.${f.code}.title`, null) !== null;
  // a text whose values are missing would show its gaps
  const fill = (key) => { const s = known ? say(ctx.lang, `gwr.diag.f.${f.code}.${key}`, null, params) : null; return s && !/\{\{/.test(s) ? s : undefined; };
  return { Befund: fill('title') || 'Befund, den diese Version noch nicht beschreibt', Schwere: SEVERITY[f.severity], Geräte: names, Beschreibung: fill('text'), Empfehlung: fill('advice'), Seit: when(f.since) || undefined };
}

module.exports = [
  {
    name: 'gateways_list', level: 'read', risk: 'none', area: 'gateways', foreignText: true,
    description: 'Alle Gateways mit Nummer, Name, Zustand, letztem Kontakt, Version und Gerätetyp. Die Nummer brauchen die anderen Werkzeuge.',
    async run(_, ctx) {
      const live = require('../../gatewayLiveState').all();
      const platform = require('../../gatewayPlatform');
      const list = gateways().slice(0, 60).map((g) => {
        const tel = telemetry(g);
        const s = live.get(g.id);
        return { Nummer: g.id, Name: ctx.name(g.name), Zustand: STATES[s && s.state] || STATES.unknown, 'Letzter Kontakt': when(g.last_seen_at), Version: version(tel.gateway_version), Gerätetyp: PLATFORMS[platform.platformKind(g.id, tel)] || 'unbekannt' };
      });
      return { data: list.length ? { Gateways: list } : { Gateways: 'keine' }, sources: [{ kind: 'tool', target: { id: 'gateways' } }] };
    },
  },
  {
    name: 'gateway_selftest', level: 'read', risk: 'none', area: 'gateways', foreignText: false,
    description: 'Letztes Ergebnis des Selbsttests eines Gateways: was es kann (Notleitung, Weiterleiten, schwebende Adresse, DHCP, feste Adresse, DHCP-Ausfallschutz) und warum etwas nicht geht. Startet keinen neuen Test.',
    input: { type: 'object', properties: { gateway: GATEWAY_INPUT } },
    async run({ gateway }, ctx) {
      const g = pickGateway(gateway, ctx);
      const v = require('../../gatewayPlatform').view(g.id);
      const NAMES = { failoverUplink: 'Notleitung', routing: 'Weiterleiten ins Internet', vip: 'Schwebende Router-Adresse', dhcp: 'DHCP-Server', address: 'Feste eigene Adresse', dhcpHa: 'DHCP-Ausfallschutz' };
      const reason = (r) => (r ? say(ctx.lang, `gpc.reason.${r}`, r) : undefined);
      return {
        data: {
          Gateway: g.name, 'Kann den Selbsttest': v.capable, 'Zuletzt geprüft': when(v.run.at),
          Prüfungen: Object.entries(NAMES).map(([k, n]) => ({ Prüfung: n, Ergebnis: CHECK_STATE[v.checks[k].status], Grund: reason(v.checks[k].reason), Hinweise: v.checks[k].hints.length ? v.checks[k].hints : undefined })),
          'Andere DHCP-Server gefunden': v.dhcpServers.status === 'ok' ? v.dhcpServers.servers.some((s) => !s.router) : 'nicht bekannt',
        },
        label: { key: 'assistant.step.gateway_selftest', params: { gateway: g.name } },
        sources: [{ kind: 'tool', at: v.run.at, target: { id: 'gateway', objectId: g.id } }],
      };
    },
  },
  {
    name: 'zigbee_diagnosis', level: 'read', risk: 'none', area: 'gateways', foreignText: true,
    description: 'Letzter bekannter Stand der Zigbee-Diagnose eines Gateways (der Server holt ihn alle 15 Minuten): Note von 0 bis 100, Befunde mit Empfehlung, auffällige Geräte mit Raum, aktueller und empfohlener Kanal. Für Fragen zu Lampen, Sensoren, Aussetzern und dem Zigbee-Kanal.',
    input: { type: 'object', properties: { gateway: GATEWAY_INPUT } },
    async run({ gateway }, ctx) {
      const g = pickGateway(gateway, ctx);
      const label = { key: 'assistant.step.zigbee_diagnosis', params: { gateway: g.name } };
      const off = (message) => { const e = toolError('unavailable', message); e.label = label; return e; };
      let last;
      // what the server already has: no request goes to the gateway
      try { last = require('../../zigbeeDiag').lastDiagnosis(g.id); } catch { throw off('Dieses Gateway kann die Zigbee-Diagnose nicht (zu alt oder kein Zigbee).'); }
      if (!last) throw off('Es gibt noch keinen gespeicherten Stand der Zigbee-Diagnose. Der Server holt ihn alle 15 Minuten, solange das Gateway erreichbar ist und Zigbee läuft. Im Reiter „Funk“ lässt er sich sofort ansehen.');
      const d = last.diag;
      const byMac = new Map(d.devices.map((x) => [x.mac, x]));
      const nameOf = (x) => (x ? ctx.name(x.name || x.model || 'Gerät ohne Namen') : 'unbekanntes Gerät');
      const KIND = { router: 'Router', end: 'Endgerät', coordinator: 'Koordinator' };
      const devices = d.devices.filter((x) => x.state !== 'ok').slice(0, MAX_DEVICES).map((x) => ({
        Gerät: nameOf(x), Raum: x.room ? ctx.name(x.room) : undefined, Art: KIND[x.kind], Strom: x.power === 'battery' ? 'Batterie' : (x.power === 'mains' ? 'Netz' : undefined),
        Erreichbar: REACH[x.reachable], 'Zuletzt gesehen': when(x.lastSeen), Batterie: x.battery != null ? `${x.battery} %` : undefined, 'Aussetzer in 24 Stunden': x.flaps24h ?? undefined,
      }));
      const members = d.devices.filter((x) => x.kind !== 'coordinator');
      return {
        data: {
          Gateway: g.name, Stand: when(d.at) || when(last.at), 'Alter in Minuten': Math.max(0, Math.round((ctx.now - last.at) / 60000)), 'Zigbee läuft': d.running, Note: d.score != null ? `${d.score} von 100 (${GRADE[d.grade]})` : 'keine',
          Geräte: `${members.filter((x) => x.reachable !== false).length} von ${members.length} erreichbar`,
          Kanal: d.channel.current, 'Empfohlener Kanal': d.channel.best,
          Befunde: d.findings.length ? d.findings.slice(0, 20).map((f) => findingText(f, f.devices.slice(0, 8).map((m) => nameOf(byMac.get(m))), ctx)) : 'keine',
          'Auffällige Geräte': devices.length ? devices : 'keine',
          'Neustarts in 7 Tagen': d.restarts ? d.restarts.count7d : undefined,
        },
        label, sources: [{ kind: 'tool', at: d.at || last.at, target: { id: 'gateway_radio', objectId: g.id } }],
      };
    },
  },
];
