import { activitySnapshot, rememberActivity } from './activity.js';
import { handleTelegram } from './bot.js';
import { flushOutbox } from './delivery.js';
import { formatEvent } from './format.js';
import { handleMiniApp } from './mini-app.js';
import { initialEditHasContentChange, releaseSnapshot, rememberRelease } from './releases.js';
import { flushGitHubReply, isTelegramReplyComment, issueNumberForNotification } from './replies.js';
import { configured, equalSecret, HttpError, ids, parseBody, readBody, validGitHubSignature } from './security.js';
import { prune, receiptStatements } from './storage.js';

const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

function publicationReceipt(repo, release) {
  if (!Number.isSafeInteger(release?.id) || release.id <= 0 || typeof release.published_at !== 'string') return null;
  const published = Date.parse(release.published_at);
  return Number.isFinite(published) ? `release-published:${repo}:${release.id}:${published}` : null;
}

async function deliverQueued(env, replyId, limit) {
  if (replyId !== undefined) await flushGitHubReply(env, replyId).catch(() => console.error('github_reply_flush_failed'));
  await flushOutbox(env, { limit });
}

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      if (path === '/api/settings') return await handleMiniApp(request, env);
      if (request.method === 'GET' && path === '/') return json({ name: 'Github-TG-Bot', source: 'https://github.com/KiritoXDone/Github-TG-Bot' });
      if (!['/health', '/webhooks/github', '/webhooks/telegram'].includes(path)) return json({ error: 'Not found' }, 404);
      if (request.method !== (path === '/health' ? 'GET' : 'POST')) return json({ error: 'Method not allowed' }, 405);
      if (!configured(env)) return json({ error: 'Worker configuration incomplete' }, 503);
      if (path === '/health') {
        await env.DB.prepare('SELECT 1 FROM subscriptions LEFT JOIN destinations USING (chat_id) LIMIT 1').first();
        await env.DB.prepare('SELECT 1 FROM release_states LIMIT 1').first();
        await env.DB.prepare('SELECT 1 FROM activity_states LIMIT 1').first();
        await env.DB.prepare('SELECT 1 FROM github_replies LIMIT 1').first();
        await env.DB.prepare('SELECT (SELECT chat_id FROM destination_release_preferences LIMIT 1), (SELECT revision FROM github_reply_policy LIMIT 1), (SELECT reply_markup FROM outbox LIMIT 1)').first();
        return json({ ok: true });
      }
      if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) throw new HttpError(415, 'Use application/json');
      const now = Math.floor(Date.now() / 1000);
      let replyId;
      if (path === '/webhooks/telegram') {
        if (!await equalSecret(env.TELEGRAM_WEBHOOK_SECRET, request.headers.get('x-telegram-bot-api-secret-token'))) throw new HttpError(401, 'Invalid Telegram secret');
        const update = parseBody(await readBody(request, 256 * 1024));
        replyId = await handleTelegram(env, update, now, url.origin) || undefined;
      } else {
        const body = await readBody(request, 1024 * 1024);
        if (!await validGitHubSignature(env.GITHUB_WEBHOOK_SECRET, body, request.headers.get('x-hub-signature-256'))) throw new HttpError(401, 'Invalid GitHub signature');
        const event = request.headers.get('x-github-event');
        const delivery = request.headers.get('x-github-delivery');
        if (!event || !/^[A-Za-z0-9-]{1,128}$/.test(delivery || '')) throw new HttpError(400, 'Missing or invalid GitHub headers');
        const payload = parseBody(body);
        if (event === 'ping') return json({ ok: true, message: 'pong' });
        const notification = formatEvent(event, payload);
        if (event === 'release') {
          // Keep diagnostic metadata, never webhook secrets or release bodies.
          console.info('github_release_event', { delivery, action: String(payload.action || '').slice(0, 40),
            release_id: Number.isSafeInteger(payload.release?.id) ? payload.release.id : null,
            draft: payload.release?.draft === true, eligible: notification !== null });
        }
        if (notification && !(await isTelegramReplyComment(env.DB, event, payload, notification.repo))) {
          // GitHub uses issue_comment for both issue and pull request conversations.
          const issueComment = event === 'issue_comment' && payload.issue && !payload.issue.pull_request;
          const prerelease = event === 'release' && payload.release?.prerelease === true;
          const id = `gh:${delivery}`;
          const token = crypto.randomUUID();
          const chats = ids(env.ALLOWED_CHAT_IDS).length ? ids(env.ALLOWED_CHAT_IDS) : ids(env.ALLOWED_USER_IDS);
          const statements = receiptStatements(env.DB, id, token, now);
          const activity = await activitySnapshot(event, payload);
          const occurrence = event === 'release' && payload.action === 'published'
            ? publicationReceipt(notification.repo, payload.release)
            : activity?.creation ? `activity-created:${notification.repo}:${activity.key}` : null;
          if (occurrence) statements.push(...receiptStatements(env.DB, occurrence, token, now));
          for (const state of activity?.states || []) {
            statements.push(rememberActivity(env.DB, notification.repo, state, id, occurrence, token, now));
          }
          const activityEdit = activity?.check ?? null;
          const snapshot = event === 'release' && ['published', 'edited'].includes(payload.action)
            ? await releaseSnapshot(payload.release) : null;
          if (snapshot) statements.push(rememberRelease(env.DB, notification.repo, snapshot, id, occurrence, token, now,
            payload.action !== 'edited' || initialEditHasContentChange(payload.release, payload.changes)));
          const edit = payload.action === 'edited' ? snapshot?.id ?? null : null;
          // All pages and recipients share one transaction and receipt. json_each
          // keeps large pushes within D1's query/parameter limits without dropping pages.
          statements.push(env.DB.prepare(`INSERT OR IGNORE INTO outbox
            (id, repo, chat_id, thread_id, text, parse_mode, next_attempt_at, created_at, batch_id, part_index, issue_number)
            SELECT ? || ':' || s.chat_id || ':' || s.thread_id || CASE WHEN page.key = 0 THEN '' ELSE ':part:' || page.key END,
              s.repo, s.chat_id, s.thread_id, page.value, ?, ?, ?, ? || ':' || s.chat_id || ':' || s.thread_id, page.key, ?
            FROM subscriptions s CROSS JOIN json_each(?) page
            LEFT JOIN destinations d ON d.chat_id = s.chat_id WHERE s.repo = ?
              AND (d.enabled = 1 OR (d.chat_id IS NULL AND s.chat_id IN (SELECT value FROM json_each(?))))
              AND (? = 0 OR COALESCE((SELECT receive_prereleases FROM destination_release_preferences
                WHERE chat_id = s.chat_id), 1) = 1)
              AND EXISTS (SELECT 1 FROM json_each(s.events) WHERE value IN (?, ?))
              AND EXISTS (SELECT 1 FROM receipts WHERE id = ? AND token = ?)
              AND (? IS NULL OR EXISTS (SELECT 1 FROM receipts WHERE id = ? AND token = ?))
              AND (? IS NULL OR EXISTS (SELECT 1 FROM release_states WHERE repo = ? AND release_id = ? AND claim_token = ?))
              AND (? IS NULL OR EXISTS (SELECT 1 FROM activity_states WHERE repo = ? AND object_key = ? AND claim_token = ?))`)
            .bind(id, notification.parse_mode, now, now, id, issueNumberForNotification(event, payload),
              JSON.stringify(notification.messages), notification.repo, JSON.stringify(chats), Number(prerelease),
              notification.category, issueComment ? 'issues' : null,
              id, token, occurrence, occurrence, token, edit, notification.repo, edit, token,
              activityEdit, notification.repo, activityEdit, token));
          const results = await env.DB.batch(statements);
          if (event === 'release') console.info('github_release_queued', { delivery, messages: results.at(-1).meta.changes });
        }
      }
      // Acknowledge only after persistence; cron recovers interrupted waitUntil work.
      ctx.waitUntil(deliverQueued(env, replyId).catch(() => console.error('outbox_flush_failed')));
      return json({ ok: true });
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      console.error('webhook_processing_failed'); // Do not log secrets or private payloads.
      return json({ error: 'Temporary processing failure' }, 503);
    }
  },
  async scheduled(controller, env, ctx) {
    if (!configured(env)) { console.error('worker_configuration_incomplete'); return; }
    // 41 Telegram queries, up to 4 for one GitHub reply, and 5 for daily cleanup.
    await deliverQueued(env, null, 20);
    // Cleanup once daily; all schedules are UTC.
    const time = new Date(controller.scheduledTime);
    if (time.getUTCHours() === 3 && time.getUTCMinutes() === 0) {
      await prune(env.DB, Math.floor(controller.scheduledTime / 1000));
    }
  },
};
