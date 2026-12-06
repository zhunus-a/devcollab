'use strict';

const url = process.env.TEST_DATABASE_URL ||
  'postgres://postgres:postgres@127.0.0.1:5432/devcollab_test';

if (new URL(url).pathname !== '/devcollab_test') {
  throw new Error('Tests must use devcollab_test database');
}

process.env.DATABASE_URL = url;

// The suites register and log in many users from 127.0.0.1. Raise the
// login/registration limit so it does not interfere; the rate-limit tests
// spawn servers with their own, strict limits.
process.env.RATE_LIMIT_AUTH = process.env.RATE_LIMIT_AUTH || '100000';
process.env.RATE_LIMIT_API = process.env.RATE_LIMIT_API || '100000';
process.env.RATE_LIMIT_IP = process.env.RATE_LIMIT_IP || '100000';
process.env.RATE_LIMIT_WS_CONNECT = process.env.RATE_LIMIT_WS_CONNECT || '100000';

module.exports = url;
