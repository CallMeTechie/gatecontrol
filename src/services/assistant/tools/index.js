'use strict';

// The tool directory of the assistant (docs/feature-ki-assistent.md
// "Werkzeugverzeichnis"). Every entry says what it is:
//   level        read | change | critical | locked — the server runs 'read' only, whatever the model asks for
//   risk         none | low | medium | high
//   area         handbook (always on) | gateways | homenet | domains | messages | people (switches of the settings)
//   foreignText  the result may hold text other people or devices wrote
//   input        a schema of the subset in services/ai/schema.js; anything else in the arguments is dropped
//   run(args, ctx) → { data, body?, label?, sources?, foreignText?, own? }
//                body: text of several lines after the data; own: static text of GateControl (redact.js)
// Later stages add entries with another level and their own gate; nothing here
// decides from the text of the model.
//
// Every tool builds its result field by field: a new column or a new key in a
// service never reaches the provider on its own. No tool writes, starts a check
// or opens an address the model named.

const schemaLib = require('../../ai/schema');
const { cut } = require('../redact');

const LEVELS = Object.freeze(['read', 'change', 'critical', 'locked']);
const RISKS = Object.freeze(['none', 'low', 'medium', 'high']);
const RUNNABLE = Object.freeze(new Set(['read']));
const AREAS = Object.freeze(['handbook', 'gateways', 'homenet', 'domains', 'messages', 'people']);
const DEFAULT_AREAS = Object.freeze({ gateways: true, homenet: true, domains: true, messages: true, people: false });
// never offered, no switch
const NEVER = Object.freeze(['vault', 'mails', 'chats', 'locations', 'camera_pictures', 'keys_tokens']);
const RESULT_MAX = 14000;

class ToolError extends Error {
  /** @param {'unknown_tool'|'not_allowed'|'area_off'|'bad_input'|'not_found'|'unavailable'|'failed'} code */
  constructor(code, message) { super(message || code); this.code = code; }
}

function define(list) {
  const map = new Map();
  for (const t of list) {
    if (!LEVELS.includes(t.level) || !RISKS.includes(t.risk) || !AREAS.includes(t.area) || typeof t.foreignText !== 'boolean') throw new Error(`tool ${t.name}: incomplete entry`);
    schemaLib.check(t.input.properties && Object.keys(t.input.properties).length ? t.input : { type: 'object', properties: { _: { type: 'string' } } });
    if (map.has(t.name)) throw new Error(`tool ${t.name}: twice`);
    map.set(t.name, Object.freeze(t));
  }
  return map;
}

const TOOLS = define([
  ...require('./handbook'),
  ...require('./gateways'),
  ...require('./homenet'),
  ...require('./domains'),
  ...require('./messages'),
  ...require('./people'),
].map((t) => ({ input: { type: 'object', properties: {} }, ...t })));

const areaOn = (area, areas) => area === 'handbook' || !!(areas && areas[area] === true);

/** What the model may call with these areas: [{ name, description, input }]. */
function offered(areas, tools = TOOLS) {
  return [...tools.values()].filter((t) => RUNNABLE.has(t.level) && areaOn(t.area, areas)).map((t) => ({ name: t.name, description: t.description, input: t.input }));
}

/** "Label: value" lines — the model reads them well and so does the person under „Das wurde gesendet“. */
function render(v, depth = 0) {
  const pad = '  '.repeat(depth);
  if (v == null || v === '') return '–';
  if (typeof v === 'boolean') return v ? 'ja' : 'nein';
  // one line per value: nobody else's text opens a line of its own
  if (typeof v !== 'object') return String(v).replace(/\s+/g, ' ');
  if (Array.isArray(v)) {
    if (!v.length) return '–';
    if (v.every((x) => x == null || typeof x !== 'object')) return v.map((x) => render(x)).join('; ');
    return v.map((x) => `\n${pad}- ${render(x, depth + 1).replace(/^\n\s*/, '')}`).join('');
  }
  return Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => `\n${pad}${k}: ${render(x, depth + 1)}`).join('');
}

/** Check a call of the model against the directory. Throws ToolError; → { tool, args }. */
function check(name, args, areas, tools = TOOLS) {
  const tool = typeof name === 'string' ? tools.get(name) : undefined;
  if (!tool) throw new ToolError('unknown_tool', 'there is no such tool');
  if (!RUNNABLE.has(tool.level)) throw new ToolError('not_allowed', 'this tool changes something: only reading is allowed');
  if (!areaOn(tool.area, areas)) throw new ToolError('area_off', 'the administrator switched this area off');
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ToolError('bad_input', 'the arguments are no object');
  if (!Object.keys(tool.input.properties).length) return { tool, args: {} };
  const v = schemaLib.validate(tool.input, args);
  if (!v.ok) throw new ToolError('bad_input', v.errors.slice(0, 3).join('; '));
  return { tool, args: v.value };
}

/**
 * Run one call. ctx: tools/context.js; its mask() replaces whatever is left in the whole
 * result, only then it is cut.
 * → { text, own, label: { key, params }, sources: [{ kind, title, at, target?, handbook? }], foreignText }
 */
async function run(name, rawArgs, ctx, tools = TOOLS) {
  const { tool, args } = check(name, rawArgs, ctx.areas, tools);
  const r = await tool.run(args, ctx);
  const whole = ctx.mask(render(r.data).trim() + (r.body ? `\nText:\n${r.body}` : ''), r.own === true);
  const text = whole.length > RESULT_MAX ? `${cut(whole, RESULT_MAX)}\n… (gekürzt)` : whole;
  return { text, own: r.own === true, label: r.label || { key: `assistant.step.${tool.name}` }, sources: r.sources || null, foreignText: tool.foreignText || r.foreignText === true };
}

module.exports = { TOOLS, LEVELS, RISKS, AREAS, DEFAULT_AREAS, NEVER, RUNNABLE, ToolError, offered, check, run, render, define };
