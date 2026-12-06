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
  // WebSocket connection attempts per IP.
  wsConnect: new RateLimiter({ limit: env('RATE_LIMIT_WS_CONNECT', 60), windowMs: 60000 }),
};

// The client address. X-Forwarded-For is only trusted when the server runs
// behind a reverse proxy that sets it (TRUST_PROXY=1); otherwise a client
// could forge it to dodge limits.
function clientIp(req) {
  if (process.env.TRUST_PROXY === '1') {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
      return forwarded.split(',')[0].trim();
    }
  }
  return req.socket?.remoteAddress || 'unknown';
}

module.exports = { RateLimiter, limiters, clientIp };
