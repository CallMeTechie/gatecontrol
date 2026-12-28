#!/usr/bin/env node
'use strict';

// The app with a stand-in for the server side of the AI assistant
// (assistant-mock.js): the requests to /api/v1/assistant and the state the
// pages are rendered with (services/assistant pageState) come from there, all
// the rest is the real app. The scenario 44-assistant.js starts it as its own
// process on its own port with a copy of the seeded database, so that every
// failure can be played without a provider. Test tooling only: nothing in src/
// knows this file.

process.env.NODE_ENV = 'test';
const http = require('node:http');
const Module = require('node:module');
const mock = require('./assistant-mock').create((payload, type) => {
  // as the server says it to every open page (/api/v1/events)
  try { require('../../src/services/eventBus').publish(type || 'assistant_plan', payload); } catch { /* not up yet */ }
});

const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === '../services/assistant') return { pageState: mock.pageState };
  return load.call(this, request, ...rest);
};
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, req, res) {
  if (event === 'request' && mock.handle(req, res)) return true;
  return emit.apply(this, arguments); // eslint-disable-line prefer-rest-params
};

require('../../src/server.js');
