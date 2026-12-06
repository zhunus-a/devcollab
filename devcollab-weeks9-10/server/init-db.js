'use strict';
const fs = require('fs');
const path = require('path');
const db = require('./db');

// Applies schema.sql. Every statement is idempotent, so this is also the
// migration command for existing databases. An advisory lock prevents two
// instances from migrating at the same time.
async function migrate() {
  const client = await db.pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(727274)');
    await client.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
  } finally {
    await client.query('SELECT pg_advisory_unlock(727274)').catch(() => {});
    client.release();
  }
}

if (require.main === module) {
  migrate()
    .then(() => console.log('Tables created / migrated'))
    .catch(error => { console.error(error); process.exitCode = 1; })
    .finally(() => db.pool.end());
}

module.exports = { migrate };
