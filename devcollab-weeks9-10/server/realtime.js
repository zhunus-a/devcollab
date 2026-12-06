'use strict';
// Cross-instance event bus built on PostgreSQL LISTEN/NOTIFY, so several
// application instances behind a load balancer can share:
//   - permission changes   { type: 'acl', projectId, userId? }
//   - session revocations  { type: 'session-revoked', userId }
//   - chat messages        { type: 'chat', projectId, message | messageId }
//
// Every instance (including the sender) receives each event through its
// listener connection. If the listener is down, events are delivered locally
// only and a 'resync' is emitted after reconnecting, so WebSocket handlers
// re-validate every connection from the database.

const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const db = require('./db');

const CHANNEL = 'devcollab_events';
const MAX_NOTIFY_BYTES = 7900; // PostgreSQL limit is 8000 bytes

const bus = new EventEmitter();
bus.setMaxListeners(50);
bus.instanceId = process.env.INSTANCE_ID || randomUUID();

let listener = null;
let listening = false;
let stopped = true;
let retryTimer = null;
let retryDelay = 500;

async function connect() {
  if (stopped) return;
  const client = new Client({
    connectionString: db.connectionString,
    application_name: 'devcollab-listener',
  });
  listener = client;

  client.on('notification', message => {
    if (message.channel !== CHANNEL) return;
    try {
      bus.emit('event', JSON.parse(message.payload));
    } catch (error) {
      console.error('Invalid realtime event:', error.message);
    }
  });

  const onLost = error => {
    if (listener !== client) return;
    if (error) console.error('Realtime listener lost:', error.message);
    listening = false;
    listener = null;
    client.removeAllListeners('end');
    client.end().catch(() => {});
    scheduleReconnect();
  };
  client.on('error', onLost);
  client.on('end', () => onLost());

  try {
    await client.connect();
    await client.query(`LISTEN ${CHANNEL}`);
    if (listener !== client) return;
    const wasRetrying = retryDelay > 500;
    listening = true;
    retryDelay = 500;
    // Something may have changed while we were not listening.
    if (wasRetrying) bus.emit('resync');
  } catch (error) {
    onLost(error);
  }
}

function scheduleReconnect() {
  if (stopped || retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    connect();
  }, retryDelay);
  retryTimer.unref();
  retryDelay = Math.min(retryDelay * 2, 10000);
}

function start() {
  if (!stopped) return;
  stopped = false;
  connect();
}

async function stop() {
  stopped = true;
  listening = false;
  clearTimeout(retryTimer);
  retryTimer = null;
  const client = listener;
  listener = null;
  if (client) {
    client.removeAllListeners('end');
    await client.end().catch(() => {});
  }
}

// Publishes an event to all instances. Never throws: a failed publish falls
// back to local delivery (other instances catch up on their next re-check).
async function publish(event) {
  const payload = JSON.stringify(event);
  if (listening && Buffer.byteLength(payload) <= MAX_NOTIFY_BYTES) {
    try {
      await db.query('SELECT pg_notify($1, $2)', [CHANNEL, payload]);
      return;
    } catch (error) {
      console.error('Realtime publish failed:', error.message);
    }
  }
  bus.emit('event', event);
}

bus.start = start;
bus.stop = stop;
bus.publish = publish;
bus.MAX_NOTIFY_BYTES = MAX_NOTIFY_BYTES;
bus.isListening = () => listening;

module.exports = bus;
