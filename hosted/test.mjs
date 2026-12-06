import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../dist/server/index.js';

function d1(database) {
  return {
    prepare(sql) {
      const statement = database.prepare(sql);
      function query(parameters) {
        return {
          async first() { return statement.get(...parameters) ?? null; },
          async all() { return { results: statement.all(...parameters) }; },
          async run() { return { meta: { changes: statement.run(...parameters).changes } }; }
        };
      }
      return { ...query([]), bind: (...parameters) => query(parameters) };
    }
  };
}

test('hosted projects are private and concurrent saves keep the winning revision', async t => {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  database.exec(await readFile(new URL('../drizzle/0000_devcollab.sql', import.meta.url), 'utf8'));
  database.exec(await readFile(new URL('../drizzle/0001_workspace_lock.sql', import.meta.url), 'utf8'));
  const cookies = new Map();
  const env = { DB: d1(database) };
  const owner = 'owner@devcollab.test';
  const teammate = 'teammate@devcollab.test';

  async function request(path, email, method = 'GET', body) {
    const headers = new Headers();
    if (email) {
      headers.set('oai-authenticated-user-id', email.split('@')[0]);
      headers.set('oai-authenticated-user-email', email);
    }
    if (cookies.has(email)) headers.set('Cookie', cookies.get(email));
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    const response = await worker.fetch(new Request('https://devcollab.test' + path, {
      method, headers, body: JSON.stringify(body)
    }), env);
    if (response.headers.has('set-cookie')) cookies.set(email, response.headers.get('set-cookie').split(';')[0]);
    return response;
  }

  assert.match(await (await request('/')).text(), /data-hosted="true"/);
  assert.equal((await request('/api/health')).status, 200);
  assert.equal((await request('/api/projects')).status, 401);
  const pass = 'sample unique test passphrase';
  const seed = 'A'.repeat(32);
  function otp(step) {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
  const signature = createHmac('sha1', Buffer.alloc(20)).update(counter).digest();
    return String((signature.readUInt32BE(signature[19] & 15) & 0x7fffffff) % 1000000).padStart(6, '0');
  }
  const step = Math.floor(Date.now() / 30000);
  const code = otp(step - 1);
  for (const email of [owner, teammate]) {
    assert.equal((await request('/api/me', email)).status, 401);
    assert.equal((await request('/api/lock/enroll', email, 'POST', {password:'short', seed, code})).status, 400);
    const enrollment = await request('/api/lock/enroll', email, 'POST', {password:pass, seed, code});
    assert.equal(enrollment.status, 200);
    const { recoveryCode } = await enrollment.json();
    assert.equal((await request('/api/lock/logout', email, 'POST')).status, 200);
    assert.equal((await request('/api/projects', email)).status, 401);
    assert.equal((await request('/api/lock/unlock', email, 'POST', {password:pass, code})).status, 403);
    assert.equal((await request('/api/lock/unlock', email, 'POST', {password:pass, code:recoveryCode})).status, 200);
    assert.equal((await request('/api/lock/unlock', email, 'POST', {password:pass, code:recoveryCode})).status, 403);
    assert.equal((await request('/api/lock/unlock', email, 'POST', {password:'a completely wrong passphrase', code:otp(step)})).status, 403);
    assert.equal((await request('/api/lock/unlock', email, 'POST', {password:pass, code:otp(step)})).status, 200);
    assert.equal((await request('/api/me', email)).status, 200);
  }

  const teammateCookie = cookies.get(teammate);
  cookies.set(teammate, cookies.get(owner));
  assert.equal((await request('/api/me', teammate)).status, 401);
  cookies.set(teammate, teammateCookie);
  const created = await request('/api/projects', owner, 'POST', { name: 'Team project' });
  assert.equal(created.status, 201);
  const { project } = await created.json();
  const projectUrl = '/api/projects/' + project.id;
  const filesUrl = projectUrl + '/files';
  assert.equal((await request(filesUrl, teammate)).status, 404);
  assert.equal((await request(projectUrl + '/members', owner, 'POST', { username: teammate })).status, 201);
  const shared = await (await request('/api/projects', teammate)).json();
  assert.equal(shared.projects[0].id, project.id);

  assert.deepEqual((await (await request('/api/catalog')).json()).projects, []);
  await request(projectUrl, owner, 'PATCH', {visibility:'public'});
  assert.deepEqual((await (await request('/api/catalog')).json()).projects, [{name:'Team project',description:''}]);
  assert.equal((await request(filesUrl)).status, 401);
  assert.equal((await request('/api/catalog', undefined, 'POST', {})).status, 405);
  const initial = await (await request(filesUrl, teammate)).json();
  assert.deepEqual(initial, { files: {}, revision: 0 });

  function save(email, app, revision) {
    return request(filesUrl, email, 'PUT', { revision, files: { app, css: '', html: '' } });
  }

  const saves = await Promise.all([save(owner, 'Owner edit', 0), save(teammate, 'Teammate edit', 0)]);
  assert.deepEqual(saves.map(r => r.status).sort(), [200, 409]);
  const winner = await saves.find(r => r.status === 200).json();
  const conflict = await saves.find(r => r.status === 409).json();
  assert.equal(conflict.code, 'FILE_REVISION_CONFLICT');
  assert.equal(conflict.revision, 1);
  assert.deepEqual(conflict.files, winner.files);

  const merged = await save(teammate, 'Both edits', conflict.revision);
  assert.equal(merged.status, 200);
  assert.equal((await (await request(filesUrl, owner)).json()).files.app, 'Both edits');

  const updated = await request(projectUrl, owner, 'PATCH', { name: 'Updated project' });
  assert.equal(updated.status, 200);
  const summary = (await (await request('/api/projects', teammate)).json()).projects[0];
  assert.equal(summary.role, 'member');
  for (const field of ['files', 'members', 'ownerId']) assert.equal(Object.hasOwn(summary, field), false);
  const snapshot = await (await request(filesUrl, teammate)).json();
  assert.equal(snapshot.revision, 2);

  assert.equal((await request(projectUrl + '/members/teammate', owner, 'DELETE')).status, 200);
  assert.equal((await save(teammate, 'Forbidden edit', 2)).status, 404);
  assert.equal((await request(projectUrl, owner, 'DELETE')).status, 200);
  assert.deepEqual(await (await request('/api/projects', owner)).json(), { projects: [] });
});

test('hosted write requests validate browser origin and JSON content type before database access', async () => {
  const headers = {
    'oai-authenticated-user-id': 'owner',
    'oai-authenticated-user-email': 'owner@example.test'
  };
  for (const [extra, status] of [
    [{ Origin: 'https://other.example.test', 'Content-Type': 'application/json' }, 403],
    [{ Origin: 'null' }, 403],
    [{ 'Sec-Fetch-Site': 'cross-site' }, 403],
    [{ 'Content-Type': 'text/plain' }, 401]
  ]) {
    const request = new Request('https://devcollab.test/api/projects', {
      method: 'POST', headers: { ...headers, ...extra }, body: '{}'
    });
    assert.equal((await worker.fetch(request, {})).status, status);
  }
});
