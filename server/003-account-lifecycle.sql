ALTER TABLE users ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1));
ALTER TABLE users ADD COLUMN setup_pending INTEGER NOT NULL DEFAULT 0 CHECK (setup_pending IN (0,1));
ALTER TABLE users ADD COLUMN access_version INTEGER NOT NULL DEFAULT 0;

CREATE TABLE account_recovery (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  secret_hash TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER
) STRICT;
