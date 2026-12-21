'use strict';
// Only the trial router, as app.js mounts it (JSON body, one trusted proxy), so a test can give each request its own IP address.
const express = require('express');
function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/trial', require('../../src/routes/freeTrial.routes'));
  return app;
}
module.exports = { createApp };
