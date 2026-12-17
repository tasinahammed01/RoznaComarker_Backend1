'use strict';
// Preload for tests that start a script in its own process: the script is stopped the moment it loads mongoose or any application or test code,
// so it can never open a database or call a provider. dotenv is replaced too: no .env file is read. FAKE_DOTENV_NODE_ENV plays the part of
// a NODE_ENV that is written only in the .env file.
const Module = require('module');
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'dotenv') return { config() { if (process.env.FAKE_DOTENV_NODE_ENV && !process.env.NODE_ENV) process.env.NODE_ENV = process.env.FAKE_DOTENV_NODE_ENV; return {}; } };
  if (request === 'mongoose' || request === 'supertest' || /(^|\/)(src|tests)\//u.test(request)) { process.stdout.write('REACHED_APP_CODE\n'); process.exit(42); }
  return load.call(this, request, ...rest);
};
