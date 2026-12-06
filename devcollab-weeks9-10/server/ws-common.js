'use strict';
// Checks shared by the chat, meeting and live-editing WebSocket endpoints.

const { limiters, clientIp } = require('./rate-limit');

const MAX_CONNECTIONS = Number(process.env.MAX_WS_CONNECTIONS || 10000);
let open = 0;

// Rejects cross-site WebSocket hijacking: browsers always send Origin on
// WebSocket handshakes, and it must match the host the page was served from.
function originAllowed(req) {
  try {
    const origin = new URL(req.headers.origin || 'http://invalid');
    return ['http:', 'https:'].includes(origin.protocol) &&
      origin.host === req.headers.host;
  } catch {
    return false;
  }
}

// Returns an HTTP status line to reject the handshake with, or null.
function precheck(req) {
  if (!originAllowed(req)) return '403 Forbidden';
  if (!limiters.wsConnect.hit(clientIp(req)).allowed) return '429 Too Many Requests';
  if (open >= MAX_CONNECTIONS) return '503 Service Unavailable';
  return null;
}

function reject(socket, status) {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

// Counts open connections for the instance-wide cap.
function track(ws) {
  open++;
  ws.once('close', () => { open--; });
}

module.exports = {
  originAllowed,
  precheck,
  reject,
  track,
  openConnections: () => open,
};
