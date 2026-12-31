'use strict';

// „No token“ is not „a browser“ (docs/feature-mcp.md „Was Claude ist“, duty before part E): three places that asked for the
// one and meant the other. A person and a token are treated as before.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, teardown, getAgent } = require('./helpers/setup');

let who;
before(async () => { await setup(); who = { accessId: 1, userId: require('../src/db/connection').getDb().prepare("SELECT id FROM users WHERE role = 'admin'").get().id }; });
after(() => teardown());

describe('Claude Code is neither a browser nor an app', () => {
  it('the old API of the remote access refuses it; the browser gets the answer it always got', async () => {
    const dispatch = require('../src/services/mcp/dispatch');
    for (const [route, params] of [['GET /rdp/status', {}], ['GET /rdp/:id/status', { id: 1 }], ['GET /rdp/:id/wol/status', { id: 1 }], ['POST /rdp/:id/wol', { id: 1 }]]) assert.equal((await dispatch.call(route, { params }, who)).status, 403, route);
    assert.equal((await getAgent().get('/api/v1/rdp/status')).status, 410);
  });

  it('a call of a plugin made by it has no login as its origin', () => {
    const { originOf } = require('../src/routes/api/plugins');
    const { actAsClaude } = require('../src/utils/principal');
    const req = { sessionID: 'left-over' };
    actAsClaude(req, who);
    assert.equal(originOf(req), null);
    assert.equal(originOf({ tokenAuth: true, tokenId: 7 }), 'app:7');
  });
});
