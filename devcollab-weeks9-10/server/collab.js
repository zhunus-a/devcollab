'use strict';

const Y = require('yjs');
const { WebSocketServer, WebSocket } = require('ws');
const { randomUUID } = require('node:crypto');
const { getUser, sessionTokenHash } = require('./auth');
const { getAccess, checkConnections, rankOf, ROLE_RANK } = require('./access');
const realtime = require('./realtime');
const wsCommon = require('./ws-common');
const db = require('./db');

// Live collaborative editing (Yjs). Editors, admins and the owner only;
// viewers and non-members are refused at the handshake.
//
// Every document update is authorized and persisted by a single SQL
// statement, so a user whose role was just downgraded or whose session ended
// cannot change the file any more – not even before the realtime event that
// closes their connection arrives.
//
// A room (project + file) lives on one instance. Rooms are registered in the
// live_rooms table: other instances refuse to open a second copy (which
// would diverge) and REST saves are blocked while any room is active.
// Route /ws/collab by projectId at the load balancer so this never happens.

const RECHECK_MS = Number(process.env.WS_RECHECK_MS || 15000);
const ROOM_TTL_SECONDS = 45;
const MAX_FILE_LENGTH = 15000;

function attachCollab(server) {

  const wss = new WebSocketServer({ noServer: true, maxPayload: 262144 });
  const rooms = new Map(); // key -> Promise<room>
  const colors = ['#a78bfa', '#22d3ee', '#4ade80', '#f59e0b', '#f472b6', '#60a5fa'];

  function send(ws, data) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(typeof data === 'string' ? data : JSON.stringify(data));
    }
  }

  function broadcast(room, data, exclude) {
    const payload = JSON.stringify(data);
    for (const ws of room.clients) {
      if (ws !== exclude) send(ws, payload);
    }
  }

  async function revalidate(sockets) {
    const list = sockets.filter(ws => ws.readyState === WebSocket.OPEN);
    if (!list.length) return;
    const results = await checkConnections(
      list.map(ws => ({ tokenHash: ws.tokenHash, projectId: ws.projectId }))
    );
    list.forEach((ws, i) => {
      const result = results[i];
      if (!result || result.userId !== ws.user.id || rankOf(result.role) < ROLE_RANK.editor) {
        ws.close(1008, 'Access denied');
      }
    });
  }

  function onRevalidateError(error) {
    console.error('Collab revalidation failed:', error.message);
  }

  realtime.on('event', event => {
    if (event?.type === 'acl') {
      revalidate([...wss.clients].filter(ws =>
        ws.projectId === event.projectId && (!event.userId || ws.user.id === event.userId)
      )).catch(onRevalidateError);
    } else if (event?.type === 'session-revoked') {
      revalidate([...wss.clients].filter(ws => ws.user.id === event.userId)).catch(onRevalidateError);
    }
  });
  realtime.on('resync', () => revalidate([...wss.clients]).catch(onRevalidateError));

  // Authorizes and saves one document state atomically. Returns false if
  // the user may no longer edit this project.
  async function persistDocument(ws, content) {
    const { rows } = await db.query(`
      WITH auth AS (
        SELECT p.id
        FROM projects p
        JOIN sessions s
          ON s.token_hash = $4 AND s.user_id = $5 AND s.expires_at > now()
        LEFT JOIN project_members m
          ON m.project_id = p.id AND m.user_id = s.user_id
        WHERE p.id = $1
          AND (p.owner_id = s.user_id OR m.role IN ('admin', 'editor'))
        FOR UPDATE OF p
      ),
      saved AS (
        INSERT INTO project_files (project_id, filename, content, updated_at)
        SELECT id, $2, $3, now() FROM auth
        ON CONFLICT (project_id, filename)
        DO UPDATE SET content = EXCLUDED.content, updated_at = now()
        WHERE project_files.content IS DISTINCT FROM EXCLUDED.content
        RETURNING project_id
      ),
      bumped AS (
        UPDATE projects SET files_revision = files_revision + 1
        WHERE id IN (SELECT project_id FROM saved)
        RETURNING id
      ),
      tracked AS (
        INSERT INTO activity_events (project_id, user_id, event_type, metadata)
        SELECT project_id, $5, 'live_edit', jsonb_build_object('filename', $2::text)
        FROM saved
        RETURNING id
      )
      SELECT EXISTS (SELECT 1 FROM auth) AS authorized,
             (SELECT count(*) FROM bumped) AS bumped,
             (SELECT count(*) FROM tracked) AS tracked
    `, [ws.projectId, ws.file, content, ws.tokenHash, ws.user.id]);

    return rows[0].authorized;
  }

  async function registerRoom(projectId, file) {
    // Refuse if another live instance already hosts this room.
    const { rows } = await db.query(`
      INSERT INTO live_rooms (project_id, filename, instance_id, expires_at)
      SELECT $1, $2, $3, now() + make_interval(secs => $4)
      WHERE NOT EXISTS (
        SELECT 1 FROM live_rooms
        WHERE project_id = $1 AND filename = $2
          AND instance_id <> $3 AND expires_at > now()
      )
      ON CONFLICT (project_id, filename, instance_id)
      DO UPDATE SET expires_at = EXCLUDED.expires_at
      RETURNING project_id
    `, [projectId, file, realtime.instanceId, ROOM_TTL_SECONDS]);
    return rows.length > 0;
  }

  function unregisterRoom(projectId, file) {
    db.query(
      'DELETE FROM live_rooms WHERE project_id = $1 AND filename = $2 AND instance_id = $3',
      [projectId, file, realtime.instanceId]
    ).catch(error => console.error('Could not unregister live room:', error.message));
  }

  function getRoom(projectId, file) {
    const key = JSON.stringify([projectId, file]);

    if (!rooms.has(key)) {
      const loading = (async () => {
        if (!await registerRoom(projectId, file)) {
          const error = new Error('Room hosted by another instance');
          error.status = 409;
          throw error;
        }

        const { rows } = await db.query(
          'SELECT content FROM project_files WHERE project_id = $1 AND filename = $2',
          [projectId, file]
        );

        const doc = new Y.Doc();
        const text = doc.getText('code');
        if (rows[0]?.content) text.insert(0, rows[0].content);

        return { key, projectId, file, doc, text, clients: new Set(), queue: Promise.resolve() };
      })();

      rooms.set(key, loading);
      loading.catch(() => rooms.delete(key));
    }

    return rooms.get(key);
  }

  function identity(ws) {
    return { id: ws.peerId, username: ws.user.username, color: ws.color };
  }

  function presence(room) {
    const users = [];
    for (const ws of room.clients) {
      if (ws.readyState === WebSocket.OPEN) users.push(identity(ws));
    }
    broadcast(room, { type: 'presence', users });
  }

  server.on('upgrade', async (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/ws/collab') return;

    const onError = () => socket.destroy();
    socket.on('error', onError);
    const reject = status => wsCommon.reject(socket, status);

    try {
      const problem = wsCommon.precheck(req);
      if (problem) return reject(problem);

      const user = await getUser(req);
      const projectId = url.searchParams.get('projectId');
      const file = url.searchParams.get('file');

      if (!user) return reject('401 Unauthorized');
      if (!['app', 'css', 'html'].includes(file)) return reject('400 Bad Request');

      const projectAccess = await getAccess(projectId, user.id);
      if (!projectAccess || !projectAccess.canEdit) return reject('403 Forbidden');

      const room = await getRoom(projectId, file);

      if (socket.destroyed) return;
      socket.removeListener('error', onError);

      wss.handleUpgrade(req, socket, head, ws => {
        ws.user = user;
        ws.tokenHash = sessionTokenHash(req);
        ws.projectId = projectId;
        ws.file = file;
        ws.room = room;
        ws.peerId = randomUUID();
        ws.color = colors[room.clients.size % colors.length];
        ws.isAlive = true;
        wss.emit('connection', ws);
      });

    } catch (error) {
      if (error.status === 409) return reject('409 Conflict');
      console.error(error);
      reject(db.isUnavailableError(error) ? '503 Service Unavailable' : '500 Internal Server Error');
    }
  });

  wss.on('connection', ws => {
    wsCommon.track(ws);
    const room = ws.room;
    room.clients.add(ws);

    require('./activity').trackActivity(
      ws.projectId, ws.user.id, 'live_join', { filename: ws.file }
    ).catch(error => console.error('Activity tracking failed:', error.message));

    ws.on('error', error => console.error('Collab socket error:', error.message));
    ws.on('pong', () => { ws.isAlive = true; });

    send(ws, {
      type: 'init',
      self: identity(ws),
      update: Buffer.from(Y.encodeStateAsUpdate(room.doc)).toString('base64')
    });

    presence(room);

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

        let data;
        try {
          data = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (!data || typeof data !== 'object') return;

        if (data.type === 'update') {
          if (typeof data.update !== 'string') return;
          const update = Buffer.from(data.update, 'base64');
          if (!update.length) return;

          const candidate = new Y.Doc();
          try {
            Y.applyUpdate(candidate, Y.encodeStateAsUpdate(room.doc));
            Y.applyUpdate(candidate, update);

            if (candidate.getText('code').length > MAX_FILE_LENGTH) {
              send(ws, { type: 'error', message: 'File exceeds 15000 characters' });
              ws.close(1008, 'File too large');
              return;
            }

            // Persist first: the shared document only changes if the save
            // (including its permission check) succeeded.
            if (!await persistDocument(ws, candidate.getText('code').toString())) {
              ws.close(1008, 'Access denied');
              return;
            }

            Y.applyUpdate(room.doc, update);
            broadcast(room, { type: 'update', update: data.update }, ws);
            send(ws, { type: 'ack' });
          } finally {
            candidate.destroy();
          }
          return;
        }

        if (data.type === 'cursor') {
          if (!Number.isSafeInteger(data.line) || !Number.isSafeInteger(data.column)) return;
          if (data.line < 1 || data.line > 15001 || data.column < 1 || data.column > 15001) return;
          broadcast(room, { type: 'cursor', user: identity(ws), line: data.line, column: data.column }, ws);
        }
      }).catch(error => {
        console.error('Collab update failed:', error.message);
        // The update was not saved; the client reconnects and resyncs.
        ws.close(1011, 'Collaboration error');
      });
    });

    ws.on('close', () => {
      room.clients.delete(ws);

      room.queue = room.queue.then(() => {
        if (room.clients.size === 0 && rooms.has(room.key)) {
          rooms.delete(room.key);
          room.doc.destroy();
          unregisterRoom(room.projectId, room.file);
        }
      }).catch(console.error);

      broadcast(room, { type: 'participant-left', id: ws.peerId });
      presence(room);
    });
  });

  const heartbeat = setInterval(() => {
    const alive = [];
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
      alive.push(ws);
    }
    revalidate(alive).catch(onRevalidateError);

    // Keep this instance's rooms registered.
    for (const pending of rooms.values()) {
      pending.then(room => registerRoom(room.projectId, room.file))
        .catch(() => {});
    }
  }, RECHECK_MS);
  heartbeat.unref();

  server.on('close', () => {
    clearInterval(heartbeat);
    for (const ws of wss.clients) ws.terminate();
    for (const pending of rooms.values()) {
      pending.then(room => {
        room.doc.destroy();
        unregisterRoom(room.projectId, room.file);
      }).catch(() => {});
    }
    rooms.clear();
    wss.close();
  });

  // Is live editing active for this project on any instance?
  wss.hasActiveProject = async (projectId, client = db) => {
    for (const key of rooms.keys()) {
      if (JSON.parse(key)[0] === projectId) return true;
    }
    const { rows } = await client.query(
      'SELECT 1 FROM live_rooms WHERE project_id = $1 AND expires_at > now() LIMIT 1',
      [projectId]
    );
    return rows.length > 0;
  };

  return wss;
}

module.exports = { attachCollab };
