'use strict';
// Rate limiting, database outages, concurrent writes and horizontal scaling.
// Every test starts real server processes (separate "instances") that share
// the devcollab_test database.

require('./test-db');

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../server/db');
const { hashPassword } = require('../server/auth');
const { spawnServer, client, handshake, waitFor, waitClose } = require('./helpers');

const PASSWORD = 'Password123!';
const FILES = { app: 'a', css: 'b', html: 'c' };

const withTimeout = (promise, ms = 5000) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);

// Users are inserted directly so registration does not count against the
// login rate limit being tested.
async function createUser(username) {
  const id = 'res-' + username;
  await db.query(
    'INSERT INTO users (id, username, password_hash) VALUES ($1, $2, $3)',
    [id, username, await hashPassword(PASSWORD)]
  );
  return id;
}

async function login(base, username, password = PASSWORD) {
  const response = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  await response.arrayBuffer();
  return {
    status: response.status,
    retryAfter: response.headers.get('retry-after'),
    cookie: response.headers.get('set-cookie')?.split(';')[0],
  };
}

before(async () => {
  await db.query('TRUNCATE users, projects RESTART IDENTITY CASCADE');
  await createUser('alice');
});

after(async () => {
  await db.pool.end();
});

test('6th login from one address gets 429 + Retry-After', async () => {
  const srv = await spawnServer({ RATE_LIMIT_AUTH: '5' });
  try {
    for (let i = 0; i < 5; i++) assert.equal((await login(srv.url, 'alice')).status, 200);
    const r = await login(srv.url, 'alice');
    assert.equal(r.status, 429);
    assert.ok(Number(r.retryAfter) > 0, 'missing Retry-After');
  } finally { await srv.stop(); }
});

test('after 3 failed logins, even the right password is refused', async () => {
  const srv = await spawnServer({ RATE_LIMIT_LOGIN_FAILURES: '3' });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await login(srv.url, 'alice', 'wrong-password')).status, 401);
    const r = await login(srv.url, 'alice');
    assert.equal(r.status, 429);
    assert.ok(r.retryAfter);
    // Usernames are matched case-insensitively, so "ALICE" is blocked too.
    assert.equal((await login(srv.url, 'ALICE')).status, 429);
  } finally { await srv.stop(); }
});

test('X-Forwarded-For is ignored unless TRUST_PROXY=1', async () => {
  const srv = await spawnServer({ RATE_LIMIT_AUTH: '2' });
  try {
    const spoofed = i => fetch(`${srv.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.0.0.${i}` },
      body: JSON.stringify({ username: 'alice', password: PASSWORD }),
    }).then(r => r.status);
    const statuses = [await spoofed(1), await spoofed(2), await spoofed(3)];
    assert.deepEqual(statuses, [200, 200, 429]);
  } finally { await srv.stop(); }
});

test('behind a proxy, forged X-Forwarded-For entries cannot dodge limits', async () => {
  // One trusted proxy appends the real address; the client forges the rest.
  const srv = await spawnServer({ RATE_LIMIT_AUTH: '2', TRUST_PROXY: '1' });
  try {
    const attempt = (forged, real) => fetch(`${srv.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `${forged}, ${real}` },
      body: JSON.stringify({ username: 'alice', password: PASSWORD }),
    }).then(r => r.status);
    const attacker = [await attempt('1.1.1.1', '203.0.113.7'), await attempt('2.2.2.2', '203.0.113.7'), await attempt('3.3.3.3', '203.0.113.7')];
    assert.deepEqual(attacker, [200, 200, 429]);
    // A different real client is not affected.
    assert.equal(await attempt('1.1.1.1', '198.51.100.9'), 200);
  } finally { await srv.stop(); }
});

test('CLIENT_IP_HEADER is used when configured', async () => {
  const srv = await spawnServer({ RATE_LIMIT_AUTH: '1', TRUST_PROXY: '1', CLIENT_IP_HEADER: 'true-client-ip' });
  try {
    const attempt = ip => fetch(`${srv.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'true-client-ip': ip, 'x-forwarded-for': '9.9.9.9' },
      body: JSON.stringify({ username: 'alice', password: PASSWORD }),
    }).then(r => r.status);
    assert.deepEqual([await attempt('203.0.113.7'), await attempt('203.0.113.7'), await attempt('198.51.100.9')], [200, 429, 200]);
  } finally { await srv.stop(); }
});

test('database down: 503 on API, 200 on health, process survives', async () => {
  const srv = await spawnServer({
    DATABASE_URL: 'postgres://x@127.0.0.1:1/devcollab_test',
    PG_CONNECT_TIMEOUT_MS: '500',
  });
  try {
    const response = await fetch(`${srv.url}/api/projects`);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('retry-after'), '5');
    assert.equal((await fetch(`${srv.url}/api/ready`)).status, 503);
    assert.equal((await fetch(`${srv.url}/api/health`)).status, 200);
    assert.equal((await fetch(`${srv.url}/`)).status, 200);
    assert.equal(srv.proc.exitCode, null); // still running
  } finally { await srv.stop(); }
});

test('50 concurrent saves with the same revision: one 200, 49 409, no corruption', async () => {
  const srv = await spawnServer();
  try {
    const api = client(srv.url);
    const { cookie } = await login(srv.url, 'alice');
    const { project } = (await api.json('POST', '/api/projects', { name: 'Concurrency' }, cookie)).data;
    const pid = project.id;
    const rev = (await api.json('GET', `/api/projects/${pid}/files`, undefined, cookie)).data.revision;

    const reqs = Array.from({ length: 50 }, (_, i) =>
      api.request('PUT', `/api/projects/${pid}/files`,
        { revision: rev, files: { app: `v${i}`, css: `c${i}`, html: `h${i}` } }, cookie));
    const responses = await Promise.all(reqs);
    const statuses = responses.map(r => r.status);
    const winner = responses[statuses.indexOf(200)];
    const winnerBody = await winner.json();
    await Promise.all(responses.filter(r => r !== winner).map(r => r.arrayBuffer()));

    assert.equal(statuses.filter(s => s === 200).length, 1);
    assert.equal(statuses.filter(s => s === 409).length, 49);

    const after = (await api.json('GET', `/api/projects/${pid}/files`, undefined, cookie)).data;
    assert.equal(after.revision, rev + 1);
    // All three files come from the same winning request (no mixed save).
    assert.deepEqual(after.files, winnerBody.files);
    const n = after.files.app.slice(1);
    assert.deepEqual(after.files, { app: `v${n}`, css: `c${n}`, html: `h${n}` });
  } finally { await srv.stop(); }
});

test('two instances: chat, removal 1008, live-editing lock', async () => {
  const a = await spawnServer();
  const b = await spawnServer(); // same DATABASE_URL, different port
  const sockets = [];
  try {
    const apiA = client(a.url);
    const apiB = client(b.url);
    const memberId = await createUser('bob');
    const owner = await login(a.url, 'alice');
    // Sessions live in PostgreSQL: a cookie from A works on B.
    const member = await login(b.url, 'bob');
    assert.equal(await apiA.status('GET', '/api/me', undefined, member.cookie), 200);

    const { project } = (await apiA.json('POST', '/api/projects', { name: 'Scaled' }, owner.cookie)).data;
    const pid = project.id;
    assert.equal(await apiA.status('POST', `/api/projects/${pid}/members`, { username: 'bob', role: 'editor' }, owner.cookie), 201);

    // Chat sent on A arrives on B.
    const wsA = apiA.ws(`/ws/chat?projectId=${pid}`, owner.cookie);
    const wsB = apiB.ws(`/ws/chat?projectId=${pid}`, member.cookie);
    sockets.push(wsA, wsB);
    await waitFor(wsA, 'history');
    await waitFor(wsB, 'history');
    wsA.send(JSON.stringify({ type: 'chat', body: 'hello-from-A' }));
    const got = await waitFor(wsB, d => d.type === 'message' && d.message.body === 'hello-from-A');
    assert.equal(got.message.username, 'alice');

    // Removing the member via A closes their socket on B with 1008.
    const closed = waitClose(wsB);
    assert.equal(await apiA.status('DELETE', `/api/projects/${pid}/members/${memberId}`, undefined, owner.cookie), 200);
    assert.equal((await withTimeout(closed)).code, 1008);

    // A live-editing room open on A means B refuses a second copy
    // and refuses REST saves.
    const collabA = apiA.ws(`/ws/collab?projectId=${pid}&file=app`, owner.cookie);
    sockets.push(collabA);
    await waitFor(collabA, 'init');
    const collabB = apiB.ws(`/ws/collab?projectId=${pid}&file=app`, owner.cookie);
    sockets.push(collabB);
    assert.equal(await handshake(collabB), 409);

    const rev = (await apiB.json('GET', `/api/projects/${pid}/files`, undefined, owner.cookie)).data.revision;
    const put = await apiB.json('PUT', `/api/projects/${pid}/files`, { revision: rev, files: FILES }, owner.cookie);
    assert.equal(put.status, 409);
    assert.equal(put.data.code, 'LIVE_EDITING_ACTIVE');

    // Once the room closes, B can save again.
    collabA.close();
    await waitClose(collabA);
    let status;
    for (let i = 0; i < 20; i++) {
      status = await apiB.status('PUT', `/api/projects/${pid}/files`, { revision: rev, files: FILES }, owner.cookie);
      if (status === 200) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(status, 200);
  } finally {
    for (const ws of sockets) ws.terminate();
    await a.stop();
    await b.stop();
  }
});
