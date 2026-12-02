import { createGitHubComment, getRepositoryAuthorization, githubAppConfigured } from './github-app.js';
import { replyAllowedSql, replyPermission } from './reply-policy.js';
import { allowedChat, ids } from './security.js';

const retention = 30 * 86400;
const maxAttempts = 4;
const markerPattern = /^<!-- github-tg-bot:([0-9a-f-]{36}) -->\r?\n/;
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;

export function issueNumberForNotification(event, payload) {
  const subject = event === 'pull_request' ? payload.pull_request
    : ['issues', 'issue_comment'].includes(event) ? payload.issue : null;
  return positiveInteger(subject?.number) ? subject.number : null;
}

export async function queueGitHubReply(env, message, now) {
  const original = message.reply_to_message;
  const username = message.from?.username;
  if (typeof username !== 'string' || !/^[A-Za-z0-9_]+$/.test(username)) return null;
  if (!githubAppConfigured(env) || !positiveInteger(original?.message_id) || !positiveInteger(message.message_id) ||
      original.from?.id !== Number(env.TELEGRAM_BOT_TOKEN.split(':')[0]) || !message.text.trim()) return null;
  const chat = String(message.chat.id);
  const id = `tg-comment:${chat}:${message.message_id}`;
  const body = `\`tg@${username}\`\n\n${message.text}`;
  const queued = await env.DB.prepare(`INSERT OR IGNORE INTO github_replies
      (id, repo, issue_number, chat_id, thread_id, author_id, app_id, marker, body, next_attempt_at)
    SELECT ?, o.repo, o.issue_number, o.chat_id, o.thread_id, ?, ?, ?, ?, ?
    FROM outbox o JOIN subscriptions s ON s.repo = o.repo AND s.chat_id = o.chat_id AND s.thread_id = o.thread_id
    LEFT JOIN destinations d ON d.chat_id = o.chat_id
    WHERE o.chat_id = ? AND o.thread_id = ? AND o.telegram_message_id = ? AND o.finished_at >= ?
      AND o.status = 'sent' AND o.issue_number IS NOT NULL
      AND (d.enabled = 1 OR (d.chat_id IS NULL AND ? = 1))
      AND ${replyAllowedSql('?', '?', '?')}`)
    .bind(id, String(message.from.id), env.GITHUB_APP_ID, crypto.randomUUID(), body, now,
      chat, message.message_thread_id ?? 0, original.message_id, now - retention, Number(allowedChat(env, chat)),
      ...replyPermission(env, message.from.id, chat)).run();
  return queued.meta.changes ? id : null;
}

export async function isTelegramReplyComment(db, event, payload, repo) {
  if (event !== 'issue_comment' || payload.action !== 'created' || typeof payload.comment?.body !== 'string') return false;
  const marker = markerPattern.exec(payload.comment.body)?.[1];
  const login = payload.comment.user?.login;
  if (!marker || typeof login !== 'string' || !positiveInteger(payload.issue?.number)) return false;
  const reply = await db.prepare(`SELECT 1 FROM github_replies
    WHERE marker = ? AND repo = ? AND issue_number = ? AND app_login = ?`)
    .bind(marker, repo, payload.issue.number, login.toLowerCase()).first();
  return reply !== null;
}

async function finishReply(db, job, text, now) {
  // Feedback and completion commit together. The job stores deduplication metadata after clearing the text.
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO outbox (id, chat_id, thread_id, text, next_attempt_at, created_at)
      SELECT id, chat_id, thread_id, ?, ?, ? FROM github_replies
      WHERE id = ? AND attempts = ? AND finished_at IS NULL`)
      .bind(text, now, now, job.id, job.attempts),
    db.prepare(`UPDATE github_replies SET finished_at = ?, body = ''
      WHERE id = ? AND attempts = ? AND finished_at IS NULL`).bind(now, job.id, job.attempts),
  ]);
}

const uncertain = 'GitHub 未确认评论是否发布。请先检查对应 Issue 或 PR，再决定是否重新回复。';

const failures = {
  not_configured: 'GitHub App 配置无效，请检查 App ID 和私钥。',
  not_installed: '这个仓库尚未安装 GitHub App。安装后请重新回复通知。',
  unauthorized: 'GitHub App 无法在这个 Issue 或 PR 评论。请检查仓库权限或讨论是否已锁定。',
  rejected: 'GitHub 拒绝了评论。请检查评论内容和讨论状态。',
  retry: 'GitHub 暂时无法提交评论。请稍后重新回复通知。',
  uncertain,
};

async function handleResult(db, job, outcome, now) {
  if (outcome.status === 'retry' && job.attempts < maxAttempts) {
    const delay = Math.max(outcome.meta.retryAfter || 0, 30 * 2 ** (job.attempts - 1));
    await db.prepare(`UPDATE github_replies SET lease_until = 0, next_attempt_at = ?, posting_at = NULL
      WHERE id = ? AND attempts = ? AND finished_at IS NULL`).bind(now + delay, job.id, job.attempts).run();
    return;
  }
  const text = outcome.status === 'ok' ? `已发布到 GitHub\n${outcome.data.url}` : failures[outcome.status];
  await finishReply(db, job, text, now);
}

export async function flushGitHubReply(env, id = null) {
  if (!githubAppConfigured(env)) return;
  const now = Math.floor(Date.now() / 1000);
  const currentPermission = replyAllowedSql('github_replies.author_id', 'github_replies.chat_id',
    'EXISTS (SELECT 1 FROM json_each(?) WHERE value = github_replies.author_id)');
  const admins = JSON.stringify(ids(env.ALLOWED_USER_IDS));
  const job = await env.DB.prepare(`UPDATE github_replies SET lease_until = ?, attempts = attempts + 1
    WHERE id = (SELECT id FROM github_replies WHERE (? IS NULL OR id = ?) AND finished_at IS NULL
      AND next_attempt_at <= ? AND lease_until <= ? ORDER BY next_attempt_at, id LIMIT 1)
    RETURNING *, (SELECT enabled FROM destinations WHERE chat_id = github_replies.chat_id) AS destination_enabled,
      ${currentPermission} AS reply_allowed`)
    .bind(now + 120, id, id, now, now, admins).first();
  if (!job) return;
  // A previous attempt reached the non-idempotent POST. A lost response cannot safely be retried.
  if (job.posting_at !== null) return finishReply(env.DB, job, uncertain, now);
  const enabled = job.destination_enabled === null ? allowedChat(env, job.chat_id) : job.destination_enabled === 1;
  if (!enabled || !job.reply_allowed || job.app_id !== env.GITHUB_APP_ID) {
    return finishReply(env.DB, job, '评论未发布。聊天、用户或 GitHub App 的授权已变更。', now);
  }

  const authorization = await getRepositoryAuthorization(env, job.repo, now);
  if (authorization.status !== 'ok') return handleResult(env.DB, job, authorization, now);

  const started = await env.DB.prepare(`UPDATE github_replies SET posting_at = ?, app_login = ?
    WHERE id = ? AND attempts = ? AND finished_at IS NULL
      AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.repo = github_replies.repo
        AND s.chat_id = github_replies.chat_id AND s.thread_id = github_replies.thread_id)
      AND COALESCE((SELECT enabled FROM destinations WHERE chat_id = github_replies.chat_id), ?) = 1
      AND ${currentPermission}`)
    .bind(now, authorization.data.login, job.id, job.attempts, Number(allowedChat(env, job.chat_id)), admins).run();
  if (!started.meta.changes) {
    return finishReply(env.DB, job, '评论未发布。这个话题的订阅或回写授权已变更。', now);
  }

  const body = `<!-- github-tg-bot:${job.marker} -->\n\n${job.body}`;
  const outcome = await createGitHubComment({ repo: job.repo, issueNumber: job.issue_number, token: authorization.data.token, body });
  await handleResult(env.DB, job, outcome, Math.floor(Date.now() / 1000));
}
