'use strict';

/** Why something of the access for Claude Code cannot be: i18n mcp.err.<code>; extra goes into the answer. */
class McpError extends Error {
  constructor(code, extra) { super(code); this.name = 'McpError'; this.code = code; this.extra = extra || {}; }
}

module.exports = { McpError };
