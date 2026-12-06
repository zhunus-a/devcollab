'use strict';
// Role-based access control: REST, WebSocket, IDOR, revocation, sessions.

require('./test-db');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { server, db } = require('../server/index');
const { client, handshake, waitFor, waitClose } = require('./helpers');

let api;
let owner, admin, editor, viewer, stranger;
let project, otherProject, publicProject;
const sockets = [];

const FILES = { app: 'console.log(1)', css: 'body{}', html: '<p>x</p>' };

async function revision(projectId, cookie) {
  return (await api.json('GET', `/api/projects/${projectId}/files`, undefined, cookie)).data.revision;
}

function socket(path, cookie, origin) {
  const ws = api.ws(path, cookie, origin);
  sockets.push(ws);
  return ws;
}

before(async () => {
  await db.query('TRUNCATE users, projects RESTART IDENTITY CASCADE');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  api = client(`http://127.0.0.1:${server.address().port}`);

  owner = await api.login('sec_owner');
  admin = await api.login('sec_admin');
  editor = await api.login('sec_editor');
  viewer = await api.login('sec_viewer');
  stranger = await api.login('sec_stranger');

  project = (await api.json('POST', '/api/projects', { name: 'Secret project', visibility: 'private' }, owner.cookie)).data.project;
  otherProject = (await api.json('POST', '/api/projects', { name: 'Stranger project', visibility: 'private' }, stranger.cookie)).data.project;
  publicProject = (await api.json('POST', '/api/projects', { name: 'Open project', visibility: 'public' }, owner.cookie)).data.project;

  for (const [user, role] of [[admin, 'admin'], [editor, 'editor'], [viewer, 'viewer']]) {
    const added = await api.json('POST', `/api/projects/${project.id}/members`, { username: user.username, role }, owner.cookie);
    assert.equal(added.status, 201);
  }
  assert.equal(await api.status('PUT', `/api/projects/${project.id}/files`, { revision: 0, files: FILES }, owner.cookie), 200);
});

after(async () => {
  for (const ws of sockets) ws.terminate();
  await new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
  await db.pool.end();
});

describe('unauthorized users and direct links', () => {
  it('a non-member cannot open a private project through any endpoint, even with its id', async () => {
    const id = project.id;
    const urls = [
      `/api/projects/${id}`,
      `/api/projects/${id}/files`,
      `/api/projects/${id}/members`,
      `/api/projects/${id}/flags`,
      `/api/projects/${id}/messages`,
      `/api/projects/${id}/analytics`,
    ];
    for (const url of urls) {
      assert.equal(await api.status('GET', url, undefined, stranger.cookie), 404, url);
    }
    // 404 bodies do not reveal anything about the project.
    const body = await api.json('GET', `/api/projects/${id}`, undefined, stranger.cookie);
    assert.doesNotMatch(JSON.stringify(body.data), /Secret project|sec_owner/);

    assert.equal(await api.status('PUT', `/api/projects/${id}/files`, { revision: 1, files: FILES }, stranger.cookie), 404);
    assert.equal(await api.status('PATCH', `/api/projects/${id}`, { name: 'Pwned' }, stranger.cookie), 404);
    assert.equal(await api.status('DELETE', `/api/projects/${id}`, undefined, stranger.cookie), 404);
    assert.equal(await api.status('POST', `/api/projects/${id}/members`, { username: 'sec_stranger', role: 'admin' }, stranger.cookie), 404);
    assert.equal(await api.status('POST', `/api/projects/${id}/flags`, { filename: 'App.js', line: 1 }, stranger.cookie), 404);
    assert.equal(await api.status('POST', '/api/ai/assist', { projectId: id, filename: 'app', code: '', prompt: 'hi' }, stranger.cookie), 404);
  });

  it('a project that does not exist and a forbidden one look the same', async () => {
    const missing = await api.json('GET', '/api/projects/does-not-exist', undefined, stranger.cookie);
    const hidden = await api.json('GET', `/api/projects/${project.id}`, undefined, stranger.cookie);
    assert.equal(missing.status, hidden.status);
    assert.deepEqual(missing.data, hidden.data);
  });

  it('anonymous requests get 404 for private projects and 401 for actions that need a login', async () => {
    assert.equal(await api.status('GET', `/api/projects/${project.id}`), 404);
    assert.equal(await api.status('GET', `/api/projects/${project.id}/files`), 404);
    assert.equal(await api.status('PUT', `/api/projects/${publicProject.id}/files`, { revision: 0, files: FILES }), 401);
    assert.equal(await api.status('GET', '/api/me'), 401);
  });

  it('the private project never appears in a non-member list', async () => {
    for (const scope of ['all', 'mine', 'shared', 'public']) {
      const list = await api.json('GET', `/api/projects?scope=${scope}`, undefined, stranger.cookie);
      assert.equal(list.status, 200);
      assert(!list.data.projects.some(p => p.id === project.id), scope);
    }
  });

  it('a forged or unknown session cookie is not accepted', async () => {
    assert.equal(await api.status('GET', '/api/me', undefined, 'sid=' + 'a'.repeat(64)), 401);
    assert.equal(await api.status('GET', '/api/me', undefined, 'sid=../../etc'), 401);
    assert.equal(await api.status('GET', `/api/projects/${project.id}`, undefined, 'sid=' + 'b'.repeat(64)), 404);
  });

  it('an ownerless private project is visible to nobody', async () => {
    await db.query(`INSERT INTO projects (id, name, is_public) VALUES ('orphan-private', 'Orphan', false)`);
    assert.equal(await api.status('GET', '/api/projects/orphan-private', undefined, owner.cookie), 404);
    assert.equal(await api.status('GET', '/api/projects/orphan-private/files', undefined, owner.cookie), 404);
    await db.query(`DELETE FROM projects WHERE id = 'orphan-private'`);
  });
});

describe('viewer (read-only member)', () => {
  it('can open the project and read code, flags, members, chat history and analytics', async () => {
    const opened = await api.json('GET', `/api/projects/${project.id}`, undefined, viewer.cookie);
    assert.equal(opened.status, 200);
    assert.equal(opened.data.project.role, 'viewer');
    assert.equal(opened.data.project.permissions.canEdit, false);
    assert.equal(opened.data.project.permissions.canChat, true);

    const files = await api.json('GET', `/api/projects/${project.id}/files`, undefined, viewer.cookie);
    assert.equal(files.status, 200);
    assert.equal(files.data.files.app, FILES.app);

    for (const url of ['flags', 'members', 'messages', 'analytics']) {
      assert.equal(await api.status('GET', `/api/projects/${project.id}/${url}`, undefined, viewer.cookie), 200, url);
    }
  });

  it('cannot save, upload, delete, flag, comment, rename or manage members (403)', async () => {
    const rev = await revision(project.id, viewer.cookie);
    assert.equal(await api.status('PUT', `/api/projects/${project.id}/files`, { revision: rev, files: { ...FILES, app: 'hacked' } }, viewer.cookie), 403);
    assert.equal(await api.status('POST', `/api/projects/${project.id}/flags`, { filename: 'App.js', line: 1, text: 'x' }, viewer.cookie), 403);
    assert.equal(await api.status('PATCH', `/api/projects/${project.id}`, { name: 'Renamed' }, viewer.cookie), 403);
    assert.equal(await api.status('DELETE', `/api/projects/${project.id}`, undefined, viewer.cookie), 403);
    assert.equal(await api.status('POST', `/api/projects/${project.id}/members`, { username: 'sec_stranger' }, viewer.cookie), 403);
    assert.equal(await api.status('PATCH', `/api/projects/${project.id}/members/${viewer.id}`, { role: 'editor' }, viewer.cookie), 403);
    assert.equal(await api.status('DELETE', `/api/projects/${project.id}/members/${editor.id}`, undefined, viewer.cookie), 403);

    // A flag created by an editor: the viewer may read it but not change or comment.
    const flag = (await api.json('POST', `/api/projects/${project.id}/flags`, { filename: 'App.js', line: 2, text: 'bug' }, editor.cookie)).data;
    assert.equal(await api.status('GET', `/api/flags/${flag.id}/comments`, undefined, viewer.cookie), 200);
    assert.equal(await api.status('PATCH', `/api/flags/${flag.id}`, { status: 'resolved' }, viewer.cookie), 403);
    assert.equal(await api.status('POST', `/api/flags/${flag.id}/comments`, { body: 'hi' }, viewer.cookie), 403);

    // Nothing changed.
    const files = await api.json('GET', `/api/projects/${project.id}/files`, undefined, owner.cookie);
    assert.equal(files.data.files.app, FILES.app);
    assert.equal(files.data.revision, rev);
  });

  it('cannot open a live-editing connection and cannot post chat messages', async () => {
    const collab = socket(`/ws/collab?projectId=${project.id}&file=app`, viewer.cookie);
    assert.equal(await handshake(collab), 403);

    const chat = socket(`/ws/chat?projectId=${project.id}`, viewer.cookie);
    assert.equal(await handshake(chat), 101);
    const history = await waitFor(chat, 'history');
    assert.equal(history.canPost, false);

    chat.send(JSON.stringify({ type: 'chat', body: 'viewer message' }));
    const error = await waitFor(chat, 'error');
    assert.match(error.message, /read-only/);
    const { rows } = await db.query('SELECT 1 FROM chat_messages WHERE body = $1', ['viewer message']);
    assert.equal(rows.length, 0);
    chat.close();
  });
});

describe('editor, admin and owner', () => {
  it('an editor can save files, flag lines, chat and live-edit, but not manage the project', async () => {
    const rev = await revision(project.id, editor.cookie);
    const saved = await api.json('PUT', `/api/projects/${project.id}/files`, { revision: rev, files: { ...FILES, app: 'editor change' } }, editor.cookie);
    assert.equal(saved.status, 200);
    assert.equal(saved.data.revision, rev + 1);
    assert.equal(await api.status('POST', `/api/projects/${project.id}/flags`, { filename: 'App.js', line: 1, text: 'ok' }, editor.cookie), 201);

    const chat = socket(`/ws/chat?projectId=${project.id}`, editor.cookie);
    assert.equal((await waitFor(chat, 'history')).canPost, true);
    chat.send(JSON.stringify({ type: 'chat', body: 'editor message' }));
    assert.equal((await waitFor(chat, 'message')).message.body, 'editor message');
    chat.close();

    const collab = socket(`/ws/collab?projectId=${project.id}&file=css`, editor.cookie);
    assert.equal(await handshake(collab), 101);
    await waitFor(collab, 'init');
    collab.close();
    await waitClose(collab);

    assert.equal(await api.status('DELETE', `/api/projects/${project.id}`, undefined, editor.cookie), 403);
    assert.equal(await api.status('PATCH', `/api/projects/${project.id}`, { name: 'Renamed' }, editor.cookie), 403);
    assert.equal(await api.status('POST', `/api/projects/${project.id}/members`, { username: 'sec_stranger' }, editor.cookie), 403);
  });

  it('an admin can manage viewers and editors but cannot grant admin, touch other admins or delete', async () => {
    const helper = await api.login('sec_helper');
    const added = await api.json('POST', `/api/projects/${project.id}/members`, { username: helper.username, role: 'viewer' }, admin.cookie);
    assert.equal(added.status, 201);
    assert.equal(await api.status('PATCH', `/api/projects/${project.id}/members/${helper.id}`, { role: 'editor' }, admin.cookie), 200);
    assert.equal(await api.status('PATCH', `/api/projects/${project.id}/members/${helper.id}`, { role: 'admin' }, admin.cookie), 403);
    assert.equal(await api.status('PATCH', `/api/projects/${project.id}/members/${owner.id}`, { role: 'viewer' }, admin.cookie), 403);
    assert.equal(await api.status('DELETE', `/api/projects/${project.id}/members/${owner.id}`, undefined, admin.cookie), 403);
    assert.equal(await api.status('DELETE', `/api/projects/${project.id}`, undefined, admin.cookie), 403);
    assert.equal(await api.status('PATCH', `/api/projects/${project.id}`, { name: 'Admin rename' }, admin.cookie), 200);

    // A second admin, created by the owner, cannot be removed by the first.
    assert.equal(await api.status('PATCH', `/api/projects/${project.id}/members/${helper.id}`, { role: 'admin' }, owner.cookie), 200);
    assert.equal(await api.status('DELETE', `/api/projects/${project.id}/members/${helper.id}`, undefined, admin.cookie), 403);
    assert.equal(await api.status('DELETE', `/api/projects/${project.id}/members/${helper.id}`, undefined, owner.cookie), 200);
  });

  it('rejects invalid roles', async () => {
    assert.equal(await api.status('POST', `/api/projects/${project.id}/members`, { username: 'sec_stranger', role: 'owner' }, owner.cookie), 400);
    assert.equal(await api.status('PATCH', `/api/projects/${project.id}/members/${viewer.id}`, { role: 'superuser' }, owner.cookie), 400);
  });

  it('a logged-in non-member of a public project is a read-only visitor', async () => {
    const opened = await api.json('GET', `/api/projects/${publicProject.id}`, undefined, stranger.cookie);
    assert.equal(opened.status, 200);
    assert.equal(opened.data.project.role, null);
    assert.deepEqual(opened.data.project.members, []);
    assert.equal(await api.status('GET', `/api/projects/${publicProject.id}/files`, undefined, stranger.cookie), 200);
    assert.equal(await api.status('PUT', `/api/projects/${publicProject.id}/files`, { revision: 0, files: FILES }, stranger.cookie), 403);
    assert.equal(await api.status('GET', `/api/projects/${publicProject.id}/members`, undefined, stranger.cookie), 403);
    assert.equal(await api.status('GET', `/api/projects/${publicProject.id}/messages`, undefined, stranger.cookie), 403);
    assert.equal(await handshake(socket(`/ws/chat?projectId=${publicProject.id}`, stranger.cookie)), 403);
    assert.equal(await handshake(socket(`/ws/meeting?projectId=${publicProject.id}`, stranger.cookie)), 403);
  });
});

describe('IDOR: identifiers of other projects and users', () => {
  it('flag ids from another project cannot be read or changed', async () => {
    const strangerFlag = (await api.json('POST', `/api/projects/${otherProject.id}/flags`, { filename: 'App.js', line: 1, text: 'private' }, stranger.cookie)).data;
    assert.equal(await api.status('PATCH', `/api/flags/${strangerFlag.id}`, { status: 'resolved' }, owner.cookie), 404);
    assert.equal(await api.status('GET', `/api/flags/${strangerFlag.id}/comments`, undefined, owner.cookie), 404);
    assert.equal(await api.status('POST', `/api/flags/${strangerFlag.id}/comments`, { body: 'x' }, owner.cookie), 404);
    assert.equal(await api.status('PATCH', '/api/flags/99999999999', { status: 'resolved' }, owner.cookie), 404);
    const { rows } = await db.query('SELECT status FROM code_flags WHERE id = $1', [strangerFlag.id]);
    assert.equal(rows[0].status, 'open');
  });

  it('member ids from another project cannot be removed through this project', async () => {
    assert.equal(await api.status('DELETE', `/api/projects/${otherProject.id}/members/${stranger.id}`, undefined, owner.cookie), 404);
  });

  it('WebSockets refuse another project id', async () => {
    for (const path of ['/ws/chat', '/ws/meeting']) {
      assert.equal(await handshake(socket(`${path}?projectId=${otherProject.id}`, owner.cookie)), 403, path);
    }
    assert.equal(await handshake(socket(`/ws/collab?projectId=${otherProject.id}&file=app`, owner.cookie)), 403);
    assert.equal(await handshake(socket(`/ws/chat?projectId=${project.id}`)), 401);
    assert.equal(await handshake(socket(`/ws/chat?projectId=${project.id}`, owner.cookie, 'http://evil.example')), 403);
  });

  it('cross-origin state-changing API requests are refused', async () => {
    const response = await api.request('POST', '/api/projects', { name: 'CSRF project' }, owner.cookie, { Origin: 'http://evil.example' });
    assert.equal(response.status, 403);
  });
});

describe('permission changes take effect immediately', () => {
  it('demoting an editor stops REST saves and closes their live-editing connection at once', async () => {
    const target = await api.login('sec_demoted');
    await api.json('POST', `/api/projects/${project.id}/members`, { username: target.username, role: 'editor' }, owner.cookie);

    const collab = socket(`/ws/collab?projectId=${project.id}&file=html`, target.cookie);
    await waitFor(collab, 'init');
    const chat = socket(`/ws/chat?projectId=${project.id}`, target.cookie);
    await waitFor(chat, 'history');

    const closed = waitClose(collab);
    const roleChange = waitFor(chat, 'role');
    const started = Date.now();
    assert.equal(await api.status('PATCH', `/api/projects/${project.id}/members/${target.id}`, { role: 'viewer' }, owner.cookie), 200);

    // Immediately afterwards REST saves are refused...
    const rev = await revision(project.id, target.cookie);
    assert.equal(await api.status('PUT', `/api/projects/${project.id}/files`, { revision: rev, files: FILES }, target.cookie), 403);
    // ...the live-editing socket is closed with "policy violation"...
    assert.equal((await closed).code, 1008);
    // ...and the chat connection is told it is now read-only.
    const role = await roleChange;
    assert.equal(role.role, 'viewer');
    assert.equal(role.canPost, false);
    assert(Date.now() - started < 2000, 'revocation took too long');
    chat.close();
  });

  it('removing a member closes their connections and hides the project', async () => {
    const target = await api.login('sec_removed');
    await api.json('POST', `/api/projects/${project.id}/members`, { username: target.username, role: 'viewer' }, owner.cookie);
    const chat = socket(`/ws/chat?projectId=${project.id}`, target.cookie);
    await waitFor(chat, 'history');
    const meeting = socket(`/ws/meeting?projectId=${project.id}`, target.cookie);
    assert.equal(await handshake(meeting), 101);

    const chatClosed = waitClose(chat);
    const meetingClosed = waitClose(meeting);
    assert.equal(await api.status('DELETE', `/api/projects/${project.id}/members/${target.id}`, undefined, owner.cookie), 200);
    assert.equal((await chatClosed).code, 1008);
    assert.equal((await meetingClosed).code, 1008);
    assert.equal(await api.status('GET', `/api/projects/${project.id}`, undefined, target.cookie), 404);
  });

  it('writes are re-authorized in the database even if the change notification is missed', async () => {
    const target = await api.login('sec_silent');
    await api.json('POST', `/api/projects/${project.id}/members`, { username: target.username, role: 'editor' }, owner.cookie);
    const collab = socket(`/ws/collab?projectId=${project.id}&file=app`, target.cookie);
    await waitFor(collab, 'init');
    const chat = socket(`/ws/chat?projectId=${project.id}`, target.cookie);
    await waitFor(chat, 'history');

    // Change the role behind the server's back: no realtime event is sent.
    await db.query('UPDATE project_members SET role = $1 WHERE project_id = $2 AND user_id = $3', ['viewer', project.id, target.id]);
    const before = (await db.query(`SELECT content FROM project_files WHERE project_id = $1 AND filename = 'app'`, [project.id])).rows[0].content;

    // A Yjs update that would append text.
    const Y = require('yjs');
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Buffer.from((await waitFor(collab, 'init')).update, 'base64'));
    const stateBefore = Y.encodeStateVector(doc);
    doc.getText('code').insert(0, 'INJECTED ');
    const update = Buffer.from(Y.encodeStateAsUpdate(doc, stateBefore)).toString('base64');

    const closed = waitClose(collab);
    collab.send(JSON.stringify({ type: 'update', update }));
    assert.equal((await closed).code, 1008);

    chat.send(JSON.stringify({ type: 'chat', body: 'sneaky message' }));
    await waitFor(chat, data => data.type === 'error' || data.type === 'role');

    const after = (await db.query(`SELECT content FROM project_files WHERE project_id = $1 AND filename = 'app'`, [project.id])).rows[0].content;
    assert.equal(after, before);
    assert.equal((await db.query('SELECT 1 FROM chat_messages WHERE body = $1', ['sneaky message'])).rows.length, 0);
    chat.close();
  });

  it('logging out invalidates the session for REST and closes its WebSockets', async () => {
    const target = await api.login('sec_logout');
    await api.json('POST', `/api/projects/${project.id}/members`, { username: target.username, role: 'editor' }, owner.cookie);
    const chat = socket(`/ws/chat?projectId=${project.id}`, target.cookie);
    await waitFor(chat, 'history');
    const closed = waitClose(chat);

    assert.equal(await api.status('POST', '/api/auth/logout', undefined, target.cookie), 200);
    assert.equal(await api.status('GET', '/api/me', undefined, target.cookie), 401);
    assert.equal(await api.status('GET', `/api/projects/${project.id}`, undefined, target.cookie), 404);
    assert.equal((await closed).code, 1008);
  });

  it('deleting a project closes everyone\'s connections', async () => {
    const doomed = (await api.json('POST', '/api/projects', { name: 'Doomed project' }, owner.cookie)).data.project;
    await api.json('POST', `/api/projects/${doomed.id}/members`, { username: editor.username, role: 'editor' }, owner.cookie);
    const chat = socket(`/ws/chat?projectId=${doomed.id}`, editor.cookie);
    await waitFor(chat, 'history');
    const closed = waitClose(chat);
    assert.equal(await api.status('DELETE', `/api/projects/${doomed.id}`, undefined, owner.cookie), 200);
    assert.equal((await closed).code, 1008);
  });
});

describe('sessions and pagination', () => {
  it('stores only a hash of the session token', async () => {
    const token = owner.cookie.split('=')[1];
    const { rows } = await db.query('SELECT token_hash FROM sessions');
    assert(rows.length > 0);
    assert(!rows.some(row => row.token_hash === token));
  });

  it('paginates project lists', async () => {
    const pager = await api.login('sec_pager');
    for (let i = 0; i < 5; i++) {
      await api.json('POST', '/api/projects', { name: 'Paged project ' + i }, pager.cookie);
    }
    const first = await api.json('GET', '/api/projects?scope=mine&limit=2', undefined, pager.cookie);
    assert.equal(first.data.projects.length, 2);
    assert.equal(first.data.nextOffset, 2);
    const last = await api.json('GET', '/api/projects?scope=mine&limit=2&offset=4', undefined, pager.cookie);
    assert.equal(last.data.projects.length, 1);
    assert.equal(last.data.nextOffset, null);
    const ids = new Set();
    for (let offset = 0; offset < 6; offset += 2) {
      const page = await api.json('GET', `/api/projects?scope=mine&limit=2&offset=${offset}`, undefined, pager.cookie);
      page.data.projects.forEach(p => ids.add(p.id));
    }
    assert.equal(ids.size, 5);
    assert.equal(await api.status('GET', '/api/projects?limit=abc', undefined, pager.cookie), 400);
    assert.equal(await api.status('GET', '/api/projects?scope=everything', undefined, pager.cookie), 400);
    assert.equal(await api.status('GET', '/api/projects?scope=mine'), 401);

    const searched = await api.json('GET', '/api/projects?scope=mine&q=project%203', undefined, pager.cookie);
    assert.deepEqual(searched.data.projects.map(p => p.name), ['Paged project 3']);
  });

  it('paginates chat history', async () => {
    const values = [];
    for (let i = 0; i < 7; i++) values.push(`($1, $2, 'history ${i}')`);
    await db.query(`INSERT INTO chat_messages (project_id, user_id, body) VALUES ${values.join(',')}`, [project.id, owner.id]);
    const page = await api.json('GET', `/api/projects/${project.id}/messages?limit=3`, undefined, viewer.cookie);
    assert.equal(page.data.messages.length, 3);
    assert.equal(page.data.hasMore, true);
    const older = await api.json('GET', `/api/projects/${project.id}/messages?limit=3&before=${page.data.messages[0].id}`, undefined, viewer.cookie);
    assert(older.data.messages.every(m => m.id < page.data.messages[0].id));
  });
});
