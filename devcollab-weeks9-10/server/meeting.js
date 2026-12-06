'use strict';

const { WebSocketServer, WebSocket } = require('ws');
const { randomUUID } = require('node:crypto');
const { getUser, sessionTokenHash } = require('./auth');
const { getAccess, checkConnections, rankOf, ROLE_RANK } = require('./access');
const realtime = require('./realtime');
const wsCommon = require('./ws-common');
const db = require('./db');

// WebRTC signaling for project meetings. Project members (viewer and up) may
// join; audio/video does not modify project data. Connections are dropped as
// soon as membership or the session is revoked (realtime events), and all
// connections are re-checked in one query every 15 s.
//
// Peers in one meeting must reach the same instance: route /ws/meeting by
// projectId at the load balancer (see docs/SCALABILITY_AND_SECURITY.md).

const RECHECK_MS = Number(process.env.WS_RECHECK_MS || 15000);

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
      }
    });
  }

  function onRevalidateError(error) {
    console.error('Meeting revalidation failed:', error.message);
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
      if (ws !== exclude) send(ws, data);
    }
  }

  server.on('upgrade', async (req, socket, head) => {

    const url = new URL(req.url, 'http://localhost');

    if (url.pathname !== '/ws/meeting') return;

    const onError = () => socket.destroy();

    socket.on('error', onError);

    const reject = status => wsCommon.reject(socket, status);

    try {
      const problem = wsCommon.precheck(req);
      if (problem) return reject(problem);

      const user = await getUser(req);
      const projectId = url.searchParams.get('projectId');

      if (!user) {
        return reject('401 Unauthorized');
      }

      const projectAccess = await getAccess(projectId, user.id);

      if (!projectAccess || !projectAccess.isMember) {
        return reject('403 Forbidden');
      }

      if (socket.destroyed) return;

      socket.removeListener('error', onError);

      wss.handleUpgrade(req, socket, head, ws => {

        ws.peerId = randomUUID();
        ws.projectId = projectId;
        ws.user = user;
        ws.tokenHash = sessionTokenHash(req);
        ws.joined = false;
        ws.isAlive = true;

        wss.emit('connection', ws);
      });

    } catch (error) {
      console.error(error);
      reject(db.isUnavailableError(error) ? '503 Service Unavailable' : '500 Internal Server Error');
    }
  });

  wss.on('connection', ws => {

    wsCommon.track(ws);
    ws.on('error', error => console.error('Meeting socket error:', error.message));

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
            existing.push(participant(peer));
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
  }, RECHECK_MS);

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
