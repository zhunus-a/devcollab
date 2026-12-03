'use strict';

const url = process.env.TEST_DATABASE_URL ||
  'postgres://postgres:postgres@127.0.0.1:5432/devcollab_test';

if (new URL(url).pathname !== '/devcollab_test') {
  throw new Error('Tests must use devcollab_test database');
}

process.env.DATABASE_URL = url;

module.exports = url;
