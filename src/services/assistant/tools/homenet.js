'use strict';

const { GATEWAY_INPUT, gateways, pickGateway, when, code, say } = require('./common');

const STAGE = { off: 'aus', prepare: 'vorbereitet', on: 'eingeschaltet', drain: 'wird ausgeschaltet' };
const ROLE = { primary: 'verteilt die Adressen', standby: 'springt ein', backup: 'Reserve' };
const LINE = { ok: 'bereit', down: 'gestört', failing: 'gestört', unknown: 'noch nicht geprüft' };
const ADDRESS = { static: 'fest', dhcp: 'per DHCP, nicht fest', dhcp_client: 'nicht sicher fest', unknown: 'unbekannt' };

function dhcpPart(id, ctx) {
  const v = require('../../homeDhcp').view(id);
  const r = v.readiness;
  const missing = [];
  if (!r.capable) missing.push('Gateway-Version ist zu alt für DHCP');
  if (r.role) missing.push(`In diesem Heimnetz verteilt schon „${ctx.name(r.role.name)}“ die Adressen`);
  if (r.address !== 'static') missing.push(`Das Gateway hat keine feste Adresse (${ADDRESS[r.address] || ADDRESS.unknown})`);
  if (r.platform !== 'ok') missing.push(`Selbsttest „DHCP-Server“ nicht bestanden${r.platformReason ? `: ${say(ctx.lang, `gpc.reason.${r.platformReason}`, r.platformReason)}` : ''}`);
  if (r.service !== 'ready') missing.push('Der Dienst „dhcp“ läuft nicht neben dem Gateway');
  if (!r.net) missing.push('Das Gateway hat sein Heimnetz noch nicht gemeldet');
  const ha = v.ha;
  const st = v.status;
  return {
    Stufe: STAGE[v.settings.stage] || 'aus',
    Zustand: st ? code(st.state) : null, Problem: st ? code(st.problem) || code(st.reason) || undefined : undefined,
    'Fremder DHCP-Server stört': st && st.foreign ? st.foreign.alarm : false,
    Bereit: r.ready, 'Es fehlt noch': missing.length ? missing : 'nichts',
    'Einstellungen unvollständig': v.problems.length ? v.problems.map((p) => code(p.code)).filter(Boolean) : undefined,
    'DNS-Filter auf dem Gateway an': v.dnsFilter,
    'Gateways im selben Heimnetz': v.home.size,
    Ausfallschutz: ha.configured ? {
      eingerichtet: true, 'geschützt (beide laufen)': ha.protected, 'verteilt gerade': ha.serving ? ctx.name(ha.serving.name) : 'niemand',
      Abgleich: ha.sync ? code(ha.sync.state) : null,
      Beteiligte: ha.members.map((m) => ({ Gateway: ctx.name(m.name), Rolle: ROLE[m.role] || 'keine', online: m.online, Zustand: code(m.state) })),
    } : { eingerichtet: false, 'möglich mit': ha.candidates.filter((c) => c.ok).map((c) => ctx.name(c.name)) },
  };
}

function uplinkPart(id) {
  const v = require('../../uplinkFailover').view(id);
  if (!v.settings.enabled) return { eingeschaltet: false, 'Gateway kann es': v.capable };
  const s = v.status;
  return {
    eingeschaltet: true, 'Gateway kann es': v.capable,
    'Internet läuft über': v.line.active === 'backup' ? 'die Notleitung' : 'den normalen Anschluss', Seit: when(v.line.since) || undefined,
    Notleitung: s ? LINE[s.backup.state] : 'noch nicht gemeldet', Grund: s ? code(s.backup.reason) || undefined : undefined,
    'Letzter Test': s ? when(s.backup.lastTestAt) : undefined, 'Letzter Test bestanden': s && s.backup.lastTestOk != null ? s.backup.lastTestOk : undefined,
    'Datenvolumen aufgebraucht': s ? s.exhausted : undefined, 'Anschluss schwankt': s ? s.unstable : undefined,
  };
}

function housePart(id, ctx) {
  const hf = require('../../homeFailover');
  const h = hf.houseOf(id);
  if (!h || h.settings.stage === 'off') return { eingerichtet: false };
  const st = hf.status(h.settings);
  return {
    eingerichtet: true, Stufe: STAGE[h.settings.stage] || code(h.settings.stage), 'Router-Adresse hält': st.holder ? ctx.name(st.holder.name) : 'niemand',
    'Ausgewählte Geräte laufen über': st.path === 'lte' ? 'die Notleitung' : (st.path === 'lan' ? 'den normalen Anschluss' : 'unbekannt'),
    'Datenvolumen aufgebraucht': st.exhausted, 'Alle beteiligten Gateways offline': st.allOffline,
    Beteiligte: st.members.map((m) => ({ Gateway: ctx.name(m.name), online: m.online, Haupt: m.main, Problem: code(m.problem) || undefined })),
  };
}

const part = (fn) => { try { return fn(); } catch { return 'nicht abrufbar'; } };

module.exports = [
  {
    name: 'dhcp_and_backup_line', level: 'read', risk: 'none', area: 'homenet', foreignText: false,
    description: 'Adressvergabe (DHCP), Notleitung (Ersatz-Internet über LTE) und Haus-Failover eines Gateways: Stufe, Zustand, was zur Einrichtung noch fehlt, Ausfallschutz mit einem zweiten Gateway. Vor jeder Antwort zu „DHCP auf das Gateway umstellen“ benutzen.',
    input: { type: 'object', properties: { gateway: GATEWAY_INPUT } },
    async run({ gateway }, ctx) {
      const g = pickGateway(gateway, ctx);
      return {
        data: { Gateway: g.name, 'Adressvergabe (DHCP)': part(() => dhcpPart(g.id, ctx)), Notleitung: part(() => uplinkPart(g.id)), 'Haus-Failover': part(() => housePart(g.id, ctx)) },
        label: { key: 'assistant.step.dhcp_and_backup_line', params: { gateway: g.shown } },
        sources: [{ kind: 'tool', target: { id: 'gateway_lte', objectId: g.id } }],
      };
    },
  },
  {
    name: 'dns_filter_status', level: 'read', risk: 'none', area: 'homenet', foreignText: false,
    description: 'DNS-Filter im Heimnetz (je Gateway) und für die VPN-Geräte: an oder aus, Zahl der Profile, Summen von heute, Störung. Keine aufgerufenen Seiten und keine Zahlen je Person oder Gerät.',
    async run(_, ctx) {
      const list = gateways().slice(0, 40).map((g) => {
        try {
          const v = require('../../homeDns').view(g.id);
          return { Gateway: ctx.name(g.name), an: v.settings.enabled === true, Profile: v.settings.profiles.length, 'Anfragen heute': v.today.queries, 'davon blockiert': v.today.blocked,
            Störung: v.outage ? { seit: when(v.outage.since), Grund: code(v.outage.reason) } : 'keine' };
        } catch { return { Gateway: ctx.name(g.name), an: 'nicht abrufbar' }; }
      });
      let vpn;
      try {
        const s = require('../../vpnDns').status();
        const STATE = { off: 'aus', starting: 'startet', filtering: 'filtert', fallback: 'Störung, DNS läuft ohne Filter weiter' };
        vpn = { verfügbar: s.available, an: s.enabled, Zustand: STATE[s.state], Seit: when(s.since) || undefined, Profile: require('../../vpnDns').get().profiles.length, 'Anfragen heute': s.today.queries, 'davon blockiert': s.today.blocked, pausiert: !!s.pause };
      } catch { vpn = 'nicht abrufbar'; }
      return { data: { Heimnetz: list.length ? list : 'kein Gateway', 'VPN-Geräte': vpn }, sources: [{ kind: 'tool', target: { id: 'gateways' } }] };
    },
  },
];
