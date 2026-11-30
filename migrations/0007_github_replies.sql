ALTER TABLE outbox ADD COLUMN issue_number INTEGER;
ALTER TABLE outbox ADD COLUMN telegram_message_id INTEGER;
CREATE INDEX outbox_telegram_reply ON outbox(chat_id, telegram_message_id)
  WHERE telegram_message_id IS NOT NULL;

CREATE TABLE github_replies (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  chat_id TEXT NOT NULL,
  thread_id INTEGER NOT NULL,
  author_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  marker TEXT NOT NULL UNIQUE,
  app_login TEXT,
  body TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_until INTEGER NOT NULL DEFAULT 0,
  posting_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX github_replies_pending ON github_replies(next_attempt_at, lease_until)
  WHERE finished_at IS NULL;
CREATE INDEX github_replies_finished ON github_replies(finished_at)
  WHERE finished_at IS NOT NULL;
