'use strict';

const Y = require('yjs');
const { WebSocketServer, WebSocket } = require('ws');
const { randomUUID } = require('node:crypto');
const { getUser } = require('./auth');
const db = require('./db');

function attachCollab(server) {

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 262144
  });

  const rooms = new Map();

  const colors = [
    '#a78bfa',
    '#22d3ee',
    '#4ade80',
    '#f59e0b',
    '#f472b6',
    '#60a5fa'
  ];

  function send(ws, data) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data));
    }
  }

  async function canEdit(projectId, userId) {
    const { rows } = await db.query(`
      SELECT id FROM projects
      WHERE id = $1 AND (
        owner_id = $2 OR EXISTS (
          SELECT 1 FROM project_members
          WHERE project_id = $1
          AND user_id = $2
        )
      )
    `, [projectId, userId]);

    return rows.length > 0;
  }

  async function authorized(ws) {
    const user = await getUser(ws.request);

    return user &&
      user.id === ws.user.id &&
      await canEdit(ws.projectId, user.id);
  }

  async function broadcast(room, data, exclude) {
    for (const ws of room.clients) {
      if (ws === exclude) continue;
      if (ws.readyState !== WebSocket.OPEN) continue;

      if (await authorized(ws)) {
        send(ws, data);
      } else {
        ws.close(1008, 'Access denied');
      }
    }
  }


  async function persistDocument(ws, content) {
    const client = await db.pool.connect();

    try {
      await client.query('BEGIN');

      const { rows } = await client.query(`
        SELECT owner_id FROM projects
        WHERE id = $1
        FOR UPDATE
      `, [ws.projectId]);

      if (!rows.length) {
        throw new Error('Project not found');
      }

      const members = await client.query(`
        SELECT user_id FROM project_members
        WHERE project_id = $1 AND user_id = $2
      `, [ws.projectId, ws.user.id]);

      if (
        rows[0].owner_id !== ws.user.id &&
        !members.rows.length
      ) {
        throw new Error('Access denied');
      }

      const saved = await client.query(`
        INSERT INTO project_files
          (project_id, filename, content, updated_at)
        VALUES ($1, $2, $3, now())
        ON CONFLICT (project_id, filename)
        DO UPDATE SET
          content = EXCLUDED.content,
          updated_at = now()
        WHERE project_files.content IS DISTINCT FROM
          EXCLUDED.content
        RETURNING filename
      `, [ws.projectId, ws.file, content]);

      if (saved.rowCount > 0) {

        await require('./activity').trackActivity(
          ws.projectId,
          ws.user.id,
          'live_edit',
          { filename: ws.file },
          client
        );

        await client.query(`
          UPDATE projects
          SET files_revision = files_revision + 1
          WHERE id = $1
        `, [ws.projectId]);
      }

      await client.query('COMMIT');

    } catch (error) {
      await client.query('ROLLBACK');
      throw error;

    } finally {
      client.release();
    }
  }

  async function getRoom(projectId, file) {
    const key = JSON.stringify([projectId, file]);

    if (!rooms.has(key)) {

      const loading = (async () => {
        const { rows } = await db.query(`
          SELECT content FROM project_files
          WHERE project_id = $1
          AND filename = $2
        `, [projectId, file]);

        const doc = new Y.Doc();
        const text = doc.getText('code');

        if (rows[0]?.content) {
          text.insert(0, rows[0].content);
        }

        return {
          key,
          doc,
          text,
          clients: new Set(),
          queue: Promise.resolve()
        };
      })();

      rooms.set(key, loading);

      loading.catch(() => rooms.delete(key));
    }

    return rooms.get(key);
  }

  function identity(ws) {
    return {
      id: ws.peerId,
      username: ws.user.username,
      color: ws.color
    };
  }

  async function presence(room) {
    const users = [];

    for (const ws of room.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;

      if (await authorized(ws)) {
        users.push(identity(ws));
      } else {
        ws.close(1008, 'Access denied');
      }
    }

    await broadcast(room, {
      type: 'presence',
      users
    });
  }

  server.on('upgrade', async (req, socket, head) => {

    const url = new URL(req.url, 'http://localhost');

    if (url.pathname !== '/ws/collab') return;

    const onError = () => socket.destroy();

    socket.on('error', onError);

    function reject(status) {
      socket.end(
        'HTTP/1.1 ' + status +
        '\r\nConnection: close\r\n\r\n'
      );
    }

    try {
      const origin = new URL(
        req.headers.origin || 'http://invalid'
      );

      if (
        !['http:', 'https:'].includes(origin.protocol) ||
        origin.host !== req.headers.host
      ) {
        return reject('403 Forbidden');
      }

      const user = await getUser(req);

      const projectId = url.searchParams.get('projectId');
      const file = url.searchParams.get('file');

      if (!user) {
        return reject('401 Unauthorized');
      }

      if (!['app', 'css', 'html'].includes(file)) {
        return reject('400 Bad Request');
      }

      if (!projectId ||
          !await canEdit(projectId, user.id)) {
        return reject('403 Forbidden');
      }

      const room = await getRoom(projectId, file);

      if (socket.destroyed) return;

      socket.removeListener('error', onError);

      wss.handleUpgrade(req, socket, head, ws => {

        ws.user = user;
        ws.request = req;
        ws.projectId = projectId;
        ws.file = file;
        ws.room = room;
        ws.peerId = randomUUID();
        ws.color = colors[room.clients.size % colors.length];
        ws.isAlive = true;

        wss.emit('connection', ws);
      });

    } catch (error) {
      console.error(error);
      reject('500 Internal Server Error');
    }
  });

  wss.on('connection', ws => {

    const room = ws.room;

    room.clients.add(ws);

    require('./activity').trackActivity(
      ws.projectId,
      ws.user.id,
      'live_join',
      { filename: ws.file }
    ).catch(console.error);


    ws.on('error', console.error);

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    send(ws, {
      type: 'init',
      self: identity(ws),
      update: Buffer.from(
        Y.encodeStateAsUpdate(room.doc)
      ).toString('base64')
    });

    presence(room).catch(console.error);

    let count = 0;
    let windowStart = Date.now();

    ws.on('message', (raw, isBinary) => {

      if (isBinary) return;

      if (Date.now() - windowStart >= 1000) {
        count = 0;
        windowStart = Date.now();
      }

      if (++count > 100) {
        ws.close(1008, 'Rate limit exceeded');
        return;
      }

      room.queue = room.queue.then(async () => {

        if (ws.readyState !== WebSocket.OPEN) return;

        if (!await authorized(ws)) {
          ws.close(1008, 'Access denied');
          return;
        }

        let data;

        try {
          data = JSON.parse(raw.toString());
        } catch {
          return;
        }

        if (!data || typeof data !== 'object') return;

        // Shared document update

        if (data.type === 'update') {

          if (typeof data.update !== 'string') return;

          const update = Buffer.from(
            data.update, 'base64'
          );

          if (!update.length) return;

          const candidate = new Y.Doc();

          try {
            Y.applyUpdate(
              candidate,
              Y.encodeStateAsUpdate(room.doc)
            );

            Y.applyUpdate(candidate, update);

            if (candidate.getText('code').length > 15000) {

              send(ws, {
                type: 'error',
                message: 'File exceeds 15000 characters'
              });

              ws.close(1008, 'File too large');
              return;
            }

            await persistDocument(
              ws,
              candidate.getText('code').toString()
            );

            Y.applyUpdate(room.doc, update);

            await broadcast(room, {
              type: 'update',
              update: data.update
            }, ws);

            send(ws, { type: 'ack' });

          } finally {
            candidate.destroy();
          }

          return;
        }

        // Remote cursor position

        if (data.type === 'cursor') {

          if (!Number.isSafeInteger(data.line) ||
              !Number.isSafeInteger(data.column)) return;

          if (data.line < 1 || data.line > 15001 ||
              data.column < 1 || data.column > 15001) return;

          await broadcast(room, {
            type: 'cursor',
            user: identity(ws),
            line: data.line,
            column: data.column
          }, ws);
        }

      }).catch(error => {
        console.error(error);
        ws.close(1011, 'Collaboration error');
      });
    });

    ws.on('close', () => {

      room.clients.delete(ws);

      room.queue = room.queue.then(() => {
        if (room.clients.size === 0) {
          rooms.delete(room.key);
          room.doc.destroy();
        }
      }).catch(console.error);


      broadcast(room, {
        type: 'participant-left',
        id: ws.peerId
      }).catch(console.error);

      presence(room).catch(console.error);
    });
  });

  const heartbeat = setInterval(async () => {

    for (const ws of wss.clients) {
      try {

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

  }, 15000);

  heartbeat.unref();

  server.on('close', () => {

    clearInterval(heartbeat);

    for (const ws of wss.clients) {
      ws.terminate();
    }

    for (const pending of rooms.values()) {
      pending.then(room => room.doc.destroy())
        .catch(console.error);
    }

    rooms.clear();
    wss.close();
  });


  wss.hasActiveProject = projectId => {
    return [...rooms.keys()].some(key =>
      JSON.parse(key)[0] === projectId
    );
  };

  return wss;
}

module.exports = { attachCollab };
