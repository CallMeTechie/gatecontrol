'use strict';

// Freigaben auf Zeit („Diese Seite eine Stunde erlauben“) und „zuletzt gesperrt“.
//
// Grants: einzelne Domains (samt Unterseiten), die für einzelne Clients bis zu
// einem Zeitpunkt nicht gesperrt werden. Ein Eintrag:
//   { macs|clients: [Schlüssel], pattern: 'example.com', from, until (ms),
//     overDeny, overDanger }
//   overDeny    – gilt auch gegen Profil-`deny`
//   overDanger  – gilt auch gegen Listen aus `danger` (Schadsoftware)
// Was stärker ist (Pausen, Zeiten), entscheidet policy.js.
//
// Das Ende hängt nicht allein an der Uhr: Beim ersten Sehen wird die Restzeit
// (höchstens until − from) auf die monotone Uhr übertragen. Wird die Uhr
// zurückgestellt oder ging sie beim Start falsch, läuft eine Freigabe deshalb
// nie länger als die Dauer, für die sie gegeben wurde. `from` in der Zukunft
// zählt deshalb wie „ab jetzt“. Die Grants leben länger als eine Policy (die
// bei jeder Änderung neu entsteht), und ein Ende bleibt noch gemerkt, wenn die
// Freigabe zwischendurch fehlte.
//
// RecentBlocked: die zuletzt von einer Liste gesperrten Namen je Client, nur
// im Speicher, wenige und kurz. Lesen geht nur für einen genannten Client.

const { cleanDomain } = require('./domainSet');

const MAX_GRANTS = 2048;
const KEEP_END_MS = 36 * 3600_000;
const MAX_ENDS = 8192;
const RECENT_MAX = 30;
const RECENT_MS = 10 * 60_000;
const RECENT_CLIENTS = 1024;

const monoNow = () => performance.now();

class Grants {
  constructor({ now = Date.now, mono = monoNow } = {}) {
    Object.assign(this, { now, mono });
    this.byClient = new Map(); // Schlüssel → Map(Domain → [Eintrag])
    this.ends = new Map(); // Kennung → Ende auf der monotonen Uhr
  }

  /** Alle laufenden Freigaben ersetzen; bekannte behalten ihr Ende. */
  set(entries) {
    const byClient = new Map();
    const ends = new Map([...this.ends].filter(([, end]) => end + KEEP_END_MS > this.mono()).slice(-MAX_ENDS));
    const now = this.now();
    const mono = this.mono();
    for (const e of (Array.isArray(entries) ? entries : []).slice(0, MAX_GRANTS)) {
      const name = cleanDomain(e && e.pattern);
      if (!name || !Number.isFinite(e.from) || !Number.isFinite(e.until) || e.until <= e.from) continue;
      for (const key of new Set([...(e.macs || []), ...(e.clients || [])])) {
        const id = `${key}|${name}|${e.from}|${e.until}`;
        const end = ends.has(id) ? ends.get(id) : mono + Math.min(e.until - now, e.until - e.from);
        ends.set(id, end);
        if (!byClient.has(key)) byClient.set(key, new Map());
        const names = byClient.get(key);
        if (!names.has(name)) names.set(name, []);
        names.get(name).push({ until: e.until, end, overDeny: e.overDeny === true, overDanger: e.overDanger === true });
      }
    }
    this.byClient = byClient;
    this.ends = ends;
  }

  clear() { this.byClient = new Map(); }

  /**
   * Die laufende Freigabe eines Namens für einen Client → { leftMs, denyMs, dangerMs } | null: wie lange noch,
   * wie lange noch auch gegen `deny` und wie lange noch auch gegen `danger` (0 = gar nicht). Mehrere (Domain und
   * Unterseite): je Recht die längste Restzeit.
   */
  find(name, key, now = this.now()) {
    const names = key ? this.byClient.get(key) : undefined;
    if (!names) return null;
    const mono = this.mono();
    let out = null;
    let s = name;
    for (;;) {
      for (const g of names.get(s) || []) {
        const leftMs = Math.min(g.until - now, g.end - mono);
        if (leftMs <= 0) continue;
        out = out || { leftMs: 0, denyMs: 0, dangerMs: 0 };
        out.leftMs = Math.max(out.leftMs, leftMs);
        if (g.overDeny) out.denyMs = Math.max(out.denyMs, leftMs);
        if (g.overDanger) out.dangerMs = Math.max(out.dangerMs, leftMs);
      }
      const i = s.indexOf('.');
      if (i === -1) return out;
      s = s.slice(i + 1);
    }
  }

  /** Hat irgendein Client gerade eine Freigabe für diesen Namen? (Weiterleiter, die gleiche Anfragen bündeln) */
  anyFor(name, now = this.now()) {
    for (const key of this.byClient.keys()) if (this.find(name, key, now)) return true;
    return false;
  }
}

class RecentBlocked {
  constructor({ mono = monoNow, max = RECENT_MAX, ms = RECENT_MS, maxClients = RECENT_CLIENTS } = {}) {
    Object.assign(this, { mono, max, ms, maxClients });
    this.clients = new Map(); // Schlüssel → Map(Name → { at, list }), älteste zuerst
  }

  note(key, name, list) {
    if (!key) return;
    const at = this.mono();
    const names = this.clients.get(key) || new Map();
    this.clients.delete(key); // ans Ende: der am längsten stille Client fliegt zuerst
    this.clients.set(key, names);
    names.delete(name);
    names.set(name, { at, list });
    if (names.size > this.max) names.delete(names.keys().next().value);
    if (this.clients.size > this.maxClients) this.clients.delete(this.clients.keys().next().value);
  }

  /** Abgelaufenes wirklich vergessen (nicht nur verbergen). */
  prune() {
    const old = this.mono() - this.ms;
    for (const [key, names] of this.clients) {
      for (const [name, e] of names) { if (e.at > old) break; names.delete(name); }
      if (!names.size) this.clients.delete(key);
    }
  }

  /** Neueste zuerst: [{ name, agoMs, list }] – nur für diesen einen Client. */
  read(key) {
    this.prune();
    const names = key ? this.clients.get(key) : undefined;
    if (!names) return [];
    const mono = this.mono();
    return [...names].reverse().map(([name, e]) => ({ name, agoMs: Math.max(0, Math.round(mono - e.at)), list: e.list }));
  }

  clear() { this.clients = new Map(); }
}

module.exports = { Grants, RecentBlocked, MAX_GRANTS, RECENT_MAX, RECENT_MS };
