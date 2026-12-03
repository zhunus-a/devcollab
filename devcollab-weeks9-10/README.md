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

Initialize the database:

    node server/init-db.js

Start the application:

    npm start

Open http://localhost:3000

## Database

The application uses nine PostgreSQL tables:

- users
- projects
- project_members
- project_files
- code_flags
- flag_comments
- notifications
- chat_messages
- activity_events

## Collaboration

Project owners can add and remove members.
Owners and members can edit shared project files,
create flags, assign tasks and exchange chat messages.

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

Run automated integration tests:

    npm test

Tests must use the dedicated devcollab_test database.

## Security

- Password hashing using scrypt
- HttpOnly session cookies
- Owner and member permission checks
- Parameterized PostgreSQL queries
- WebSocket authentication and origin validation
- Input validation and message length limits
- Sandboxed code preview

## Current limitations

- File collaboration uses revision-based saving rather
  than character-by-character real-time editing.
- User sessions are stored in server memory.
- Active Sessions tracks connected project chat users.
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
- Automatic reconnection is not implemented.
- Analytics records personal code activity from activation onward.
- Dedicated automated tests for newer features are pending.
