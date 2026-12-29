'use strict';

// A full screen program that takes the mouse, as Claude Code does: alternate screen, mouse modes
// 1000/1002/1003/1006, focus events (1004), bracketed paste (2004), and it redraws all the time.
// Its input lands in the file of argv[2]. Run by scenarios/48-terminal-copy.js, also inside tmux.

const fs = require('node:fs');

const log = process.argv[2];
const E = '\x1b[';
process.stdout.write(`${E}?1049h${E}?1000h${E}?1002h${E}?1003h${E}?1006h${E}?1004h${E}?2004h${E}2J`);
let n = 0;
const draw = () => {
  n++;
  const rows = process.stdout.rows || 24;
  let s = `${E}?25l${E}H`;
  for (let r = 1; r < rows; r++) s += `${E}${r};1H` + (r === 5 ? 'const antwort = 42;   ' : r === 6 ? 'zweite Zeile der Antwort' : r === 1 ? `Schritt ${n} ` : `Zeile ${r}`) + `${E}K`;
  process.stdout.write(s + `${E}${rows - 1};3H${E}?25h`);
};
draw();
setInterval(draw, 80);
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.on('data', (d) => fs.appendFileSync(log, d));
