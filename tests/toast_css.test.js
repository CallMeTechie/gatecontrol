'use strict';

// Messages that float over the page (public/css/app.css): nothing behind them shines through, and on a phone they keep above the bar at
// the bottom.

const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
/** The last background a class of its own gets. */
const background = (cls) => [...css.matchAll(new RegExp(`(?:^|[}\\s,])\\.${cls}\\s*\\{([^}]*)\\}`, 'g'))].map((m) => /(?:^|;)\s*background:\s*([^;]+)/.exec(m[1])).filter(Boolean).pop()[1];

it('a tint is never the only background of a floating message', () => {
  for (const c of ['toast-warning', 'gw-toast-done', 'gw-toast-failed', 'gw-toast-unknown']) assert.match(background(c), /,\s*var\(--surface\)$/, c);
});

it('on a phone they are above the bar at the bottom', () => {
  const rule = /@media \(max-width: 900px\) \{\s*\.toast, #gw-update-toast-stack \{ bottom: calc\((\d+)px \+ env\(safe-area-inset-bottom\)/.exec(css);
  const bar = /\.bottom-nav \{[^}]*height: (\d+)px/.exec(css);
  assert.ok(rule && bar && Number(rule[1]) >= Number(bar[1]));
});
