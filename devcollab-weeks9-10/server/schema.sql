CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS projects (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  owner_id   TEXT REFERENCES users(id) ON DELETE SET NULL,
  is_public  BOOLEAN DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS project_members (
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  user_id    TEXT REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (project_id, user_id)
);

CREATE TABLE IF NOT EXISTS project_files (
  id         SERIAL PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  filename   TEXT NOT NULL,
  content    TEXT DEFAULT '',
  updated_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE (project_id, filename)
);

CREATE TABLE IF NOT EXISTS code_flags (
  id          SERIAL PRIMARY KEY,
  project_id  TEXT REFERENCES projects(id) ON DELETE CASCADE,
  filename    TEXT NOT NULL,
  line_number INT  NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  created_by  TEXT REFERENCES users(id),
  assigned_to TEXT REFERENCES users(id),
  created_at  TIMESTAMPTZ DEFAULT now(),
  resolved_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS flag_comments (
  id         SERIAL PRIMARY KEY,
  flag_id    INT REFERENCES code_flags(id) ON DELETE CASCADE,
  user_id    TEXT REFERENCES users(id),
  body       TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notifications (
  id         SERIAL PRIMARY KEY,
  user_id    TEXT REFERENCES users(id) ON DELETE CASCADE,
  type       TEXT NOT NULL,
  flag_id    INT REFERENCES code_flags(id) ON DELETE CASCADE,
  project_id TEXT,
  message    TEXT NOT NULL,
  is_read    BOOLEAN DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_flags_project  ON code_flags(project_id);
CREATE INDEX IF NOT EXISTS idx_flags_assigned ON code_flags(assigned_to);
CREATE INDEX IF NOT EXISTS idx_notif_user     ON notifications(user_id, is_read);
ALTER TABLE projects
ADD COLUMN IF NOT EXISTS files_revision INTEGER NOT NULL DEFAULT 0;


CREATE TABLE IF NOT EXISTS chat_messages (
    id SERIAL PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
    created_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_chat_project
ON chat_messages(project_id, id);


CREATE TABLE IF NOT EXISTS activity_events (
    id BIGSERIAL PRIMARY KEY,
    project_id TEXT NOT NULL
        REFERENCES projects(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL
        REFERENCES users(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_activity_project_date
ON activity_events(project_id, created_at);

CREATE INDEX IF NOT EXISTS idx_activity_user_date
ON activity_events(user_id, created_at);


-- =====================================================================
-- Security, access control and scalability migration (idempotent).
-- Safe to run repeatedly: `node server/init-db.js`. Existing data is kept.
-- =====================================================================

-- Project roles. Members that existed before this migration keep full
-- editing rights ('editor'), as does a member added through the API without
-- a role (backward compatible). The UI always asks for the role explicitly.
ALTER TABLE project_members
  ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'editor';
ALTER TABLE project_members ALTER COLUMN role SET DEFAULT 'editor';
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'project_members_role_check'
  ) THEN
    ALTER TABLE project_members
      ADD CONSTRAINT project_members_role_check
      CHECK (role IN ('admin', 'editor', 'viewer'));
  END IF;
END $$;
ALTER TABLE project_members
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- Server-side sessions shared by all application instances. Only a SHA-256
-- hash of the session token is stored, so a database leak does not leak
-- usable cookies.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user    ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

-- Live-editing rooms, so every instance knows when a project is being
-- edited live (file saves are blocked meanwhile) and which instance hosts it.
CREATE TABLE IF NOT EXISTS live_rooms (
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  filename    TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (project_id, filename, instance_id)
);

-- Case-insensitive username lookups (login, add member, assign flag) used a
-- sequential scan. Make the lookup indexed and, where existing data allows,
-- unique so concurrent registrations cannot create "Bob" and "bob".
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes WHERE indexname IN
      ('idx_users_username_lower_unique', 'idx_users_username_lower')
  ) THEN
    BEGIN
      CREATE UNIQUE INDEX idx_users_username_lower_unique ON users (LOWER(username));
    EXCEPTION WHEN unique_violation THEN
      CREATE INDEX idx_users_username_lower ON users (LOWER(username));
    END;
  END IF;
END $$;

-- Indexes for the access checks and paginated lists.
CREATE INDEX IF NOT EXISTS idx_projects_owner_created
  ON projects(owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_projects_public_created
  ON projects(created_at DESC) WHERE is_public;
CREATE INDEX IF NOT EXISTS idx_members_user
  ON project_members(user_id, project_id);
CREATE INDEX IF NOT EXISTS idx_flag_comments_flag
  ON flag_comments(flag_id, created_at);
CREATE INDEX IF NOT EXISTS idx_flags_project_created
  ON code_flags(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_flags_assigned_status
  ON code_flags(assigned_to, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notif_user_created
  ON notifications(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_project_created
  ON chat_messages(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_chat_project_user
  ON chat_messages(project_id, user_id);
CREATE INDEX IF NOT EXISTS idx_activity_project_type
  ON activity_events(project_id, event_type, user_id);

-- Email two-factor authentication (optional per user).
ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS two_factor_enabled BOOLEAN NOT NULL DEFAULT false;

-- One-time email codes. Only hashes are stored. For a login, id is the hash
-- of the challenge token given to the browser after the password check; for
-- an email verification it is derived from the user id (one pending code).
CREATE TABLE IF NOT EXISTS email_codes (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose    TEXT NOT NULL CHECK (purpose IN ('login', 'verify_email')),
  email      TEXT NOT NULL,
  code_hash  TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  sends      INTEGER NOT NULL DEFAULT 1,
  sent_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS email_codes_user_idx ON email_codes (user_id);
CREATE INDEX IF NOT EXISTS email_codes_expires_idx ON email_codes (expires_at);
