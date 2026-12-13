DELETE FROM outbox WHERE id GLOB 'tg-comment:*' AND status IN ('pending', 'failed');
DROP INDEX outbox_telegram_reply;
ALTER TABLE outbox DROP COLUMN issue_number;
ALTER TABLE outbox DROP COLUMN telegram_message_id;
DROP TABLE github_replies;
DROP TABLE github_reply_policy;
