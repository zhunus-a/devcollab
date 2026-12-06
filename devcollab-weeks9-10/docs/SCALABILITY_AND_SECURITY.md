# DevCollab: Security, Access Control and Scalability

This document describes the access-control model, the security mechanisms,
the performance work, how to migrate and run the application, how to run the
tests and load tests, and the measured results with their limitations.

## 1. Access-control model

| Role | Who | Can do |
|---|---|---|
| **owner** | `projects.owner_id` | Everything, including deleting the project and granting/removing admins |
| **admin** | member, `role = 'admin'` | Edit code; rename / change visibility; add, remove and re-role viewers and editors |
| **editor** | member, `role = 'editor'` | Save files, live editing, create/resolve flags, comment, post chat |
| **viewer** | member, `role = 'viewer'` | Open the project; read code, flags, comments, members, chat history, analytics; join meetings; use the AI assistant. **No writes.** |
| non-member | any signed-in user or guest | Public projects: read code and flags only (read-only). Private projects: nothing (404). |

Rules that apply everywhere:

- All decisions are made on the server by `server/access.js`. The UI only hides
  controls that the server would refuse anyway.
- A private project answers **404** to non-members on every endpoint, so its
  existence and name are never revealed. A missing project and a forbidden one
  get identical responses.
- **401**: you are not logged in, for an action that needs a login.
  **403**: you can see the project but your role does not allow the action.
  **404**: the project does not exist or you may not see it.
- Ownerless *private* projects (legacy rows) are visible to nobody; previously
  any signed-in user could open them.
- Members that existed before this change were migrated as **editors**, so
  nobody lost rights. A member added through the API without `role` is also an
  editor (backward compatible); the UI always asks and defaults to **viewer**.

### API changes

| Endpoint | Change |
|---|---|
| `GET /api/projects` | Filtered and paginated in SQL. Query: `scope=all\|mine\|shared\|public`, `q`, `visibility`, `limit` (≤100, default 50), `offset`. Returns `nextOffset`. |
| `GET /api/projects/:id` | Adds `role` and `permissions` for the caller. Member ids only shown to members. |
| `POST /api/projects/:id/members` | Optional `role` (`viewer`, `editor`, `admin`). Only the owner may grant `admin`. |
| `PATCH /api/projects/:id/members/:userId` | **New.** Change a member's role. |
| `DELETE /api/projects/:id/members/:userId` | Admins may remove viewers/editors; any member may leave. |
| `GET /api/projects/:id/messages?before=&limit=` | **New.** Older chat history, members only. |
| flags, tasks, notifications, comments | `limit` / `offset` parameters (capped). |
| `GET /api/ready` | **New.** 200 when the database is reachable, else 503 (for load balancers). |
| `GET /api/metrics` | **New.** Runtime metrics; only when `METRICS_TOKEN` is set and sent as `x-metrics-token`. |

## 2. Security mechanisms

1. **Central authorization** (`server/access.js`). One indexed query returns
   the project and the caller's role. Every REST route and every WebSocket
   endpoint uses it.
2. **Server-side sessions** (`sessions` table). The cookie holds a random
   256-bit token; only its SHA-256 hash is stored. Logout deletes the row, so
   the cookie stops working on every instance immediately. Previously sessions
   lived in process memory.
3. **Immediate revocation.**
   - REST requests check permissions on every call.
   - Saves and membership changes lock the project row in the same order, so a
     save that starts after a removal always sees the removal.
   - When a role changes, a member is removed, a project is deleted or its
     visibility changes, or a session ends, an event goes to every instance
     through PostgreSQL `LISTEN/NOTIFY` (`server/realtime.js`). The affected
     WebSockets are re-checked right away: they are closed with code 1008, or
     (chat) told they are now read-only. The tests measure this at under 0.1 s.
   - **Defense in depth:** every WebSocket *write* re-checks the session and
     role inside its own SQL statement. This covers chat `INSERT … SELECT …
     WHERE role IN (…)` and the live-editing save, a single CTE. A revoked user
     cannot write even if a notification is lost. A test changes the role
     directly in the database, so no event is sent, and verifies that the next
     edit and message are refused.
   - As a safety net, every WebSocket is re-validated every 15 s in one batched
     query (`checkConnections`).
4. **WebSocket rules.** The `Origin` must match the host. Chat and meetings
   require membership. Live editing requires editor or higher. Viewers' chat
   messages are refused. Per-IP connection rate limit, plus an instance-wide
   connection cap (`MAX_WS_CONNECTIONS`).
5. **IDOR protection.** Flags, comments and members are always resolved
   through their project and the caller's role there. Notifications are scoped
   to the user. Ids are validated (length, integer range).
6. **Rate limiting** (`server/rate-limit.js`), all returning 429 with
   `Retry-After`:
   - login/registration per IP
   - failed logins per username (the account is locked for the window, even
     for the right password)
   - API requests per session/IP and per IP
   - WebSocket connections per IP

   `X-Forwarded-For` is trusted only behind a configured proxy
   (`TRUST_PROXY`), and only the entries those proxies appended.
7. **CSRF.** Cookies are `SameSite=Lax`, and state-changing API requests with
   a foreign `Origin` are refused. Set `COOKIE_SECURE=1` behind HTTPS.
8. **Login hardening.** Asynchronous scrypt (no event-loop blocking), a dummy
   hash comparison for unknown users (no timing-based user enumeration), and
   case-insensitive unique usernames (index).
9. **Headers.** `X-Frame-Options: DENY` on HTML, `Referrer-Policy`, `nosniff`,
   `Cache-Control: no-store` on API responses.

## 3. Performance and scalability changes

| Bottleneck found | Fix |
|---|---|
| Every authenticated request loaded **all users** (`getUser → readUsers()`) | One indexed `sessions ⋈ users` lookup, memoized per request |
| `scryptSync` blocked the event loop on every login/registration | Async `scrypt` on the libuv thread pool |
| Every WebSocket message re-ran `getUser` (all users) plus an access query, for the sender *and every recipient* | Per-connection cached role, event-driven re-checks, batched 15 s re-validation, authorization folded into write statements |
| `GET /files` took `SELECT … FOR UPDATE`: all readers of a project were serialized | One lock-free statement (permission check, revision and files from one snapshot) |
| `GET /api/projects` loaded every project and every membership row into memory | SQL-filtered, paginated, index-backed query; member ids fetched only for the page |
| `/api/sessions/active`: two DB queries per connected socket | One query for all projects |
| Case-insensitive username lookup: sequential scan | Index on `LOWER(username)` |
| Missing indexes (`flag_comments.flag_id`, member lookups by user, notifications by date, …) | Added (see `schema.sql`) |
| Analytics: correlated sub-queries per user and per day; `created_at::date = day` defeats indexes | Grouped aggregates and range predicates; 15 s cache, consulted only after the membership check |
| Unbounded pool, no handler for idle-client errors (process crash) | Bounded pool (`PG_POOL_MAX`), connect/statement timeouts, `error` handler, 503 + `Retry-After` when the database is unavailable |
| File save: 3 upserts per save | One `unnest` upsert |
| Live editing: 5 round trips per keystroke | One CTE (authorize + save + revision + activity) |
| Static files read from disk per request, uncompressed | In-memory cache, gzip, ETag / 304 |
| Chat presence broadcast per join | Coalesced (200 ms), O(room) instead of O(all clients) |
| Chat disconnects required a manual reconnect | Automatic reconnect with exponential backoff (not after 1008 / revoked) |

Robustness:
- Server timeouts (`requestTimeout`, `headersTimeout`) and graceful shutdown
  on SIGTERM/SIGINT.
- `unhandledRejection` is logged instead of crashing.
- Request bodies are checked against `Content-Length` before being read.

### Horizontal scaling

- **Stateless HTTP.** Sessions and permissions live in PostgreSQL, so any
  instance can serve any REST request.
- **Chat.** Messages are fanned out to all instances via `LISTEN/NOTIFY`
  (large messages by id).
- **Revocation.** Revocations and session ends reach every instance's
  WebSockets the same way.
- **Live editing.** Rooms are registered in `live_rooms` with a 45 s
  heartbeat. A second instance refuses to open the same room (409), so
  documents cannot diverge, and REST saves are blocked while a room is active
  on any instance.
- **Routing requirement.** Live editing and meeting signaling keep room state
  in one process. Route `/ws/collab` and `/ws/meeting` by `projectId`. Example
  nginx configuration:

  ```nginx
  upstream devcollab {
      hash $arg_projectId consistent;
      server 10.0.0.11:3000;
      server 10.0.0.12:3000;
  }
  location /ws/ {
      proxy_pass http://devcollab;
      proxy_http_version 1.1;
      proxy_set_header Upgrade $http_upgrade;
      proxy_set_header Connection "upgrade";
      proxy_set_header Host $host;
      proxy_set_header X-Forwarded-For $remote_addr;
  }
  ```

  REST and chat need no stickiness.
- **Database connections.** Keep `instances × (PG_POOL_MAX + 1) <
  max_connections`. Each instance uses one extra connection for `LISTEN`.

The two-instance behaviour is covered by an automated test (two server
processes, one database): chat crosses instances, a removal on A closes the
socket on B, and live editing on A blocks B.

## 4. Migration

All schema changes are additive and idempotent. No data is deleted:
- `project_members.role` and `created_at` columns
- `sessions` and `live_rooms` tables
- indexes

```bash
export DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/devcollab
npm run migrate          # = node server/init-db.js; safe to re-run
```

`npm start` also runs the migration, under an advisory lock so that several
instances can start together. Set `SKIP_MIGRATIONS=1` to skip it.

Things to expect after upgrading:
- Existing in-memory sessions are gone, so users log in once again.
- Existing members become **editors**; owners can downgrade them to viewers in
  the Members tab.
- If existing usernames differ only by case, a plain (non-unique) index is
  created instead of the unique one.

## 5. Configuration

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | local `devcollab` | PostgreSQL connection |
| `PORT` | 3000 | HTTP port |
| `PG_POOL_MAX` | 20 | Connections per instance |
| `PG_CONNECT_TIMEOUT_MS` | 5000 | Max wait for a pool connection, then 503 |
| `PG_STATEMENT_TIMEOUT_MS` | 10000 | Server-side statement timeout |
| `RATE_LIMIT_API` / `RATE_LIMIT_IP` | 300 / 1200 per min | API requests per session / per IP |
| `RATE_LIMIT_AUTH` | 30 per min | Login + registration attempts per IP |
| `RATE_LIMIT_LOGIN_FAILURES` | 10 per 15 min | Failed logins per username |
| `RATE_LIMIT_WS_CONNECT` | 60 per min | WebSocket handshakes per IP |
| `MAX_WS_CONNECTIONS` | 10000 | WebSockets per instance |
| `WS_RECHECK_MS` | 15000 | Batched WebSocket re-validation interval |
| `TRUST_PROXY` | off | Number of trusted proxies; the client address is that many entries from the right of `X-Forwarded-For` (forged entries on the left are ignored) |
| `CLIENT_IP_HEADER` | unset | With `TRUST_PROXY`: header set by the edge proxy that holds the client address (e.g. `true-client-ip`) |
| `RESEND_API_KEY` | unset | Enables email two-factor codes (Resend) |
| `EMAIL_FROM` | `DevCollab <onboarding@resend.dev>` | Sender of code emails |
| `MAIL_TRANSPORT` | unset | `log` = print emails to stdout instead of sending (development/tests only) |
| `RATE_LIMIT_EMAIL_SEND` | 5 | Code emails per user per 15 min |
| `RATE_LIMIT_CODE_FAILURES` | 10 | Wrong codes per user per 15 min |
| `COOKIE_SECURE` | off | `1` = `Secure` cookies (HTTPS) |
| `METRICS_TOKEN` | unset | Enables `/api/metrics` |
| `ANALYTICS_CACHE_MS` | 15000 | Analytics cache TTL (0 disables) |
| `SKIP_MIGRATIONS` | off | Skip the migration at start |

## 6. Running the tests

```bash
createdb devcollab_test   # or: docker exec devcollab-postgres psql -U postgres -c "CREATE DATABASE devcollab_test;"
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/devcollab_test npm run migrate
npm test                  # all suites; set TEST_DATABASE_URL to use another server
npm run test:security     # security + resilience only
```

| Suite | Covers |
|---|---|
| `api`, `chat`, `flags`, `file-conflicts` (existing) | Functional behaviour |
| `security.test.js` (25 tests) | Non-members and direct links (every endpoint, 404 without leaks); forged cookies; ownerless projects; viewer read-only on REST, chat and live editing; editor/admin/owner rights; role validation; public non-members; IDOR on flags, members and WebSocket project ids; cross-origin WebSocket and API; immediate revocation (demotion, removal, logout, project deletion); SQL-level re-authorization with missed notifications; hashed session storage; pagination |
| `resilience.test.js` (6 tests) | Login rate limit; per-account lockout; spoofed `X-Forwarded-For` ignored; database down → 503, process survives; 50 concurrent saves → exactly one wins, no mixed files; two instances: chat, revocation and live-editing lock across instances |

## 7. Load testing

Tools (no new dependencies):
- `loadtest/seed.js` creates the test data. It refuses databases whose name
  lacks `load`.
- `loadtest/run.js` is the load generator (HTTP keep-alive plus `ws`).

```bash
createdb devcollab_load
export DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/devcollab_load
USERS=1000 PROJECTS=50 npm run loadtest:seed
TRUST_PROXY=1 METRICS_TOKEN=secret PORT=3999 npm start &
BASE=http://127.0.0.1:3999 METRICS_TOKEN=secret USERS=1000 PROJECTS=50 \
  RAMP_SECONDS=60 STEADY_SECONDS=180 npm run loadtest
```

Each virtual user gets its own `X-Forwarded-For` address, so per-client rate
limits stay **enabled** and behave as with real users. Results are written as
JSON to `loadtest/results/`.

### Workload

- **Users and projects.** 1,000 users and 50 projects of 20 people each: 1
  owner, about 2 admins, 7–8 editors and 9–10 viewers. 5 projects are public.
- **Per user.** Log in (real scrypt check), open the project, read the files,
  then keep **one chat WebSocket open for the whole test**.
- **Loop.** With 1–3 s of think time per iteration:

  | Share | Action |
  |---|---|
  | 22% | list projects |
  | 20% | open project |
  | 25% | read files |
  | 10% | read flags |
  | 6% | notifications |
  | 4% | members |
  | 8% | save files (editors and up) |
  | 5% | send a chat message (editors and up) |

  These are the shares for editors and up. Viewers do reads only: their 13%
  share of saves and chat goes to listing projects (35% in total).
- **Saves conflict on purpose.** All editors of a project save the same file,
  so many saves get the correct **409 conflict** answer (optimistic
  concurrency). 409 is counted as a correct response, not an error.
- **Measured:**
  - per-endpoint latency (p50/p95/p99/max) and status codes
  - throughput
  - WebSocket opens, failures and unexpected closes
  - chat delivery ratio (every message to every connected room member) and
    echo latency
  - server CPU, memory, event-loop delay and DB pool every 5 s
  - PostgreSQL connections (`pg_stat_activity`)
  - state 10 s after all clients disconnect (leak check)

### Test environment

- One Apple M3 laptop (8 cores, 16 GB RAM), macOS.
- Node.js 25.8.2.
- PostgreSQL 19.0 (Homebrew build, `max_connections=300`, default settings
  otherwise). Production targets PostgreSQL 16; nothing used is
  version-specific.
- Application, database and load generator **on the same machine**, over
  loopback: no network latency, and the generator competes for CPU.
- One application instance, `PG_POOL_MAX=20` (default).

### Results: 1,000 concurrent users (new code)

`loadtest/results/run-1000-users.json`. Ramp 60 s, steady 180 s, total 256 s.

| Metric | Result | Target |
|---|---|---|
| Concurrent users / open WebSockets | **1,000 / 1,000** (peak) | 1,000 |
| Requests | 104,669 (≈410 req/s) | — |
| Errors (non-expected status or network error) | **0 (0.00%)** | < 1% |
| P95 latency, ordinary API requests (all except login) | **3.1 ms** (p50 1.1, p99 7.2, max 31.7) | < 1,000 ms |
| P95 login (scrypt) | 29.7 ms | — |
| WebSocket failed opens / unexpected closes | 0 / 0 | — |
| Chat messages sent / deliveries | 2,769 sent, **52,730 of 52,730 delivered (100%)** | — |
| Chat round trip (send → own echo) p95 | 3.4 ms | — |
| Server CPU (one core = 100%) | avg 19%, max 21% steady; ≈50% during the login ramp | — |
| Server memory (RSS / heap) | max 126 MB / 42 MB | — |
| DB pool | max 18 of 20 connections, **0 requests ever waited** | — |
| PostgreSQL connections | max 21 | — |
| After all clients left (+10 s) | 0 WebSockets, RSS 73 MB, heap 18 MB, pool 13 idle / 0 waiting | no leaks |
| Server log | 0 errors | — |

Per endpoint (all phases):

| Endpoint | Requests | p50 ms | p95 ms | p99 ms | Statuses |
|---|---|---|---|---|---|
| list projects | 29,196 | 1.1 | 2.9 | 7.1 | 200 |
| read files | 27,116 | 0.8 | 2.3 | 5.8 | 200 |
| open project | 21,936 | 1.0 | 2.7 | 6.5 | 200 |
| read flags | 10,643 | 1.6 | 3.6 | 8.4 | 200 |
| notifications | 6,259 | 0.7 | 2.2 | 6.6 | 200 |
| save files | 4,352 | 2.2 | 5.3 | 11.4 | 1,518 × 200, 2,834 × 409 (expected conflicts) |
| members | 4,167 | 1.6 | 3.5 | 7.0 | 200 |
| login | 1,000 | 26.5 | 29.7 | 31.7 | 200 |

The event-loop "p99 ≈ 25 ms" in the metrics is the histogram's 20 ms sampling
resolution: it reads the same at idle (21–26 ms) as under load (22–30 ms).

### Baseline: the original code under the same load

`loadtest/results/baseline-original-code-1000-users.json`.

- **Code and data:** commit `6a57bb6` (before these changes), same machine,
  same seeded data, same workload (1,000 users, 1–3 s think time).
- **Steady phase:** 120 s instead of 180 s.
- **Rate limiting:** the original server has none, and it sends no
  `permissions` field, so every member acts as an editor (the old rules).

| Metric | Original code | New code |
|---|---|---|
| P95 ordinary API requests | **2,090 ms** (p50 754, p99 2,783, max 3,326) | **3.1 ms** (p50 1.1, p99 7.2) |
| P95 login | 1,024 ms | 29.7 ms |
| Throughput achieved | 257 req/s | 410 req/s |
| Chat round trip p95 | **27,125 ms** (max 55 s) | 3.4 ms |
| Chat delivery ratio | 97.7% (1,052 deliveries missing) | 100% |
| Server CPU (steady) | 123–138% | 18–21% |
| Server RSS | up to 387 MB; 302 MB after clients left | up to 126 MB; 73 MB after |
| Errors | 1 (connection reset) | 0 |

The original code **fails the P95 < 1 s target** at 1,000 users. Throughput
was capped because every user waited 1–3 s *after* each slow response.

The causes match the bottlenecks in section 3:
- Each request and each WebSocket message loaded all 1,000 users.
- Every chat broadcast ran two queries per recipient.
- File reads were serialized by a row lock.
- `scryptSync` blocked the event loop.

### Stress: 1,000 users with 50–150 ms think time (new code)

`loadtest/results/stress-1000-users-short-think.json`.

- **Purpose:** find where the new code saturates.
- **Load:** the same 1,000 users and data, but about 15× the request rate of
  realistic use.
- **Rate limits:** `RATE_LIMIT_API` and `RATE_LIMIT_IP` were raised for this
  run only. At this rate every user exceeds the per-session limit of 5 req/s,
  which is the limiter working as intended.

| Metric | Result |
|---|---|
| Requests / throughput | 1,281,754 requests, **6,642 req/s** |
| HTTP errors | **0** |
| P95 / P99 ordinary API requests | **49.9 ms / 88.9 ms** (max 284 ms) |
| Server CPU | ≈81% of one core steady (130% during the login ramp) |
| DB pool | all 20 connections busy; up to 350 requests queued for a connection (none timed out) |
| WebSockets | 1,000 open, 0 failed, 0 unexpected closes |
| Chat | 34,596 sent, 31,119 accepted and echoed (p95 35 ms) |

**Chat rejections.**
- 3,477 messages got an error reply. These are the per-socket chat limit (one
  message per 300 ms), which this think time trips.
- The numbers match exactly: 3,477 messages without an echo, and 63,657
  missing deliveries = 3,477 × 18.3 (the average room size).
- Every message that was **accepted** was delivered to every connected room
  member.

**First bottleneck under extreme load: the database pool.**
- Requests queue for one of the 20 connections, while the event loop stays
  responsive (p99 timer delay unchanged).
- Remedies:
  - raise `PG_POOL_MAX` (PostgreSQL had capacity: 22 connections in use out
    of 300), or
  - add instances. Both are configuration changes.

### Memory and connection leak check

`loadtest/leak-check.sh` with the server started under `node --expose-gc`.

- **Load:** three identical cycles of 1,000 users (20 s ramp, 40 s steady,
  200–600 ms think time).
- **Measurement:** live heap after a forced GC (`/api/metrics?gc=1`).

| | Live heap | RSS | Open WebSockets | DB pool |
|---|---|---|---|---|
| Before | 7 MB | 64 MB | 0 | 1 idle |
| After cycle 1 | 11 MB | 124 MB | 0 | 20 idle, 0 waiting |
| After cycle 2 | 11 MB | 129 MB | 0 | 20 idle, 0 waiting |
| After cycle 3 | 11 MB | 126 MB | 0 | 20 idle, 0 waiting |

- The heap does not grow between cycles. The one-time +4 MB is warm-up
  (compiled code, rate-limiter buckets, static-file cache).
- WebSockets and pool connections are all released.
- RSS stays above the starting value because V8 and the allocator keep freed
  pages; it is flat across cycles.

## 8. Limitations and what is not verified

- **Single machine.** All tests ran on one laptop over loopback. Real network
  latency, TLS termination and a separate database host were not tested.
  Absolute latencies in production will be higher.
- **One application instance** carried the load test. Multi-instance
  behaviour is verified functionally (automated two-instance test), but not
  under load. Running several instances behind the nginx configuration above
  was not tested.
- **The workload is synthetic.**
  - Live editing (Yjs) and WebRTC meetings were **not** part of the load
    test; they are covered only by functional tests.
  - The AI assistant was not exercised (it needs an external API key).
  - Analytics were not exercised under load.
- **Not tested here:** browser-side performance (Monaco, preview iframe), and
  sustained runs longer than ~4 minutes (soak testing).
- **Browser UI** was checked in Chrome with an owner, an editor, a viewer and
  a stranger (scripted with Playwright; 26 checks plus a reconnect check, all
  passing):
  - viewer read-only view and chat
  - live demotion and removal
  - stranger blocked on a direct link
  - member role controls
  - pagination and search
  - chat reconnect after a server restart
  - no JavaScript errors

  Live editing and meetings were not exercised in the browser.
- **Per-instance limits.** Rate limits are kept in memory per instance. With N
  instances the cluster-wide limit is up to N times the configured value.
- **Active Sessions** lists chat users connected to the instance that
  answers the request.
- **Chat is stored before it is broadcast**, so it is never lost. If the
  `LISTEN` connection is down, other instances miss live delivery until their
  clients reload the history; they re-validate permissions when they
  reconnect.
- **Live editing on server failure.** A live-editing update is saved before it
  is acknowledged. If the server dies mid-edit, the client keeps its draft but
  has no automatic resync (unchanged from before).
