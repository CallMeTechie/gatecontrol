'use strict';

// „Bist du es?“ for a request of a test (src/middleware/confirmIdentity.js): the token of a confirmation with the
// password, for exactly this method and path. Set it as header X-GC-Confirm.
async function confirmToken(agent, csrf, method, path, { password = 'TestPass123!' } = {}) {
  const post = (p, b) => agent.post('/api/v1/profile/confirm/' + p).set('X-CSRF-Token', csrf).send(b);
  const b = (await post('begin', { for: { method, path }, level: 'admin' }).expect(200)).body.data;
  return (await post('finish', { id: b.id, password }).expect(200)).body.data.token;
}

module.exports = { confirmToken };
