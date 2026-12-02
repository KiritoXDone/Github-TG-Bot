import { DEFAULT_EVENTS, EVENTS, repoName } from './format.js';
import { githubAppConfigured } from './github-app.js';
import { authenticateMiniApp } from './mini-app-auth.js';
import { readReplyPolicy } from './reply-policy.js';
import { allowedChat, configured, HttpError, ids, parseBody, readBody } from './security.js';
import { registerTarget, requireConnected, resolveTarget, TargetError, threadFor } from './targets.js';

const groupType = type => type === 'group' || type === 'supergroup';
const numericId = (value, pattern) => typeof value === 'string' && pattern.test(value) && Number.isSafeInteger(Number(value));
const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

async function settings(env, actor) {
  const ownId = String(actor.from.id);
  const legacy = [...new Set([ownId, ...ids(env.ALLOWED_CHAT_IDS).filter(id => id.startsWith('-'))])];
  const [targets, subscriptions, policy] = await Promise.all([
    env.DB.prepare(`WITH visible_targets AS (
      SELECT chat_id, type, title, is_forum, enabled FROM destinations WHERE type != 'private' OR chat_id = ?
      UNION ALL SELECT value, CASE WHEN value = ? THEN 'private' ELSE 'supergroup' END,
        CASE WHEN value = ? THEN '我的私聊' ELSE value END, value != ?, 1
      FROM json_each(?) WHERE NOT EXISTS (SELECT 1 FROM destinations WHERE chat_id = value)
    )
    SELECT t.*, COALESCE(p.receive_prereleases, 1) AS receive_prereleases
    FROM visible_targets t LEFT JOIN destination_release_preferences p USING (chat_id)
    ORDER BY enabled DESC, type = 'private', title, chat_id`).bind(ownId, ownId, ownId, ownId, JSON.stringify(legacy)).all(),
    env.DB.prepare(`SELECT s.repo, s.chat_id, s.thread_id, s.events FROM subscriptions s
      LEFT JOIN destinations d USING (chat_id)
      WHERE (d.enabled = 1 AND (d.type != 'private' OR s.chat_id = ?))
        OR (d.chat_id IS NULL AND s.chat_id IN (SELECT value FROM json_each(?)))
      ORDER BY s.repo, s.chat_id, s.thread_id`).bind(ownId, JSON.stringify(legacy)).all(),
    readReplyPolicy(env),
  ]);
  return { targets: targets.results, subscriptions: subscriptions.results.map(row => ({ ...row, events: JSON.parse(row.events) })),
    policy, events: EVENTS, defaults: DEFAULT_EVENTS, githubAppReady: githubAppConfigured(env) };
}

function validateIds(list, pattern) {
  if (!Array.isArray(list) || list.length > 100 || !list.every(id => numericId(id, pattern))) {
    throw new TargetError('请填写有效的 Telegram ID，最多 100 个。');
  }
  return [...new Set(list)];
}

async function savePolicy(env, body) {
  const { revision } = body;
  if (revision !== null && (typeof revision !== 'string' || revision.length > 100)) throw new TargetError('设置版本无效，请刷新。');
  const users = validateIds(body.userIds, /^[1-9]\d*$/);
  const chats = validateIds(body.chatIds, /^-[1-9]\d*$/);
  const stored = await env.DB.prepare("SELECT chat_id FROM destinations WHERE enabled = 1 AND type IN ('group', 'supergroup')").all();
  const groups = new Set([...stored.results.map(row => row.chat_id), ...ids(env.ALLOWED_CHAT_IDS).filter(chat => chat.startsWith('-'))]);
  const updated = await env.DB.prepare(`INSERT INTO github_reply_policy (id, revision, chat_ids, user_ids)
    SELECT 1, ?, ?, ? WHERE (SELECT revision FROM github_reply_policy WHERE id = 1) IS ?
    ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, chat_ids = excluded.chat_ids, user_ids = excluded.user_ids`)
    .bind(crypto.randomUUID(), JSON.stringify(chats), JSON.stringify(users), revision);
  if (!chats.every(chat => groups.has(chat))) throw new TargetError('请先连接需要授权的群聊。');
  if (!(await updated.run()).meta.changes) throw new HttpError(409, '其他会话已保存回写设置，请刷新后重试。');
}

async function saveSubscription(env, actor, target, body, now) {
  const repo = repoName(body.repo);
  if (!repo) throw new TargetError('仓库格式应为 owner/repo。');
  const thread = threadFor(target, actor, { topic: body.threadId });
  const { chat_id: chat } = target;
  if (body.action === 'remove-subscription') {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM subscriptions WHERE repo = ? AND chat_id = ? AND thread_id = ?').bind(repo, chat, thread),
      env.DB.prepare(`UPDATE outbox SET status = 'cancelled', finished_at = ?, text = ''
        WHERE repo = ? AND chat_id = ? AND thread_id = ? AND status IN ('pending', 'failed')`).bind(now, repo, chat, thread),
    ]);
    return;
  }
  const events = body.events ?? DEFAULT_EVENTS;
  if (!Array.isArray(events) || !events.length || events.length > EVENTS.length || !events.every(event => EVENTS.includes(event))) {
    throw new TargetError('请至少选择一种通知事件。');
  }
  const canSend = target.type === 'private' || allowedChat(env, chat);
  const statements = [];
  if (target.type === 'private') {
    statements.push(env.DB.prepare(`INSERT OR IGNORE INTO destinations
      (chat_id, type, title, registered_by, updated_at) VALUES (?, 'private', ?, ?, ?)`).bind(chat, target.title, chat, now));
  }
  statements.push(env.DB.prepare(`INSERT INTO subscriptions (repo, chat_id, thread_id, events)
    SELECT ?, ?, ?, ?
    WHERE COALESCE((SELECT enabled FROM destinations WHERE chat_id = ?), ?) = 1
      AND (EXISTS (SELECT 1 FROM subscriptions WHERE chat_id = ? AND thread_id = ? AND repo = ?)
        OR (SELECT count(*) FROM subscriptions WHERE chat_id = ? AND thread_id = ?) < 50)
    ON CONFLICT(repo, chat_id, thread_id) DO UPDATE SET events = excluded.events`)
    .bind(repo, chat, thread, JSON.stringify([...new Set(events)]), chat, Number(canSend), chat, thread, repo, chat, thread));
  if (!(await env.DB.batch(statements)).at(-1).meta.changes) {
    throw new HttpError(409, '目标已停用，或这个目标/话题已达到 50 个仓库的上限。');
  }
}

async function applySetting(env, actor, body, now) {
  if (body.action === 'reply-policy') return savePolicy(env, body);
  if (typeof body.target !== 'string' || body.target.length > 40) throw new TargetError('请选择或填写推送目标。');
  const target = await resolveTarget(env, actor, body.target.trim(), true);
  const { chat_id: chat } = target;
  if (body.action === 'add-target') {
    await registerTarget(env.DB, target, actor.from.id, now).run();
    return;
  }
  requireConnected(target);
  if (body.action === 'prereleases') {
    if (typeof body.receive !== 'boolean') throw new TargetError('预发布开关无效。');
    const permitted = target.type === 'private' || allowedChat(env, chat);
    const changed = await env.DB.prepare(`INSERT INTO destination_release_preferences (chat_id, receive_prereleases)
      SELECT ?, ? WHERE COALESCE((SELECT enabled FROM destinations WHERE chat_id = ?), ?) = 1
      ON CONFLICT(chat_id) DO UPDATE SET receive_prereleases = excluded.receive_prereleases`)
      .bind(chat, Number(body.receive), chat, Number(permitted)).run();
    if (!changed.meta.changes) throw new HttpError(409, '目标已停用，请刷新。');
  } else if (body.action === 'remove-target') {
    await env.DB.batch([
      registerTarget(env.DB, target, actor.from.id, now),
      env.DB.prepare('UPDATE destinations SET enabled = 0 WHERE chat_id = ?').bind(chat),
      env.DB.prepare('DELETE FROM subscriptions WHERE chat_id = ?').bind(chat),
      env.DB.prepare(`UPDATE outbox SET status = 'cancelled', finished_at = ?, text = ''
        WHERE chat_id = ? AND status IN ('pending', 'failed')`).bind(now, chat),
    ]);
  } else if (body.action === 'save-subscription' || body.action === 'remove-subscription') {
    await saveSubscription(env, actor, target, body, now);
  } else {
    throw new TargetError('不支持的设置操作。');
  }
}

export async function handleMiniApp(request, env) {
  try {
    if (!['GET', 'POST'].includes(request.method)) return json({ error: '不支持的请求方法。' }, 405);
    if (!configured(env)) return json({ error: 'Bot 配置未完成。' }, 503);
    const now = Math.floor(Date.now() / 1000);
    const actor = await authenticateMiniApp(env, request, now);
    if (request.method === 'POST') {
      if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') throw new HttpError(415, '请使用 JSON 提交设置。');
      await applySetting(env, actor, parseBody(await readBody(request, 16384)), now);
      return json({ ok: true });
    }
    return json(await settings(env, actor));
  } catch (error) {
    if (error instanceof TargetError) return json({ error: error.message }, 400);
    if (error instanceof HttpError) return json({ error: error.message }, error.status);
    console.error('mini_app_request_failed');
    return json({ error: '暂时无法读取或保存设置，请重试。' }, 503);
  }
}
