'use strict';
// What a suspended or removed account is told when it signs in or uses an old session (jwtAuth and firebaseAuth middleware, code
// ACCOUNT_INACTIVE). The same words for both states: the message does not say which one.
const BLOCKED_MESSAGE = 'This account is suspended or removed. Contact your administrator.';

module.exports = { BLOCKED_MESSAGE };
