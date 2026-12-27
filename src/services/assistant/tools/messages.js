'use strict';

const { when, short, say, code, version } = require('./common');
const { getDb } = require('../../../db/connection');

const SEVERITY = { error: 'Fehler', warning: 'Warnung', warn: 'Warnung', info: 'Hinweis', success: 'Erfolg' };
const PRIORITY = { info: 'gering', normal: 'normal', high: 'hoch', critical: 'dringend' };
const DAY_MS = 86400000;

const PROBLEM = {
  gateway_offline: 'Gateway offline', entry_down: 'Weiterleitung antwortet nicht', tls_failed: 'Zertifikat gescheitert', tls_paused: 'Zertifikat angehalten nach mehreren Fehlern',
  tls_expiring: 'Zertifikat läuft bald ab', update_failed: 'Server-Update gescheitert', update_rolled_back: 'Server-Update zurückgenommen', backup_failed: 'Sicherung auf ein Ziel gescheitert',
  backup_incomplete: 'Letzte Sicherung unvollständig', waf_engine_missing: 'Web Application Firewall fehlt', gateway_vpn_cert_stale: 'Gateway hat ein altes Zertifikat der VPN-Namen',
  license_offline: 'Lizenzserver nicht erreichbar', license_fallback: 'Lizenz eingeschränkt', license_upgrade: 'Lizenz gilt für eine ältere Hauptversion',
};
const REASON = { refused: 'Das Gerät antwortet, der Dienst nicht', unreachable: 'Das Gerät antwortet nicht' };

function problemView(p, ctx) {
  const t = p.tls || {};
  return {
    Problem: PROBLEM[p.kind] || code(p.kind), Schwere: SEVERITY[p.severity], Seit: when(p.since) || undefined,
    Gateway: p.gateway ? ctx.name(p.gateway.name) : undefined, 'betroffene Weiterleitungen': p.gateway && p.gateway.entries ? p.gateway.entries : undefined,
    Domain: (p.entry && p.entry.fqdn) || t.host || undefined, Grund: p.reason ? REASON[p.reason] : (t.code ? say(ctx.lang, `tls.err.${code(t.code)}`, code(t.code)) : undefined),
    'Tage übrig': t.days_left != null ? t.days_left : (p.license && p.license.days_left != null ? p.license.days_left : undefined),
    'Fehlerhafte Version': p.update ? version(p.update.bad_version) || undefined : undefined,
  };
}

// a title is passed on only when GateControl wrote it itself (source system, no manual message)
function titleOf(n) {
  return n.source === 'system' && n.topic !== 'admin_notice' && n.kind !== 'message' && !String(n.event_id).startsWith('plugin:');
}

function eventName(n, ctx) {
  if (String(n.event_id).startsWith('plugin:')) return `Plugin ${code(String(n.event_id).split(':')[1]) || ''}`.trim();
  return say(ctx.lang, `st.event.${n.event_id}`, code(n.event_id) || 'Mitteilung');
}

const CORE_TOPICS = ['security', 'devices', 'services', 'system', 'network', 'alarm', 'radio'];

module.exports = [
  {
    name: 'current_problems', level: 'read', risk: 'none', area: 'messages', foreignText: true,
    description: 'Was GateControl gerade als Problem meldet, wie auf dem Dashboard: Gateways offline, Weiterleitungen ohne Antwort, Zertifikate, Updates, Sicherungen, Lizenz. Zuerst benutzen bei „Gibt es Probleme?“.',
    async run(_, ctx) {
      const r = await require('../../dashboardProblems').list();
      return { data: { Stand: when(r.generated_at), Probleme: r.problems.length ? r.problems.slice(0, 40).map((p) => problemView(p, ctx)) : 'keine', 'Weitere Probleme': r.problems.length > 40 ? r.problems.length - 40 : undefined },
        sources: [{ kind: 'tool', at: r.generated_at, target: { id: 'dashboard' } }] };
    },
  },
  {
    name: 'notifications_recent', level: 'read', risk: 'none', area: 'messages', foreignText: true,
    description: 'Mitteilungen der letzten Tage: Art, Zeit, Dringlichkeit, Anzahl. Der Titel nur, wenn GateControl ihn selbst geschrieben hat, nie Texte von Plugins, Mails oder Chats.',
    input: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 30, description: 'Tage zurück, Vorgabe 7' }, topic: { type: 'string', enum: CORE_TOPICS, description: 'nur ein Thema, z. B. radio für Zigbee-Funk' } } },
    async run({ days = 7, topic }, ctx) {
      const since = new Date(Date.now() - days * DAY_MS).toISOString();
      const rows = getDb().prepare(`SELECT event_id, topic, source, priority, title, count, created_at FROM notifications
        WHERE created_at >= ?${topic ? ' AND topic = ?' : ''} ORDER BY id DESC LIMIT 61`).all(...(topic ? [since, topic] : [since]));
      return {
        data: { Zeitraum: `${days} Tage`, Mitteilungen: rows.length ? rows.slice(0, 60).map((n) => ({
          Zeit: when(n.created_at), Art: eventName(n, ctx), Thema: CORE_TOPICS.includes(n.topic) ? say(ctx.lang, `push.topic.${n.topic}`, n.topic) : undefined,
          Dringlichkeit: PRIORITY[n.priority], Titel: titleOf(n) ? short(n.title, 120) : undefined, Anzahl: n.count > 1 ? n.count : undefined,
        })) : 'keine', Hinweis: rows.length > 60 ? 'nur die neuesten 60' : undefined },
        label: { key: topic ? 'assistant.step.notifications_recent_topic' : 'assistant.step.notifications_recent', params: { days, ...(topic ? { topic: say(ctx.lang, `push.topic.${topic}`, topic) } : {}) } },
        sources: [{ kind: 'tool', target: { id: 'notifications' } }],
      };
    },
  },
  {
    name: 'activity_and_errors', level: 'read', risk: 'none', area: 'messages', foreignText: true,
    description: 'Aktivitätsprotokoll und gehäufte Fehler der letzten Tage: Art, Zeit, Schwere, Häufigkeit, gekürzter Text ohne Adressen. Für „Was ist passiert?“ und Fehlersuche.',
    input: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 14, description: 'Tage zurück, Vorgabe 2' }, severity: { type: 'string', enum: ['info', 'warning', 'error'], description: 'Mindestschwere, Vorgabe info' } } },
    async run({ days = 2, severity = 'info' }, ctx) {
      const levels = { info: ['info', 'success', 'warning', 'error'], warning: ['warning', 'error'], error: ['error'] }[severity];
      const from = Date.now() - days * DAY_MS;
      const rows = getDb().prepare(`SELECT event_type, severity, message, COUNT(*) AS n, MAX(created_at) AS last FROM activity_log
        WHERE created_at >= ? AND severity IN (${levels.map(() => '?').join(',')}) AND event_type NOT LIKE 'assistant%'
        GROUP BY event_type, severity, message ORDER BY last DESC LIMIT 50`).all(new Date(from).toISOString().slice(0, 19).replace('T', ' '), ...levels);
      let errors = [];
      try {
        // never the access log, sessions or the log lines of the plugins
        errors = (await require('../../logProblems').listProblems({ from, to: Date.now(), allowed: ['server', 'activity'], status: 'open' })).problems.slice(0, 15);
      } catch { errors = []; }
      return {
        data: {
          Zeitraum: `${days} Tage`,
          Aktivitäten: rows.length ? rows.map((r) => ({ Zeit: when(r.last), Art: code(r.event_type), Schwere: SEVERITY[r.severity], Anzahl: r.n > 1 ? r.n : undefined, Text: short(r.message) })) : 'keine',
          'Gehäufte Fehler': errors.length ? errors.map((p) => ({ Kennung: code(p.code) || undefined, Schwere: SEVERITY[p.level], Anzahl: p.count, 'Zuerst': when(p.first), 'Zuletzt': when(p.last), Text: short(p.title) })) : 'keine',
        },
        label: { key: 'assistant.step.activity_and_errors', params: { days } }, sources: [{ kind: 'tool', target: { id: 'logs' } }],
      };
    },
  },
  {
    name: 'plugins_status', level: 'read', risk: 'none', area: 'messages', foreignText: true,
    description: 'Installierte Plugins mit Version, Zustand und offenen Einrichtungshinweisen. Keine Einstellungen, Protokolle oder Daten der Plugins.',
    async run(_, ctx) {
      const STATUS = { running: 'läuft', crashed: 'abgestürzt', starting: 'startet', disabled: 'ausgeschaltet', blocked: 'darf nicht laufen' };
      const list = require('../../plugins').list(ctx.lang);
      return { data: { Plugins: list.length ? list.slice(0, 60).map((p) => ({
        Name: short(p.name, 60), Version: version(p.version), Zustand: STATUS[p.status] || 'unbekannt', Grund: p.status === 'blocked' ? code(p.reason) || undefined : undefined,
        'Noch zu tun': p.notices.length ? p.notices.slice(0, 5).map((n) => short(n.title, 120)) : undefined,
      })) : 'keine' }, sources: [{ kind: 'tool', target: { id: 'plugins' } }] };
    },
  },
  {
    name: 'versions_and_updates', level: 'read', risk: 'none', area: 'messages', foreignText: false,
    description: 'Installierte und verfügbare Versionen von Server, Plugins, Gateways und Apps mit der letzten Prüfung. Stößt keine neue Prüfung an.',
    async run(_, ctx) {
      const s = require('../../dashboardUpdates').summary({ lang: ctx.lang });
      const STATE = { update: 'Update verfügbar', current: 'aktuell', unknown: 'nicht vergleichbar', none: 'nicht vorhanden', off: 'Prüfung ausgeschaltet' };
      const head = (f) => ({ Stand: STATE[f.state] || 'unbekannt', 'Zuletzt geprüft': when(f.checked_at), 'Letzte Prüfung gescheitert': f.check_failed || undefined });
      return { data: {
        Server: { ...head(s.server), Installiert: version(s.server.running_version), Verfügbar: version(s.server.latest_version), 'Automatische Updates': s.server.auto ? code(s.server.auto.mode) : undefined },
        Plugins: { ...head(s.plugins), Installiert: s.plugins.installed, Updates: (s.plugins.updates || []).slice(0, 40).map((u) => ({ Name: short(u.name, 60), von: version(u.from), auf: version(u.to) })) },
        Gateways: { ...head(s.gateways), Verfügbar: version(s.gateways.latest_version), Geräte: (s.gateways.items || []).slice(0, 60).map((g) => ({ Name: ctx.name(g.name), Installiert: version(g.version), 'Update verfügbar': g.update_available })) },
        Apps: { ...head(s.apps), Geräte: s.apps.total, veraltet: s.apps.outdated, Apps: (s.apps.products || []).map((a) => ({ App: code(a.product), Kanal: code(a.channel), Verfügbar: version(a.latest_version), Geräte: a.total, veraltet: a.outdated })) },
      }, sources: [{ kind: 'tool', target: { id: 'settings_updates' } }] };
    },
  },
];
