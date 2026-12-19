'use strict';
// The place for a human check (CAPTCHA) on the free trial. It runs before a slot is counted or anything is read. No provider is connected:
// everyone passes until one is added here. Return false to refuse; an error refuses too.
async function verifyHuman(_req) { return true; }

module.exports = { verifyHuman };
