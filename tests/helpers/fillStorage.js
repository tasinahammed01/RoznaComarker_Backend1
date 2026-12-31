'use strict';
// Storage is the sum of the real files (services/ownedStorage.service.js), so a test fills an account with one file record of that size.
const crypto = require('crypto');
const File = require('../../src/models/File');

const fillStorage = (userId, megabytes, role = 'teacher') => File.create({ originalName: 'big.pdf', filename: `${crypto.randomUUID()}.pdf`, path: 'none/big.pdf',
  url: '/none/big.pdf', uploadedBy: userId, role, type: 'assignments', sizeBytes: Math.round(megabytes * 1024 * 1024) });
module.exports = { fillStorage };
