-- One token per source that may post hook events. Only the hash is stored.
CREATE TABLE hook_sources (
  token_hash TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE TABLE hook_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  key TEXT NOT NULL,
  reply_to TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  handed_at INTEGER,
  UNIQUE (source, key)
);
CREATE INDEX hook_events_open ON hook_events(id) WHERE handed_at IS NULL;
