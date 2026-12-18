'use strict';
// Stops a script that deletes, reseeds, fakes or re-runs data (or spends AI money) when it is started with NODE_ENV=production, unless it is
// given --confirm-production. Call it before anything that opens a database. .env is read first, because NODE_ENV may be written only there.
// Prints names only, never a setting's value.
const path = require('path');

const CONFIRM_FLAG = '--confirm-production';

function refuseInProduction(filename, what) {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
  if (String(process.env.NODE_ENV || '').trim().toLowerCase() !== 'production') return;
  if (process.argv.slice(2).includes(CONFIRM_FLAG)) return;
  process.stderr.write(`${path.basename(filename)} ${what}. It does not run when NODE_ENV=production.\n`
    + `Nothing was changed. If you really mean to run it against production, take a backup and add ${CONFIRM_FLAG}.\n`);
  process.exit(1);
}

module.exports = { CONFIRM_FLAG, refuseInProduction };
