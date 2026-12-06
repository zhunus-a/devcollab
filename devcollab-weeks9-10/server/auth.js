'use strict';
const { scrypt, randomBytes, timingSafeEqual, createHash } = require('node:crypto');
const { promisify } = require('node:util');
const db = require('./db');

const scryptAsync = promisify(scrypt);

// ---------- Passwords ----------
// Asynchronous scrypt runs on libuv's thread pool. The previous scryptSync
// blocked the event loop for every login/registration, which stalled all
// other requests and WebSocket traffic under load.

async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, 64);
  return salt.toString('hex') + ':' + hash.toString('hex');
}

async function verifyPassword(password, stored) {
  const [saltHex, hashHex] = String(stored || '').split(':');
  if (!saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const hash = await scryptAsync(password, Buffer.from(saltHex, 'hex'), expected.length || 64);
  return expected.length === hash.length && timingSafeEqual(hash, expected);
}

// Used when the username does not exist, so a failed login takes the same
// time either way and does not reveal which usernames are registered.
const DUMMY_HASH = '00'.repeat(16) + ':' + '00'.repeat(64);

// ---------- Sessions ----------
// Sessions live in PostgreSQL so every application instance accepts the
// same cookie and a logout or expiry takes effect everywhere immediately.
// The cookie holds a random 256-bit token; only its SHA-256 is stored.

const SESSION_SECONDS = 7 * 24 * 60 * 60; // one week
const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

async function createSession(userId) {
  const token = randomBytes(32).toString('hex');
  await db.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at)
     VALUES ($1, $2, now() + make_interval(secs => $3))`,
    [hashToken(token), userId, SESSION_SECONDS]
  );
  return token;
}

// Returns the user id of the destroyed session (or null).
async function destroySession(token) {
  if (!TOKEN_PATTERN.test(token || '')) return null;
  const { rows } = await db.query(
    'DELETE FROM sessions WHERE token_hash = $1 RETURNING user_id',
    [hashToken(token)]
  );
  return rows[0]?.user_id || null;
}

async function purgeExpiredSessions() {
  await db.query('DELETE FROM sessions WHERE expires_at <= now()');
}

function getCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}

// SHA-256 of the request's session token, or null if it has none.
function sessionTokenHash(req) {
  const token = getCookie(req, 'sid');
  return token && TOKEN_PATTERN.test(token) ? hashToken(token) : null;
}

// The user making this request, or null. One indexed query; memoized per
// request so several handlers asking for the user cost a single lookup.
const userByRequest = new WeakMap();

function getUser(req) {
  if (!userByRequest.has(req)) {
    userByRequest.set(req, (async () => {
      const tokenHash = sessionTokenHash(req);
      if (!tokenHash) return null;
      const { rows } = await db.query(
        `SELECT u.id, u.username
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = $1 AND s.expires_at > now()`,
        [tokenHash]
      );
      return rows[0] || null;
    })());
    // Do not cache failures (e.g. database briefly unavailable).
    userByRequest.get(req).catch(() => userByRequest.delete(req));
  }
  return userByRequest.get(req);
}

const secureFlag = process.env.COOKIE_SECURE === '1' ? '; Secure' : '';

function sessionCookie(token) {
  return `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_SECONDS}${secureFlag}`;
}
function clearCookie() {
  return `sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureFlag}`;
}

module.exports = {
  hashPassword, verifyPassword, DUMMY_HASH,
  createSession, destroySession, purgeExpiredSessions,
  getCookie, getUser, sessionTokenHash, hashToken,
  sessionCookie, clearCookie,
};
