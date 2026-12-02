import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const token = '999:TEST_ONLY';
const telegramSecret = 'telegram-test-secret';
const base = 'https://worker.test';
const appKey = createHmac('sha256', 'WebAppData').update(token).digest();
let mf;
let db;
let deliveries;
let actorStatus;
let updateId = 0;

function credentials(id = 123, now = Math.floor(Date.now() / 1000)) {
  const data = new URLSearchParams({
    user: JSON.stringify({ id, first_name: 'Test + User' }), query_id: 'AAE/example',
    auth_date: String(now), signature: 'example-third-party-signature',
  });
  data.sort();
  data.set('hash', createHmac('sha256', appKey).update([...data].map(pair => pair.join('=')).join('\n')).digest('hex'));
  return data.toString();
}

function api(data, initData = credentials()) {
  return mf.dispatchFetch(`${base}/api/settings`, {
    method: data ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': initData },
    body: data ? JSON.stringify(data) : undefined,
  });
}

async function successful(data) {
  const res = await api(data);
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(res.headers.get('cache-control'), 'no-store');
  return json;
}

async function telegramCommand(user, chat, type) {
  const update_id = ++updateId;
  const response = await mf.dispatchFetch(`${base}/webhooks/telegram`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': telegramSecret },
    body: JSON.stringify({ update_id, message: { text: '/settings', from: { id: user },
      chat: { id: chat, type } } }) });
  assert.equal(response.status, 200);
  return update_id;
}

async function sentAfter(update, count) {
  for (let attempt = 0; deliveries.length < count && attempt < 100; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(deliveries.length, count);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM receipts WHERE id = ?').bind(`tg:${update}`).first()).n, 1);
}

before(async () => {
  const bundled = await build({ entryPoints: ['test/worker.js'], bundle: true, write: false, format: 'esm' });
  mf = new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: 'ESModule', path: 'test/worker.js', contents: bundled.outputFiles[0].text }],
    compatibilityDate: '2026-10-01', d1Databases: ['DB'],
    bindings: { TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: telegramSecret,
      GITHUB_WEBHOOK_SECRET: 'test-github-secret', ALLOWED_USER_IDS: '123,456', BOT_USERNAME: 'test_bot' },
    outboundService: async request => {
      assert.equal(new URL(request.url).hostname, 'api.telegram.org');
      const method = new URL(request.url).pathname.split('/').at(-1);
      const args = await request.json();
      if (method === 'getChat') {
        const channel = args.chat_id === '@news_test' || args.chat_id === '-10011';
        return Response.json({ ok: true, result: channel
          ? { id: -10011, type: 'channel', title: 'Project news' }
          : { id: -10022, type: 'supergroup', title: 'Development', is_forum: true } });
      }
      if (method === 'getChatMember') {
        const status = args.user_id === 999 ? 'administrator' : actorStatus;
        return Response.json({ ok: true, result: { status, can_post_messages: true } });
      }
      assert.equal(method, 'sendMessage');
      deliveries.push(args);
      return Response.json({ ok: true, result: { message_id: deliveries.length } });
    },
  }));
  db = await mf.getD1Database('DB');
  for (const name of (await readdir('migrations')).filter(name => name.endsWith('.sql')).sort()) {
    const sql = await readFile(`migrations/${name}`, 'utf8');
    await db.batch(sql.split(';').filter(part => part.trim()).map(part => db.prepare(part)));
  }
});

after(async () => { await mf?.dispose(); });
beforeEach(async () => {
  await db.batch(['destination_release_preferences', 'github_reply_policy', 'subscriptions', 'destinations', 'receipts', 'outbox']
    .map(table => db.prepare(`DELETE FROM ${table}`)));
  deliveries = [];
  actorStatus = 'administrator';
});

test('only a Telegram-signed, current administrator can read or change settings', async () => {
  assert.equal((await api(undefined, '')).status, 401);
  assert.equal((await api(undefined, credentials().replace('Test', 'Fake'))).status, 401);
  assert.equal((await api(undefined, credentials(123, Math.floor(Date.now() / 1000) - 3660))).status, 401);
  assert.equal((await api(undefined, credentials() + '&user=%7B%7D')).status, 401);
  assert.equal((await api(undefined, credentials(789))).status, 403);
  assert.equal((await api({ action: 'add-target', target: 'me' }, credentials(789))).status, 403);
  const clean = await successful();
  assert.deepEqual(clean.targets.map(target => target.chat_id), ['123']);
  assert.deepEqual(clean.policy, { revision: null, chatIds: [], userIds: ['123', '456'] });
});

test('Telegram command sends an HTTPS Mini App launcher only in private chat', async () => {
  const update = await telegramCommand(123, -10022, 'supergroup');
  await sentAfter(update, 1);
  assert.equal(deliveries[0].chat_id, '123');
  assert.equal(deliveries[0].reply_markup, undefined);
  const privateUpdate = await telegramCommand(123, 123, 'private');
  await sentAfter(privateUpdate, 2);
  assert.equal(deliveries[1].reply_markup.inline_keyboard[0][0].web_app.url, `${base}/app/`);
});

test('settings cover connections, target release preferences, topics and subscription management', async () => {
  await successful({ action: 'add-target', target: '@news_test' });
  await successful({ action: 'add-target', target: '-10022' });
  await successful({ action: 'prereleases', target: '-10011', receive: false });
  await successful({ action: 'add-target', target: '-10011' });
  assert.equal((await api({ action: 'add-target', target: '456' })).status, 400);
  assert.equal((await api({ action: 'save-subscription', target: '-10011', threadId: 7, repo: 'Owner/Repo' })).status, 400);
  await successful({ action: 'save-subscription', target: '-10022', threadId: 7, repo: 'Owner/Repo' });
  await successful({ action: 'save-subscription', target: '-10011', repo: 'Owner/Repo', events: ['release'] });
  await successful({ action: 'save-subscription', target: '-10022', threadId: 7, repo: 'Owner/Repo', events: ['issues'] });
  const snapshot = await successful();
  assert.equal(snapshot.targets.find(target => target.chat_id === '-10011').receive_prereleases, 0);
  assert.equal(snapshot.targets.find(target => target.chat_id === '-10022').receive_prereleases, 1);
  assert.deepEqual(snapshot.subscriptions,
    [{ repo: 'owner/repo', chat_id: '-10011', thread_id: 0, events: ['release'] },
      { repo: 'owner/repo', chat_id: '-10022', thread_id: 7, events: ['issues'] }]);
  actorStatus = 'member';
  assert.equal((await api({ action: 'prereleases', target: '-10011', receive: true })).status, 400);
  actorStatus = 'administrator';
  await successful({ action: 'remove-subscription', target: '-10022', threadId: 7, repo: 'Owner/Repo' });
  await successful({ action: 'remove-target', target: '-10011' });
  const changed = await successful();
  assert.deepEqual(changed.subscriptions, []);
  assert.equal(changed.targets.find(target => target.chat_id === '-10011').enabled, 0);
});

test('reply policy accepts connected groups and numeric users, detects conflicting writes and can disable replies', async () => {
  await successful({ action: 'add-target', target: '-10022' });
  await successful({ action: 'add-target', target: '@news_test' });
  assert.equal((await api({ action: 'reply-policy', revision: null, chatIds: ['-10011'], userIds: [] })).status, 400);
  const policy = { action: 'reply-policy', revision: null, chatIds: ['-10022'], userIds: ['789', '789'] };
  const writes = await Promise.all([api(policy), api(policy)]);
  assert.deepEqual(writes.map(r => r.status).sort(), [200, 409]);
  const { policy: saved } = await successful();
  assert.deepEqual(saved.chatIds, ['-10022']);
  assert.deepEqual(saved.userIds, ['789']);
  await successful({ action: 'reply-policy', revision: saved.revision, chatIds: [], userIds: [] });
  assert.deepEqual((await successful()).policy.userIds, []);
});

test('another bot administrator cannot read private targets and their subscriptions', async () => {
  await successful({ action: 'save-subscription', target: 'me', repo: 'Private/Example' });
  assert.equal((await successful()).subscriptions.length, 1);
  const response = await api(undefined, credentials(456));
  const snapshot = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(snapshot.targets.map(target => target.chat_id), ['456']);
  assert.deepEqual(snapshot.subscriptions, []);
});
