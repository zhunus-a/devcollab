'use strict';
const { Pool } = require('pg');

const connectionString = process.env.DATABASE_URL ||
  'postgres://postgres:postgres@localhost:5432/devcollab';

// A bounded pool: requests queue for a connection instead of opening an
// unbounded number of PostgreSQL connections. If no connection becomes free
// within PG_CONNECT_TIMEOUT_MS the query fails fast and the API answers 503,
// so a slow database cannot make requests pile up forever.
//
// Size the pool so that (instances x PG_POOL_MAX) + 1 listener connection per
// instance stays below PostgreSQL's max_connections (default 100).
const pool = new Pool({
  connectionString,
  max: Number(process.env.PG_POOL_MAX || 20),
  idleTimeoutMillis: Number(process.env.PG_IDLE_TIMEOUT_MS || 30000),
  connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS || 5000),
  statement_timeout: Number(process.env.PG_STATEMENT_TIMEOUT_MS || 10000),
  application_name: 'devcollab',
});

// Without this handler an idle client that loses its connection (database
// restart, network blip) emits an unhandled 'error' and crashes the process.
pool.on('error', error => {
  console.error('PostgreSQL pool error:', error.message);
});

// True for errors that mean "the database is temporarily unavailable",
// which the HTTP layer reports as 503 instead of 500.
function isUnavailableError(error) {
  if (!error) return false;
  if (['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE'].includes(error.code)) return true;
  // 57P01 admin_shutdown, 57P03 cannot_connect_now, 53300 too_many_connections,
  // 57014 query_canceled (statement_timeout)
  if (['57P01', '57P03', '53300', '57014'].includes(error.code)) return true;
  return /timeout exceeded when trying to connect|Connection terminated/i.test(error.message || '');
}

module.exports = {
  query: (text, params) => pool.query(text, params),
  pool,
  connectionString,
  isUnavailableError,
};
