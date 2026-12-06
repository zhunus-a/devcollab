'use strict';

const { WebSocketServer, WebSocket } = require('ws');
const { getUser, sessionTokenHash } = require('./auth');
const { getAccess, checkConnections, rankOf, ROLE_RANK } = require('./access');
const realtime = require('./realtime');
const wsCommon = require('./ws-common');
const db = require('./db');

// Project chat. Any project member (viewer and up) may connect and read;
// only editors and up may post. Authorization is enforced:
//   - at the handshake (session + membership),
//   - on every post, inside the INSERT itself (so a revoked user cannot post
//     even a millisecond after revocation),
//   - immediately when permissions change or the session ends (realtime
//     events from any instance), and
//   - every 15 s for all connections in one batched query (safety net).

const RECHECK_MS = Number(process.env.WS_RECHECK_MS || 15000);

function attachChat(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8192 });
  const rooms = new Map(); // projectId -> Set<ws>

  function send(ws, data) {
    if (ws.readyState === WebSocket.OPEN) ws.send(typeof data === 'string' ? data : JSON.stringify(data));
  }

  // Serializes once, sends to every local connection in the project.
  function broadcastLocal(projectId, data) {
    const room = rooms.get(projectId);
    if (!room) return;
    const payload = JSON.stringify(data);
    for (const ws of room) send(ws, payload);
  }

  // Presence updates are coalesced so a burst of joins causes one broadcast.
  const presenceTimers = new Map();
  function presence(projectId) {
    if (presenceTimers.has(projectId)) return;
    const timer = setTimeout(() => {
      presenceTimers.delete(projectId);
      const room = rooms.get(projectId);
      if (!room) return;
      const users = new Map();
      for (const ws of room) {
        if (ws.readyState === WebSocket.OPEN) users.set(ws.user.id, ws.user.username);
      }
      broadcastLocal(projectId, { type: 'presence', users: [...users.values()] });
    }, 200);
    timer.unref();
    presenceTimers.set(projectId, timer);
  }

  // Re-checks the given connections against the database in one query.
  async function revalidate(sockets) {
    const list = sockets.filter(ws => ws.readyState === WebSocket.OPEN);
    if (!list.length) return;
    const results = await checkConnections(
      list.map(ws => ({ tokenHash: ws.tokenHash, projectId: ws.projectId }))
    );
    list.forEach((ws, i) => {
      const result = results[i];
      if (!result || result.userId !== ws.user.id || rankOf(result.role) < ROLE_RANK.viewer) {
        ws.close(1008, 'Access denied');
        return;
      }
      if (result.role !== ws.role) {
        ws.role = result.role;
        send(ws, { type: 'role', role: ws.role, canPost: rankOf(ws.role) >= ROLE_RANK.editor });
      }
    });
  }

  function socketsWhere(predicate) {
    return [...wss.clients].filter(predicate);
  }

  realtime.on('event', event => {
    if (!event || typeof event !== 'object') return;
    if (event.type === 'chat' && typeof event.projectId === 'string') {
      if (!rooms.has(event.projectId)) return;
      if (event.message) {
        broadcastLocal(event.projectId, { type: 'message', message: event.message });
      } else if (Number.isSafeInteger(event.messageId)) {
        // Message too large for a NOTIFY payload: fetch it.
        db.query(
          `SELECT m.*, u.username FROM chat_messages m JOIN users u ON u.id = m.user_id
           WHERE m.id = $1 AND m.project_id = $2`,
          [event.messageId, event.projectId]
        ).then(({ rows }) => {
          if (rows[0]) broadcastLocal(event.projectId, { type: 'message', message: rows[0] });
        }).catch(error => console.error('Chat fetch failed:', error.message));
      }
      return;
    }
    if (event.type === 'acl') {
      revalidate(socketsWhere(ws =>
        ws.projectId === event.projectId && (!event.userId || ws.user.id === event.userId)
      )).catch(error => console.error('Chat revalidation failed:', error.message));
    }
    if (event.type === 'session-revoked') {
      revalidate(socketsWhere(ws => ws.user.id === event.userId))
        .catch(error => console.error('Chat revalidation failed:', error.message));
    }
  });
  realtime.on('resync', () => {
    revalidate([...wss.clients]).catch(error => console.error('Chat revalidation failed:', error.message));
  });

  server.on('upgrade', async (req, socket, head) => {
    const onError = () => socket.destroy();
    socket.on('error', onError);

    try {
      const url = new URL(req.url, 'http://localhost');

      if (['/ws/meeting', '/ws/collab'].includes(url.pathname)) {
        socket.removeListener('error', onError);
        return;
      }
      if (url.pathname !== '/ws/chat') return wsCommon.reject(socket, '404 Not Found');

      const problem = wsCommon.precheck(req);
      if (problem) return wsCommon.reject(socket, problem);

      const user = await getUser(req);
      if (!user) return wsCommon.reject(socket, '401 Unauthorized');

      const projectId = url.searchParams.get('projectId');
      const projectAccess = await getAccess(projectId, user.id);
      // Members only. Public visibility does not grant chat access.
      if (!projectAccess || !projectAccess.isMember) return wsCommon.reject(socket, '403 Forbidden');

      if (socket.destroyed) return;
      socket.removeListener('error', onError);

      wss.handleUpgrade(req, socket, head, ws => {
        ws.user = user;
        ws.projectId = projectId;
        ws.tokenHash = sessionTokenHash(req);
        ws.role = projectAccess.role;
        wss.emit('connection', ws);
      });
    } catch (error) {
      console.error(error);
      wsCommon.reject(socket, db.isUnavailableError(error) ? '503 Service Unavailable' : '500 Internal Server Error');
    }
  });

  wss.on('connection', ws => {
    wsCommon.track(ws);
    ws.isAlive = true;
    if (!rooms.has(ws.projectId)) rooms.set(ws.projectId, new Set());
    rooms.get(ws.projectId).add(ws);

    ws.on('error', error => console.error('Chat socket error:', error.message));
    ws.on('pong', () => { ws.isAlive = true; });

    let queue = Promise.resolve();
    let lastMessage = 0;

    ws.on('message', (raw, isBinary) => {
      queue = queue.then(async () => {
        if (ws.readyState !== WebSocket.OPEN || isBinary) return;

        let data;
        try {
          data = JSON.parse(raw.toString());
        } catch {
          send(ws, { type: 'error', message: 'Invalid message' });
          return;
        }
        if (data?.type !== 'chat' || typeof data.body !== 'string') return;

        if (rankOf(ws.role) < ROLE_RANK.editor) {
          send(ws, { type: 'error', message: 'Viewers have read-only access and cannot post messages.' });
          return;
        }

        const body = data.body.trim();
        if (!body || body.length > 2000) {
          send(ws, { type: 'error', message: 'Message must be 1-2000 characters' });
          return;
        }
        if (Date.now() - lastMessage < 300) {
          send(ws, { type: 'error', message: 'Please send messages more slowly' });
          return;
        }
        lastMessage = Date.now();

        // The authorization check is part of the INSERT: a valid session and
        // an editor-or-higher role at this very moment.
        const { rows } = await db.query(
          `INSERT INTO chat_messages (project_id, user_id, body)
           SELECT p.id, s.user_id, $3
           FROM projects p
           JOIN sessions s ON s.token_hash = $4 AND s.user_id = $2 AND s.expires_at > now()
           LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = s.user_id
           WHERE p.id = $1
             AND (p.owner_id = s.user_id OR m.role IN ('admin', 'editor'))
           RETURNING *`,
          [ws.projectId, ws.user.id, body, ws.tokenHash]
        );

        if (!rows[0]) {
          await revalidate([ws]);
          if (ws.readyState === WebSocket.OPEN) {
            send(ws, { type: 'error', message: 'You no longer have permission to post here.' });
          }
          return;
        }

        const message = { ...rows[0], username: ws.user.username };
        const event = { type: 'chat', projectId: ws.projectId, message };
        if (Buffer.byteLength(JSON.stringify(event)) > realtime.MAX_NOTIFY_BYTES) {
          await realtime.publish({ type: 'chat', projectId: ws.projectId, messageId: message.id });
        } else {
          await realtime.publish(event);
        }
      }).catch(error => {
        console.error('Chat message failed:', error.message);
        send(ws, { type: 'error', message: 'Could not send message. Please retry.' });
      });
    });

    ws.on('close', () => {
      const room = rooms.get(ws.projectId);
      if (room) {
        room.delete(ws);
        if (!room.size) rooms.delete(ws.projectId);
      }
      presence(ws.projectId);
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
      send(ws, {
        type: 'history',
        messages: rows.reverse(),
        hasMore: rows.length === 100,
        role: ws.role,
        canPost: rankOf(ws.role) >= ROLE_RANK.editor,
      });
      presence(ws.projectId);
    })().catch(error => {
      console.error('Chat history failed:', error.message);
      ws.close(1011, 'Server error');
    });
  });

  // Liveness ping plus a batched permission re-check of every connection.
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
    revalidate(alive).catch(error => console.error('Chat revalidation failed:', error.message));
  }, RECHECK_MS);
  heartbeat.unref();

  server.on('close', () => {
    clearInterval(heartbeat);
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  });

  // projectId -> Map(userId -> { id, username }) for this instance.
  wss.onlineByProject = () => {
    const result = new Map();
    for (const [projectId, room] of rooms) {
      const users = new Map();
      for (const ws of room) {
        if (ws.readyState === WebSocket.OPEN) users.set(ws.user.id, { id: ws.user.id, username: ws.user.username });
      }
      if (users.size) result.set(projectId, users);
    }
    return result;
  };

  return wss;
}

module.exports = { attachChat };
