'use strict';

// JSON for a <script> block of a page. JSON.stringify leaves "<" as it is: a name with "</script>" in it would end the
// block and the rest of the name would be markup. Written as \u003c it reaches JSON.parse unchanged.

const nunjucks = require('nunjucks');

const MASK = { '<': '\\u003c', '>': '\\u003e', '&': '\\u0026', '\u2028': '\\u2028', '\u2029': '\\u2029' };

function scriptJson(v) {
  const s = JSON.stringify(v);
  return (s === undefined ? 'null' : s).replace(/[<>&\u2028\u2029]/g, (c) => MASK[c]);
}

/** The template filter `json`: {{ { name: device.name } | json }} — no `safe` behind it. */
function addTo(env) { env.addFilter('json', (v) => new nunjucks.runtime.SafeString(scriptJson(v))); }

module.exports = { scriptJson, addTo };
