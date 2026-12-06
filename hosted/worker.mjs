const fileKeys = ['app', 'css', 'html'];
const maxFileLength = 15_000;
const maxFilesBodyLength = fileKeys.length * maxFileLength * 6 + 1000;

function json(status, payload) {
  return Response.json(payload, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
  });
}

function error(status, message) {
  return json(status, { error: message });
}

function requestError(status, message) {
  return Object.assign(new Error(message), { status });
}

async function readJson(request, maxLength = 20_000) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw requestError(415, 'Send the request as application/json');
  }
  if (!request.body) throw requestError(400, 'A JSON request body is required');
  const reader = request.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += value;
      if (text.length > maxLength) {
        await reader.cancel();
        throw requestError(413, 'Request body too large');
      }
    }
  } finally {
    reader.releaseLock();
  }

  try {
    return JSON.parse(text);
  } catch {
    throw requestError(400, 'Invalid JSON');
  }
}

function signedInUser(request) {
  const id = request.headers.get('oai-authenticated-user-id');
  const email = request.headers.get('oai-authenticated-user-email');
  return id && email ? { id, username: email.trim().toLowerCase() } : null;
}

function isOwner(project, user) {
  return project.ownerId === user.id;
}

function canEdit(project, user) {
  return isOwner(project, user) || project.members.includes(user.id);
}

function canView(project, user) {
  return project && canEdit(project, user);
}

function projectSummary(project, user) {
  const { id, name, description, language, visibility, createdAt } = project;
  const role = isOwner(project, user) ? 'owner' : canEdit(project, user) ? 'member' : 'viewer';
  return { id, name, description, language, visibility, createdAt, role };
}

function projectFields(input, partial = false) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw requestError(400, 'Invalid project object');
  }
  const fields = {};
  if (!partial || Object.hasOwn(input, 'name')) {
    if (typeof input.name !== 'string' || input.name.trim().length < 3 || input.name.trim().length > 60) {
      throw requestError(400, 'Project name must be 3–60 characters');
    }
    fields.name = input.name.trim();
  }
  if (Object.hasOwn(input, 'description')) {
    if (typeof input.description !== 'string' || input.description.length > 240) {
      throw requestError(400, 'Description must be 240 characters or fewer');
    }
    fields.description = input.description.trim();
  }
  if (Object.hasOwn(input, 'visibility')) {
    if (!['private', 'public'].includes(input.visibility)) throw requestError(400, 'Invalid visibility');
    fields.visibility = input.visibility;
  }
  if (partial && !Object.keys(fields).length) throw requestError(400, 'No editable fields supplied');
  return fields;
}

function filesSnapshot(project) {
  return { files: project.files ?? {}, revision: project.filesRevision ?? 0 };
}

async function openProject(db, id) {
  return db.prepare('SELECT data, version FROM projects WHERE id = ?').bind(id).first();
}

// Compare and update the whole project atomically so a concurrent file save,
// membership change, or project edit cannot be lost on another Worker instance.
async function updateProject(db, id, user, change) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const row = await openProject(db, id);
    const project = row && JSON.parse(row.data);
    if (!canView(project, user)) return error(404, 'Project not found');

    const response = change(project);
    if (!response.ok) return response;
    const data = JSON.stringify(project);
    if (row.data === data) return response;

    const saved = await db.prepare(
      'UPDATE projects SET data = ?, version = version + 1 WHERE id = ? AND version = ?'
    ).bind(data, id, row.version).run();
    if (saved.meta.changes === 1) return response;
  }
  return error(503, 'The project is changing. Try again.');
}

async function handleFiles(request, db, id, user) {
  if (request.method === 'GET') {
    const row = await openProject(db, id);
    const project = row && JSON.parse(row.data);
    return canView(project, user) ? json(200, filesSnapshot(project)) : error(404, 'Project not found');
  }
  if (request.method !== 'PUT') return error(405, 'Method not allowed');

  const input = await readJson(request, maxFilesBodyLength);
  if (!input?.files || !fileKeys.every(key =>
    typeof input.files[key] === 'string' && input.files[key].length <= maxFileLength
  )) return error(400, 'Invalid project files');

  if (!Number.isSafeInteger(input.revision) || input.revision < 0) {
    return error(400, 'A valid file revision is required. Reload the editor and try again.');
  }

  return updateProject(db, id, user, project => {
    if (!canEdit(project, user)) return error(403, 'Only the owner and members can change files');
    const current = filesSnapshot(project);
    if (current.revision !== input.revision) {
      return json(409, {
        error: 'The shared files have changed since you loaded them.',
        code: 'FILE_REVISION_CONFLICT',
        ...current
      });
    }

    if (fileKeys.some(key => current.files[key] !== input.files[key])) {
      project.files = Object.fromEntries(fileKeys.map(key => [key, input.files[key]]));
      project.filesRevision = current.revision + 1;
    }
    return json(200, { message: 'Files saved successfully', ...filesSnapshot(project) });
  });
}

async function membersResponse(db, project, status = 200) {
  const ids = [project.ownerId, ...project.members];
  const { results } = await db.prepare(
    'SELECT id, username FROM users WHERE id IN (SELECT value FROM json_each(?))'
  ).bind(JSON.stringify(ids)).all();
  const usernames = new Map(results.map(({ id, username }) => [id, username]));
  const members = ids.map(id => ({
    id,
    username: usernames.get(id) ?? 'DevCollab user',
    role: id === project.ownerId ? 'owner' : 'member'
  }));
  return json(status, { members });
}

async function handleMembers(request, db, id, memberId, user) {
  if (request.method === 'GET' && !memberId) {
    const row = await openProject(db, id);
    const project = row && JSON.parse(row.data);
    if (!canView(project, user)) return error(404, 'Project not found');
    if (!canEdit(project, user)) return error(403, 'Only the owner and members can see the member list');
    return membersResponse(db, project);
  }

  if (request.method === 'POST' && !memberId) {
    const row = await openProject(db, id);
    const project = row && JSON.parse(row.data);
    if (!canView(project, user)) return error(404, 'Project not found');
    if (!isOwner(project, user)) return error(403, 'Only the owner can add members');
    const input = await readJson(request);
    const email = typeof input?.username === 'string' ? input.username.trim() : '';
    const target = await db.prepare('SELECT id FROM users WHERE username = ?').bind(email).first();
    if (!target) return error(404, 'Ask your teammate to sign in to DevCollab first, then add their email.');

    let updated;
    const response = await updateProject(db, id, user, project => {
      if (!isOwner(project, user)) return error(403, 'Only the owner can add members');
      if (project.ownerId === target.id || project.members.includes(target.id)) {
        return error(409, 'User is already in this project');
      }
      project.members.push(target.id);
      updated = project;
      return json(201, {});
    });
    return response.ok ? membersResponse(db, updated, 201) : response;
  }

  if (request.method === 'DELETE' && memberId) {
    let updated;
    const response = await updateProject(db, id, user, project => {
      if (!isOwner(project, user) && user.id !== memberId) {
        return error(403, 'Only the owner can remove other members');
      }
      if (!project.members.includes(memberId)) return error(404, 'Member not found');

      project.members = project.members.filter(id => id !== memberId);
      updated = project;
      return json(200, {});
    });
    return response.ok ? membersResponse(db, updated) : response;
  }

  return error(405, 'Method not allowed');
}

async function handleProjects(request, db, user, parts) {
  const [, , id, resource, memberId] = parts;

  if (!id && request.method === 'GET') {
    const { results } = await db.prepare(`
      SELECT data FROM projects
      WHERE json_extract(data, '$.ownerId') = ?
        OR EXISTS (SELECT 1 FROM json_each(projects.data, '$.members') WHERE value = ?)
      ORDER BY json_extract(data, '$.createdAt') DESC
    `).bind(user.id, user.id).all();
    return json(200, { projects: results.map(row => projectSummary(JSON.parse(row.data), user)) });
  }

  if (!id && request.method === 'POST') {
    const fields = projectFields(await readJson(request));
    const project = {
      id: crypto.randomUUID(), description: '', visibility: 'private', ...fields,
      ownerId: user.id, members: [], language: 'JavaScript', createdAt: new Date().toISOString()
    };
    await db.prepare('INSERT INTO projects (id, data) VALUES (?, ?)').bind(project.id, JSON.stringify(project)).run();
    return json(201, { project: projectSummary(project, user) });
  }

  if (resource === 'files' && parts.length === 4) return handleFiles(request, db, id, user);
  if (resource === 'members' && parts.length <= 5) return handleMembers(request, db, id, memberId, user);
  if (!id || parts.length !== 3) return error(404, 'Project route not found');

  if (request.method === 'PATCH') {
    const fields = projectFields(await readJson(request), true);
    return updateProject(db, id, user, project => {
      if (!isOwner(project, user)) return error(403, 'Only the owner can change this project');
      return json(200, { project: projectSummary(Object.assign(project, fields), user) });
    });
  }

  if (request.method === 'GET' || request.method === 'DELETE') {
    const row = await openProject(db, id);
    const project = row && JSON.parse(row.data);
    if (!canView(project, user)) return error(404, 'Project not found');
    if (request.method === 'GET') return json(200, { project: projectSummary(project, user) });
    if (!isOwner(project, user)) return error(403, 'Only the owner can delete this project');
    await db.prepare('DELETE FROM projects WHERE id = ?').bind(id).run();
    return json(200, { deleted: true });
  }

  return error(405, 'Method not allowed');
}

async function handleApi(request, db, pathname) {
  if (pathname === '/api/health' && request.method === 'GET') {
    await db.prepare('SELECT id FROM projects LIMIT 1').first();
    return json(200, { status: 'ok' });
  }

  if (pathname === '/api/catalog') {
    if (request.method !== 'GET') return error(405, 'The catalog is read-only.');
    const { results } = await db.prepare(`SELECT json_extract(data,'$.name') AS name,
      json_extract(data,'$.description') AS description FROM projects
      WHERE json_extract(data,'$.visibility')='public' ORDER BY name`).all();
    return json(200, { projects: results });
  }
  const user = signedInUser(request);
  if (!user) return error(401, 'Sign in with ChatGPT to access DevCollab');
  const origin = request.headers.get('Origin');
  if (request.method !== 'GET' && (request.headers.get('Sec-Fetch-Site') === 'cross-site' ||
      (origin !== null && origin !== new URL(request.url).origin))) {
    return error(403, 'Open DevCollab to make changes');
  }

  if (pathname === '/api/lock' || pathname.startsWith('/api/lock/')) return handleLock(request, db, user, pathname);
  if (!await hasSession(request, db, user)) return error(401, 'Unlock your DevCollab workspace.');
  if (pathname === '/api/me' && request.method === 'GET') {
    await db.prepare(`
      INSERT INTO users (id, username) VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET username = excluded.username WHERE username <> excluded.username
    `).bind(user.id, user.username).run();
    return json(200, { user });
  }

  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] === 'api' && parts[1] === 'projects') return handleProjects(request, db, user, parts);
  return error(404, 'API route not found');
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    try {
      if (pathname.startsWith('/api/')) return await handleApi(request, env.DB, pathname);
      const asset = assets.get(pathname === '/index.html' ? '/' : pathname);
      if (asset && (request.method === 'GET' || request.method === 'HEAD')) {
        return new Response(request.method === 'HEAD' ? null : asset.body, {
          headers: {
            'Content-Type': asset.type + '; charset=utf-8',
            'Cache-Control': 'no-cache',
            'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; object-src 'none'; require-trusted-types-for 'script'; trusted-types 'none'",
            'Referrer-Policy': 'no-referrer',
            'X-Content-Type-Options': 'nosniff'
          }
        });
      }
      return error(404, 'Page not found');
    } catch (failure) {
      if (failure.status) return error(failure.status, failure.message);
      console.error(failure);
      return error(500, 'Internal server error');
    }
  }
};
