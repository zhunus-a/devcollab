'use strict';
// Email two-factor authentication. Servers run with MAIL_TRANSPORT=log, so
// "sent" emails are read from the server's output.

require('./test-db');

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../server/db');
const { spawnServer } = require('./helpers');

const PASSWORD = 'Password123!';
let srv;

function lastCode(server, to) {
  const lines = server.child.output().split('\n').filter(line => line.startsWith('[mail] '));
  const mails = lines.map(line => JSON.parse(line.slice(7))).filter(mail => !to || mail.to === to);
  const match = mails.at(-1)?.text.match(/\b(\d{6})\b/);
  return match ? match[1] : null;
}
const mailCount = server => server.child.output().split('\n').filter(l => l.startsWith('[mail] ')).length;

async function call(method, path, body, cookie, server = srv) {
  const response = await fetch(server.url + path, {
    method,
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}

async function register(username) {
  await call('POST', '/api/auth/register', { username, password: PASSWORD });
  return (await call('POST', '/api/auth/login', { username, password: PASSWORD })).cookie;
}

async function enable(username, email) {
  const cookie = await register(username);
  assert.equal((await call('POST', '/api/account/email', { email, password: PASSWORD }, cookie)).status, 202);
  assert.equal((await call('POST', '/api/account/email/verify', { code: lastCode(srv, email) }, cookie)).status, 200);
  assert.equal((await call('POST', '/api/account/2fa', { enabled: true, password: PASSWORD }, cookie)).status, 200);
  return cookie;
}

before(async () => {
  await db.query('TRUNCATE users, projects RESTART IDENTITY CASCADE');
  srv = await spawnServer({ MAIL_TRANSPORT: 'log', RATE_LIMIT_EMAIL_SEND: '1000' });
});

after(async () => {
  await srv?.stop();
  await db.pool.end();
});

test('accounts without two-factor log in with the password only', async () => {
  const login = await call('POST', '/api/auth/register', { username: 'plain', password: PASSWORD })
    .then(() => call('POST', '/api/auth/login', { username: 'plain', password: PASSWORD }));
  assert.equal(login.status, 200);
  assert.ok(login.cookie);
  assert.equal(login.data.twoFactorRequired, undefined);
});

test('email must be confirmed with the code before two-factor can be enabled', async () => {
  const cookie = await register('setup');
  assert.equal((await call('POST', '/api/account/2fa', { enabled: true, password: PASSWORD }, cookie)).status, 409);
  assert.equal((await call('POST', '/api/account/email', { email: 'not-an-email', password: PASSWORD }, cookie)).status, 400);
  assert.equal((await call('POST', '/api/account/email', { email: 'setup@example.com', password: 'wrong-password' }, cookie)).status, 403);
  assert.equal((await call('POST', '/api/account/email', { email: 'Setup@Example.com', password: PASSWORD }, cookie)).status, 202);
  assert.equal((await call('GET', '/api/account', undefined, cookie)).data.account.emailVerified, false);
  assert.equal((await call('POST', '/api/account/email/verify', { code: '000000' === lastCode(srv) ? '111111' : '000000' }, cookie)).status, 400);
  const ok = await call('POST', '/api/account/email/verify', { code: lastCode(srv, 'setup@example.com') }, cookie);
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.data.account, { username: 'setup', email: 'setup@example.com', emailVerified: true, twoFactorEnabled: false, emailAvailable: true });
  assert.equal((await call('POST', '/api/account/2fa', { enabled: true, password: 'wrong-password' }, cookie)).status, 403);
  assert.equal((await call('POST', '/api/account/2fa', { enabled: true, password: PASSWORD }, cookie)).data.account.twoFactorEnabled, true);
});

test('with two-factor on, the password alone gives no session; password + code does', async () => {
  await enable('alice2fa', 'alice@example.com');
  const step1 = await call('POST', '/api/auth/login', { username: 'alice2fa', password: PASSWORD });
  assert.equal(step1.status, 200);
  assert.equal(step1.data.twoFactorRequired, true);
  assert.equal(step1.cookie, undefined, 'no session cookie before the code');
  assert.equal(step1.data.email, 'a•••e@example.com');
  assert.ok(!JSON.stringify(step1.data).includes(lastCode(srv, 'alice@example.com')), 'code not in response');

  const wrong = await call('POST', '/api/auth/2fa/verify', { challenge: step1.data.challenge, code: '12345x' });
  assert.equal(wrong.status, 401);
  const step2 = await call('POST', '/api/auth/2fa/verify', { challenge: step1.data.challenge, code: lastCode(srv, 'alice@example.com') });
  assert.equal(step2.status, 200);
  assert.ok(step2.cookie);
  assert.equal((await call('GET', '/api/me', undefined, step2.cookie)).data.user.username, 'alice2fa');

  // Codes are single use.
  const replay = await call('POST', '/api/auth/2fa/verify', { challenge: step1.data.challenge, code: lastCode(srv, 'alice@example.com') });
  assert.equal(replay.status, 401);
});

test('a wrong password never sends a code', async () => {
  await enable('bob2fa', 'bob@example.com');
  const before = mailCount(srv);
  const r = await call('POST', '/api/auth/login', { username: 'bob2fa', password: 'wrong-password' });
  assert.equal(r.status, 401);
  assert.equal(mailCount(srv), before);
});

test('5 wrong codes void the challenge, even for the right code', async () => {
  await enable('carol2fa', 'carol@example.com');
  const { data } = await call('POST', '/api/auth/login', { username: 'carol2fa', password: PASSWORD });
  const code = lastCode(srv, 'carol@example.com');
  const wrongCode = code === '999999' ? '000000' : '999999';
  const left = [];
  for (let i = 0; i < 5; i++) {
    left.push((await call('POST', '/api/auth/2fa/verify', { challenge: data.challenge, code: wrongCode })).data.attemptsLeft);
  }
  assert.deepEqual(left, [4, 3, 2, 1, undefined]);
  assert.equal((await call('POST', '/api/auth/2fa/verify', { challenge: data.challenge, code })).status, 401);
});

test('a code only works with its own challenge; forged challenges are refused', async () => {
  await enable('dave2fa', 'dave@example.com');
  const a = (await call('POST', '/api/auth/login', { username: 'dave2fa', password: PASSWORD })).data;
  const codeA = lastCode(srv, 'dave@example.com');
  const b = (await call('POST', '/api/auth/login', { username: 'dave2fa', password: PASSWORD })).data;
  const codeB = lastCode(srv, 'dave@example.com');
  if (codeA !== codeB) {
    assert.equal((await call('POST', '/api/auth/2fa/verify', { challenge: b.challenge, code: codeA })).status, 401);
  }
  assert.equal((await call('POST', '/api/auth/2fa/verify', { challenge: 'f'.repeat(64), code: codeB })).status, 401);
  assert.equal((await call('POST', '/api/auth/2fa/verify', { challenge: '<script>', code: codeB })).status, 401);
  assert.equal((await call('POST', '/api/auth/2fa/verify', { challenge: b.challenge, code: codeB })).status, 200);
});

test('expired codes are refused', async () => {
  await enable('erin2fa', 'erin@example.com');
  const { data } = await call('POST', '/api/auth/login', { username: 'erin2fa', password: PASSWORD });
  await db.query("UPDATE email_codes SET expires_at = now() - interval '1 second' WHERE purpose = 'login'");
  const r = await call('POST', '/api/auth/2fa/verify', { challenge: data.challenge, code: lastCode(srv, 'erin@example.com') });
  assert.equal(r.status, 401);
  assert.match(r.data.error, /expired/);
});

test('resend waits 30 s between codes and replaces the old code', async () => {
  await enable('fay2fa', 'fay@example.com');
  const { data } = await call('POST', '/api/auth/login', { username: 'fay2fa', password: PASSWORD });
  const first = lastCode(srv, 'fay@example.com');
  const early = await call('POST', '/api/auth/2fa/resend', { challenge: data.challenge });
  assert.equal(early.status, 429);
  await db.query("UPDATE email_codes SET sent_at = now() - interval '31 seconds' WHERE purpose = 'login'");
  assert.equal((await call('POST', '/api/auth/2fa/resend', { challenge: data.challenge })).status, 200);
  const second = lastCode(srv, 'fay@example.com');
  if (first !== second) {
    assert.equal((await call('POST', '/api/auth/2fa/verify', { challenge: data.challenge, code: first })).status, 401);
  }
  assert.equal((await call('POST', '/api/auth/2fa/verify', { challenge: data.challenge, code: second })).status, 200);
});

test('only hashes of codes and challenges are stored', async () => {
  await enable('gus2fa', 'gus@example.com');
  const { data } = await call('POST', '/api/auth/login', { username: 'gus2fa', password: PASSWORD });
  const code = lastCode(srv, 'gus@example.com');
  const { rows } = await db.query('SELECT * FROM email_codes');
  const dump = JSON.stringify(rows);
  assert.ok(!dump.includes(data.challenge));
  assert.ok(!dump.includes(`"${code}"`));
});

test('turning two-factor off needs the password; login is then password-only again', async () => {
  const cookie = await enable('hal2fa', 'hal@example.com');
  assert.equal((await call('POST', '/api/account/2fa', { enabled: false }, cookie)).status, 403);
  assert.equal((await call('POST', '/api/account/2fa', { enabled: false, password: PASSWORD }, cookie)).status, 200);
  const login = await call('POST', '/api/auth/login', { username: 'hal2fa', password: PASSWORD });
  assert.ok(login.cookie);
});

test('account routes require login', async () => {
  assert.equal((await call('GET', '/api/account')).status, 401);
  assert.equal((await call('POST', '/api/account/2fa', { enabled: false, password: PASSWORD })).status, 401);
});

test('per-user email quota limits code emails', async () => {
  const limited = await spawnServer({ MAIL_TRANSPORT: 'log', RATE_LIMIT_EMAIL_SEND: '2' });
  try {
    await enable('ivy2fa', 'ivy@example.com'); // uses srv
    const statuses = [];
    for (let i = 0; i < 3; i++) {
      statuses.push((await call('POST', '/api/auth/login', { username: 'ivy2fa', password: PASSWORD }, undefined, limited)).status);
    }
    assert.deepEqual(statuses, [200, 200, 429]);
  } finally { await limited.stop(); }
});

test('two-factor accounts cannot log in when email is not configured (fails closed)', async () => {
  const noMail = await spawnServer({ MAIL_TRANSPORT: '', RESEND_API_KEY: '' });
  try {
    await enable('jo2fa', 'jo@example.com');
    const r = await call('POST', '/api/auth/login', { username: 'jo2fa', password: PASSWORD }, undefined, noMail);
    assert.equal(r.status, 503);
    assert.equal(r.cookie, undefined);
  } finally { await noMail.stop(); }
});
