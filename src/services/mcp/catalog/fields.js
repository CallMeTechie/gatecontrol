'use strict';

/** What a program or a service of others said went wrong: useful, but it may name an address or a person. */
const SAID = /(?:^|_)error$|Error$|^(?:detail|guardReason|problem)$/;
/** 'id name' + { more } → { id: 1, name: 1, ...more } (../shape.js) */
const f = (names, more = {}) => ({ ...Object.fromEntries(names.split(/\s+/).filter(Boolean).map((n) => [n, SAID.test(n) ? 'trace' : 1])), ...more });
/** The same, all of one kind. */
const all = (kind, names) => Object.fromEntries(names.split(/\s+/).filter(Boolean).map((n) => [n, kind]));
/** A map whose keys are data, of plain values or of `spec`. */
const map = (spec = 1) => ({ '*': spec });
const PERIOD = Object.freeze(['24h', '7d', '30d']);

/**
 * Plugins whose log lines may go out: looked at in their source, they write numbers, codes and names of devices. Every other
 * one is closed, a new one too, until somebody has looked: what goes wrong is logged with its own words, and with mails,
 * chats, notes, documents or a school that may quote a piece of them.
 */
const LOG_OPEN = Object.freeze(['dns', 'door', 'hello', 'medien', 'print', 'proxmox', 'raumklima', 'remote', 'skoda', 'smarthome', 'synology'].map((x) => `gatecontrol-${x}`));
/** A line of a plugin's log: that it was, when and how serious, and its text only from those. */
const pluginLine = (x, id) => (LOG_OPEN.includes(id) ? x : { ...x, message: undefined, text_of_plugin: true });
/** A notice: one of a plugin or written by a person may hold a subject or a chat message; GateControl writes its own. */
const notice = (x) => (x.source === 'system' ? x : { ...x, title: undefined, body: undefined, text_left_out: true });

module.exports = { LOG_OPEN, pluginLine, notice, f, all, map, PERIOD };
