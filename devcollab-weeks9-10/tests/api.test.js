'use strict';

require('./test-db');
const db = require('../server/db');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

// Тестовый сервер: данные пишутся во временную папку, а не в настоящую data/
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcollab-test-'));
const port = 34000 + Math.floor(Math.random() * 20000);
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ['server/index.js'], {
  cwd: path.resolve(__dirname, '..'),
  env: {
    ...process.env,
    PORT: String(port),
    DATA_FILE: path.join(dir, 'projects.json'),
    USERS_FILE: path.join(dir, 'users.json')
  },
  stdio: 'pipe'
});
process.on('exit', () => child.kill());

before(async () => {
  await db.query(`
    TRUNCATE users, projects
    RESTART IDENTITY CASCADE
  `);

  await db.query(`
    INSERT INTO projects (id, name, is_public)
    VALUES
      ('sample-web', 'Web Project', true),
      ('sample-portfolio', 'Portfolio', true),
      ('sample-ecom', 'E-commerce', true)
  `);
});

after(async () => {
  await db.pool.end();
});

after(() => {
  child.kill();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function ready() {
  for (let i = 0; i < 70; i++) {
    try { const r = await fetch(base + '/api/health'); if (r.ok) return; } catch {}
    await new Promise(r => setTimeout(r, 70));
  }
  throw Error('Server did not start');
}

// Помощник: отправить запрос (по желанию с cookie входа)
function call(method, url, body, cookie) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (cookie) headers['Cookie'] = cookie;
  return fetch(base + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
}

// Помощник: зарегистрировать пользователя, войти и вернуть cookie
async function signIn(username) {
  await call('POST', '/api/auth/register', { username, password: 'password123' });
  const res = await call('POST', '/api/auth/login', { username, password: 'password123' });
  assert.equal(res.status, 200);
  return res.headers.get('set-cookie').split(';')[0];
}

test('project CRUD, input validation, persistence and static page', async () => {
  await ready();
  const html = await fetch(base + '/');
  assert.equal(html.status, 200);
  assert.match(await html.text(), /DevCollab/);

  // Без входа видны 3 старых демо-проекта
  const initial = await (await call('GET', '/api/projects')).json();
  assert.equal(initial.projects.length, 3);

  const cookie = await signIn('tester');

  const bad = await call('POST', '/api/projects', { name: 'x' }, cookie);
  assert.equal(bad.status, 400);

  const created = await call('POST', '/api/projects', { name: 'API Test Project', description: 'Testing persistence', visibility: 'private' }, cookie);
  assert.equal(created.status, 201);
  const { project } = await created.json();

  const get = await (await call('GET', '/api/projects/' + project.id, null, cookie)).json();
  assert.equal(get.project.name, 'API Test Project');

  const patch = await call('PATCH', '/api/projects/' + project.id, { name: 'Updated Project' }, cookie);
  assert.equal(patch.status, 200);


const { rows: persisted } = await db.query(
  'SELECT id, name, owner_id AS "ownerId" FROM projects'
);

  assert(persisted.some(p => p.id === project.id && p.name === 'Updated Project' && p.ownerId));

  const removed = await call('DELETE', '/api/projects/' + project.id, null, cookie);
  assert.equal(removed.status, 200);
  const missing = await call('GET', '/api/projects/' + project.id, null, cookie);
  assert.equal(missing.status, 404);
});

test('permissions: login required, owner-only changes, private projects hidden', async () => {
  const alice = await signIn('alice');
  const bob = await signIn('bob');

  // Без входа создать проект нельзя
  const anon = await call('POST', '/api/projects', { name: 'Anonymous project' });
  assert.equal(anon.status, 401);

  // Alice создаёт приватный и публичный проекты
  const priv = (await (await call('POST', '/api/projects', { name: 'Alice private', visibility: 'private' }, alice)).json()).project;
  const pub = (await (await call('POST', '/api/projects', { name: 'Alice public', visibility: 'public' }, alice)).json()).project;

  // Приватный проект: Bob и аноним получают 404, Alice получает 200
  assert.equal((await call('GET', '/api/projects/' + priv.id, null, bob)).status, 404);
  assert.equal((await call('GET', '/api/projects/' + priv.id)).status, 404);
  assert.equal((await call('GET', '/api/projects/' + priv.id, null, alice)).status, 200);

  // В списке Bob не видит приватный проект Alice, но видит публичный
  const bobList = (await (await call('GET', '/api/projects', null, bob)).json()).projects;
  assert(!bobList.some(p => p.id === priv.id));
  assert(bobList.some(p => p.id === pub.id));

  // Публичный проект Bob видит, но менять и удалять не может (403)
  assert.equal((await call('PATCH', '/api/projects/' + pub.id, { name: 'Hacked' }, bob)).status, 403);
  assert.equal((await call('DELETE', '/api/projects/' + pub.id, null, bob)).status, 403);
  assert.equal((await call('PATCH', '/api/projects/' + pub.id, { name: 'Hacked' })).status, 401);

  // Файлы: чужой не может сохранить (403), аноним (401), владелец может (200)
  const files = { revision: 0, files: { app: 'a', css: 'b', html: 'c' } };
  assert.equal((await call('PUT', `/api/projects/${pub.id}/files`, files, bob)).status, 403);
  assert.equal((await call('PUT', `/api/projects/${pub.id}/files`, files)).status, 401);
  assert.equal((await call('PUT', `/api/projects/${pub.id}/files`, files, alice)).status, 200);

  // Старые проекты без владельца нельзя менять никому
  assert.equal((await call('PATCH', '/api/projects/sample-ecom', { name: 'Nope' }, alice)).status, 403);
});

test('guest mode: anonymous users see only public projects, read-only', async () => {
  const owner = await signIn('gina');
  const priv = (await (await call('POST', '/api/projects', { name: 'Gina private', visibility: 'private' }, owner)).json()).project;
  const pub = (await (await call('POST', '/api/projects', { name: 'Gina public', visibility: 'public' }, owner)).json()).project;
  await call('POST', `/api/projects/${pub.id}/members`, { username: 'tester' }, owner);
  // An ownerless private project: nobody was granted access, so nobody sees it
  await db.query(`INSERT INTO projects (id, name, is_public) VALUES ('legacy-private', 'Legacy', false)`);

  // The guest list contains only public projects and no member ids
  const guestList = (await (await call('GET', '/api/projects')).json()).projects;
  assert(guestList.length > 0);
  assert(guestList.every(p => p.visibility === 'public'));
  assert(guestList.some(p => p.id === pub.id));
  assert(!guestList.some(p => p.id === priv.id || p.id === 'legacy-private'));
  assert(guestList.every(p => p.members.length === 0));
  assert.equal((await call('GET', '/api/projects/legacy-private')).status, 404);
  assert.equal((await call('GET', '/api/projects/legacy-private/files')).status, 404);
  assert.equal((await call('GET', '/api/projects/legacy-private', null, owner)).status, 404);

  // A guest can read a public project's files, but not a private one's
  const files = await call('GET', `/api/projects/${pub.id}/files`);
  assert.equal(files.status, 200);
  assert.equal(typeof (await files.json()).revision, 'number');
  assert.equal((await call('GET', `/api/projects/${priv.id}/files`)).status, 404);

  // A guest cannot change code or take part in collaboration
  const body = { revision: 0, files: { app: 'x', css: 'y', html: 'z' } };
  assert.equal((await call('PUT', `/api/projects/${pub.id}/files`, body)).status, 401);
  assert.equal((await call('POST', '/api/projects', { name: 'Guest project' })).status, 401);
  assert.equal((await call('PATCH', '/api/projects/' + pub.id, { name: 'Guest edit' })).status, 401);
  assert.equal((await call('DELETE', '/api/projects/' + pub.id)).status, 401);
  assert.equal((await call('GET', `/api/projects/${pub.id}/members`)).status, 401);
  assert.equal((await call('POST', `/api/projects/${pub.id}/members`, { username: 'gina' })).status, 401);
  assert.equal((await call('GET', `/api/projects/${pub.id}/flags`)).status, 401);
  assert.equal((await call('POST', `/api/projects/${pub.id}/flags`, { filename: 'App.js', line: 1, text: 'hi' })).status, 401);
  assert.equal((await call('GET', '/api/sessions/active')).status, 401);
  assert.equal((await call('GET', '/api/me')).status, 401);

  await db.query(`DELETE FROM projects WHERE id = 'legacy-private'`);
});

test('members: owner adds and removes members, members can edit files', async () => {
  const owner = await signIn('olivia');
  const mate = await signIn('mike');
  const stranger = await signIn('sam');

  const project = (await (await call('POST', '/api/projects', { name: 'Team project', visibility: 'private' }, owner)).json()).project;
  const files = { revision: 0, files: { app: 'a', css: 'b', html: 'c' } };

  // Before being added, Mike cannot even see the private project
  assert.equal((await call('GET', '/api/projects/' + project.id, null, mate)).status, 404);

  // Only the owner can add members; the username must exist; no duplicates
  assert.equal((await call('POST', `/api/projects/${project.id}/members`, { username: 'sam' }, mate)).status, 404);
  assert.equal((await call('POST', `/api/projects/${project.id}/members`, { username: 'nobody' }, owner)).status, 404);
  const added = await call('POST', `/api/projects/${project.id}/members`, { username: 'mike' }, owner);
  assert.equal(added.status, 201);
  assert.deepEqual((await added.json()).members.map(m => m.username), ['olivia', 'mike']);
  assert.equal((await call('POST', `/api/projects/${project.id}/members`, { username: 'mike' }, owner)).status, 409);

  // A member can see the private project and save files, but cannot rename, delete or add people
  assert.equal((await call('GET', '/api/projects/' + project.id, null, mate)).status, 200);
  assert.equal((await call('PUT', `/api/projects/${project.id}/files`, files, mate)).status, 200);
  assert.equal((await call('PATCH', '/api/projects/' + project.id, { name: 'Renamed' }, mate)).status, 403);
  assert.equal((await call('DELETE', '/api/projects/' + project.id, null, mate)).status, 403);
  assert.equal((await call('POST', `/api/projects/${project.id}/members`, { username: 'sam' }, mate)).status, 403);

  // A stranger still sees nothing
  assert.equal((await call('GET', '/api/projects/' + project.id, null, stranger)).status, 404);
  assert.equal((await call('GET', `/api/projects/${project.id}/members`, null, stranger)).status, 404);

  // The private project appears in Mike's list
  const mikeList = (await (await call('GET', '/api/projects', null, mate)).json()).projects;
  assert(mikeList.some(p => p.id === project.id));

  // The owner can see the member list; the owner removes Mike and access is gone
  const list = await (await call('GET', `/api/projects/${project.id}/members`, null, owner)).json();
  const mikeId = list.members.find(m => m.username === 'mike').id;
  assert.equal((await call('DELETE', `/api/projects/${project.id}/members/${mikeId}`, null, owner)).status, 200);
  assert.equal((await call('GET', '/api/projects/' + project.id, null, mate)).status, 404);
});
