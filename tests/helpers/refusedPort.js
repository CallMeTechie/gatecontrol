'use strict';

// A port of 127.0.0.1 on which surely nobody answers: a connection is refused, every time. A port that was only looked up and closed
// again is free for anybody: with several test files at once another one may listen there a moment later.
//
// Here it is the local port of an open connection: it is taken, so nobody else can listen on it, and nobody listens on it either.
//
//   const { port, close } = await refusedPort();   close it in an after() hook

const net = require('node:net');

async function refusedPort() {
  const home = net.createServer((s) => { s.on('error', () => {}); });
  await new Promise((ok) => { home.listen(0, '127.0.0.1', ok); });
  const held = net.connect(home.address().port, '127.0.0.1');
  await new Promise((ok, no) => { held.once('connect', ok); held.once('error', no); });
  return { port: held.localPort, close: () => new Promise((ok) => { held.destroy(); home.close(ok); }) };
}

module.exports = { refusedPort };
