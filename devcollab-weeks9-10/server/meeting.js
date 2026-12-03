'use strict';

const { WebSocketServer, WebSocket } = require('ws');
const { randomUUID } = require('node:crypto');
const { getUser } = require('./auth');
const db = require('./db');

function attachMeeting(server) {

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 65536
  });

  function send(ws, data) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data));
    }
  }

  async function canAccess(projectId, userId) {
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
      await canAccess(ws.projectId, user.id);
  }

  function participant(ws) {
    return {
      id: ws.peerId,
      username: ws.user.username
    };
  }

  function room(projectId) {
    return [...wss.clients].filter(ws =>
      ws.projectId === projectId &&
      ws.readyState === WebSocket.OPEN &&
      ws.joined
    );
  }

  async function broadcast(projectId, data, exclude) {
    for (const ws of room(projectId)) {
      if (ws === exclude) continue;

      if (await authorized(ws)) {
        send(ws, data);
      } else {
        ws.close(1008, 'Access denied');
      }
    }
  }

  server.on('upgrade', async (req, socket, head) => {

    const url = new URL(req.url, 'http://localhost');

    if (url.pathname !== '/ws/meeting') return;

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

      if (!user) {
        return reject('401 Unauthorized');
      }

      if (!projectId ||
          !await canAccess(projectId, user.id)) {
        return reject('403 Forbidden');
      }

      if (socket.destroyed) return;

      socket.removeListener('error', onError);

      wss.handleUpgrade(req, socket, head, ws => {

        ws.peerId = randomUUID();
        ws.projectId = projectId;
        ws.user = user;
        ws.request = req;
        ws.joined = false;
        ws.isAlive = true;

        wss.emit('connection', ws);
      });

    } catch (error) {
      console.error(error);
      reject('500 Internal Server Error');
    }
  });

  wss.on('connection', ws => {

    ws.on('error', console.error);

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    let queue = Promise.resolve();
    let count = 0;
    let windowStart = Date.now();

    ws.on('message', (raw, isBinary) => {

      queue = queue.then(async () => {

        if (ws.readyState !== WebSocket.OPEN) return;
        if (isBinary) return;

        if (Date.now() - windowStart >= 1000) {
          count = 0;
          windowStart = Date.now();
        }

        if (++count > 100) {
          ws.close(1008, 'Rate limit exceeded');
          return;
        }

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

        // Join meeting

        if (data.type === 'join') {

          if (ws.joined) return;

          const existing = [];

          for (const peer of room(ws.projectId)) {
            if (await authorized(peer)) {
              existing.push(participant(peer));
            } else {
              peer.close(1008, 'Access denied');
            }
          }

          if (room(ws.projectId).length >= 6) {
            send(ws, {
              type: 'error',
              message: 'Meeting is full'
            });

            ws.close(1008, 'Meeting full');
            return;
          }

          ws.joined = true;

          ws.meetingStartedAt = Date.now();

          require('./activity').trackActivity(
            ws.projectId,
            ws.user.id,
            'meeting_join'
          ).catch(console.error);


          send(ws, {
            type: 'joined',
            self: participant(ws),
            participants: existing
          });

          await broadcast(
            ws.projectId,
            {
              type: 'participant-joined',
              participant: participant(ws)
            },
            ws
          );

          return;
        }

        if (!ws.joined) return;

        // WebRTC signaling

        if (data.type === 'signal') {

          if (typeof data.target !== 'string') return;

          const target = room(ws.projectId).find(
            peer => peer.peerId === data.target
          );

          if (!target || target === ws) return;

          if (!await authorized(target)) {
            target.close(1008, 'Access denied');
            return;
          }

          const signal = data.signal;

          if (!signal || typeof signal !== 'object') return;

          if (
            !['offer', 'answer', 'candidate']
              .includes(signal.type)
          ) return;

          send(target, {
            type: 'signal',
            from: participant(ws),
            signal
          });

          return;
        }

        // Camera and microphone status

        if (data.type === 'media-state') {

          await broadcast(
            ws.projectId,
            {
              type: 'media-state',
              id: ws.peerId,
              camera: data.camera === true,
              microphone: data.microphone === true,
              screen: data.screen === true
            },
            ws
          );
        }

      }).catch(error => {
        console.error(error);
        ws.close(1011, 'Server error');
      });
    });

    ws.on('close', () => {

      if (!ws.joined) return;

      const duration = Math.max(
        0,
        Math.round(
          (Date.now() - ws.meetingStartedAt) / 1000
        )
      );

      require('./activity').trackActivity(
        ws.projectId,
        ws.user.id,
        'meeting_leave',
        { duration_seconds: duration }
      ).catch(console.error);


      broadcast(ws.projectId, {
        type: 'participant-left',
        id: ws.peerId
      }).catch(console.error);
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

    wss.close();
  });

  return wss;
}

module.exports = { attachMeeting };
