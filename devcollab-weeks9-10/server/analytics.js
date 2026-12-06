'use strict';

const db = require('./db');
const { getUser } = require('./auth');
const { getAccess } = require('./access');

// Aggregated statistics are cached briefly per project. The cache is only
// consulted AFTER the caller's membership has been verified, so it never
// serves data to someone who may not see it; entries expire after
// ANALYTICS_CACHE_MS (default 15 s), bounding staleness.
const CACHE_MS = Number(process.env.ANALYTICS_CACHE_MS ?? 15000);
const cache = new Map();

function cached(projectId) {
  const entry = cache.get(projectId);
  if (entry && entry.expires > Date.now()) return entry.value;
  cache.delete(projectId);
  return null;
}

function remember(projectId, value) {
  if (!CACHE_MS) return;
  if (cache.size > 5000) cache.clear();
  cache.set(projectId, { value, expires: Date.now() + CACHE_MS });
}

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

  let projectId;
  try {
    projectId = decodeURIComponent(match[1]);
  } catch {
    send(res, 404, { error: 'Project not found' });
    return true;
  }

  // Members only. Non-members get 404 whether or not the project exists.
  const projectAccess = await getAccess(projectId, user.id);
  if (!projectAccess || !projectAccess.isMember) {
    send(res, 404, { error: 'Project not found' });
    return true;
  }

  const hit = cached(projectId);
  if (hit) {
    send(res, 200, hit);
    return true;
  }

  const projects = [{
    id: projectAccess.row.id,
    name: projectAccess.row.name,
    files_revision: projectAccess.row.files_revision
  }];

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

  // One pass over the project's activity and messages instead of several
  // correlated sub-queries per user and per day.
  const { rows: events } = await db.query(`
    SELECT event_type, COUNT(*)::int AS total,
           COALESCE(SUM((metadata->>'duration_seconds')::numeric)
             FILTER (WHERE event_type = 'meeting_leave'), 0) AS duration
    FROM activity_events
    WHERE project_id = $1
    GROUP BY event_type
  `, [projectId]);

  const counts = Object.fromEntries(
    events.map(row => [row.event_type, row.total])
  );
  const duration = [{
    total: events.reduce((sum, row) => sum + Number(row.duration), 0)
  }];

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

  const { rows: contributions } = await db.query(`
    WITH team AS (
      SELECT owner_id AS id FROM projects WHERE id = $1
      UNION
      SELECT user_id FROM project_members WHERE project_id = $1
    ),
    activity AS (
      SELECT user_id,
             COUNT(*) FILTER (WHERE event_type = 'code_saved')::int AS saves,
             COUNT(*) FILTER (WHERE event_type = 'live_edit')::int AS edits
      FROM activity_events
      WHERE project_id = $1 AND event_type IN ('code_saved', 'live_edit')
      GROUP BY user_id
    ),
    chat AS (
      SELECT user_id, COUNT(*)::int AS messages
      FROM chat_messages
      WHERE project_id = $1
      GROUP BY user_id
    )
    SELECT u.id, u.username,
           COALESCE(a.saves, 0) AS saves,
           COALESCE(a.edits, 0) AS edits,
           COALESCE(c.messages, 0) AS messages
    FROM team t
    JOIN users u ON u.id = t.id
    LEFT JOIN activity a ON a.user_id = u.id
    LEFT JOIN chat c ON c.user_id = u.id
    ORDER BY saves DESC, edits DESC, u.username
  `, [projectId]);

  // Index-friendly date ranges instead of created_at::date = day.
  const { rows: daily } = await db.query(`
    WITH days AS (
      SELECT generate_series(CURRENT_DATE - 6, CURRENT_DATE, INTERVAL '1 day')::date AS day
    ),
    edits AS (
      SELECT created_at::date AS day, COUNT(*)::int AS total
      FROM activity_events
      WHERE project_id = $1
        AND created_at >= CURRENT_DATE - 6
        AND event_type IN ('code_saved', 'live_edit')
      GROUP BY 1
    ),
    msgs AS (
      SELECT created_at::date AS day, COUNT(*)::int AS total
      FROM chat_messages
      WHERE project_id = $1
        AND created_at >= CURRENT_DATE - 6
      GROUP BY 1
    )
    SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
           COALESCE(e.total, 0) AS edits,
           COALESCE(m.total, 0) AS messages
    FROM days d
    LEFT JOIN edits e ON e.day = d.day
    LEFT JOIN msgs m ON m.day = d.day
    ORDER BY d.day
  `, [projectId]);

  const payload = {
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
  };

  remember(projectId, payload);
  send(res, 200, payload);
  return true;
}

module.exports = { handleAnalytics };
