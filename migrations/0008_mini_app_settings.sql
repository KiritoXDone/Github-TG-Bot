ALTER TABLE outbox ADD COLUMN reply_markup TEXT;

CREATE TABLE destination_release_preferences (
  chat_id TEXT PRIMARY KEY,
  receive_prereleases INTEGER NOT NULL CHECK (receive_prereleases IN (0, 1))
);

CREATE TABLE github_reply_policy (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision TEXT NOT NULL,
  chat_ids TEXT NOT NULL,
  user_ids TEXT NOT NULL
);
