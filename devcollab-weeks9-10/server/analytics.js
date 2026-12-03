'use strict';

const db = require('./db');
const { getUser } = require('./auth');

async function handleAnalytics(req, res, url, send) {

  if (url.pathname === '/api/analytics/projects') {

    if (req.method !== 'GET') {
      send(res, 405, { error: 'Method not allowed' });
      return true;
    }

    const user = await getUser(req);

    if (!user) {
      send(res, 401, { error: 'Login required' });
      return true;
    }

    const { rows } = await db.query(`
      SELECT id, name
      FROM projects
      WHERE owner_id = $1 OR EXISTS (
        SELECT 1 FROM project_members
        WHERE project_id = projects.id
        AND user_id = $1
      )
      ORDER BY name
    `, [user.id]);

    send(res, 200, { projects: rows });
    return true;
  }


  const match = url.pathname.match(
    /^\/api\/projects\/([^/]+)\/analytics$/
  );

  if (!match) return false;

  if (req.method !== 'GET') {
    send(res, 405, { error: 'Method not allowed' });
    return true;
  }

  const user = await getUser(req);

  if (!user) {
    send(res, 401, { error: 'Login required' });
    return true;
  }

  const projectId = decodeURIComponent(match[1]);

  const { rows: projects } = await db.query(`
    SELECT id, name, files_revision
    FROM projects
    WHERE id = $1 AND (
      owner_id = $2 OR EXISTS (
        SELECT 1 FROM project_members
        WHERE project_id = $1
        AND user_id = $2
      )
    )
  `, [projectId, user.id]);

  if (!projects.length) {
    send(res, 403, { error: 'Access denied' });
    return true;
  }

  const { rows: team } = await db.query(`
    SELECT id, username
    FROM users
    WHERE id IN (
      SELECT owner_id FROM projects WHERE id = $1
      UNION
      SELECT user_id FROM project_members
      WHERE project_id = $1
    )
    ORDER BY username
  `, [projectId]);

  const { rows: events } = await db.query(`
    SELECT event_type, COUNT(*)::int AS total
    FROM activity_events
    WHERE project_id = $1
    GROUP BY event_type
  `, [projectId]);

  const counts = Object.fromEntries(
    events.map(row => [row.event_type, row.total])
  );

  const { rows: tasks } = await db.query(`
    SELECT status, COUNT(*)::int AS total
    FROM code_flags
    WHERE project_id = $1
    GROUP BY status
  `, [projectId]);

  const taskCounts = Object.fromEntries(
    tasks.map(row => [row.status, row.total])
  );

  const { rows: messages } = await db.query(`
    SELECT COUNT(*)::int AS total
    FROM chat_messages
    WHERE project_id = $1
  `, [projectId]);

  const { rows: duration } = await db.query(`
    SELECT COALESCE(SUM(
      (metadata->>'duration_seconds')::numeric
    ), 0) AS total
    FROM activity_events
    WHERE project_id = $1
    AND event_type = 'meeting_leave'
  `, [projectId]);

  const { rows: contributions } = await db.query(`
    SELECT
      u.id,
      u.username,

      (
        SELECT COUNT(*)::int
        FROM activity_events a
        WHERE a.project_id = $1
        AND a.user_id = u.id
        AND a.event_type = 'code_saved'
      ) AS saves,

      (
        SELECT COUNT(*)::int
        FROM activity_events a
        WHERE a.project_id = $1
        AND a.user_id = u.id
        AND a.event_type = 'live_edit'
      ) AS edits,

      (
        SELECT COUNT(*)::int
        FROM chat_messages m
        WHERE m.project_id = $1
        AND m.user_id = u.id
      ) AS messages

    FROM users u

    WHERE u.id IN (
      SELECT owner_id FROM projects WHERE id = $1
      UNION
      SELECT user_id FROM project_members
      WHERE project_id = $1
    )

    ORDER BY saves DESC, edits DESC, u.username
  `, [projectId]);

  const { rows: daily } = await db.query(`
    WITH days AS (
      SELECT generate_series(
        CURRENT_DATE - 6,
        CURRENT_DATE,
        INTERVAL '1 day'
      )::date AS day
    )
    SELECT
      to_char(d.day, 'YYYY-MM-DD') AS day,

      (
        SELECT COUNT(*)::int
        FROM activity_events a
        WHERE a.project_id = $1
        AND a.created_at::date = d.day
        AND a.event_type IN ('code_saved', 'live_edit')
      ) AS edits,

      (
        SELECT COUNT(*)::int
        FROM chat_messages m
        WHERE m.project_id = $1
        AND m.created_at::date = d.day
      ) AS messages

    FROM days d
    ORDER BY d.day
  `, [projectId]);

  send(res, 200, {
    project: projects[0],

    stats: {
      members: team.length,
      revisions: projects[0].files_revision,
      saves: counts.code_saved || 0,
      liveEdits: counts.live_edit || 0,
      liveSessions: counts.live_join || 0,
      meetingJoins: counts.meeting_join || 0,
      meetingMinutes: Math.round(
        Number(duration[0].total) / 60
      ),
      messages: messages[0].total,
      openTasks: taskCounts.open || 0,
      resolvedTasks: taskCounts.resolved || 0
    },

    team,
    contributions,
    daily
  });

  return true;
}

module.exports = { handleAnalytics };
