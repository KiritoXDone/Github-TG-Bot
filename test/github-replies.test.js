import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, randomUUID, verify } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { getRepositoryAuthorization } from '../src/github-app.js';

const repo = 'kiritoxdone/github-tg-bot';
const appId = '12345';
const installationId = 56789;
const installationToken = 'test-installation-token';
const actor = { id: 987, login: 'github-to-telegram[bot]', type: 'Bot' };
const githubSecret = 'test-github-secret';
const telegramSecret = 'test-telegram-secret';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
let mf;
let db;
let sent;
let comments;
let installStatus;
let commentStatus;
let onCommentPost;
let updateId = 0;

before(async () => {
  const { outputFiles } = await build({ entryPoints: ['test/worker.js'], bundle: true, write: false, format: 'esm', target: 'es2022' });
  mf = new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: 'ESModule', path: 'test/worker.js', contents: outputFiles[0].text }],
    compatibilityDate: '2026-10-01', d1Databases: ['DB'],
    bindings: {
      TELEGRAM_BOT_TOKEN: '999:TEST_ONLY', TELEGRAM_WEBHOOK_SECRET: telegramSecret,
      GITHUB_WEBHOOK_SECRET: githubSecret, ALLOWED_USER_IDS: '123', ALLOWED_CHAT_IDS: '123,-10099,-10055', BOT_USERNAME: 'test_bot',
      GITHUB_APP_ID: appId, GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs1', format: 'pem' }),
    },
    outboundService: async request => {
      const { hostname, pathname } = new URL(request.url);
      if (hostname === 'api.telegram.org') {
        assert.equal(pathname, '/bot999:TEST_ONLY/sendMessage');
        const message = { ...await request.json(), message_id: sent.length + 100 };
        sent.push(message);
        return Response.json({ ok: true, result: { message_id: message.message_id } });
      }
      assert.equal(hostname, 'api.github.com');
      const token = request.headers.get('authorization')?.replace(/^Bearer /, '');
      if (pathname.endsWith('/installation') || pathname.endsWith('/access_tokens')) {
        const [header, claims, signature] = token.split('.');
        assert.equal(JSON.parse(Buffer.from(header, 'base64url')).alg, 'RS256');
        const { iss, iat, exp } = JSON.parse(Buffer.from(claims, 'base64url'));
        assert.equal(iss, appId);
        assert.equal(exp - iat, 600);
        assert.ok(iat * 1000 < Date.now() && exp * 1000 > Date.now());
        assert.ok(verify('sha256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, 'base64url')));
        if (pathname.endsWith('/installation')) {
          assert.equal(pathname, `/repos/${repo}/installation`);
          assert.equal(request.method, 'GET');
          return Response.json({ id: installationId, app_slug: 'github-to-telegram' }, { status: installStatus });
        }
        assert.equal(request.method, 'POST');
        assert.equal(pathname, `/app/installations/${installationId}/access_tokens`);
        assert.deepEqual(await request.json(), { repositories: ['github-tg-bot'] });
        return Response.json({ token: installationToken }, { status: 201 });
      }
      assert.equal(token, installationToken);
      assert.equal(request.method, 'POST');
      const number = Number(pathname.match(new RegExp(`^/repos/${repo}/issues/(\\d+)/comments$`))?.[1]);
      assert.ok(number);
      const { body } = await request.json();
      const kind = number === 8 ? 'pull' : 'issues';
      const comment = { id: 9000 + comments.length, body, user: actor };
      comment.html_url = `https://github.com/${repo}/${kind}/${number}#issuecomment-${comment.id}`;
      comments.push({ number, comment });
      await onCommentPost?.(number, comment);
      return Response.json(comment, { status: commentStatus, headers: commentStatus === 429 ? { 'retry-after': '120' } : {} });
    },
  }));
  db = await mf.getD1Database('DB');
  for (const file of (await readdir('migrations')).filter(file => file.endsWith('.sql')).sort()) {
    for (const statement of (await readFile(`migrations/${file}`, 'utf8')).split(';').filter(sql => sql.trim())) {
      await db.prepare(statement).run();
    }
  }
});

after(async () => { await mf?.dispose(); });
beforeEach(async () => {
  await db.batch(['outbox', 'receipts', 'activity_states', 'github_replies', 'github_reply_policy', 'subscriptions', 'destinations']
    .map(table => db.prepare(`DELETE FROM ${table}`)));
  for (const [chat, thread] of [['123', 0], ['-10099', 7]]) {
    await db.prepare('INSERT INTO subscriptions (repo, chat_id, thread_id, events) VALUES (?, ?, ?, ?)')
      .bind(repo, chat, thread, '["issues","pr","comments","commits"]').run();
  }
  await db.prepare("INSERT INTO github_reply_policy (id, revision, chat_ids, user_ids) VALUES (1, 'test', ?, ?)")
    .bind('["-10055"]', '["123","456"]').run();
  sent = [];
  comments = [];
  installStatus = 200;
  commentStatus = 201;
  onCommentPost = undefined;
});

async function until(predicate) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('Timed out waiting for reply delivery');
}

async function github(event, payload) {
  const body = JSON.stringify({ repository: { full_name: repo }, sender: { login: 'octocat' }, ...payload });
  const response = await mf.dispatchFetch('https://worker.test/webhooks/github', { method: 'POST', body,
    headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': event, 'X-GitHub-Delivery': randomUUID(),
      'X-Hub-Signature-256': `sha256=${createHmac('sha256', githubSecret).update(body).digest('hex')}` } });
  assert.equal(response.status, 200, await response.text());
}

async function notify(number = 7, destinations = 2) {
  const pullRequest = number === 8;
  const kind = pullRequest ? 'pull' : 'issues';
  const before = sent.length;
  await github(pullRequest ? 'pull_request' : 'issues', { action: 'opened',
    [pullRequest ? 'pull_request' : 'issue']: { id: number, number, title: 'Fix startup', html_url: `https://github.com/${repo}/${kind}/${number}` } });
  await until(async () => (await db.prepare("SELECT count(*) AS n FROM outbox WHERE status = 'sent' AND issue_number = ?").bind(number).first()).n === destinations);
  return sent.slice(before);
}

async function telegram(original, options = {}) {
  const { chat = Number(original.chat_id), thread = original.message_thread_id, user = 123, username = 'Kirito_XD', text = 'Thanks!\n\n**Fixed.**',
    messageId = 500, id = ++updateId, botId = 999, ...fields } = options;
  const message = { message_id: messageId, text, from: { id: user, username }, chat: { id: chat, type: chat > 0 ? 'private' : 'supergroup' },
    ...(thread ? { message_thread_id: thread } : {}),
    reply_to_message: { message_id: original.message_id, from: { id: botId, is_bot: true } }, ...fields };
  const response = await mf.dispatchFetch('https://worker.test/webhooks/telegram', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': telegramSecret },
    body: JSON.stringify({ update_id: id, message }) });
  assert.equal(response.status, 200, await response.text());
}

function scheduled() {
  return mf.dispatchFetch(`https://worker.test/__scheduled?time=${Date.now()}`);
}

test('writes one Issue comment per Telegram reply and suppresses only its matching comment event', async () => {
  await db.prepare('INSERT INTO subscriptions (repo, chat_id, thread_id, events) VALUES (?, ?, ?, ?)')
    .bind(repo, '-10099', 8, '["issues"]').run();
  const source = (await notify(7, 3)).find(message => message.chat_id === '-10099' && message.message_thread_id === 7);
  // The GitHub event may arrive while the outbound request is still in flight.
  onCommentPost = (number, comment) => github('issue_comment', {
    action: 'created', sender: actor, issue: { number, title: 'Fix startup' }, comment,
  });
  await Promise.all([telegram(source), telegram(source), telegram(source)]);
  await until(() => sent.some(message => message.text.startsWith('已发布到 GitHub')));
  assert.equal(comments.length, 1);
  const [{ number, comment }] = comments;
  assert.equal(number, 7);
  assert.match(comment.body, /^<!-- github-tg-bot:[a-f0-9-]+ -->\n\n`tg@Kirito_XD`\n\nThanks!\n\n\*\*Fixed\.\*\*$/);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM outbox WHERE repo = ?').bind(repo).first()).n, 3);
  assert.equal(sent.length, 4);
  const target = message => `${message.chat_id}:${message.message_thread_id ?? 0}`;
  const feedback = sent[3];
  assert.equal(target(feedback), '-10099:7');
  assert.ok(feedback.text.endsWith(comment.html_url));
  assert.deepEqual(await db.prepare('SELECT body, repo, issue_number FROM github_replies').first(), { body: '', repo, issue_number: 7 });

  await github('issue_comment', { action: 'created', sender: actor, issue: { number, title: 'Fix startup' },
    comment: { ...comment, id: 9100, body: 'Comment made separately on GitHub',
      html_url: `https://github.com/${repo}/issues/${number}#issuecomment-9100` } });
  await until(() => sent.length === 7);
  const notifications = sent.slice(4);
  assert.deepEqual(notifications.map(target).sort(), ['-10099:7', '-10099:8', '123:0']);
  assert.ok(notifications.every(message => message.text.includes('New comment on')));
});

test('routes a private Telegram reply to the PR conversation and returns its comment URL', async () => {
  const source = (await notify(8)).find(message => message.chat_id === '123');
  onCommentPost = (number, comment) => github('issue_comment', {
    action: 'created', sender: actor, issue: { number, title: 'Fix startup', pull_request: {} }, comment,
  });
  await telegram(source, { username: 'Another_User' });
  await until(() => sent.some(message => message.text.startsWith('已发布到 GitHub')));
  assert.deepEqual(comments.map(comment => comment.number), [8]);
  assert.ok(comments[0].comment.body.includes('\n\n`tg@Another_User`\n\n'));
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM outbox WHERE repo = ?').bind(repo).first()).n, 2);
  assert.equal(sent.length, 3);
  const feedback = sent[2];
  assert.equal(feedback.chat_id, '123');
  assert.match(feedback.text, /\/pull\/8#issuecomment-9000$/);
});

test('lets selected group members or selected user IDs reply without granting management commands', async () => {
  await db.prepare('INSERT INTO subscriptions (repo, chat_id, thread_id, events) VALUES (?, ?, ?, ?)')
    .bind(repo, '-10055', 9, '["issues"]').run();
  const notices = await notify(7, 3);
  const selectedGroup = notices.find(message => message.chat_id === '-10055');
  const otherGroup = notices.find(message => message.chat_id === '-10099');
  await telegram(selectedGroup, { user: 666, username: 'Group_Member' });
  await until(() => sent.length === 4);
  assert.ok(comments[0].comment.body.includes('`tg@Group_Member`'));
  await telegram(otherGroup, { user: 456, username: 'Selected_User' });
  await until(() => sent.length === 5);
  assert.ok(comments[1].comment.body.includes('`tg@Selected_User`'));

  await telegram(otherGroup, { user: 666, messageId: 501 });
  await telegram(selectedGroup, { from: { id: 666, first_name: 'Member' }, messageId: 502 });
  await telegram(selectedGroup, { user: 666, text: `/unsub ${repo}`, messageId: 503 });
  await telegram(otherGroup, { user: 456, text: `/unsub ${repo}`, messageId: 504 });
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM github_replies').first()).n, 2);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM subscriptions').first()).n, 3);
});

test('defaults to bot administrators and lets a saved empty policy disable all replies', async () => {
  const source = (await notify()).find(message => message.chat_id === '-10099');
  await db.prepare('DELETE FROM github_reply_policy').run();
  await telegram(source, { user: 456, messageId: 501 });
  await telegram(source, { user: 123, messageId: 502 });
  await until(() => comments.length === 1 && sent.length === 3);
  await db.prepare("INSERT INTO github_reply_policy (id, revision, chat_ids, user_ids) VALUES (1, 'off', '[]', '[]')").run();
  await telegram(source, { user: 123, messageId: 503 });
  assert.equal((await db.prepare('SELECT count(*) AS n FROM github_replies').first()).n, 1);
});

test('ignores unauthorized, username-less, unrelated, stale and cross-topic Telegram replies', async () => {
  const source = (await notify()).find(message => message.chat_id === '-10099');
  await telegram(source, { user: 666, messageId: 501 });
  await telegram(source, { botId: 666, messageId: 502 });
  await telegram(source, { thread: 8, messageId: 503 });
  await telegram(source, { sender_chat: { id: -10099 }, messageId: 504 });
  await telegram({ ...source, message_id: 9999 }, { messageId: 505 });
  await telegram(source, { from: { id: 123, first_name: 'Kirito' }, messageId: 506 });
  await db.prepare('UPDATE outbox SET finished_at = 1 WHERE issue_number = 7').run();
  await telegram(source, { messageId: 507 });
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM github_replies').first()).n, 0);
  assert.equal(comments.length, 0);
  assert.equal(sent.length, 2);
});

test('retries a rate-limited write via Cron but never automatically repeats an ambiguous POST', async () => {
  const source = (await notify()).find(message => message.chat_id === '123');
  commentStatus = 429;
  await telegram(source);
  const now = Math.floor(Date.now() / 1000);
  await until(async () => (await db.prepare('SELECT next_attempt_at FROM github_replies').first()).next_attempt_at >= now + 119);
  await scheduled();
  assert.equal(comments.length, 1);
  commentStatus = 503;
  await db.prepare('UPDATE github_replies SET next_attempt_at = 0').run();
  await scheduled();
  assert.equal(comments.length, 2);
  assert.match(sent[2].text, /未确认评论是否发布/);
  await scheduled();
  await telegram(source);
  assert.equal(comments.length, 2);
});

test('reports a missing repository installation without attempting a comment', async () => {
  const source = (await notify()).find(message => message.chat_id === '123');
  installStatus = 404;
  await telegram(source);
  await until(() => sent.length === 3);
  assert.match(sent[2].text, /尚未安装 GitHub App/);
  assert.equal(comments.length, 0);
});

test('the GitHub App adapter can run locally without credentials', async () => {
  for (const env of [{}, { GITHUB_APP_ID: appId, GITHUB_APP_PRIVATE_KEY: 'malformed' }]) {
    assert.deepEqual(await getRepositoryAuthorization(env, repo, 0),
      { status: 'not_configured', meta: {}, data: null, error: 'not_configured' });
  }
});
