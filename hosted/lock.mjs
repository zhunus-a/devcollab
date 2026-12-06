const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const lockCookie = '__Host-devcollab';
const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const decode = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
const randomBytes = n => crypto.getRandomValues(new Uint8Array(n));

async function digest(value) {
  return encode(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

async function passwordKey(password, salt) {
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({name:'PBKDF2', hash:'SHA-256', salt, iterations:100000},
    material, {name:'AES-GCM', length:256}, false, ['encrypt','decrypt']);
}

function seedBytes(seed) {
  const bits = Array.from(seed, c => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Uint8Array.from(bits.match(/.{8}/g), b => parseInt(b, 2));
}

async function verifiedStep(seed, code, now) {
  if (!/^\d{6}$/.test(code)) return -1;
  const key = await crypto.subtle.importKey('raw', seed, {name:'HMAC',hash:'SHA-1'}, false, ['sign']);
  const current = Math.floor(now / 30000);
  for (const step of [current, current - 1, current + 1]) {
    const counter = new DataView(new ArrayBuffer(8));
    counter.setBigUint64(0, BigInt(step));
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, counter));
    const number = new DataView(mac.buffer).getUint32(mac[19] & 15) & 0x7fffffff;
    if (String(number % 1000000).padStart(6, '0') === code) return step;
  }
  return -1;
}

async function hasSession(request, db, user) {
  const token = (request.headers.get('cookie') || '').split(/;\s*/).find(c => c.startsWith(lockCookie + '='))?.slice(lockCookie.length + 1);
  if (!token || token.length !== 44) return false;
  return !!await db.prepare('SELECT 1 FROM workspace_credentials WHERE user_id=? AND session_hash=? AND expires>?')
    .bind(user.id, await digest(token), Date.now()).first();
}

async function handleLock(request, db, user, path) {
  const row = await db.prepare('SELECT * FROM workspace_credentials WHERE user_id=?').bind(user.id).first();
  if (path === '/api/lock' && request.method === 'GET') return json(200, { enrolled: !!row, account: user.username });
  if (request.method !== 'POST') return error(405, 'Method not allowed');
  if (path === '/api/lock/logout') {
    if (await hasSession(request, db, user)) await db.prepare('UPDATE workspace_credentials SET session_hash=NULL WHERE user_id=?').bind(user.id).run();
    const res = json(200, {});
    res.headers.set('Set-Cookie', lockCookie + '=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0');
    return res;
  }
  const setup = path === '/api/lock/enroll';
  if (!setup && path !== '/api/lock/unlock') return error(404, 'Unknown route');
  if (setup === !!row) return error(409, 'Reload to check your setup status.');
  const input = await readJson(request, 2000);
  const {password, code, seed} = input || {};
  if (typeof password !== 'string' || password.length < 15 || password.length > 128 ||
      !password.trim() || typeof code !== 'string') return error(400, 'Use a passphrase of 15–128 characters and a verification code.');
  if (setup && (typeof seed !== 'string' || !/^[A-Z2-7]{32}$/.test(seed))) return error(400, 'Invalid authenticator key.');
  const now = Date.now();
  const limit = await db.prepare(`INSERT INTO workspace_attempts VALUES (?, ?, 1)
    ON CONFLICT(user_id) DO UPDATE SET
    attempts=CASE WHEN starts<=? THEN 1 ELSE attempts+1 END,
    starts=CASE WHEN starts<=? THEN excluded.starts ELSE starts END
    RETURNING attempts`).bind(user.id, now, now-300000, now-300000).first();
  if (limit.attempts > 6) return error(429, 'Too many attempts. Try again in five minutes.');
  const salt = setup ? randomBytes(16) : decode(row.salt);
  const iv = setup ? randomBytes(12) : decode(row.iv);
  const key = await passwordKey(password, salt);
  let secret;
  const denied = () => error(403, 'Check your passphrase and use a fresh verification code.');
  if (setup) secret = seedBytes(seed);
  else {
    try { secret = await crypto.subtle.decrypt({name:'AES-GCM', iv}, key, decode(row.encrypted_seed)); }
    catch { return denied(); }
  }
  const step = await verifiedStep(secret, code, now);
  const recovery = !setup && row.recovery_hash && code.length === 36 && await digest(code) === row.recovery_hash;
  if (step < 0 && !recovery) return denied();
  const token = encode(randomBytes(32));
  const session = await digest(token);
  const expires = now + 8 * 3600000;
  let saved, recoveryCode;
  if (setup) {
    recoveryCode = crypto.randomUUID();
    const encrypted = await crypto.subtle.encrypt({name:'AES-GCM', iv}, key, secret);
    saved = await db.prepare('INSERT OR IGNORE INTO workspace_credentials VALUES (?,?,?,?,?,?,?,?)')
      .bind(user.id, encode(salt), encode(iv), encode(encrypted), await digest(recoveryCode), step, session, expires).run();
  } else if (recovery) {
    recoveryCode = crypto.randomUUID();
    saved = await db.prepare('UPDATE workspace_credentials SET session_hash=?, expires=?, recovery_hash=? WHERE user_id=? AND recovery_hash=?')
      .bind(session, expires, await digest(recoveryCode), user.id, row.recovery_hash).run();
  } else {
    saved = await db.prepare('UPDATE workspace_credentials SET session_hash=?,expires=?,last_step=? WHERE user_id=? AND last_step<?')
      .bind(session, expires, step, user.id, step).run();
  }
  if (!saved.meta.changes) return denied();
  await db.prepare('DELETE FROM workspace_attempts WHERE user_id=?').bind(user.id).run();
  const res = json(200, { recoveryCode });
  res.headers.set('Set-Cookie', lockCookie + '=' + token + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=28800');
  return res;
}
