CREATE TABLE workspace_credentials (
  user_id TEXT PRIMARY KEY,
  salt TEXT NOT NULL,
  iv TEXT NOT NULL,
  encrypted_seed TEXT NOT NULL,
  recovery_hash TEXT,
  last_step INTEGER NOT NULL,
  session_hash TEXT,
  expires INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE workspace_attempts (
  user_id TEXT PRIMARY KEY,
  starts INTEGER NOT NULL,
  attempts INTEGER NOT NULL
);
