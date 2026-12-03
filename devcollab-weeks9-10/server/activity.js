'use strict';

const db = require('./db');

async function trackActivity(
  projectId,
  userId,
  eventType,
  metadata = {},
  client = db
) {
  await client.query(`
    INSERT INTO activity_events
      (project_id, user_id, event_type, metadata)
    VALUES ($1, $2, $3, $4::jsonb)
  `, [
    projectId,
    userId,
    eventType,
    JSON.stringify(metadata)
  ]);
}

module.exports = { trackActivity };
