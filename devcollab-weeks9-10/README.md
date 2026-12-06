# DevCollab — Collaborative Coding Platform

DevCollab is a web platform where students and developers work on small
coding projects together: they edit the same files live, see the result in a
preview, discuss in chat or a video meeting, and flag lines for review.
It was built as a university Web Programming course project.

**Live demo:** https://devcollab-yhx0.onrender.com
(free hosting: the first visit after a quiet period can take up to a minute)

## Contents

- [Features](#features)
- [Technology stack](#technology-stack)
- [Run it locally](#run-it-locally)
- [Configuration](#configuration)
- [Testing](#testing)
- [Deployment](#deployment)
- [Project structure](#project-structure)
- [Database](#database)
- [REST API](#rest-api)
- [Roles and access control](#roles-and-access-control)
- [Security](#security)
- [Known limitations](#known-limitations)
- [Further documentation](#further-documentation)

## Features

**Accounts**
- Registration, login and logout with server-side sessions
- Optional two-factor authentication with a code sent by email
- Guest mode: browse public projects read-only without an account

**Projects**
- Create, rename, describe, delete projects; public or private
- Members with roles: owner, admin, editor, viewer
- Search and paginated project lists, shareable `#project=` links

**Editing**
- Monaco code editor (the editor of VS Code) for `App.js`, `styles.css`,
  `index.html`
- Live collaborative editing (Yjs) with colored cursors and names
- Saving with revision control: conflicting saves are detected (409) and
  resolved in a dialog
- Full-screen editor with an option to hide side panels
  (Ctrl/⌘ + Shift + Enter)
- Live preview of HTML, CSS and React JSX, with a developer console showing
  logs and runtime errors

**Collaboration**
- Real-time project chat (WebSocket) with history
- Video and audio meetings with screen sharing (WebRTC)
- Line flags with comments, task assignment, personal task list,
  notifications
- Active sessions overview and project analytics (activity charts,
  contributions)
- AI coding assistant (OpenAI; needs an API key with credit)

**Responsive design:** works on desktop, tablet and phone. On narrow screens
the navigation and editor stack vertically and the file list becomes tabs.

## Technology stack

| Part | Technology |
|---|---|
| Frontend | HTML, CSS, JavaScript (no framework), Monaco Editor |
| Preview | React and Babel (in a sandboxed iframe) |
| Backend | Node.js `http` module: REST API and WebSocket (`ws`) |
| Real-time | WebSocket chat, Yjs CRDT live editing, WebRTC meetings |
| Database | PostgreSQL 16 (`pg`), with LISTEN/NOTIFY between server instances |
| Email | Resend HTTP API (two-factor codes) |
| Testing | Node.js test runner, Playwright (browser checks), custom load generator |
| Deployment | Docker, Render (Blueprint in `render.yaml`) |
| Version control | Git and GitHub, pull requests |

## Run it locally

Requirements: Node.js 18 or newer (22 recommended), npm, Docker (for
PostgreSQL), and Internet access (the editor and preview load libraries from
a CDN).

1. Install dependencies:

       npm install

2. Start PostgreSQL in Docker:

       docker run --name devcollab-postgres \
         -e POSTGRES_USER=postgres \
         -e POSTGRES_PASSWORD=postgres \
         -e POSTGRES_DB=devcollab \
         -p 127.0.0.1:5432:5432 \
         -v devcollab-pgdata:/var/lib/postgresql/data \
         -d postgres:16-alpine

   Later, start the existing container with `docker start devcollab-postgres`.

3. Point the app at the database:

       export DATABASE_URL="postgres://postgres:postgres@127.0.0.1:5432/devcollab"

4. Start the server. It creates or migrates the tables automatically; the
   migration is idempotent and keeps existing data. It can also be run on
   its own with `npm run migrate`.

       npm start

5. Open http://localhost:3000, register an account and create a project.

To try two-factor authentication locally without an email account, start
with `MAIL_TRANSPORT=log npm start`. Emails, including the codes, are then
printed to the terminal instead of sent.

## Configuration

All settings are environment variables; only `DATABASE_URL` is required.

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | local PostgreSQL | Database connection |
| `PORT` | 3000 | HTTP port |
| `COOKIE_SECURE` | off | `1` = session cookie only over HTTPS (set in production) |
| `RESEND_API_KEY` | unset | Sends two-factor codes by email |
| `EMAIL_FROM` | `DevCollab <onboarding@resend.dev>` | Sender of code emails |
| `OPENAI_API_KEY` | unset | Enables the AI assistant |
| `OPENAI_MODEL` | `gpt-5.4-mini` | Model used by the AI assistant |
| `TRUST_PROXY`, `CLIENT_IP_HEADER` | off | Client address behind a reverse proxy (rate limiting) |
| `METRICS_TOKEN` | unset | Enables `/api/metrics` for requests with this token |

The full list, including pool sizes, timeouts and rate limits, is in
[docs/SCALABILITY_AND_SECURITY.md](docs/SCALABILITY_AND_SECURITY.md#5-configuration).

## Testing

The tests run against a separate database, `devcollab_test`, and refuse to
run on any other.

    docker exec devcollab-postgres psql -U postgres -c "CREATE DATABASE devcollab_test;"
    DATABASE_URL="postgres://postgres:postgres@127.0.0.1:5432/devcollab_test" npm run migrate
    TEST_DATABASE_URL="postgres://postgres:postgres@127.0.0.1:5432/devcollab_test" npm test

`npm test` runs 60 integration tests that start real server processes:

| File | Covers |
|---|---|
| `api.test.js` | Registration, login, project CRUD, members, files |
| `file-conflicts.test.js` | Revisions, conflicting saves |
| `flags.test.js` | Line flags, comments, tasks |
| `chat.test.js` | Chat over WebSocket |
| `security.test.js` | Roles on every endpoint and WebSocket, 401/403/404, immediate revocation |
| `resilience.test.js` | Rate limits, login lockout, proxy headers, database outage, 50 concurrent saves, two server instances |
| `twofactor.test.js` | Email verification, code login, expiry, attempt limits, single use |

A load test with 1,000 simulated concurrent users is included; see
[docs/SCALABILITY_AND_SECURITY.md](docs/SCALABILITY_AND_SECURITY.md) for how
to run it and the measured results.

## Deployment

The app runs in Docker (`Dockerfile`) and deploys to Render from the
Blueprint `render.yaml` in the repository root: one web service and one
PostgreSQL database. Every merge to `main` redeploys automatically. Steps,
costs and settings: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Project structure

    devcollab-weeks9-10/
    ├── server/            Node.js backend
    │   ├── index.js         HTTP server, REST routes, static files
    │   ├── auth.js          passwords, sessions, cookies
    │   ├── twofactor.js     email two-factor authentication
    │   ├── mailer.js        email sending (Resend)
    │   ├── access.js        roles and permission checks
    │   ├── rate-limit.js    rate limiting
    │   ├── chat.js          chat WebSocket
    │   ├── collab.js        live editing WebSocket (Yjs)
    │   ├── meeting.js       meeting signaling WebSocket (WebRTC)
    │   ├── realtime.js      events between server instances (LISTEN/NOTIFY)
    │   ├── flags.js, analytics.js, ai.js, activity.js
    │   ├── db.js            connection pool
    │   ├── schema.sql       database schema (idempotent)
    │   └── init-db.js       migration runner
    ├── public/            frontend (index.html, app.js, styles.css, ...)
    ├── client/            source of the bundled live-editing libraries
    ├── tests/             automated tests
    ├── loadtest/          load test generator and results
    ├── docs/              deployment, security/scalability, weekly reports
    └── Dockerfile

## Database

PostgreSQL with twelve tables:

| Table | Holds |
|---|---|
| `users` | accounts, password hashes, email and two-factor settings |
| `sessions` | login sessions (hashed tokens) |
| `email_codes` | pending two-factor and email confirmation codes (hashed) |
| `projects` | projects, owner, visibility, revision |
| `project_members` | members and their roles |
| `project_files` | file contents |
| `code_flags`, `flag_comments` | line flags and their comments |
| `notifications` | user notifications |
| `chat_messages` | chat history |
| `activity_events` | analytics events |
| `live_rooms` | which server hosts a live-editing session |

## REST API

All endpoints use JSON. Write requests from other websites are refused.

| Method and path | Purpose | Access |
|---|---|---|
| `POST /api/auth/register` | Create an account | anyone |
| `POST /api/auth/login` | Log in (may ask for a two-factor code) | anyone |
| `POST /api/auth/2fa/verify`, `/resend` | Finish a two-factor login | during login |
| `POST /api/auth/logout`, `GET /api/me` | Log out, current user | logged in |
| `GET /api/account`, `POST /api/account/email`, `/email/verify`, `/2fa` | Email and two-factor settings | logged in |
| `GET /api/projects?scope=&q=&limit=&offset=` | List and search projects | public ones for anyone |
| `POST /api/projects` | Create a project | logged in |
| `GET` / `PATCH` / `DELETE /api/projects/:id` | Read, update, delete a project | by role |
| `GET` / `PUT /api/projects/:id/files` | Read and save files | by role |
| `GET` / `POST` / `PATCH` / `DELETE /api/projects/:id/members[/:userId]` | Manage members | by role |
| `GET /api/projects/:id/messages` | Chat history | members |
| `/api/projects/:id/flags`, `/api/flags/:id[/comments]`, `/api/me/tasks`, `/api/notifications` | Flags, comments, tasks, notifications | by role |
| `GET /api/analytics/projects`, `GET /api/projects/:id/analytics` | Analytics overview and per project | logged in / members |
| `GET /api/sessions/active` | Active collaboration sessions | logged in |
| `POST /api/ai/assist` | AI assistant | members |
| `GET /api/health`, `/api/ready` | Health checks | anyone |

WebSockets: `/ws/chat`, `/ws/collab` (live editing) and `/ws/meeting`, all
with the same login and role checks.

Errors come back as `{ "error": "message" }` with a matching status: 400
invalid input, 401 not logged in, 403 not allowed, 404 not found (also for
private projects you cannot see), 409 conflict, 413 too large, 429 too many
requests (with `Retry-After`), 503 temporarily unavailable.

## Roles and access control

| Action | Owner | Admin | Editor | Viewer | Non-member |
|---|---|---|---|---|---|
| Open project, read code, flags, comments | ✔ | ✔ | ✔ | ✔ | public projects only |
| Read chat, join meetings, analytics, AI | ✔ | ✔ | ✔ | ✔ | ✘ |
| Save files, live editing, flags, comments, post chat | ✔ | ✔ | ✔ | ✘ | ✘ |
| Rename / change visibility, manage viewers and editors | ✔ | ✔ | ✘ | ✘ | ✘ |
| Grant or remove admins, delete the project | ✔ | ✘ | ✘ | ✘ | ✘ |

All rules are enforced on the server, for REST and WebSocket alike; the
interface only mirrors them. Removing a member or lowering their role takes
effect immediately, including on open connections.

## Security

- Passwords hashed with scrypt; constant-time comparison
- HttpOnly, SameSite session cookies (Secure in production); only token
  hashes are stored
- Optional email two-factor authentication: 6-digit single-use codes,
  10-minute expiry, attempt and sending limits
- Role-based access control on every endpoint and WebSocket; 404 instead of
  403 for private projects, so their existence is not revealed
- Rate limiting for logins, failed logins per account, code emails, API
  requests and WebSocket connections (HTTP 429 with `Retry-After`)
- Origin checks against cross-site requests and WebSocket hijacking
- Parameterized SQL queries, input validation and size limits everywhere
- Code preview runs in a sandboxed iframe
- Security headers (`X-Frame-Options`, `X-Content-Type-Options`,
  `Referrer-Policy`)

Details: [docs/SCALABILITY_AND_SECURITY.md](docs/SCALABILITY_AND_SECURITY.md).

## Known limitations

- **Hosting:** the free Render plan sleeps when idle, and the free database
  expires after 30 days.
- **Email:** without your own domain in Resend, two-factor codes can only be
  sent to the Resend account owner's address.
- **AI assistant:** needs an OpenAI API key with paid credit.
- **Meetings:** WebRTC across some networks needs a TURN server, which is
  not configured.
- **Reconnection:** chat reconnects automatically; live editing and
  meetings must be restarted after a connection drop.
- **Live editing:** one file per live session.
- **Scaling:** several server instances need a load balancer that routes by
  project for live editing and meetings. Rate limits are counted per
  instance.
- **Notifications:** refreshed manually, not pushed.
- **CDN:** Monaco, React and Babel are loaded from external CDNs.

## Further documentation

- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md): deploying to Render, settings,
  post-deploy checks
- [docs/SCALABILITY_AND_SECURITY.md](docs/SCALABILITY_AND_SECURITY.md):
  access control, performance work, load test results
- [docs/WEEK_09_REPORT.md](docs/WEEK_09_REPORT.md),
  [docs/WEEK_10_REPORT.md](docs/WEEK_10_REPORT.md): weekly progress reports

## Academic project

Developed as a team university course project. AI-assisted development was
used during implementation. Individual contributions are recorded in the Git
history.
