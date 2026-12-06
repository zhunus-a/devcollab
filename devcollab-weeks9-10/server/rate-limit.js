'use strict';
// In-memory fixed-window rate limiter. Each instance limits independently;
// with N instances the effective cluster-wide limit is up to N times higher
// (acceptable for abuse protection; use a shared store if exact global limits
// are needed).

const MAX_KEYS = 200000; // bounds memory if an attacker rotates keys

class RateLimiter {
  constructor({ limit, windowMs }) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.buckets = new Map();
    this.sweeper = setInterval(() => this.sweep(), Math.max(windowMs, 10000));
    this.sweeper.unref();
  }

  // Counts one hit. Returns { allowed, retryAfter (seconds) }.
  hit(key, cost = 1) {
    const now = Date.now();
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      if (!bucket && this.buckets.size >= MAX_KEYS) this.sweep();
      bucket = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(key, bucket);
    }
    bucket.count += cost;
    return {
      allowed: bucket.count <= this.limit,
      retryAfter: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
    };
  }

  // True once `limit` hits were counted in the current window (does not count).
  exhausted(key) {
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= Date.now()) return { blocked: false, retryAfter: 0 };
    return {
      blocked: bucket.count >= this.limit,
      retryAfter: Math.max(1, Math.ceil((bucket.resetAt - Date.now()) / 1000)),
    };
  }

  reset(key) {
    this.buckets.delete(key);
  }

  sweep() {
    const now = Date.now();
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
  }
}

const env = (name, fallback) => Number(process.env[name] || fallback);

const limiters = {
  // All API requests, per signed-in user or per IP for anonymous traffic.
  api: new RateLimiter({ limit: env('RATE_LIMIT_API', 300), windowMs: 60000 }),
  // All API requests per IP (catches clients rotating fake session cookies).
  apiIp: new RateLimiter({ limit: env('RATE_LIMIT_IP', 1200), windowMs: 60000 }),
  // Login/registration attempts per IP.
  auth: new RateLimiter({ limit: env('RATE_LIMIT_AUTH', 30), windowMs: 60000 }),
  // Failed logins per username (slows down password guessing).
  loginFailures: new RateLimiter({ limit: env('RATE_LIMIT_LOGIN_FAILURES', 10), windowMs: 15 * 60000 }),
  // Two-factor / verification emails sent per user.
  emailSend: new RateLimiter({ limit: env('RATE_LIMIT_EMAIL_SEND', 5), windowMs: 15 * 60000 }),
  // Wrong two-factor codes per user, across all of their login challenges.
  codeFailures: new RateLimiter({ limit: env('RATE_LIMIT_CODE_FAILURES', 10), windowMs: 15 * 60000 }),
  // WebSocket connection attempts per IP.
  wsConnect: new RateLimiter({ limit: env('RATE_LIMIT_WS_CONNECT', 60), windowMs: 60000 }),
};

// The client address, used as the rate-limit key.
//
// Without a proxy (default) it is the TCP peer address. Behind a reverse
// proxy, headers are only trusted when configured, because clients can send
// any header they like:
//   CLIENT_IP_HEADER=true-client-ip  – a header the edge proxy always sets
//                                      and overwrites (e.g. Cloudflare's).
//   TRUST_PROXY=<n>                   – n trusted proxies append to
//                                      X-Forwarded-For; the client address is
//                                      the n-th entry from the RIGHT. Entries
//                                      further left were sent by the client
//                                      and are ignored (they can be forged).
function clientIp(req) {
  const peer = req.socket?.remoteAddress || 'unknown';
  const hops = Number(process.env.TRUST_PROXY || 0);
  if (!Number.isInteger(hops) || hops < 1) return peer;

  const named = (process.env.CLIENT_IP_HEADER || '').toLowerCase();
  if (named) {
    const value = req.headers[named];
    if (typeof value === 'string' && value.trim() && value.length <= 64) return value.trim();
  }

  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded !== 'string' || !forwarded.trim()) return peer;
  const entries = forwarded.split(',').map(entry => entry.trim()).filter(Boolean);
  return entries[Math.max(0, entries.length - hops)] || peer;
}

module.exports = { RateLimiter, limiters, clientIp };
