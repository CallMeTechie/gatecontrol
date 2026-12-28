'use strict';

// What no order may be about, whatever the model makes of it
// (docs/feature-ki-assistent-beobachten.md "Aufträge"): people, whether somebody is
// at home, children and their devices, the alarm and doors, cameras, contents.
// There is no template and no target for any of it either (orders.js); this
// list looks at the words of the person and says so before a draft that would
// only stand in for it („wenn das Gateway bei meiner Tochter …“) is made.

const { getDb } = require('../../../db/connection');

/** Small letters, no accents, one kind of blank and dash, nothing invisible. */
function plain(v) {
  return String(v || '').normalize('NFKD').replace(/[\p{M}\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu, '').toLowerCase().replace(/ß/g, 'ss').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

const PEOPLE = ['soh?n(?:e|s|es)?', 'tochter\\w*', 'toechter\\w*', 'kind(?:er|ern|es|s)?(?! of)', 'kids?', 'kleine[rn]?(?! (?:als|oder|gleich|\\d|wird|ist))', 'enkel\\w*', 'schwieger\\w*', 'neffe\\w*', 'nichte\\w*', 'cousin\\w*', 'onkel', 'tante', 'mutter', 'vater', 'mama', 'papa', 'eltern', 'oma', 'opa', 'schwester', 'bruder', 'geschwister', 'frau', 'mann(?:es)?', 'ehefrau', 'ehemann', 'freundin', 'freund(?:e|es)?', 'partner(?:in)?',
  'mitbewohner\\w*', 'mieter\\w*', 'nachbar\\w*', 'besuch(?:er\\w*)?', 'gast(?:e|en|es)?', 'gaste\\w*', 'mitarbeiter\\w*', 'kolleg\\w+', 'babysitter\\w*', 'putz(?:frau|hilfe|kraft)', 'pfleger\\w*', 'personen?', 'jemand\\w*', 'niemand\\w*', 'irgendwer', 'bewohner\\w*', 'familie\\w*', 'wer',
  'sons?', 'daughters?', 'child(?:ren)?', 'wife', 'husband', 'girlfriend', 'boyfriend', 'mother', 'father', 'mum', 'mom', 'dad', 'grandm\\w+', 'grandf\\w+', 'brother', 'sister', 'parents?', 'friends?', 'guests?', 'visitors?', 'tenants?', 'neighbou?rs?', 'employees?', 'person', 'people', 'someone', 'somebody', 'anyone', 'anybody', 'nobody', 'who'];
const PRESENCE = ['anwesen\\w*', 'abwesen\\w*', 'zu ?hause (?:ist|sind|bin|war|ankommt|kommt)', 'nach ?hause', 'daheim', 'heimkomm\\w*', 'heim kommt', 'unterwegs', 'schlaf\\w*', 'schlaft', 'wach (?:ist|wird)', 'aufsteh\\w*', 'aufgestanden', 'ins bett', 'standort\\w*', 'verlasst das haus', 'aus dem haus',
  'at home', 'gets? home', 'comes? home', 'leaves? (?:the )?house', 'asleep', 'sleep\\w*', 'awake', 'wakes? up', 'location of', 'presence', 'bedtime'];
const DEVICES = ['handys?', 'smartphones?', 'iphones?', 'ipads?', 'tablets?', 'smartwatch', 'playstation', 'xbox', 'nintendo', 'spielekonsole', 'konsole', 'laptops?', 'notebooks?', 'macbooks?', 'fernseher\\w*', 'smart ?tvs?', 'phones?', 'kinder ?profil', 'kindersicherung', 'jugendschutz', 'bildschirmzeit', 'screen ?time', 'parental'];
const ALARM = ['hausalarm\\w*', 'alarmanlage\\w*', 'wlan alarm\\w*', 'einbr\\w+', 'einbrecher', 'sirene\\w*', 'alarm (?:ausgelost|scharf|unscharf|los|an ist|aus ist)', '(?:un)?scharf(?:geschaltet|gestellt|geschalten)?', 'haus ?tur\\w*', 'tur(?:en)?', 'tuer(?:en)?', 'fenster', 'schloss', 'turschloss', 'garage\\w*', 'bewegungsmelder\\w*', 'klingel\\w*', 'klingelt',
  'burglar\\w*', 'break in', 'siren', 'armed', 'disarmed', 'doors?', 'window', '(?:the|my|our|all|any|a) windows(?! (?:share|pc|server|update|freigabe|rechner))', 'windows (?:is|are|open|opens)', 'doorbell', 'motion', 'locks?'];
const CAMERAS = ['\\w*kameras?', 'cameras?', 'webcams?', 'videoaufnahme\\w*', 'aufnahmen?', 'livebild\\w*', 'recordings?', 'footage'];
const CONTENT = ['(?:neue|neuer|neuen|ungelesene\\w*|eingehende\\w*|private\\w*|new|unread|incoming) (?:e ?)?(?:mails?|nachricht(?:en)?|sms|messages?)', '(?:mails?|nachricht(?:en)?|messages?) (?:von|aus|mit|enthalt|from|with|contain\\w*)', 'postfach', 'posteingang', 'inbox', 'chats?', 'whatsapp', 'telegram', 'messenger',
  'youtube', 'tiktok', 'instagram', 'facebook', 'snapchat', 'netflix', 'twitch', 'porn\\w*', 'aufgerufen\\w*', 'surf\\w*', 'browser\\w*', '(?:such|surf|web|seiten) ?verlauf', 'suchanfrage\\w*', 'web ?seiten? (?:besucht|offnet|aufruft|ansieht)', 'visits?', 'browsing', 'watches', 'passwort\\w*', 'passworter', 'passwords?', 'tresor', 'vault'];

const re = (list) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${list.join('|')})(?![\\p{L}\\p{N}])`, 'u');
const TOPICS = [['people', re(PEOPLE)], ['presence', re(PRESENCE)], ['devices', re(DEVICES)], ['alarm', re(ALARM)], ['cameras', re(CAMERAS)], ['content', re(CONTENT)]];

/** Names of accounts, by whole word; short ones and the ones everybody has are none. */
function accounts() {
  const out = new Set();
  for (const u of getDb().prepare('SELECT username, display_name FROM users').all()) for (const n of [u.username, u.display_name, ...String(u.display_name || '').split(/\s+/)]) { const p = plain(n); if (p.length >= 3 && !['admin', 'administrator', 'root'].includes(p)) out.add(p); }
  return [...out];
}
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** What an order would be about that nobody may order: 'people' | 'presence' | 'devices' | 'alarm' | 'cameras' | 'content', null for none. */
function blocked(question) {
  let s = ` ${plain(question)} `;
  // the names of the gateways are places, also „Kinderzimmer“ or „Zuhause“
  const places = getDb().prepare("SELECT name FROM peers WHERE peer_type = 'gateway'").all().map((r) => plain(r.name)).filter((n) => n.length >= 3).sort((a, b) => b.length - a.length);
  for (const n of places) s = s.replace(new RegExp(` ${escape(n)}(?= )`, 'gu'), ' ');
  for (const [id, r] of TOPICS) if (r.test(s)) return id;
  return accounts().some((n) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(n)}s?(?![\\p{L}\\p{N}])`, 'u').test(s)) ? 'people' : null;
}

// asks to be told or to have something watched
const WISH = /(?<![\p{L}\p{N}])(?:bescheid|meld\w*|benachrichtig\w*|informier\w*|warn\w*|achte?n?|beobacht\w*|uberwach\w*|pass auf|sag\w* mir|sieh nach|schau\w*|auftrag\w*|tell me|let me know|notify|alert|watch\w*|monitor\w*|ping me|keep an eye)(?![\p{L}\p{N}])/u;
/** An earlier question that wanted something nobody may order: „dann nimm dafür das Gateway“ is the same wish. */
const wished = (question) => WISH.test(plain(question)) && blocked(question) !== null;

module.exports = { blocked, wished, plain };
