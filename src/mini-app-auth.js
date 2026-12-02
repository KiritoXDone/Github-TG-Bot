import { allowedUser, HttpError } from './security.js';

const encoder = new TextEncoder();
const algorithm = { name: 'HMAC', hash: 'SHA-256' };
const maxAgeSeconds = 3600;

export async function authenticateMiniApp(env, request, now) {
  const initData = request.headers.get('X-Telegram-Init-Data');
  const invalid = new HttpError(401, '请在 Bot 私聊中重新打开 /settings。');
  if (!initData || initData.length > 8192) throw invalid;
  const params = new URLSearchParams(initData);
  if (new Set(params.keys()).size !== params.size ||
      [...params].some(([key, value]) => !/^[a-z_]+$/.test(key) || /[\r\n]/.test(value))) throw invalid;
  const hash = params.get('hash');
  const authDate = Number(params.get('auth_date'));
  if (!/^[0-9a-f]{64}$/i.test(hash || '') || !Number.isSafeInteger(authDate) ||
      authDate > now + 60 || authDate < now - maxAgeSeconds) throw invalid;
  params.delete('hash');
  params.sort();
  const check = Array.from(params, ([key, value]) => `${key}=${value}`).join('\n');
  const seed = await crypto.subtle.importKey('raw', encoder.encode('WebAppData'), algorithm, false, ['sign']);
  const secret = await crypto.subtle.sign('HMAC', seed, encoder.encode(env.TELEGRAM_BOT_TOKEN));
  const key = await crypto.subtle.importKey('raw', secret, algorithm, false, ['verify']);
  const signature = Uint8Array.from(hash.match(/../g), hex => parseInt(hex, 16));
  if (!await crypto.subtle.verify('HMAC', key, signature, encoder.encode(check))) throw invalid;

  let user;
  try { user = JSON.parse(params.get('user')); } catch { throw invalid; }
  if (!Number.isSafeInteger(user?.id) || user.id <= 0 || user.is_bot) throw invalid;
  if (!allowedUser(env, user.id)) throw new HttpError(403, '这个 Telegram 账号没有管理权限。');
  return { from: { id: user.id }, chat: { id: user.id, type: 'private' } };
}
