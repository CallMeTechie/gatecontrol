'use strict';

const { when, say, code } = require('./common');
const events = require('./events');
const { isPublic } = require('../handbook');
const { getDb } = require('../../../db/connection');

const SEVERITY = { error: 'Fehler', warning: 'Warnung', warn: 'Warnung', info: 'Hinweis', success: 'Erfolg' };
const PRIORITY = { info: 'gering', normal: 'normal', high: 'hoch', critical: 'dringend' };
const DAY_MS = 86400000;

const PROBLEM = {
  gateway_offline: 'Gateway offline', entry_down: 'Weiterleitung antwortet nicht', tls_failed: 'Zertifikat gescheitert', tls_paused: 'Zertifikat angehalten nach mehreren Fehlern',
  tls_expiring: 'Zertifikat läuft bald ab', update_failed: 'Server-Update gescheitert', update_rolled_back: 'Server-Update zurückgenommen', backup_failed: 'Sicherung auf ein Ziel gescheitert',
  gateway_disk: 'Speicherplatz eines Gateways knapp', backup_incomplete: 'Letzte Sicherung unvollständig', waf_engine_missing: 'Web Application Firewall fehlt', net_trial_stuck: 'Netzänderung nicht ganz zurückgestellt', net_trial_waits: 'Netzänderung noch nicht zurückgestellt, Gateway läuft über die Notleitung', dhcp_nobody: 'Gateway mit der Adressvergabe wurde gelöscht, prüfen, wer im Heimnetz jetzt Adressen vergibt', vpn_pending: 'Das VPN hat eine Änderung an Geräten noch nicht übernommen', account_off: 'Geräte deaktivierter Konten sind noch im VPN', sign_in_blocked: 'Auf der Anmeldeseite kommt niemand hinein, es ist kein Passwort gespeichert', list_empty: 'Zugriffsliste ist leer oder wurde beim Update ausgeschaltet', gateway_vpn_cert_stale: 'Gateway hat ein altes Zertifikat der VPN-Namen',
  license_offline: 'Lizenzserver nicht erreichbar', license_fallback: 'Lizenz eingeschränkt', license_upgrade: 'Lizenz gilt für eine ältere Hauptversion',
};
const REASON = { refused: 'Das Gerät antwortet, der Dienst nicht', unreachable: 'Das Gerät antwortet nicht' };

function problemView(p, ctx) {
  const t = p.tls || {};
  const domain = ctx.areas.domains ? (p.entry && p.entry.fqdn) || t.host : null;
  return {
    Problem: PROBLEM[p.kind] || code(p.kind), Schwere: SEVERITY[p.severity], Seit: when(p.since) || undefined,
    Gateway: p.gateway && ctx.areas.gateways ? ctx.name(p.gateway.name) : undefined, 'betroffene Weiterleitungen': p.gateway && p.gateway.entries ? p.gateway.entries : undefined,
    Domain: domain ? ctx.text(domain) : undefined, Grund: p.reason ? REASON[p.reason] : (t.code ? say(ctx.lang, `tls.err.${code(t.code)}`, code(t.code)) : undefined),
    'Tage übrig': t.days_left != null ? t.days_left : (p.license && p.license.days_left != null ? p.license.days_left : undefined),
    'Fehlerhafte Version': p.update ? ctx.version(p.update.bad_version) || undefined : undefined,
  };
}

/** A listed event in GateControl's own words, any other one only as its type — never the stored text. */
function eventLabel(type, ctx) {
  return events.listed(type) ? say(ctx.lang, `push.type.${type}`, say(ctx.lang, `assistant.event.${type}`, code(type))) : code(type) || 'unbekannt';
}

/** The signature of an installed plugin, null when it is not (any more) there. */
function signatureOf(id) {
  try { const p = require('../../plugins/registry').get(id); return p ? p.signature : null; } catch { return null; }
}

function noticeLabel(n, ctx) {
  const id = String(n.event_id || '');
  if (id.startsWith('plugin:')) {
    // the id of a plugin GateControl did not sign, or that is gone, may be anything
    const plugin = code(id.split(':')[1]);
    return plugin && isPublic(signatureOf(plugin)) ? `Mitteilung des Plugins ${plugin}` : 'Mitteilung eines Plugins';
  }
  if (id === 'manual') return 'Nachricht eines Administrators';
  return n.event_type ? eventLabel(n.event_type, ctx) : say(ctx.lang, `st.event.${code(id)}`, 'Mitteilung');
}

// the key under which the notification center joins notices of one gateway: "gateway:3", "zigbee-gone:3"
const KEY_RE = /^(?:gateway|gateway-flap|gateway-disk|zigbee-[a-z]{1,12}|uplink-[a-z]{1,12}|dhcp-[a-z]{1,12}|dns|ups|inet|netwatch|wlan):(\d{1,9})(?::sensor)?$/;

const CORE_TOPICS = ['security', 'devices', 'services', 'system', 'network', 'alarm', 'radio'];

/**
 * Problems of the server log: known codes with GateControl's own title, the rest as a number. The
 * activity log is no source here — its texts belong to others (it is counted above).
 */
async function serverErrors(from, ctx) {
  let problems;
  try { problems = (await require('../../logProblems').listProblems({ from, to: Date.now(), allowed: ['server'], status: 'open' })).problems; } catch { return 'nicht abrufbar'; }
  const known = new Map();
  let other = 0;
  for (const p of problems) {
    const title = p.known && code(p.code) ? say(ctx.lang, `lg.code.${p.code}.title`, code(p.code)) : (events.CAUSES.includes(p.code) ? p.code : null);
    if (!title) { other += p.count; continue; }
    known.set(title, { Fehler: title, Schwere: SEVERITY[p.level], Anzahl: p.count, Zuerst: when(p.first), Zuletzt: when(p.last) });
  }
  if (!known.size && !other) return 'keine';
  return [...known.values()].slice(0, 15).concat(other ? [{ Fehler: 'ohne bekannte Kennung', Anzahl: other }] : []);
}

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
    description: 'Mitteilungen der letzten Tage: Art, Zeit, Dringlichkeit, Anzahl und das betroffene Gateway. Nie der Text einer Mitteilung: Texte von Plugins, Mails, Chats und Administratoren sind ausgenommen.',
    input: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 30, description: 'Tage zurück, Vorgabe 7' }, topic: { type: 'string', enum: CORE_TOPICS, description: 'nur ein Thema, z. B. radio für Zigbee-Funk' } } },
    async run({ days = 7, topic }, ctx) {
      const since = new Date(Date.now() - days * DAY_MS).toISOString();
      const rows = getDb().prepare(`SELECT event_id, event_type, topic, priority, count, created_at, collapse_key FROM notifications
        WHERE created_at >= ?${topic ? ' AND topic = ?' : ''} ORDER BY id DESC LIMIT 61`).all(...(topic ? [since, topic] : [since]));
      const gateway = (n) => {
        const e = events.listed(n.event_type);
        const m = KEY_RE.exec(n.collapse_key || '');
        return m && e && e.object === 'gateway' && ctx.areas[e.area] ? events.objectName(n.event_type, Number(m[1]), ctx) : undefined;
      };
      return {
        data: { Zeitraum: `${days} Tage`, Mitteilungen: rows.length ? rows.slice(0, 60).map((n) => ({
          Zeit: when(n.created_at), Art: noticeLabel(n, ctx), Thema: CORE_TOPICS.includes(n.topic) ? say(ctx.lang, `push.topic.${n.topic}`, n.topic) : undefined,
          Dringlichkeit: PRIORITY[n.priority], Gateway: gateway(n), Anzahl: n.count > 1 ? n.count : undefined,
        })) : 'keine', Hinweis: rows.length > 60 ? 'nur die neuesten 60' : undefined },
        label: { key: topic ? 'assistant.step.notifications_recent_topic' : 'assistant.step.notifications_recent', params: { days, ...(topic ? { topic: say(ctx.lang, `push.topic.${topic}`, topic) } : {}) } },
        sources: [{ kind: 'tool', target: { id: 'notifications' } }],
      };
    },
  },
  {
    name: 'activity_and_errors', level: 'read', risk: 'none', area: 'messages', foreignText: true,
    description: 'Aktivitätsprotokoll und gehäufte Fehler der letzten Tage: Art, Zeit, Schwere, Häufigkeit und, wo bekannt, das betroffene Gateway, Gerät oder die Domain. Nie der Text eines Eintrags; Einzelheiten stehen unter Logs & Monitoring. Für „Was ist passiert?“ und Fehlersuche.',
    input: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 14, description: 'Tage zurück, Vorgabe 2' }, severity: { type: 'string', enum: ['info', 'warning', 'error'], description: 'Mindestschwere, Vorgabe info' } } },
    async run({ days = 2, severity = 'info' }, ctx) {
      const levels = { info: ['info', 'success', 'warn', 'warning', 'error'], warning: ['warn', 'warning', 'error'], error: ['error'] }[severity];
      const from = Date.now() - days * DAY_MS;
      // the message is only looked through for a cause from the fixed list, never passed on
      const rows = getDb().prepare(`SELECT event_type, severity, message, details, created_at FROM activity_log
        WHERE created_at >= ? AND severity IN (${levels.map(() => '?').join(',')}) AND event_type NOT LIKE 'assistant%' AND event_type NOT LIKE 'remote_file_%' ORDER BY created_at DESC, id DESC LIMIT 5000`)
        .all(new Date(from).toISOString().slice(0, 19).replace('T', ' '), ...levels);
      const groups = new Map();
      for (const r of rows) {
        const object = events.objectId(r.event_type, r.details, ctx.areas);
        const cause = events.cause(r.event_type, r.message, r.details);
        const key = `${r.event_type}|${r.severity}|${object || ''}|${cause || ''}`;
        const g = groups.get(key);
        if (g) { g.n += 1; g.first = r.created_at; } else groups.set(key, { event_type: r.event_type, severity: r.severity, created_at: r.created_at, object, cause, n: 1, first: r.created_at });
      }
      const OBJECT = { gateway: 'Gateway', peer: 'Gerät', route: 'Domain' };
      const list = [...groups.values()].slice(0, 60).map((g) => {
        const e = events.listed(g.event_type);
        const name = g.object ? events.objectName(g.event_type, g.object, ctx) : undefined;
        return { Zuletzt: when(g.created_at), Art: eventLabel(g.event_type, ctx), Schwere: SEVERITY[g.severity], Anzahl: g.n, Zuerst: g.n > 1 ? when(g.first) : undefined, Fehlerkennung: g.cause || undefined, ...(name ? { [OBJECT[e.object]]: name } : {}) };
      });
      return {
        data: { Zeitraum: `${days} Tage`, Aktivitäten: list.length ? list : 'keine', 'Weitere Arten': groups.size > 60 ? groups.size - 60 : undefined, 'Gehäufte Fehler im Serverprotokoll': await serverErrors(from, ctx) },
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
        Name: ctx.plugin(p.signature, p.name, 60), Version: ctx.version(p.version), Zustand: STATUS[p.status] || 'unbekannt', Grund: p.status === 'blocked' ? code(p.reason) || undefined : undefined,
        'Noch zu tun': p.notices.length ? p.notices.slice(0, 5).map((n) => ctx.plugin(p.signature, n.title, 120)) : undefined,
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
        Server: { ...head(s.server), Installiert: ctx.version(s.server.running_version), Verfügbar: ctx.version(s.server.latest_version), 'Automatische Updates': s.server.auto ? code(s.server.auto.mode) : undefined },
        Plugins: { ...head(s.plugins), Installiert: s.plugins.installed, Updates: (s.plugins.updates || []).slice(0, 40).map((u) => ({ Name: ctx.plugin(signatureOf(u.id), u.name, 60), von: ctx.version(u.from), auf: ctx.version(u.to) })) },
        Gateways: { ...head(s.gateways), Verfügbar: ctx.version(s.gateways.latest_version), Geräte: (s.gateways.items || []).slice(0, 60).map((g) => ({ Name: ctx.areas.gateways ? ctx.name(g.name) : undefined, Installiert: ctx.version(g.version), 'Update verfügbar': g.update_available })) },
        Apps: { ...head(s.apps), Geräte: s.apps.total, veraltet: s.apps.outdated, Apps: (s.apps.products || []).map((a) => ({ App: code(a.product), Kanal: code(a.channel), Verfügbar: ctx.version(a.latest_version), Geräte: a.total, veraltet: a.outdated })) },
      }, sources: [{ kind: 'tool', target: { id: 'settings_updates' } }] };
    },
  },
];
