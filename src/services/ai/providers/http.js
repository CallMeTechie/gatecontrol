'use strict';

// HTTP for the provider adapters: GateControl's own outgoing way (global
// fetch) to the fixed host of each provider — never the plugin network
// policy. No new dependency. A test run (NODE_ENV=test) never reaches a
// provider: only a base URL a test set (_testBase, a local stub) is used,
// any other call ends before a connection is made.

const RESPONSE_MAX_BYTES = 8 * 1024 * 1024;

const testBase = {}; // provider id → 'http://127.0.0.1:<port>' (tests only)

class ProviderError extends Error {
  /**
   * @param {'timeout'|'rate'|'server'|'network'|'auth'|'client'|'invalid'|'test_mode'|'aborted'} kind
   */
  constructor(kind, message, status) {
    super(message || kind);
    this.kind = kind;
    this.status = status || null;
  }

  /** Worth one try at the fallback provider: a timeout, 429, 5xx or no connection — never 400/401/403. */
  get retryable() { return this.kind === 'timeout' || this.kind === 'rate' || this.kind === 'server' || this.kind === 'network'; }
}

function testMode() { return process.env.NODE_ENV === 'test'; }

/** The base URL of a provider: its fixed host, in a test run only the stub a test set. */
function base(provider, fixed) {
  if (testMode()) {
    if (!testBase[provider]) { const e = new ProviderError('test_mode', 'no provider is contacted in a test run'); e.unsent = true; throw e; }
    return testBase[provider];
  }
  return fixed;
}

/** Remove every secret from a provider's message (the key itself, bearer values, key= query parameters). */
function scrub(text, secrets) {
  let s = String(text == null ? '' : text);
  for (const k of secrets || []) if (k && k.length >= 4) s = s.split(k).join('[REDACTED]');
  s = s.replace(/(bearer\s+)[^\s"',;]+/gi, '$1[REDACTED]').replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]');
  return s.slice(0, 300);
}

function kindOf(status) {
  if (status === 429) return 'rate';
  if (status >= 500) return 'server';
  if (status === 401 || status === 403) return 'auth';
  return 'client';
}

/** A provider's error text from its JSON answer (OpenAI / Anthropic / Gemini / OpenRouter shapes). */
function errorText(json, text) {
  const e = json && json.error;
  if (e && typeof e === 'object') return e.message || e.type || e.status || JSON.stringify(e).slice(0, 200);
  if (typeof e === 'string') return e;
  return String(text || '').slice(0, 200);
}

const NO_CONNECTION = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'EPROTO',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'HOSTNAME_MISMATCH']);

/** Did the request not reach the provider: no connection, no trusted one (TLS), or only somebody who points elsewhere (never followed)? */
function neverSent(cause) {
  if (!cause) return false;
  const code = String(cause.code || '');
  return NO_CONNECTION.has(code) || /^(?:CERT_|ERR_TLS_CERT_|ERR_SSL_(?:WRONG_VERSION|UNSUPPORTED_PROTOCOL|SSLV3_ALERT_HANDSHAKE|TLSV1_ALERT_PROTOCOL|TLSV1_UNRECOGNIZED))/.test(code) || cause.message === 'unexpected redirect';
}

/** A failure the provider reports in an answer that is well formed otherwise. */
function reportedFailure(message) {
  const e = new ProviderError('server', String(message || 'the provider reported a failure').slice(0, 200));
  e.reported = true;
  return e;
}

/** The body of an answer, read piece by piece: past the limit the connection ends, the rest is never loaded. */
async function readCapped(res, ctrl) {
  const chunks = [];
  let size = 0;
  if (res.body) {
    for await (const c of res.body) {
      size += c.length;
      if (size > RESPONSE_MAX_BYTES) { ctrl.abort(); throw new ProviderError('invalid', 'answer too large'); }
      chunks.push(c);
    }
  }
  return Buffer.concat(chunks);
}

/**
 * One JSON request. → parsed JSON of a 2xx answer; ProviderError otherwise.
 * @param {{ url: string, method?: string, headers?: object, body?: object, timeoutMs: number, secrets?: string[], signal?: AbortSignal }} o
 *   signal: the caller gives up (ProviderError 'aborted') — the assistant's "Abbrechen"
 */
async function requestJson(o) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(1, o.timeoutMs));
  const giveUp = () => ctrl.abort();
  if (o.signal) {
    if (o.signal.aborted) { clearTimeout(timer); const e = new ProviderError('aborted', 'cancelled'); e.unsent = true; throw e; }
    o.signal.addEventListener('abort', giveUp, { once: true });
  }
  let res;
  let text;
  try {
    res = await fetch(o.url, {
      method: o.method || (o.body ? 'POST' : 'GET'),
      headers: { accept: 'application/json', ...(o.body ? { 'content-type': 'application/json' } : {}), ...(o.headers || {}) },
      body: o.body ? JSON.stringify(o.body) : undefined,
      redirect: 'error',
      signal: ctrl.signal,
    });
    text = (await readCapped(res, ctrl)).toString('utf8');
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    if (o.signal && o.signal.aborted) throw new ProviderError('aborted', 'cancelled');
    if (ctrl.signal.aborted) throw new ProviderError('timeout', 'the provider did not answer in time');
    const lost = new ProviderError('network', scrub(`provider not reachable: ${(e && e.cause && e.cause.code) || (e && e.message) || e}`, o.secrets));
    // no connection at all: nothing was asked, nothing costs
    lost.unsent = neverSent(e && e.cause);
    throw lost;
  } finally {
    clearTimeout(timer);
    if (o.signal) o.signal.removeEventListener('abort', giveUp);
  }
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  if (!res.ok) throw new ProviderError(kindOf(res.status), scrub(`${res.status}: ${errorText(json, text)}`, o.secrets), res.status);
  if (!json || typeof json !== 'object') throw new ProviderError('invalid', 'the provider sent no JSON');
  return json;
}

/**
 * Read a 2xx answer of a chat round: whatever is wrong with it, what it cost is
 * known and stays with the failure (services/ai/chat.js books it).
 */
function readChat(j, usageOf, read) {
  const usage = usageOf(j);
  try { return { ...read(), usage: usage.usage, costUsd: usage.costUsd }; } catch (e) {
    const err = e instanceof ProviderError ? e : new ProviderError('invalid', 'the answer of the provider cannot be read');
    err.usage = usage.usage;
    err.costUsd = usage.costUsd;
    throw err;
  }
}

const count = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

/** Text parts of the input as one block: "<label>:\n<text>". */
function textOf(part) {
  return part.label ? `${part.label}:\n${part.text}` : part.text;
}

module.exports = { requestJson, reportedFailure, readChat, count, base, scrub, textOf, ProviderError, testBase, testMode, RESPONSE_MAX_BYTES };
