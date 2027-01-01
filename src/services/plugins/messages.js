'use strict';

// What a plugin process sends to the host (docs/plugins.md "Isolation"): looked at here, in one place, before runtime.js
// works with it. A message of another form is dropped; a line of the channel that cannot be read at all ends the channel.

const logger = require('../../utils/logger');

const TEXT_MAX = 2000;                     // a log line, the text of an error
const API_MAX = 100;                       // the name of a host call
const LINE_MAX = 64 * 1024 * 1024;         // one message on the channel, far above every limit of a single call
const LEVELS = new Set(['debug', 'info', 'warn', 'error']);

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isId = (v) => Number.isSafeInteger(v) && v > 0;
const text = (v, max = TEXT_MAX) => v.slice(0, max);
/** a text that may be missing; null: something else is there */
const maybe = (v, max) => (v === undefined || v === null ? '' : (typeof v === 'string' ? text(v, max) : null));

const KINDS = Object.freeze({
  ready: () => ({}),
  pong: () => ({}),
  fatal(m) { const error = maybe(m.error); return error === null ? null : { error }; },
  log(m) {
    const message = maybe(m.message);
    return message === null || (m.level !== undefined && typeof m.level !== 'string') ? null : { level: LEVELS.has(m.level) ? m.level : 'info', message };
  },
  unheard(m) {
    const code = maybe(m.code, 50);
    return code === null ? null : { kind: m.kind === 'websocket' ? 'websocket' : 'socket', code: /^[A-Z][A-Z0-9_]{1,49}$/.test(code) ? code : 'ERR_NET' };
  },
  result(m) {
    if (!isId(m.id) || typeof m.ok !== 'boolean') return null;
    if (m.ok) return { id: m.id, ok: true, value: m.value === undefined ? null : m.value };
    const error = maybe(m.error, 300);
    return error === null ? null : { id: m.id, ok: false, error: error || 'plugin error' };
  },
  host(m) {
    if (!isId(m.id) || typeof m.api !== 'string' || !m.api || m.api.length > API_MAX) return null;
    if (m.args !== undefined && m.args !== null && !isObject(m.args)) return null;
    return { id: m.id, api: m.api, args: m.args || {} };
  },
});

/** → the message with its known fields only, or null: not of a form the host knows. */
function read(m) {
  if (!isObject(m) || typeof m.t !== 'string' || !Object.hasOwn(KINDS, m.t)) return null;
  const fields = KINDS[m.t](m);
  return fields && { t: m.t, ...fields };
}

let told = false;
/**
 * The channel itself (Node's, one JSON text per line): onBroken(why) once when it cannot be read any more; nothing of it is read then.
 * Right after fork(). Messages of Node to itself are not used here (no handle is ever passed on): onInternal() for each.
 */
function guardChannel(child, { onBroken, onInternal }) {
  const emit = child.emit;
  child.emit = function emitKnown(name, ...args) {
    if (name !== 'internalMessage') return emit.call(this, name, ...args);
    const handle = args[1];
    try { if (handle && typeof handle.close === 'function') handle.close(); } catch { /* closed */ }
    onInternal();
    return true;
  };
  const symbol = Object.getOwnPropertySymbols(child).find((s) => s.description === 'kChannelHandle');
  const channel = symbol && child[symbol];
  if (!channel || typeof channel.onread !== 'function') { // another Node: tests/plugins_messages.test.js goes red
    if (!told) { told = true; logger.warn('plugin channel: this Node version does not let the host look at it'); }
    return false;
  }
  const onread = channel.onread;
  let broken = false;
  let open = 0; // bytes of the line that has not ended yet
  const end = (why) => { broken = true; onBroken(why); };
  channel.onread = function read1(chunk, ...rest) {
    // what came along with the line: Node closes it only for its own messages
    const passed = this.pendingHandle;
    if (passed) {
      this.pendingHandle = null;
      try { passed.close(); } catch { /* closed */ }
      onInternal();
    }
    if (!chunk) return onread.call(this, chunk, ...rest); // the channel ends
    if (broken) return undefined;
    const last = new Uint8Array(chunk).lastIndexOf(10);
    open = last < 0 ? open + chunk.byteLength : chunk.byteLength - last - 1;
    if (open > module.exports.LINE_MAX) { end('too long'); return undefined; }
    try { return onread.call(this, chunk, ...rest); } catch { end('not readable'); return undefined; }
  };
  return true;
}

module.exports = { read, guardChannel, KINDS: Object.keys(KINDS), TEXT_MAX, API_MAX, LINE_MAX };
