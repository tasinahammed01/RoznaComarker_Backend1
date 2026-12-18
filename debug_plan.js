// Development tool: deletes EVERY plan and puts the default plans back. Asks for a typed confirmation that names the database.
if (require.main === module) require('./scripts/lib/productionGuard').refuseInProduction(__filename, 'deletes every plan');
require('dotenv').config({path:'.env'});

function askInTerminal(question) {
  return new Promise(resolve => {
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
    let answer = null;
    rl.on('close', () => resolve(answer));
    rl.question(question, typed => { answer = typed; rl.close(); });
  });
}

async function connectToDatabase() {
  const mongoose = require('mongoose');
  await mongoose.connect(process.env.MONGO_URI);
  return mongoose.connection.name;
}

/** Returns the exit code: 0 done, 1 error or not confirmed (nothing deleted). Never prints the connection string. */
async function run({ Plan = require('./src/models/Plan'), connect = connectToDatabase, ask = askInTerminal, log = console.log } = {}) {
  try {
    if (typeof Plan.seedDefaults !== 'function') {
      log('Stopped: the Plan model has no default plans to put back, so this would only delete them. Nothing was changed.');
      return 1;
    }
    const database = await connect();
    const phrase = `delete plans in ${database}`;
    log(`Database: ${database}. This deletes all ${await Plan.countDocuments({})} plans in it, then puts the default plans back.`);
    const answer = await ask(`Type "${phrase}" to continue: `);
    if (typeof answer !== 'string' || answer.trim() !== phrase) { log('Not confirmed. Nothing was changed.'); return 1; }
    await Plan.deleteMany({});
    log('Cleared plans collection');
    await Plan.seedDefaults();
    const free = await Plan.findOne({ name: 'Free', isActive: true });
    log(`Free plan after manual seed: ${!!free}`);
    if (free) log(`Free plan limits: ${JSON.stringify(free.limits)}`);
    return 0;
  } catch (e) {
    // The name only: a connection error can repeat the connection string.
    log(`Error: ${(e && (e.code || e.name)) || 'unknown'}`);
    return 1;
  }
}

if (require.main === module) run().then(code => process.exit(code));
module.exports = { run };
