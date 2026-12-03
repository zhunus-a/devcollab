'use strict';

require('./test-db');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const { server, db } = require('../server/index');

test('WebSocket chat, permissions, persistence and active sessions', {
  timeout: 15000
}, async t => {

  const sockets = [];

  t.after(async () => {
    for (const ws of sockets) ws.terminate();

    if (server.listening) {
      await new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
    }

    await db.pool.end();
  });

  await db.query(`
    TRUNCATE users, projects
    RESTART IDENTITY CASCADE
  `);

  await new Promise(resolve => {
    server.listen(0, '127.0.0.1', resolve);
  });

  const origin = `http://127.0.0.1:${server.address().port}`;

  async function request(method, path, body, cookie) {
    const headers = {
      'Content-Type': 'application/json'
    };

    if (cookie) headers.Cookie = cookie;

    return fetch(origin + path, {
      method,
      headers,
      body: body === undefined
        ? undefined
        : JSON.stringify(body)
    });
  }

  async function login(username) {
    const credentials = {
      username,
      password: 'Password123!'
    };

    assert.equal(
      (await request(
        'POST', '/api/auth/register', credentials
      )).status,
      201
    );

    const response = await request(
      'POST', '/api/auth/login', credentials
    );

    assert.equal(response.status, 200);

    return response.headers
      .get('set-cookie')
      .split(';')[0];
  }

  const owner = await login('chatowner');
  const member = await login('chatmember');
  const stranger = await login('chatstranger');

  const created = await request(
    'POST',
    '/api/projects',
    {
      name: 'Chat Test Project',
      visibility: 'private'
    },
    owner
  );

  assert.equal(created.status, 201);

  const { project } = await created.json();

  assert.equal(
    (await request(
      'POST',
      `/api/projects/${project.id}/members`,
      { username: 'chatmember' },
      owner
    )).status,
    201
  );

  function connect(cookie, customOrigin = origin) {
    const headers = { Origin: customOrigin };

    if (cookie) headers.Cookie = cookie;

    const ws = new WebSocket(
      origin.replace('http:', 'ws:') +
      '/ws/chat?projectId=' + project.id,
      { headers }
    );

    sockets.push(ws);
    ws.on('error', () => {});

    return ws;
  }

  function rejected(cookie, customOrigin) {
    return new Promise((resolve, reject) => {
      const ws = connect(cookie, customOrigin);

      ws.once('unexpected-response', (_, response) => {
        response.resume();
        resolve(response.statusCode);
      });

      ws.once('open', () => {
        ws.terminate();
        reject(new Error('Unauthorized connection accepted'));
      });

      ws.once('error', reject);
    });
  }

  assert.equal(await rejected(null), 401);
  assert.equal(await rejected(stranger), 403);

  assert.equal(
    await rejected(owner, 'http://example.invalid'),
    403
  );

  function waitFor(ws, type) {
    return new Promise((resolve, reject) => {

      const timer = setTimeout(() => {
        ws.off('message', handler);
        reject(new Error('Timeout waiting for ' + type));
      }, 4000);

      function handler(raw) {
        const data = JSON.parse(raw.toString());

        if (data.type === type) {
          clearTimeout(timer);
          ws.off('message', handler);
          resolve(data);
        }
      }

      ws.on('message', handler);
    });
  }

  const a = connect(owner);
  await waitFor(a, 'history');

  const b = connect(member);
  await waitFor(b, 'history');

  const receivedA = waitFor(a, 'message');
  const receivedB = waitFor(b, 'message');

  a.send(JSON.stringify({
    type: 'chat',
    body: 'Hello from owner'
  }));

  assert.equal(
    (await receivedA).message.body,
    'Hello from owner'
  );

  assert.equal(
    (await receivedB).message.body,
    'Hello from owner'
  );

  const { rows } = await db.query(
    'SELECT body FROM chat_messages WHERE project_id = $1',
    [project.id]
  );

  assert.equal(rows.length, 1);
  assert.equal(rows[0].body, 'Hello from owner');

  const sessionResponse = await request(
    'GET', '/api/sessions/active', undefined, owner
  );

  assert.equal(sessionResponse.status, 200);

  const { sessions } = await sessionResponse.json();

  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].online, 2);

  const outsiderResponse = await request(
    'GET', '/api/sessions/active', undefined, stranger
  );

  assert.equal(outsiderResponse.status, 200);
  assert.deepEqual(
    (await outsiderResponse.json()).sessions,
    []
  );

  const reconnect = connect(member);
  const history = await waitFor(reconnect, 'history');

  assert.equal(history.messages.length, 1);

  assert.equal(
    history.messages[0].body,
    'Hello from owner'
  );
});
