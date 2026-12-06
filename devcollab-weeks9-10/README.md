# DevCollab — Collaborative Coding Platform

DevCollab is a web-based collaborative development
platform created as a university Web Programming
course project.

## Features

- User registration, login and session authentication
- Project creation and management
- Public and private projects
- Project ownership and member permissions
- Monaco Editor with syntax highlighting
- HTML, CSS and React JSX preview
- Developer Console with logs, warnings and runtime errors
- PostgreSQL file persistence
- File revision control and conflict resolution
- Code line flags and comments
- Developer task assignment
- Personal task dashboard
- User notifications
- Real-time project chat using WebSocket
- Active collaboration sessions

## Technology Stack

- Frontend: HTML, CSS, JavaScript
- Code Editor: Monaco Editor
- Preview: React and Babel
- Backend: Node.js REST API
- Database: PostgreSQL 16
- Real-time communication: WebSocket (ws)
- Testing: Node.js Test Runner
- Infrastructure: Docker
- Version control: Git and GitHub

## Requirements

- Node.js 18 or newer
- npm
- Docker
- Internet access for editor and preview CDN libraries

## Installation

Install dependencies:

    npm install

Create a PostgreSQL container:

    docker run --name devcollab-postgres \
      -e POSTGRES_USER=postgres \
      -e POSTGRES_PASSWORD=postgres \
      -e POSTGRES_DB=devcollab \
      -p 127.0.0.1:5432:5432 \
      -v devcollab-pgdata:/var/lib/postgresql/data \
      -d postgres:16-alpine

For an existing container:

    docker start devcollab-postgres

Configure the database:

    export DATABASE_URL="postgres://postgres:postgres@127.0.0.1:5432/devcollab"

Initialize (or migrate) the database. The command is idempotent and keeps
existing data; `npm start` also runs it automatically:

    npm run migrate

Start the application:

    npm start

Open http://localhost:3000

## Two-factor authentication

Users can protect their account with a code sent by email (sidebar →
**Account security**). Emails are sent through Resend (`RESEND_API_KEY`);
for local development, `MAIL_TRANSPORT=log npm start` prints the emails,
including codes, to the console instead. See
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#email-two-factor-authentication).

## Deployment

A Dockerfile and a Render Blueprint (`render.yaml` in the repository root)
are included. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Database

The application uses eleven PostgreSQL tables (sessions and live_rooms
were added for access control and horizontal scaling):

- users
- projects
- project_members
- project_files
- code_flags
- flag_comments
- notifications
- chat_messages
- activity_events
- sessions
- live_rooms

## Roles and access control

Every project has an owner and members with a role:

| Action | Owner | Admin | Editor | Viewer | Non-member |
|---|---|---|---|---|---|
| Open project, read code, flags, comments | ✔ | ✔ | ✔ | ✔ | public projects only |
| Read chat, join meetings, analytics, AI | ✔ | ✔ | ✔ | ✔ | ✘ |
| Save files, live editing, flags, comments, post chat | ✔ | ✔ | ✔ | ✘ | ✘ |
| Rename / change visibility, manage viewers and editors | ✔ | ✔ | ✘ | ✘ | ✘ |
| Grant or remove admins, delete the project | ✔ | ✘ | ✘ | ✘ | ✘ |

All rules are enforced on the server, for REST and WebSocket alike. Private
projects answer 404 to non-members (their existence is not revealed).
Members that existed before roles were introduced, and members added through
the API without a role, are editors. See
[docs/SCALABILITY_AND_SECURITY.md](docs/SCALABILITY_AND_SECURITY.md).

## Collaboration

Project owners and admins add members and choose their role.
Editors can edit shared project files, create flags, assign tasks and
exchange chat messages; viewers have read-only access.

File saving uses PostgreSQL transactions and revision
control. A stale revision returns HTTP 409 Conflict.

Changes to different files can be combined automatically.
Conflicting changes to the same file require manual
resolution.

## Testing

Create a separate test database:

    docker exec devcollab-postgres psql -U postgres -d devcollab -c "CREATE DATABASE devcollab_test;"

Initialize test tables:

    DATABASE_URL="postgres://postgres:postgres@127.0.0.1:5432/devcollab_test" node server/init-db.js

Run automated integration tests (functional, security, resilience and
two-instance tests):

    npm test

Run a load test (see docs/SCALABILITY_AND_SECURITY.md for details):

    createdb devcollab_load
    DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/devcollab_load npm run loadtest:seed
    DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/devcollab_load \
      TRUST_PROXY=1 METRICS_TOKEN=secret PORT=3999 npm start
    BASE=http://127.0.0.1:3999 METRICS_TOKEN=secret USERS=1000 \
      DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/devcollab_load npm run loadtest

Tests must use the dedicated devcollab_test database.

## Security

- Password hashing using scrypt (asynchronous, constant-time comparison)
- HttpOnly session cookies backed by a PostgreSQL session table (token
  hashes only); logout and expiry apply to every instance immediately
- Role-based access control (owner, admin, editor, viewer) enforced on the
  server for every REST endpoint and WebSocket
- Permission changes close or downgrade live connections immediately;
  WebSocket writes are re-authorized inside the SQL statement that saves them
- 404 for private projects to non-members (no IDOR, no existence leaks)
- Rate limiting for logins, failed logins per account, API requests and
  WebSocket connections (HTTP 429 with Retry-After)
- Origin checks for WebSockets and state-changing API requests
- Parameterized PostgreSQL queries
- Input validation and message length limits
- Sandboxed code preview

## Current limitations

- File collaboration uses revision-based saving rather
  than character-by-character real-time editing.
- Active Sessions shows chat users connected to the instance serving the
  request.
- Live editing and meetings require routing by projectId when several
  instances run behind a load balancer.
- Rate limits are counted per instance.
- Notifications are refreshed manually.
- Monaco, React and Babel use external CDN libraries.
- Local database credentials are for development only.
- Production deployment requires further hardening.

## Academic Project

Developed as a team university course project.
AI-assisted development was used during implementation.
Individual contributions are recorded in Git history.


## Extended Collaboration Features

- Developer Console with runtime errors and logs.
- WebRTC video and audio conferences.
- Screen sharing with expanded meeting layout.
- Real-time collaborative editing using Yjs.
- Colored remote cursors with developer names.
- Automatic persistence of live edits in PostgreSQL.
- Project Analytics dashboard.
- Developer contribution tracking.
- Daily activity charts and task completion statistics.
- AI Coding Assistant interface and backend integration.

## Additional Technologies

- WebRTC
- Yjs CRDT
- esbuild
- PostgreSQL activity event tracking

## AI Assistant Status

The AI interface and backend are implemented.
OpenAI API usage requires available API credits.
Local Ollama integration is planned as an alternative.
Local model download and inference testing are pending.

## Additional Limitations

- WebRTC connectivity across different networks may require TURN.
- Live editing currently supports one file per session.
- Chat reconnects automatically; live editing and meetings do not.
- Analytics records personal code activity from activation onward.
- Dedicated automated tests for newer features are pending.
