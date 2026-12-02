import { allowedUser, ids } from './security.js';

// A fresh installation allows bot administrators. A saved, empty policy disables all replies.
export function replyAllowedSql(author, chat, fallback) {
  return `COALESCE((SELECT
    EXISTS (SELECT 1 FROM json_each(p.user_ids) WHERE value = ${author})
    OR EXISTS (SELECT 1 FROM json_each(p.chat_ids) WHERE value = ${chat} AND substr(value, 1, 1) = '-')
    FROM github_reply_policy p WHERE p.id = 1), ${fallback}) = 1`;
}

export function replyPermission(env, userId, chatId) {
  return [String(userId), String(chatId), Number(allowedUser(env, userId))];
}

export async function readReplyPolicy(env) {
  const stored = await env.DB.prepare('SELECT revision, chat_ids, user_ids FROM github_reply_policy WHERE id = 1').first();
  return stored
    ? { revision: stored.revision, chatIds: JSON.parse(stored.chat_ids), userIds: JSON.parse(stored.user_ids) }
    : { revision: null, chatIds: [], userIds: ids(env.ALLOWED_USER_IDS) };
}
