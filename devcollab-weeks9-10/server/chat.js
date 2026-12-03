'use strict';

const { WebSocketServer, WebSocket } = require('ws');
const { getUser } = require('./auth');
const db = require('./db');

function attachChat(server) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 8192
  });

  function send(ws, data) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data));
    }
  }

  async function canAccess(projectId, userId) {
    const { rows } = await db.query(
      `SELECT id FROM projects
       WHERE id = $1 AND (
         owner_id = $2 OR EXISTS (
           SELECT 1 FROM project_members
           WHERE project_id = $1 AND user_id = $2
         )
       )`,
      [projectId, userId]
    );

    return rows.length > 0;
  }

  async function authorized(ws) {
    const user = await getUser(ws.request);

    return user &&
      user.id === ws.user.id &&
      await canAccess(ws.projectId, user.id);
  }

  async function broadcast(projectId, data) {
    for (const client of wss.clients) {
      if (client.projectId !== projectId) continue;
      if (client.readyState !== WebSocket.OPEN) continue;

      try {
        if (await authorized(client)) {
          send(client, data);
        } else {
          client.close(1008, 'Access denied');
        }
      } catch (error) {
        console.error(error);
        client.close(1011, 'Server error');
      }
    }
  }

  async function presence(projectId) {
    const users = new Map();

    for (const client of wss.clients) {
      if (client.projectId !== projectId) continue;
      if (client.readyState !== WebSocket.OPEN) continue;

      if (await authorized(client)) {
        users.set(client.user.id, client.user.username);
      } else {
        client.close(1008, 'Access denied');
      }
    }

    await broadcast(projectId, {
      type: 'presence',
      users: [...users.values()]
    });
  }

  server.on('upgrade', async (req, socket, head) => {
    const onError = () => socket.destroy();
    socket.on('error', onError);

    function reject(status) {
      socket.end(
        'HTTP/1.1 ' + status +
        '\r\nConnection: close\r\n\r\n'
      );
    }

    try {
      const url = new URL(req.url, 'http://localhost');

      if (['/ws/meeting', '/ws/collab'].includes(url.pathname)) {
        socket.removeListener('error', onError);
        return;
      }

      if (url.pathname !== '/ws/chat') {
        return reject('404 Not Found');
      }

      const origin = new URL(req.headers.origin || 'http://invalid');

      if (
        !['http:', 'https:'].includes(origin.protocol) ||
        origin.host !== req.headers.host
      ) {
        return reject('403 Forbidden');
      }

      const user = await getUser(req);
      const projectId = url.searchParams.get('projectId');

      if (!user) return reject('401 Unauthorized');

      if (!projectId || !await canAccess(projectId, user.id)) {
        return reject('403 Forbidden');
      }

      if (socket.destroyed) return;

      socket.removeListener('error', onError);

      wss.handleUpgrade(req, socket, head, ws => {
        ws.user = user;
        ws.projectId = projectId;
        ws.request = req;

        wss.emit('connection', ws);
      });

    } catch (error) {
      console.error(error);
      reject('500 Internal Server Error');
    }
  });

  wss.on('connection', ws => {
    ws.isAlive = true;

    ws.on('error', console.error);

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    let queue = Promise.resolve();
    let lastMessage = 0;

    ws.on('message', (raw, isBinary) => {
      queue = queue.then(async () => {
        if (ws.readyState !== WebSocket.OPEN) return;

        if (!await authorized(ws)) {
          ws.close(1008, 'Access denied');
          return;
        }

        if (isBinary) return;

        let data;

        try {
          data = JSON.parse(raw.toString());
        } catch {
          send(ws, { type: 'error', message: 'Invalid message' });
          return;
        }

        if (
          data?.type !== 'chat' ||
          typeof data.body !== 'string'
        ) return;

        const body = data.body.trim();

        if (!body || body.length > 2000) {
          send(ws, {
            type: 'error',
            message: 'Message must be 1-2000 characters'
          });
          return;
        }

        if (Date.now() - lastMessage < 300) {
          send(ws, {
            type: 'error',
            message: 'Please send messages more slowly'
          });
          return;
        }

        lastMessage = Date.now();

        const { rows } = await db.query(
          `INSERT INTO chat_messages
           (project_id, user_id, body)
           VALUES ($1, $2, $3)
           RETURNING *`,
          [ws.projectId, ws.user.id, body]
        );

        await broadcast(ws.projectId, {
          type: 'message',
          message: {
            ...rows[0],
            username: ws.user.username
          }
        });

      }).catch(error => {
        console.error(error);
        send(ws, {
          type: 'error',
          message: 'Could not send message'
        });
      });
    });

    ws.on('close', () => {
      presence(ws.projectId).catch(console.error);
    });

    (async () => {
      const { rows } = await db.query(
        `SELECT m.*, u.username
         FROM chat_messages m
         JOIN users u ON u.id = m.user_id
         WHERE m.project_id = $1
         ORDER BY m.id DESC
         LIMIT 100`,
        [ws.projectId]
      );

      if (!await authorized(ws)) {
        ws.close(1008, 'Access denied');
        return;
      }

      send(ws, {
        type: 'history',
        messages: rows.reverse()
      });

      await presence(ws.projectId);
    })().catch(error => {
      console.error(error);
      ws.close(1011, 'Server error');
    });
  });

  const heartbeat = setInterval(async () => {
    const projects = new Set();

    for (const ws of wss.clients) {
      try {
        projects.add(ws.projectId);

        if (!ws.isAlive) {
          ws.terminate();
          continue;
        }

        if (!await authorized(ws)) {
          ws.close(1008, 'Access denied');
          continue;
        }

        ws.isAlive = false;
        ws.ping();

      } catch (error) {
        console.error(error);
        ws.close(1011, 'Server error');
      }
    }

    for (const projectId of projects) {
      await presence(projectId).catch(console.error);
    }

  }, 15000);

  heartbeat.unref();

  server.on('close', () => {
    clearInterval(heartbeat);

    for (const ws of wss.clients) {
      ws.terminate();
    }

    wss.close();
  });

  return wss;
}

module.exports = { attachChat };
