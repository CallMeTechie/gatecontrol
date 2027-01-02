'use strict';

// MCP over HTTP (docs/feature-mcp.md „Eingang“), one request per POST, no sessions. Two eras side by side:
//   2026-07-28   version and capabilities in _meta of every request, mirrored in headers that have to match
//   2025-11-25   `initialize` first (older Claude Code); without a session id every request stands alone all the same
//
//   handle(body, headers, ctx) → { status, body? }      ctx: { accessId, ip, lang }

const tools = require('./tools');

const MODERN = '2026-07-28';
const LEGACY = '2025-11-25';
const SUPPORTED = Object.freeze([MODERN, LEGACY]);
const META = 'io.modelcontextprotocol/';
const CODE = Object.freeze({ request: -32600, method: -32601, params: -32602, internal: -32603, header: -32020, version: -32022 });

const info = () => ({ name: 'gatecontrol', title: 'GateControl', version: require('../../../package.json').version });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isId = (v) => (typeof v === 'string' && v.length <= 200) || Number.isSafeInteger(v);

function error(status, id, code, message, data) {
  return { status, body: { jsonrpc: '2.0', ...(isId(id) ? { id } : {}), error: { code, message, ...(data ? { data } : {}) } } };
}

/** `=?base64?…?=` of a header value; null when it is broken. */
function headerValue(v) {
  if (typeof v !== 'string') return null;
  const m = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(v);
  return m ? Buffer.from(m[1], 'base64').toString('utf8') : v;
}

/** What is wrong with a request of the new era, null when nothing is. */
function modernProblem(b, headers) {
  const { id, method, params } = b;
  const meta = isObj(params) && isObj(params._meta) ? params._meta : null;
  const version = meta && meta[`${META}protocolVersion`];
  const said = headers['mcp-protocol-version'];
  if (said === undefined || (version !== undefined && said !== version)) return error(400, id, CODE.header, 'Header mismatch: MCP-Protocol-Version');
  if (typeof version !== 'string' || !isObj(meta[`${META}clientCapabilities`])) return error(400, id, CODE.params, 'Missing _meta: protocolVersion and clientCapabilities are required');
  if (version !== MODERN) return error(400, id, CODE.version, 'Unsupported protocol version', { supported: SUPPORTED, requested: version.slice(0, 40) });
  if (headerValue(headers['mcp-method']) !== method) return error(400, id, CODE.header, 'Header mismatch: Mcp-Method');
  if (method === 'tools/call' && headerValue(headers['mcp-name']) !== params.name) return error(400, id, CODE.header, 'Header mismatch: Mcp-Name');
  return null;
}

async function handle(b, headers, ctx) {
  if (!isObj(b) || b.jsonrpc !== '2.0' || typeof b.method !== 'string' || (b.params !== undefined && !isObj(b.params))) return error(400, isObj(b) ? b.id : undefined, CODE.request, 'Invalid request');
  const { id, method } = b;
  const params = b.params || {};
  // a notification (cancelled, initialized): nothing to answer
  if (!Object.hasOwn(b, 'id')) return { status: 202 };
  if (!isId(id)) return error(400, undefined, CODE.request, 'Invalid request: id');

  const old = method === 'initialize' || (headers['mcp-protocol-version'] === LEGACY && !isObj(params._meta?.[`${META}clientCapabilities`]));
  if (!old) {
    const wrong = modernProblem(b, headers);
    if (wrong) return wrong;
  }
  const ok = (result, cache = null) => ({
    status: 200,
    body: { jsonrpc: '2.0', id, result: old ? result : { resultType: 'complete', ...result, ...(cache ? { ttlMs: cache, cacheScope: tools.isCloud(ctx.accessId) ? 'private' : 'public' } : {}), _meta: { [`${META}serverInfo`]: info() } } },
  });

  if (old && method === 'initialize') return ok({ protocolVersion: LEGACY, capabilities: { tools: {} }, serverInfo: info(), instructions: tools.instructionsOf(ctx.accessId) });
  if (old && method === 'ping') return ok({});
  if (!old && method === 'server/discover') return ok({ supportedVersions: SUPPORTED, capabilities: { tools: {} }, instructions: tools.instructionsOf(ctx.accessId) }, 3600000);
  if (method === 'tools/list') return ok({ tools: tools.listOf(ctx.accessId) }, 300000);
  if (method === 'tools/call') {
    if (typeof params.name !== 'string') return error(400, id, CODE.params, 'Missing tool name');
    const r = await tools.call(ctx.accessId, params.name, params.arguments, ctx);
    return r ? ok(r) : error(old ? 200 : 400, id, CODE.params, `Unknown tool: ${params.name.slice(0, 60)}`);
  }
  return error(old ? 200 : 404, id, CODE.method, 'Method not found');
}

module.exports = { handle, MODERN, LEGACY };
