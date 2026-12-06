'use strict';
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const { randomUUID, createHash } = require('node:crypto');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const {
  hashPassword,
  verifyPassword,
  DUMMY_HASH,
  createSession,
  destroySession,
  purgeExpiredSessions,
  getCookie,
  getUser,
  sessionTokenHash,
  sessionCookie,
  clearCookie,
} = require('./auth');
const { findByUsername, createUser } = require('./users');
const { handleFlagRoutes } = require('./flags');
const access = require('./access');
const realtime = require('./realtime');
const { limiters, clientIp } = require('./rate-limit');
const wsCommon = require('./ws-common');
const db = require('./db');
const twoFactor = require('./twofactor');

const { getAccess, describeAccess, publicPermissions, MEMBER_ROLES, rankOf } = access;
const gzip = promisify(zlib.gzip);

const root = path.resolve(__dirname, '..');
const publicDir = path.join(root, 'public');
const PORT = Number(process.env.PORT || 3000);
const FILE_KEYS = ['app', 'css', 'html'];
const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function send(res, status, payload, extraHeaders = {}) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function bodyJSON(req, maxLength = 20000) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxLength) {
    throw httpError(413, 'Request body too large');
  }

  req.setEncoding('utf8');
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > maxLength) throw httpError(413, 'Request body too large');
  }

  try {
    return JSON.parse(text);
  } catch {
    throw httpError(400, 'Invalid JSON');
  }
}

function intParam(value, min, max, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number)) return null;
  return Math.min(max, Math.max(min, number));
}

function validate(obj, patch = false) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return 'Invalid project object';
  if (!patch || Object.hasOwn(obj, 'name')) {
    if (typeof obj.name !== 'string' || obj.name.trim().length < 3 || obj.name.trim().length > 60) {
      return 'Project name must be 3–60 characters';
    }
  }
  if (Object.hasOwn(obj, 'description') && (typeof obj.description !== 'string' || obj.description.length > 240)) {
    return 'Description must be 240 characters or fewer';
  }
  if (Object.hasOwn(obj, 'visibility') && !['private', 'public'].includes(obj.visibility)) {
    return 'Invalid visibility';
  }
  if (patch && !['name', 'description', 'visibility'].some((k) => Object.hasOwn(obj, k))) {
    return 'No editable fields supplied';
  }
  return null;
}

async function requireUser(req, res) {
  const user = await getUser(req);
  if (!user) send(res, 401, { error: 'Please log in' });
  return user;
}

// memberIds are only disclosed to the project's own members.
function formatProject(row, projectAccess, memberIds = []) {
  return {
    id: row.id,
    name: row.name,
    description: row.description || '',
    visibility: row.is_public ? 'public' : 'private',
    isPublic: Boolean(row.is_public),
    ownerId: row.owner_id || null,
    members: projectAccess.isMember ? memberIds : [],
    role: projectAccess.role,
    permissions: publicPermissions(projectAccess),
    language: row.language || 'JavaScript',
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

// Member ids for several projects in one query.
async function memberIdsFor(projectIds) {
  const result = new Map(projectIds.map(id => [id, []]));
  if (!projectIds.length) return result;
  const { rows } = await db.query(
    `SELECT project_id, user_id FROM project_members
     WHERE project_id = ANY($1::text[])
     ORDER BY created_at, user_id`,
    [projectIds]
  );
  for (const row of rows) result.get(row.project_id).push(row.user_id);
  return result;
}

async function listMembers(projectId, client = db) {
  const { rows } = await client.query(
    `SELECT u.id, u.username, 'owner' AS role, 0 AS sort, p.created_at AS since
     FROM projects p JOIN users u ON u.id = p.owner_id
     WHERE p.id = $1
     UNION ALL
     SELECT u.id, u.username, m.role, 1 AS sort, m.created_at AS since
     FROM project_members m
     JOIN projects p ON p.id = m.project_id
     JOIN users u ON u.id = m.user_id
     WHERE m.project_id = $1 AND u.id IS DISTINCT FROM p.owner_id
     ORDER BY sort, since, username
     LIMIT 1000`,
    [projectId]
  );
  return rows.map(({ id, username, role }) => ({ id, username, role }));
}

// Runs fn inside a transaction with the project row locked. Saves and
// permission changes on the same project are serialized this way, so a save
// that starts after a member was removed always sees the removal.
async function withLockedProject(projectId, fn) {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT * FROM projects WHERE id = $1 FOR UPDATE',
      [projectId]
    );
    const result = rows[0] ? await fn(client, rows[0]) : undefined;
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function memberRole(client, projectId, userId) {
  if (!userId) return null;
  const { rows } = await client.query(
    'SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2',
    [projectId, userId]
  );
  return rows[0]?.role || null;
}

// ---------------------------------------------------------------------------
// Auth routes
// ---------------------------------------------------------------------------

async function handleAuth(req, res, url) {
  if (url.pathname === '/api/auth/register' || url.pathname === '/api/auth/login') {
    if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
    const limit = limiters.auth.hit(clientIp(req));
    if (!limit.allowed) {
      return send(res, 429, { error: 'Too many attempts. Please wait and try again.' },
        { 'Retry-After': String(limit.retryAfter) });
    }
  }

  if (url.pathname === '/api/auth/register') {
    const input = (await bodyJSON(req)) || {};
    const username = typeof input.username === 'string' ? input.username.trim() : '';
    const password = typeof input.password === 'string' ? input.password : '';
    if (username.length < 3 || username.length > 30) return send(res, 400, { error: 'Username must be 3–30 characters' });
    if (password.length < 8 || password.length > 100) return send(res, 400, { error: 'Password must be 8–100 characters' });

    if (await findByUsername(username)) return send(res, 409, { error: 'Username already taken' });

    const id = randomUUID();
    try {
      await createUser(id, username, await hashPassword(password));
    } catch (error) {
      if (error.code === '23505') return send(res, 409, { error: 'Username already taken' });
      throw error;
    }
    return send(res, 201, { user: { id, username } });
  }

  if (url.pathname === '/api/auth/login') {
    const input = (await bodyJSON(req)) || {};
    const username = typeof input.username === 'string' ? input.username.trim() : '';
    const password = typeof input.password === 'string' ? input.password : '';
    const failureKey = username.toLowerCase();

    // After RATE_LIMIT_LOGIN_FAILURES failures the account is locked for the
    // rest of the window, even for the correct password.
    const blocked = limiters.loginFailures.exhausted(failureKey);
    if (blocked.blocked) {
      return send(res, 429, { error: 'Too many failed logins for this account. Please wait and try again.' },
        { 'Retry-After': String(blocked.retryAfter) });
    }

    const user = username && password ? await findByUsername(username) : null;
    const ok = await verifyPassword(password, user ? user.passwordHash : DUMMY_HASH);
    if (!user || !ok) {
      limiters.loginFailures.hit(failureKey);
      return send(res, 401, { error: 'Invalid username or password' });
    }
    limiters.loginFailures.reset(failureKey);

    // Two-factor on: the password alone does not create a session.
    const { rows: [factors] } = await db.query(
      'SELECT email, email_verified, two_factor_enabled FROM users WHERE id = $1', [user.id]);
    if (factors?.two_factor_enabled && factors.email_verified && factors.email) {
      try {
        return send(res, 200, await twoFactor.startLoginChallenge({ id: user.id, email: factors.email }));
      } catch (error) {
        if (error instanceof twoFactor.HttpError) return send(res, error.status, { error: error.message }, error.headers);
        throw error;
      }
    }

    const token = await createSession(user.id);
    return send(res, 200, { user: { id: user.id, username: user.username } },
      { 'Set-Cookie': sessionCookie(token) });
  }

  if (url.pathname === '/api/auth/logout') {
    if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
    const userId = await destroySession(getCookie(req, 'sid'));
    // Close this session's WebSockets on every instance.
    if (userId) await realtime.publish({ type: 'session-revoked', userId });
    return send(res, 200, { ok: true }, { 'Set-Cookie': clearCookie() });
  }

  if (url.pathname === '/api/me') {
    if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
    const user = await getUser(req);
    if (!user) return send(res, 401, { error: 'Not logged in' });
    return send(res, 200, { user: { id: user.id, username: user.username } });
  }

  return false;
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

// GET /api/projects?scope=all|mine|shared|public&q=&visibility=&limit=&offset=
async function listProjects(req, res, url) {
  const user = await getUser(req);
  const userId = user ? user.id : null;
  const params = url.searchParams;

  const scope = params.get('scope') || 'all';
  const visibility = params.get('visibility') || 'all';
  const limit = intParam(params.get('limit'), 1, 100, 50);
  const offset = intParam(params.get('offset'), 0, 100000, 0);
  const q = (params.get('q') || '').trim();

  if (!['all', 'mine', 'shared', 'public'].includes(scope) ||
      !['all', 'public', 'private'].includes(visibility) ||
      limit === null || offset === null || q.length > 60) {
    return send(res, 400, { error: 'Invalid list parameters' });
  }
  if (!userId && (scope === 'mine' || scope === 'shared')) {
    return send(res, 401, { error: 'Please log in' });
  }

  const values = [userId];
  const where = [];
  // Only projects the caller may view: guests see public projects only.
  const scopes = {
    all: userId
      ? '(p.is_public OR p.owner_id = $1 OR m.user_id IS NOT NULL)'
      : 'p.is_public',
    mine: 'p.owner_id = $1',
    shared: '(m.user_id IS NOT NULL AND p.owner_id IS DISTINCT FROM $1)',
    public: 'p.is_public',
  };
  where.push(scopes[scope]);
  if (visibility === 'public') where.push('p.is_public');
  if (visibility === 'private') where.push('NOT p.is_public');
  if (q) {
    values.push('%' + q.replace(/[\\%_]/g, ch => '\\' + ch) + '%');
    where.push(`p.name ILIKE $${values.length}`);
  }
  values.push(limit + 1, offset);

  const { rows } = await db.query(
    `SELECT p.id, p.name, p.owner_id, p.is_public, p.created_at,
            m.role AS member_role
     FROM projects p
     LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = $1
     WHERE ${where.join(' AND ')}
     ORDER BY p.created_at DESC, p.id
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit).map(row => ({ row, access: describeAccess(row, userId) }));
  const members = await memberIdsFor(page.filter(p => p.access.isMember).map(p => p.row.id));

  return send(res, 200, {
    projects: page.map(p => formatProject(p.row, p.access, members.get(p.row.id) || [])),
    limit,
    offset,
    nextOffset: hasMore ? offset + limit : null,
  });
}

async function createProject(req, res) {
  const user = await requireUser(req, res);
  if (!user) return;
  const input = await bodyJSON(req);
  const error = validate(input);
  if (error) return send(res, 400, { error });

  const { rows } = await db.query(
    `INSERT INTO projects (id, name, owner_id, is_public)
     VALUES ($1, $2, $3, $4)
     RETURNING *`,
    [randomUUID(), input.name.trim(), user.id, input.visibility === 'public']
  );

  const project = {
    ...formatProject(rows[0], describeAccess({ ...rows[0], member_role: null }, user.id), []),
    description: (input.description || '').trim(),
  };
  return send(res, 201, { project });
}

// GET / PATCH / DELETE /api/projects/:id
async function handleProject(req, res, id) {
  if (!['GET', 'PATCH', 'DELETE'].includes(req.method)) {
    return send(res, 405, { error: 'Method not allowed' });
  }
  const user = await getUser(req);
  const ctx = await getAccess(id, user?.id);
  // 404 (not 403) hides whether a private project exists.
  if (!ctx || !ctx.canView) return send(res, 404, { error: 'Project not found' });

  if (req.method === 'GET') {
    const members = ctx.isMember ? (await memberIdsFor([id])).get(id) : [];
    return send(res, 200, { project: formatProject(ctx.row, ctx, members) });
  }

  if (!user) return send(res, 401, { error: 'Please log in' });

  if (req.method === 'DELETE') {
    if (!ctx.canDelete) return send(res, 403, { error: 'Only the owner can delete this project' });
    await db.query('DELETE FROM projects WHERE id = $1 AND owner_id = $2', [id, user.id]);
    await realtime.publish({ type: 'acl', projectId: id });
    return send(res, 200, { deleted: true });
  }

  if (!ctx.canUpdateSettings) {
    return send(res, 403, { error: 'Only the owner or an admin can change this project' });
  }

  const input = await bodyJSON(req);
  const error = validate(input, true);
  if (error) return send(res, 400, { error });

  const nextName = Object.hasOwn(input, 'name') ? input.name.trim() : ctx.row.name;
  const nextIsPublic = Object.hasOwn(input, 'visibility')
    ? input.visibility === 'public'
    : Boolean(ctx.row.is_public);

  const { rows } = await db.query(
    'UPDATE projects SET name = $1, is_public = $2 WHERE id = $3 RETURNING *',
    [nextName, nextIsPublic, id]
  );
  if (!rows[0]) return send(res, 404, { error: 'Project not found' });
  if (nextIsPublic !== Boolean(ctx.row.is_public)) {
    await realtime.publish({ type: 'acl', projectId: id });
  }

  const members = (await memberIdsFor([id])).get(id);
  return send(res, 200, {
    project: {
      ...formatProject(rows[0], ctx, members),
      description: Object.hasOwn(input, 'description') ? input.description.trim() : '',
    },
  });
}

// ---------------------------------------------------------------------------
// Files: GET / PUT /api/projects/:id/files
// ---------------------------------------------------------------------------

async function handleFiles(req, res, id, liveEditing) {
  if (!['GET', 'PUT'].includes(req.method)) {
    return send(res, 405, { error: 'Method not allowed' });
  }
  const user = await getUser(req);
  const userId = user?.id || null;

  if (req.method === 'GET') {
    // One statement: permission check, revision and files from the same
    // snapshot. Reads take no locks, so many readers never wait on each other.
    const { rows } = await db.query(
      `SELECT p.owner_id, p.is_public, p.files_revision,
              m.role AS member_role, f.filename, f.content
       FROM projects p
       LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = $2
       LEFT JOIN project_files f ON f.project_id = p.id
       WHERE p.id = $1`,
      [id, userId]
    );
    if (!rows.length || !describeAccess(rows[0], userId).canView) {
      return send(res, 404, { error: 'Project not found' });
    }
    const files = {};
    for (const row of rows) if (row.filename) files[row.filename] = row.content;
    return send(res, 200, { files, revision: rows[0].files_revision });
  }

  // PUT: check cheaply before reading a large body.
  const ctx = await getAccess(id, userId);
  if (!ctx || !ctx.canView) return send(res, 404, { error: 'Project not found' });
  if (!user) return send(res, 401, { error: 'Please log in' });
  if (!ctx.canEdit) {
    return send(res, 403, { error: 'Viewers cannot change files. Ask the owner for editor access.' });
  }

  const input = await bodyJSON(req, 271000);
  if (
    !input?.files || typeof input.files !== 'object' || Array.isArray(input.files) ||
    !FILE_KEYS.every(key => typeof input.files[key] === 'string' && input.files[key].length <= 15000)
  ) {
    return send(res, 400, { error: 'Invalid project files' });
  }
  if (!Number.isSafeInteger(input.revision) || input.revision < 0) {
    return send(res, 400, { error: 'A valid file revision is required' });
  }

  const outcome = await withLockedProject(id, async (client, project) => {
    // Re-check the role under the lock: permission changes take the same
    // lock, so a role removed a moment ago is always seen here.
    const role = await memberRole(client, id, user.id);
    const locked = describeAccess({ ...project, member_role: role }, user.id);
    if (!locked.canView) return { status: 404, body: { error: 'Project not found' } };
    if (!locked.canEdit) return { status: 403, body: { error: 'Viewers cannot change files. Ask the owner for editor access.' } };

    const { rows } = await client.query(
      'SELECT filename, content FROM project_files WHERE project_id = $1',
      [id]
    );
    const currentFiles = Object.fromEntries(rows.map(r => [r.filename, r.content]));
    let revision = project.files_revision;

    if (await liveEditing(id, client)) {
      return {
        status: 409,
        body: { error: 'Live Editing is active in this project.', code: 'LIVE_EDITING_ACTIVE', files: currentFiles, revision },
      };
    }
    if (input.revision !== revision) {
      return {
        status: 409,
        body: { error: 'The shared files have changed since you loaded them.', code: 'FILE_REVISION_CONFLICT', files: currentFiles, revision },
      };
    }

    const changed = FILE_KEYS.some(key => currentFiles[key] !== input.files[key]);
    if (changed) {
      await client.query(
        `INSERT INTO project_files (project_id, filename, content, updated_at)
         SELECT $1, f.name, f.content, now()
         FROM unnest($2::text[], $3::text[]) AS f(name, content)
         ON CONFLICT (project_id, filename)
         DO UPDATE SET content = EXCLUDED.content, updated_at = now()`,
        [id, FILE_KEYS, FILE_KEYS.map(key => input.files[key])]
      );
      const bumped = await client.query(
        'UPDATE projects SET files_revision = files_revision + 1 WHERE id = $1 RETURNING files_revision',
        [id]
      );
      revision = bumped.rows[0].files_revision;
      await require('./activity').trackActivity(id, user.id, 'code_saved', { revision }, client);
    }

    return {
      status: 200,
      body: {
        message: 'Files saved successfully',
        files: changed ? Object.fromEntries(FILE_KEYS.map(key => [key, input.files[key]])) : currentFiles,
        revision,
      },
    };
  });

  if (!outcome) return send(res, 404, { error: 'Project not found' });
  return send(res, outcome.status, outcome.body);
}

// ---------------------------------------------------------------------------
// Members
//   GET    /api/projects/:id/members
//   POST   /api/projects/:id/members            { username, role? }
//   PATCH  /api/projects/:id/members/:userId    { role }
//   DELETE /api/projects/:id/members/:userId
// ---------------------------------------------------------------------------

async function handleMembers(req, res, id, targetId) {
  const user = await getUser(req);
  const ctx = await getAccess(id, user?.id);
  if (!ctx || !ctx.canView) return send(res, 404, { error: 'Project not found' });
  if (!user) return send(res, 401, { error: 'Please log in' });

  if (!targetId && req.method === 'GET') {
    if (!ctx.isMember) return send(res, 403, { error: 'Only project members can see the member list' });
    return send(res, 200, { members: await listMembers(id), role: ctx.role });
  }

  const allowed = targetId ? ['PATCH', 'DELETE'] : ['POST'];
  if (!allowed.includes(req.method)) return send(res, 405, { error: 'Method not allowed' });

  // Leaving a project yourself is always allowed; everything else needs
  // member-management rights.
  const leaving = req.method === 'DELETE' && targetId === user.id;
  if (!leaving && !ctx.canManageMembers) {
    return send(res, 403, { error: 'Only the owner or an admin can manage members' });
  }

  let input = {};
  if (req.method !== 'DELETE') input = (await bodyJSON(req)) || {};
  // Without an explicit role a new member is an editor, as before roles existed.
  const requestedRole = input.role === undefined && req.method === 'POST' ? 'editor' : input.role;
  if (req.method !== 'DELETE' && !MEMBER_ROLES.includes(requestedRole)) {
    return send(res, 400, { error: 'Role must be viewer, editor or admin' });
  }

  let target = null;
  if (req.method === 'POST') {
    const username = typeof input.username === 'string' ? input.username.trim() : '';
    target = username ? await findByUsername(username) : null;
    if (!target) return send(res, 404, { error: 'User not found' });
  }

  const outcome = await withLockedProject(id, async (client, project) => {
    // Re-evaluate the caller's rights under the lock.
    const actorRole = project.owner_id === user.id ? 'owner' : await memberRole(client, id, user.id);
    const actorRank = rankOf(actorRole);
    if (!leaving && actorRank < rankOf('admin')) {
      return { status: actorRank ? 403 : 404, body: { error: 'Only the owner or an admin can manage members' } };
    }
    // Only the owner can create, change or remove admins.
    if (requestedRole === 'admin' && actorRole !== 'owner') {
      return { status: 403, body: { error: 'Only the owner can grant the admin role' } };
    }

    if (req.method === 'POST') {
      if (target.id === project.owner_id || await memberRole(client, id, target.id)) {
        return { status: 409, body: { error: 'User is already in this project' } };
      }
      await client.query(
        'INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, $3)',
        [id, target.id, requestedRole]
      );
      return { status: 201, userId: target.id };
    }

    if (targetId === project.owner_id) {
      return { status: 403, body: { error: 'The project owner cannot be changed or removed' } };
    }
    const currentRole = await memberRole(client, id, targetId);
    if (!currentRole) return { status: 404, body: { error: 'Member not found' } };
    if (!leaving && currentRole === 'admin' && actorRole !== 'owner') {
      return { status: 403, body: { error: 'Only the owner can change or remove an admin' } };
    }

    if (req.method === 'PATCH') {
      await client.query(
        'UPDATE project_members SET role = $3 WHERE project_id = $1 AND user_id = $2',
        [id, targetId, requestedRole]
      );
    } else {
      await client.query(
        'DELETE FROM project_members WHERE project_id = $1 AND user_id = $2',
        [id, targetId]
      );
    }
    return { status: 200, userId: targetId };
  });

  if (!outcome) return send(res, 404, { error: 'Project not found' });
  if (outcome.body) return send(res, outcome.status, outcome.body);

  // Live connections of the affected user are re-checked on every instance.
  await realtime.publish({ type: 'acl', projectId: id, userId: outcome.userId });
  if (leaving) return send(res, 200, { members: [] });
  return send(res, outcome.status, { members: await listMembers(id) });
}

// GET /api/projects/:id/messages?before=<id>&limit=  (older chat history)
async function handleMessages(req, res, id, url) {
  if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
  const user = await requireUser(req, res);
  if (!user) return;
  const ctx = await getAccess(id, user.id);
  if (!ctx || !ctx.canView) return send(res, 404, { error: 'Project not found' });
  if (!ctx.isMember) return send(res, 403, { error: 'Only project members can read the chat' });

  const limit = intParam(url.searchParams.get('limit'), 1, 100, 50);
  const before = intParam(url.searchParams.get('before'), 1, Number.MAX_SAFE_INTEGER, null);
  if (limit === null) return send(res, 400, { error: 'Invalid limit' });

  const { rows } = await db.query(
    `SELECT m.id, m.project_id, m.user_id, m.body, m.created_at, u.username
     FROM chat_messages m
     JOIN users u ON u.id = m.user_id
     WHERE m.project_id = $1 AND ($2::int IS NULL OR m.id < $2)
     ORDER BY m.id DESC
     LIMIT $3`,
    [id, before, limit + 1]
  );
  const hasMore = rows.length > limit;
  return send(res, 200, { messages: rows.slice(0, limit).reverse(), hasMore });
}

// GET /api/sessions/active – live chat sessions in projects the caller belongs to.
async function handleActiveSessions(req, res) {
  if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
  const user = await requireUser(req, res);
  if (!user) return;

  const online = chatServer.onlineByProject();
  const projectIds = [...online.keys()];
  if (!projectIds.length) return send(res, 200, { sessions: [] });

  const { rows } = await db.query(
    `SELECT p.id, p.name, p.owner_id, p.is_public, p.created_at, m.role AS member_role
     FROM projects p
     LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = $2
     WHERE p.id = ANY($1::text[])`,
    [projectIds, user.id]
  );

  const sessions = [];
  for (const row of rows) {
    const projectAccess = describeAccess(row, user.id);
    if (!projectAccess.isMember) continue;
    const users = [...online.get(row.id).values()];
    sessions.push({ project: formatProject(row, projectAccess, []), users, online: users.length });
  }
  return send(res, 200, { sessions });
}

// ---------------------------------------------------------------------------
// Operational endpoints
// ---------------------------------------------------------------------------

const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();
let lastCpu = process.cpuUsage();
let lastCpuAt = process.hrtime.bigint();

function metrics() {
  const now = process.hrtime.bigint();
  const cpu = process.cpuUsage(lastCpu);
  const elapsedUs = Number(now - lastCpuAt) / 1000;
  lastCpu = process.cpuUsage();
  lastCpuAt = now;
  const memory = process.memoryUsage();
  const result = {
    instanceId: realtime.instanceId,
    uptimeSeconds: Math.round(process.uptime()),
    cpuPercent: elapsedUs ? Math.round(((cpu.user + cpu.system) / elapsedUs) * 1000) / 10 : 0,
    memoryMB: {
      rss: Math.round(memory.rss / 1048576),
      heapUsed: Math.round(memory.heapUsed / 1048576),
    },
    eventLoopDelayMs: {
      p50: Math.round(loopDelay.percentile(50) / 1e4) / 100,
      p99: Math.round(loopDelay.percentile(99) / 1e4) / 100,
      max: Math.round(loopDelay.max / 1e4) / 100,
    },
    dbPool: { total: db.pool.totalCount, idle: db.pool.idleCount, waiting: db.pool.waitingCount },
    websockets: wsCommon.openConnections(),
    realtimeListening: realtime.isListening(),
  };
  loopDelay.reset();
  return result;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

async function handleAPI(req, res, url) {
  if (url.pathname === '/api/health' && req.method === 'GET') {
    return send(res, 200, { status: 'ok' });
  }

  // Readiness: can this instance reach the database?
  if (url.pathname === '/api/ready' && req.method === 'GET') {
    try {
      await db.query('SELECT 1');
      return send(res, 200, { status: 'ready' });
    } catch {
      return send(res, 503, { status: 'database unavailable' }, { 'Retry-After': '5' });
    }
  }

  // Runtime metrics, only with the operator token (used by the load test).
  if (url.pathname === '/api/metrics' && req.method === 'GET') {
    const token = process.env.METRICS_TOKEN;
    if (!token || req.headers['x-metrics-token'] !== token) {
      return send(res, 404, { error: 'API route not found' });
    }
    // ?gc=1 forces a full garbage collection first when the server runs with
    // --expose-gc, so heap numbers reflect live data (memory-leak checks).
    if (url.searchParams.get('gc') === '1' && typeof global.gc === 'function') global.gc();
    // clientIp shows how this request's address was resolved, to verify
    // the proxy settings (TRUST_PROXY / CLIENT_IP_HEADER) after deploying.
    return send(res, 200, { ...metrics(), clientIp: clientIp(req) });
  }

  // Rate limits: per session (or IP for anonymous users), plus a looser
  // per-IP limit so rotating fake cookies does not escape limiting.
  const ip = clientIp(req);
  const tokenHash = sessionTokenHash(req);
  const perClient = limiters.api.hit(tokenHash ? 's:' + tokenHash : 'ip:' + ip);
  const perIp = limiters.apiIp.hit(ip);
  if (!perClient.allowed || !perIp.allowed) {
    return send(res, 429, { error: 'Too many requests. Please slow down.' },
      { 'Retry-After': String(Math.max(perClient.retryAfter, perIp.retryAfter)) });
  }

  // CSRF defence in depth (cookies are already SameSite=Lax): state-changing
  // requests from another origin are refused.
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
      req.headers.origin && !wsCommon.originAllowed(req)) {
    return send(res, 403, { error: 'Cross-origin request refused' });
  }

  if (await handleAuth(req, res, url) !== false) return;
  if (await twoFactor.handleTwoFactor(req, res, url, send, bodyJSON) !== false) return;

  if (await require('./analytics').handleAnalytics(req, res, url, send)) return;
  if (await require('./ai').handleAI(req, res, url, send, bodyJSON)) return;

  if (url.pathname === '/api/sessions/active') return handleActiveSessions(req, res);

  if (await handleFlagRoutes(req, res, url.pathname)) return;

  if (!url.pathname.startsWith('/api/projects')) {
    return send(res, 404, { error: 'API route not found' });
  }

  const parts = url.pathname.split('/').filter(Boolean).map(part => {
    try { return decodeURIComponent(part); } catch { return null; }
  });
  if (parts.includes(null)) return send(res, 400, { error: 'Invalid path' });
  const id = parts[2];
  if (id !== undefined && !access.isValidId(id)) return send(res, 404, { error: 'Project not found' });

  if (parts.length === 2) {
    if (req.method === 'GET') return listProjects(req, res, url);
    if (req.method === 'POST') return createProject(req, res);
    return send(res, 405, { error: 'Method not allowed' });
  }
  if (parts.length === 3) return handleProject(req, res, id);
  if (parts.length === 4 && parts[3] === 'files') {
    return handleFiles(req, res, id, (projectId, client) => collabServer.hasActiveProject(projectId, client));
  }
  if (parts.length === 4 && parts[3] === 'messages') return handleMessages(req, res, id, url);
  if (parts[3] === 'members' && (parts.length === 4 || parts.length === 5)) {
    if (parts.length === 5 && !access.isValidId(parts[4])) return send(res, 404, { error: 'Member not found' });
    return handleMembers(req, res, id, parts[4]);
  }
  return send(res, 404, { error: 'Not found' });
}

// ---------------------------------------------------------------------------
// Static files: cached in memory (gzip + ETag), revalidated by mtime.
// ---------------------------------------------------------------------------

const staticCache = new Map();

async function loadStatic(target) {
  const stat = await fs.stat(target);
  if (!stat.isFile()) {
    const error = new Error('Not a file');
    error.code = 'EISDIR';
    throw error;
  }
  const cached = staticCache.get(target);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;

  const data = await fs.readFile(target);
  const type = contentTypes[path.extname(target)] || 'application/octet-stream';
  const entry = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    data,
    gzipped: /^(text\/|image\/svg)/.test(type) && data.length > 1024 ? await gzip(data) : null,
    etag: '"' + createHash('sha1').update(data).digest('base64url') + '"',
    type,
  };
  if (staticCache.size > 200) staticCache.clear();
  staticCache.set(target, entry);
  return entry;
}

async function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Method not allowed' });
  let relative;
  try {
    relative = decodeURIComponent(url.pathname);
  } catch {
    return send(res, 400, { error: 'Invalid path' });
  }
  if (relative === '/') relative = '/index.html';
  const target = path.resolve(publicDir, '.' + relative);
  if (target !== publicDir && !target.startsWith(publicDir + path.sep)) {
    return send(res, 403, { error: 'Forbidden' });
  }

  let entry;
  try {
    entry = await loadStatic(target);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'EISDIR' || e.code === 'ENOTDIR') {
      return send(res, 404, { error: 'Page not found' });
    }
    throw e;
  }

  const headers = {
    'Content-Type': entry.type,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-cache',
    ETag: entry.etag,
    Vary: 'Accept-Encoding',
    'Referrer-Policy': 'same-origin',
  };
  if (entry.type.startsWith('text/html')) headers['X-Frame-Options'] = 'DENY';

  if (req.headers['if-none-match'] === entry.etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  const useGzip = entry.gzipped && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const body = useGzip ? entry.gzipped : entry.data;
  if (useGzip) headers['Content-Encoding'] = 'gzip';
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return send(res, 400, { error: 'Invalid URL' });
  }
  (async () => {
    try {
      if (url.pathname.startsWith('/api/')) await handleAPI(req, res, url);
      else await serveStatic(req, res, url);
    } catch (e) {
      if (e.status) return send(res, e.status, { error: e.message });
      if (db.isUnavailableError(e)) {
        console.error('Database unavailable:', e.message);
        return send(res, 503, { error: 'Service temporarily unavailable. Please retry.' }, { 'Retry-After': '5' });
      }
      console.error(e);
      send(res, 500, { error: 'Internal server error' });
    }
  })();
});

server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.requestTimeout = 30000;

const chatServer = require('./chat').attachChat(server);
require('./meeting').attachMeeting(server);
const collabServer = require('./collab').attachCollab(server);

// The cross-instance event bus runs while the HTTP server is listening.
server.on('listening', () => realtime.start());
server.on('close', () => { realtime.stop(); });

if (require.main === module) {
  const { migrate } = require('./init-db');

  // Unexpected errors are logged; the process keeps serving other users.
  process.on('unhandledRejection', error => console.error('Unhandled rejection:', error));

  const purge = setInterval(() => purgeExpiredSessions().catch(e => console.error(e.message)), 3600000);
  purge.unref();

  let shuttingDown = false;
  const shutdown = signal => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received, shutting down gracefully`);
    server.close(() => db.pool.end().finally(() => process.exit(0)));
    server.closeIdleConnections();
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  (process.env.SKIP_MIGRATIONS === '1' ? Promise.resolve() : migrate())
    .then(() => server.listen(PORT, () => console.log(`DevCollab running at http://localhost:${PORT}`)))
    .catch(error => {
      console.error('Startup failed:', error.message);
      process.exit(1);
    });
}

module.exports = { server, db };
