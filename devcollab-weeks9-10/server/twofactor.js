'use strict';
// Optional email two-factor authentication.
//
// Setup (signed in): add an email address and confirm it with a code, then
// turn two-factor on (password required for every change).
// Login with two-factor on: a correct password does NOT create a session.
// It returns a short-lived challenge token and emails a 6-digit code; only
// POST /api/auth/2fa/verify with both creates the session.

const { randomBytes, randomInt, createHash, timingSafeEqual } = require('node:crypto');
const db = require('./db');
const { getUser, verifyPassword, createSession, sessionCookie } = require('./auth');
const { limiters, clientIp } = require('./rate-limit');
const mailer = require('./mailer');

const CODE_TTL_SECONDS = Number(process.env.TWO_FACTOR_CODE_TTL_SECONDS || 600);
const MAX_ATTEMPTS = 5;       // wrong codes per challenge before it is void
const MAX_SENDS = 5;          // emails per challenge (first + resends)
const RESEND_AFTER_SECONDS = 30;
const CHALLENGE_PATTERN = /^[a-f0-9]{64}$/;
const CODE_PATTERN = /^\d{6}$/;
const EMAIL_PATTERN = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]{2,}$/;

const sha256 = value => createHash('sha256').update(value).digest('hex');
const newCode = () => String(randomInt(0, 1000000)).padStart(6, '0');
// The code hash is bound to its row, so equal codes never share a hash.
const codeHash = (rowId, code) => sha256(rowId + ':' + code);
const verifyRowId = userId => sha256('verify_email:' + userId);

function codesMatch(rowId, code, stored) {
  const a = Buffer.from(codeHash(rowId, code), 'hex');
  const b = Buffer.from(stored, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

// "alice@example.com" -> "a•••e@example.com"
function maskEmail(email) {
  const [local, domain] = email.split('@');
  const shown = local.length <= 2 ? local[0] : local[0] + '•••' + local.at(-1);
  return shown + '@' + domain;
}

class HttpError extends Error {
  constructor(status, message, headers = {}) { super(message); this.status = status; this.headers = headers; }
}

function takeSendQuota(userId) {
  const quota = limiters.emailSend.hit(userId);
  if (!quota.allowed) {
    throw new HttpError(429, 'Too many codes requested. Please wait and try again.',
      { 'Retry-After': String(quota.retryAfter) });
  }
}

async function deliver(email, code, purpose) {
  const minutes = Math.round(CODE_TTL_SECONDS / 60);
  const action = purpose === 'login' ? 'sign in to DevCollab' : 'confirm this email address for DevCollab';
  const text = `Your code to ${action} is ${code}.\n\nIt expires in ${minutes} minutes. ` +
    "If you didn't request it, ignore this email" +
    (purpose === 'login' ? ' and change your password: someone knows it.' : '.');
  const html = `<p>Your code to ${action} is:</p>` +
    `<p style="font-size:28px;font-weight:bold;letter-spacing:6px">${code}</p>` +
    `<p>It expires in ${minutes} minutes. If you didn't request it, ignore this email` +
    (purpose === 'login' ? ' and change your password: someone knows it.' : '.') + '</p>';
  try {
    await mailer.sendMail({ to: email, subject: `DevCollab code: ${code}`, text, html });
  } catch (error) {
    if (error instanceof mailer.MailError) {
      throw new HttpError(503, 'Could not send the email. Please try again later.', { 'Retry-After': '30' });
    }
    throw error;
  }
}

// Called by /api/auth/login after a correct password for a user with
// two-factor on. Returns the response body for the browser.
async function startLoginChallenge(user) {
  if (!mailer.isConfigured()) {
    throw new HttpError(503, 'Two-factor email is not available right now. Please try again later.');
  }
  takeSendQuota(user.id);
  const challenge = randomBytes(32).toString('hex');
  const id = sha256(challenge);
  const code = newCode();
  await db.query('DELETE FROM email_codes WHERE expires_at <= now()');
  await db.query(
    `INSERT INTO email_codes (id, user_id, purpose, email, code_hash, expires_at)
     VALUES ($1, $2, 'login', $3, $4, now() + make_interval(secs => $5))`,
    [id, user.id, user.email, codeHash(id, code), CODE_TTL_SECONDS]
  );
  try {
    await deliver(user.email, code, 'login');
  } catch (error) {
    await db.query('DELETE FROM email_codes WHERE id = $1', [id]);
    throw error;
  }
  return { twoFactorRequired: true, challenge, email: maskEmail(user.email), expiresIn: CODE_TTL_SECONDS };
}

// Counts an attempt atomically and returns the row if the code matches.
// Wrong codes count against the challenge (MAX_ATTEMPTS) and the user.
async function checkCode(id, purpose, code) {
  const { rows } = await db.query(
    `UPDATE email_codes SET attempts = attempts + 1
     WHERE id = $1 AND purpose = $2 AND expires_at > now() AND attempts < $3
     RETURNING user_id, email, code_hash, attempts`,
    [id, purpose, MAX_ATTEMPTS]
  );
  const row = rows[0];
  if (!row) return { ok: false };
  const blocked = limiters.codeFailures.exhausted(row.user_id);
  if (blocked.blocked) {
    throw new HttpError(429, 'Too many wrong codes. Please wait and try again.',
      { 'Retry-After': String(blocked.retryAfter) });
  }
  if (CODE_PATTERN.test(code) && codesMatch(id, code, row.code_hash)) {
    // Single use: only the request that deletes the row wins.
    const deleted = await db.query('DELETE FROM email_codes WHERE id = $1 RETURNING id', [id]);
    return deleted.rowCount ? { ok: true, row } : { ok: false };
  }
  limiters.codeFailures.hit(row.user_id);
  if (row.attempts >= MAX_ATTEMPTS) await db.query('DELETE FROM email_codes WHERE id = $1', [id]);
  return { ok: false, attemptsLeft: Math.max(0, MAX_ATTEMPTS - row.attempts) };
}

async function accountOf(userId) {
  const { rows } = await db.query(
    'SELECT id, username, password_hash, email, email_verified, two_factor_enabled FROM users WHERE id = $1',
    [userId]
  );
  return rows[0] || null;
}

const publicAccount = user => ({
  username: user.username,
  email: user.email_verified ? user.email : null,
  emailVerified: Boolean(user.email_verified),
  twoFactorEnabled: Boolean(user.two_factor_enabled),
  emailAvailable: mailer.isConfigured(),
});

async function requirePassword(user, password) {
  const failureKey = user.username.toLowerCase();
  const blocked = limiters.loginFailures.exhausted(failureKey);
  if (blocked.blocked) {
    throw new HttpError(429, 'Too many wrong passwords. Please wait and try again.',
      { 'Retry-After': String(blocked.retryAfter) });
  }
  if (typeof password !== 'string' || !(await verifyPassword(password, user.password_hash))) {
    limiters.loginFailures.hit(failureKey);
    throw new HttpError(403, 'Wrong password');
  }
}

async function routes(req, res, url, send, bodyJSON) {
  const path = url.pathname;
  const post = () => { if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed'); };

  // ---------------------------------------------------------------- login
  if (path === '/api/auth/2fa/verify' || path === '/api/auth/2fa/resend') {
    post();
    const limit = limiters.auth.hit(clientIp(req));
    if (!limit.allowed) {
      throw new HttpError(429, 'Too many attempts. Please wait and try again.', { 'Retry-After': String(limit.retryAfter) });
    }
    const input = (await bodyJSON(req)) || {};
    const challenge = typeof input.challenge === 'string' ? input.challenge : '';
    const expired = () => new HttpError(401, 'This sign-in has expired. Please log in again.');
    if (!CHALLENGE_PATTERN.test(challenge)) throw expired();
    const id = sha256(challenge);

    if (path === '/api/auth/2fa/verify') {
      const code = typeof input.code === 'string' ? input.code.replace(/\s/g, '') : '';
      const result = await checkCode(id, 'login', code);
      if (!result.ok) {
        if (result.attemptsLeft === undefined || result.attemptsLeft === 0) throw expired();
        return send(res, 401, { error: 'Wrong code', attemptsLeft: result.attemptsLeft });
      }
      const user = await accountOf(result.row.user_id);
      if (!user) throw expired();
      limiters.codeFailures.reset(user.id);
      limiters.loginFailures.reset(user.username.toLowerCase());
      const token = await createSession(user.id);
      return send(res, 200, { user: { id: user.id, username: user.username } },
        { 'Set-Cookie': sessionCookie(token) });
    }

    // Resend: a new code for the same challenge, after a short pause.
    const { rows } = await db.query(
      `SELECT user_id, email, sends, EXTRACT(EPOCH FROM now() - sent_at) AS age
       FROM email_codes WHERE id = $1 AND purpose = 'login' AND expires_at > now()`,
      [id]
    );
    const row = rows[0];
    if (!row) throw expired();
    if (row.sends >= MAX_SENDS) throw new HttpError(429, 'Too many codes requested. Please log in again.');
    if (Number(row.age) < RESEND_AFTER_SECONDS) {
      throw new HttpError(429, 'Please wait a moment before requesting another code.',
        { 'Retry-After': String(Math.ceil(RESEND_AFTER_SECONDS - Number(row.age))) });
    }
    takeSendQuota(row.user_id);
    const code = newCode();
    await db.query(
      `UPDATE email_codes SET code_hash = $2, attempts = 0, sends = sends + 1, sent_at = now(),
              expires_at = now() + make_interval(secs => $3)
       WHERE id = $1`,
      [id, codeHash(id, code), CODE_TTL_SECONDS]
    );
    await deliver(row.email, code, 'login');
    return send(res, 200, { sent: true, email: maskEmail(row.email) });
  }

  if (!path.startsWith('/api/account')) return false;

  // ------------------------------------------------------------- settings
  const session = await getUser(req);
  if (!session) throw new HttpError(401, 'Login required');
  const user = await accountOf(session.id);
  if (!user) throw new HttpError(401, 'Login required');

  if (path === '/api/account') {
    if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed');
    return send(res, 200, { account: publicAccount(user) });
  }

  // Step 1: send a code to a new address (password required).
  if (path === '/api/account/email') {
    post();
    const input = (await bodyJSON(req)) || {};
    const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
    if (!email || email.length > 254 || !EMAIL_PATTERN.test(email)) throw new HttpError(400, 'Enter a valid email address');
    await requirePassword(user, input.password);
    if (!mailer.isConfigured()) throw new HttpError(503, 'Email is not configured on the server.');
    takeSendQuota(user.id);
    const id = verifyRowId(user.id);
    const code = newCode();
    await db.query(
      `INSERT INTO email_codes (id, user_id, purpose, email, code_hash, expires_at)
       VALUES ($1, $2, 'verify_email', $3, $4, now() + make_interval(secs => $5))
       ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, code_hash = EXCLUDED.code_hash,
         attempts = 0, sent_at = now(), expires_at = EXCLUDED.expires_at`,
      [id, user.id, email, codeHash(id, code), CODE_TTL_SECONDS]
    );
    await deliver(email, code, 'verify_email');
    return send(res, 202, { sent: true, email: maskEmail(email) });
  }

  // Step 2: confirm it with the code.
  if (path === '/api/account/email/verify') {
    post();
    const input = (await bodyJSON(req)) || {};
    const code = typeof input.code === 'string' ? input.code.replace(/\s/g, '') : '';
    const result = await checkCode(verifyRowId(user.id), 'verify_email', code);
    if (!result.ok) {
      throw new HttpError(400, result.attemptsLeft ? 'Wrong code' : 'The code has expired. Please request a new one.');
    }
    limiters.codeFailures.reset(user.id);
    const { rows } = await db.query(
      `UPDATE users SET email = $2, email_verified = true WHERE id = $1
       RETURNING id, username, email, email_verified, two_factor_enabled`,
      [user.id, result.row.email]
    );
    return send(res, 200, { account: publicAccount(rows[0]) });
  }

  // Turn two-factor on or off (password required either way).
  if (path === '/api/account/2fa') {
    post();
    const input = (await bodyJSON(req)) || {};
    if (typeof input.enabled !== 'boolean') throw new HttpError(400, 'enabled must be true or false');
    await requirePassword(user, input.password);
    if (input.enabled && !(user.email_verified && user.email)) {
      throw new HttpError(409, 'Add and confirm an email address first');
    }
    const { rows } = await db.query(
      `UPDATE users SET two_factor_enabled = $2 WHERE id = $1
       RETURNING id, username, email, email_verified, two_factor_enabled`,
      [user.id, input.enabled]
    );
    return send(res, 200, { account: publicAccount(rows[0]) });
  }

  throw new HttpError(404, 'API route not found');
}

async function handleTwoFactor(req, res, url, send, bodyJSON) {
  try {
    return await routes(req, res, url, send, bodyJSON);
  } catch (error) {
    if (error instanceof HttpError) {
      send(res, error.status, { error: error.message }, error.headers);
      return true;
    }
    throw error;
  }
}

module.exports = { handleTwoFactor, startLoginChallenge, HttpError, maskEmail };
