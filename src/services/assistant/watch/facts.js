'use strict';

// What may go to the provider without anybody asking
// (docs/feature-ki-assistent-beobachten.md "KI-Erklärung"). A fact is a label of
// this file and a value of this file: a whole number, a time, a word from the
// list or a placeholder. There is no form that holds a text, so no name, no
// message and no Wi-Fi name can get in: render() throws instead of sending it.
//
//   { l: 'drops', v: 4 }   { l: 'at', v: [{ at: ms }] }   { l: 'channel', v: 15 }   { l: 'device', v: { ph: 'device', n: 1 } }

const time = require('./time');

const LABELS = Object.freeze({
  gateway: 'Gateway', drops: 'Ausfälle in 7 Tagen', at: 'Beginn der letzten Ausfälle', minutes: 'Dauer in Minuten', inet_same: 'davon Internet am selben Ort zur selben Zeit ausgefallen', inet_all: 'Internetausfälle am selben Ort in 7 Tagen',
  power: 'Unterspannung am Gateway gemeldet', offline_now: 'Jetzt gerade nicht erreichbar', second: 'Weiteres Gateway am selben Ort', inet_day: 'Internetausfälle in 24 Stunden', cause: 'Ursache laut Gateway', days_same: 'Tage mit Ausfall zur selben Uhrzeit',
  clock: 'Uhrzeit', uplink: 'Notleitung vorhanden', device: 'Gerät', room: 'Raum', kind: 'Art', supply: 'Strom', state: 'Befund', flaps: 'Aussetzer in 24 Stunden', signal: 'Funkwert 0 bis 255', from: 'weg von', to: 'weg bis', days: 'Tage in Folge',
  devices_all: 'Geräte im Funknetz', devices_bad: 'davon auffällig', channel: 'Zigbee-Kanal', channel_best: 'empfohlener Kanal', restarts: 'Neustarts des Funkdienstes in 7 Tagen', score: 'Note 0 bis 100',
  gateways: 'Gateways', opened: 'Neue Beobachtungen', open: 'Noch offen', solved: 'Von selbst gelöst', done: 'Erledigt', plans: 'Vorgelegte Pläne', approved: 'Freigegebene Pläne', off_minutes: 'Gateways nicht erreichbar, Minuten zusammen', off_before: 'in der Vorwoche',
  inet_week: 'Internetausfälle', inet_before: 'in der Vorwoche', certs_ok: 'Gültige Zertifikate', certs_all: 'Zertifikate insgesamt', backups_ok: 'Vollständige Sicherungen', backups_all: 'Sicherungen', zigbee: 'Zigbee-Note, schlechteste', zigbee_before: 'in der Vorwoche',
});
const WORDS = Object.freeze({
  yes: 'ja', no: 'nein', router: 'Router (Lampe, Steckdose)', end: 'Endgerät', coordinator: 'Koordinator', battery: 'Batterie', mains: 'Netz', gone: 'nicht mehr gesehen', daily: 'jeden Tag zur selben Zeit weg', flaky: 'kurze Aussetzer jeden Tag zur selben Zeit',
  isp: 'Anbieter', cause_router: 'Router', unknown: 'unbekannt',
});
const PLACES = Object.freeze({ gateway: 'Gateway', device: 'Gerät', room: 'Raum' });
const DAYS = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];

const placeholder = (kind, n) => `${PLACES[kind]}-${n}`;

function show(v) {
  if (Array.isArray(v)) return v.map(show).join(', ');
  if (Number.isSafeInteger(v)) return String(v);
  if (v && typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length === 1 && Number.isSafeInteger(v.at)) { const l = time.local(v.at); return `${DAYS[l.weekday]} ${String(Math.floor(l.minutes / 60)).padStart(2, '0')}:${String(l.minutes % 60).padStart(2, '0')}`; }
    if (keys.length === 1 && typeof v.clock === 'string' && time.HHMM_RE.test(v.clock)) return v.clock;
    if (keys.length === 1 && typeof v.w === 'string' && Object.hasOwn(WORDS, v.w)) return WORDS[v.w];
    if (keys.length === 2 && typeof v.ph === 'string' && Object.hasOwn(PLACES, v.ph) && Number.isSafeInteger(v.n) && v.n > 0 && v.n < 100) return placeholder(v.ph, v.n);
  }
  throw new Error('a value that may not leave the server');
}

/** The lines of a request. Throws for anything that is not a label and a value of this file. */
function render(facts) {
  return facts.map((f) => {
    if (!f || Object.keys(f).some((k) => k !== 'l' && k !== 'v') || !Object.hasOwn(LABELS, f.l)) throw new Error('a label that may not leave the server');
    return `${LABELS[f.l]}: ${show(f.v)}`;
  }).join('\n');
}

module.exports = { LABELS, WORDS, placeholder, render };
