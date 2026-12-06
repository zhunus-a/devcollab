# Deploying DevCollab

DevCollab ships as a Docker image (`Dockerfile`) and a Render Blueprint
(`render.yaml` at the repository root). The blueprint creates two resources:

- **devcollab** – web service built from the Dockerfile; HTTPS and WebSockets
  are terminated by Render.
- **devcollab-db** – managed PostgreSQL 16, reachable only from inside Render.

The database schema is created and migrated automatically on every start
(idempotent; existing data is kept).

## Deploy on Render

1. Merge the deployment files into `main` (or pick their branch in step 3).
2. Sign in at <https://dashboard.render.com> and connect your GitHub account.
3. **New → Blueprint**, choose the `devcollab` repository and the branch, and
   confirm. Render reads `render.yaml` and shows both resources.
4. When asked for `OPENAI_API_KEY`, leave it empty unless you want the AI
   assistant.
5. Click **Apply**. The first build takes a few minutes. The service is live
   when `/api/ready` answers 200, at `https://devcollab-<suffix>.onrender.com`.

Every push to the branch redeploys automatically (`autoDeploy: true`).
Render waits for the health check before switching traffic. The old instance
receives SIGTERM and shuts down gracefully.

### Plans and costs

| Resource | Blueprint plan | Limitation | Upgrade |
|---|---|---|---|
| Web service | `free` | Sleeps after ~15 min idle (first request then takes up to a minute); restarts end all WebSockets (chat reconnects automatically) | `starter` or higher: always on |
| PostgreSQL | `free` | **Expires 30 days after creation; data is deleted** unless upgraded | `basic-256mb` or higher |

Change `plan:` in `render.yaml`, or upgrade in the dashboard. For real use,
upgrade the database before the 30 days run out.

## Configuration set by the blueprint

| Variable | Value | Why |
|---|---|---|
| `DATABASE_URL` | internal connection string of `devcollab-db` | private network, no public database access (`ipAllowList: []`) |
| `NODE_ENV` | `production` | |
| `COOKIE_SECURE` | `1` | session cookies only over HTTPS |
| `TRUST_PROXY` | `1` | the app is behind Render's proxy |
| `CLIENT_IP_HEADER` | `true-client-ip` | client address for rate limits, from the edge proxy (see below) |
| `PG_POOL_MAX` | `10` | the free database allows about 100 connections |
| `METRICS_TOKEN` | generated | enables `/api/metrics` for whoever knows the token |
| `OPENAI_API_KEY` | entered by you, optional | AI assistant |
| `RESEND_API_KEY` | entered by you, optional | sends two-factor codes by email |
| `EMAIL_FROM` | entered by you, optional | sender address, e.g. `DevCollab <login@your-domain.com>` |

All other settings use their defaults, listed in
[SCALABILITY_AND_SECURITY.md](SCALABILITY_AND_SECURITY.md#5-configuration).

## Email two-factor authentication

Users can turn on two-factor in **Account security** (sidebar). It needs an
email sender; without one the option is unavailable, and accounts that
already use two-factor cannot log in (it fails closed).

1. Create an account at <https://resend.com> → **API Keys** → create a key
   with "Sending access".
2. On Render: **devcollab** service → **Environment** → set
   `RESEND_API_KEY`. Save (this redeploys).
3. Sender address (`EMAIL_FROM`):
   - **Without a domain:** leave it empty. Resend's test sender
     `onboarding@resend.dev` is used, which **only delivers to the email
     address you signed up to Resend with**. Fine for trying it out.
   - **For everyone:** in Resend, **Domains** → add a domain you own and
     add the DNS records it shows. Then set `EMAIL_FROM` to e.g.
     `DevCollab <login@your-domain.com>`.

If a code does not arrive, the service log shows `Email provider status:`
with Resend's reason (codes and recipients are never logged).

Security details:

- Codes are 6 digits and expire after 10 minutes. They are single use and
  stored only as hashes.
- Each code is bound to the sign-in attempt that asked for it. The browser
  gets no session until the code is verified.
- A sign-in attempt is void after 5 wrong codes, and 10 wrong codes per
  account in 15 minutes lock code entry.
- An account gets at most 5 code emails per 15 minutes, with 30 s between
  resends.
- Adding an email or turning two-factor on or off requires the current
  password.

## Client addresses behind Render (rate limiting)

Render's proxy *appends* to any `X-Forwarded-For` header the client sends, so
the left end of that header can be forged. The app therefore never trusts
it:

- With `CLIENT_IP_HEADER=true-client-ip`, the address comes from
  `True-Client-IP`, which Render's edge (Cloudflare) sets.
- If that header is missing, the app uses the entry that the trusted proxy
  appended. `TRUST_PROXY=1` means this is the last (rightmost) entry.

Render does not document this officially; it comes from community reports.
Verify it on the live service after the first deploy:

```bash
URL=https://devcollab-<suffix>.onrender.com
TOKEN=<METRICS_TOKEN from the Render dashboard, Environment tab>

# 1. Your real public address should be shown:
curl -s -H "x-metrics-token: $TOKEN" $URL/api/metrics | grep -o '"clientIp":"[^"]*"'

# 2. Forged headers must NOT change it:
curl -s -H "x-metrics-token: $TOKEN" -H 'True-Client-IP: 6.6.6.6' \
     -H 'X-Forwarded-For: 7.7.7.7' $URL/api/metrics | grep -o '"clientIp":"[^"]*"'
```

What the results mean:

- **Both commands show your real address:** the configuration is correct.
- **The second shows `6.6.6.6`:** the edge does not overwrite
  `True-Client-IP`. Remove `CLIENT_IP_HEADER` in the dashboard.
- **Either shows a Render-internal address (`10.x`):** one hop too few. Set
  `TRUST_PROXY=2`.

## Scaling on Render

One instance easily carries the measured load (1,000 concurrent users used
about 20% of one CPU core). To run several instances, note two limits:

- Render has no routing by query parameter. Live editing and meetings need
  all users of a project on the same instance (see
  [SCALABILITY_AND_SECURITY.md](SCALABILITY_AND_SECURITY.md#horizontal-scaling)).
- With several instances, live editing on a second instance is refused (409)
  rather than corrupted.

So stay on one instance, or put a proxy that routes by `projectId` (the nginx
configuration in that document) in front of the instances. Chat, REST,
sessions and permission changes already work across instances.

## Other hosts

The image runs anywhere Docker runs. It needs `DATABASE_URL` pointing to
PostgreSQL 13+, plus the variables above that match your proxy setup.

```bash
docker build -t devcollab devcollab-weeks9-10
docker run -p 3000:3000 \
  -e DATABASE_URL=postgres://user:pass@db-host:5432/devcollab \
  -e COOKIE_SECURE=1 -e TRUST_PROXY=1 devcollab
```

Set `COOKIE_SECURE=1` only when users reach the app over HTTPS; otherwise
browsers drop the session cookie. The container runs as an unprivileged user
and reports health through `/api/ready`.

## What was verified before deploying

- The production image was built and run against PostgreSQL 16 (the version
  the blueprint uses):
  - it created the schema on an empty database
  - Docker's health check passed
  - SIGTERM shut it down cleanly in under a second
- The full test suite passed on Node 22 (the image's version) with
  PostgreSQL 16: 47/47.
- The browser check passed against the running container (26/26).
- The Render-specific items are checked on the live service: the client-IP
  headers (above) and WebSockets through Render's proxy.
