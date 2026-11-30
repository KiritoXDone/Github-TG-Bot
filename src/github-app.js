const api = 'https://api.github.com';
const encoder = new TextEncoder();
const rsa = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
const base64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;

export function githubAppConfigured(env) {
  return /^[1-9]\d*$/.test(env.GITHUB_APP_ID || '') && Boolean(env.GITHUB_APP_PRIVATE_KEY);
}

function der(tag, bytes) {
  const length = [];
  for (let remaining = bytes.length; remaining > 0; remaining >>>= 8) length.unshift(remaining & 0xff);
  const header = bytes.length < 128 ? [tag, bytes.length] : [tag, 0x80 | length.length, ...length];
  return [...header, ...bytes];
}

function privateKeyDer(pem) {
  const match = /^-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----([\sA-Za-z0-9+/=]+)-----END \1-----$/.exec(pem.trim());
  if (!match) throw new Error('Invalid GitHub App PEM');
  const key = Uint8Array.from(atob(match[2].replace(/\s/g, '')), byte => byte.charCodeAt(0));
  if (match[1] === 'PRIVATE KEY') return key;
  // GitHub's PKCS#1 download needs the PKCS#8 version and rsaEncryption algorithm wrapper for Web Crypto.
  const versionAndAlgorithm = [0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  return Uint8Array.from(der(0x30, [...versionAndAlgorithm, ...der(0x04, key)]));
}

async function signAppJwt(env, now) {
  const key = await crypto.subtle.importKey('pkcs8', privateKeyDer(env.GITHUB_APP_PRIVATE_KEY), rsa, false, ['sign']);
  const header = base64url(encoder.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claims = base64url(encoder.encode(JSON.stringify({ iss: env.GITHUB_APP_ID, iat: now - 60, exp: now + 540 })));
  const input = `${header}.${claims}`;
  const signature = await crypto.subtle.sign(rsa.name, key, encoder.encode(input));
  return `${input}.${base64url(new Uint8Array(signature))}`;
}

function result(status, meta = {}, data = null) {
  return { status, meta, data, error: status === 'ok' ? null : status };
}

async function request(path, token, body) {
  const response = await fetch(`${api}${path}`, {
    method: body === undefined ? 'GET' : 'POST', redirect: 'manual', signal: AbortSignal.timeout(6000),
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2026-03-10', 'User-Agent': 'Github-TG-Bot',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const retryHeader = response.headers.get('retry-after');
  const rateLimited = response.status === 429 || (response.status === 403 &&
    (retryHeader !== null || response.headers.get('x-ratelimit-remaining') === '0'));
  const now = Math.floor(Date.now() / 1000);
  const reset = Number(response.headers.get('x-ratelimit-reset'));
  return { httpStatus: response.status,
    retryAfter: rateLimited ? Math.min(86400, Math.max(60, Number(retryHeader) || 0, (reset || 0) - now)) : 0,
    data: response.ok ? await response.json().catch(() => null) : null };
}

function authFailure({ httpStatus, retryAfter }, notFound = 'unauthorized') {
  const meta = { httpStatus, retryAfter };
  if (retryAfter || httpStatus === 408 || httpStatus >= 500) return result('retry', meta);
  return result(httpStatus === 404 ? notFound : 'unauthorized', meta);
}

export async function getRepositoryAuthorization(env, repo, now) {
  if (!githubAppConfigured(env)) return result('not_configured');
  let jwt;
  try { jwt = await signAppJwt(env, now); }
  catch { return result('not_configured'); }
  try {
    const installation = await request(`/repos/${repo}/installation`, jwt);
    if (installation.httpStatus !== 200) return authFailure(installation, 'not_installed');
    const { id, app_slug: slug } = installation.data || {};
    if (!positiveInteger(id) || typeof slug !== 'string' || !/^[a-z0-9-]+$/i.test(slug)) return result('retry');

    const access = await request(`/app/installations/${id}/access_tokens`, jwt, { repositories: [repo.split('/')[1]] });
    if (access.httpStatus !== 201) return authFailure(access);
    if (typeof access.data?.token !== 'string' || !access.data.token) return result('retry');
    return result('ok', {}, { token: access.data.token, login: `${slug.toLowerCase()}[bot]` });
  } catch {
    return result('retry');
  }
}

export async function createGitHubComment({ repo, issueNumber, token, body }) {
  try {
    const { httpStatus, retryAfter, data } = await request(`/repos/${repo}/issues/${issueNumber}/comments`, token, { body });
    const meta = { httpStatus, retryAfter };
    if (httpStatus === 201) {
      const conversation = `https://github.com/${repo}/issues/${issueNumber}`;
      const pullRequest = `https://github.com/${repo}/pull/${issueNumber}`;
      const suffix = `#issuecomment-${data?.id}`;
      const url = typeof data?.html_url === 'string' ? data.html_url.toLowerCase() : '';
      const link = positiveInteger(data?.id) && [conversation + suffix, pullRequest + suffix].includes(url)
        ? data.html_url : conversation;
      return result('ok', meta, { url: link });
    }
    if (retryAfter) return result('retry', meta);
    if (httpStatus === 408 || httpStatus >= 500) return result('uncertain', meta);
    if ([401, 403, 404].includes(httpStatus)) return result('unauthorized', meta);
    return result('rejected', meta);
  } catch {
    return result('uncertain');
  }
}
