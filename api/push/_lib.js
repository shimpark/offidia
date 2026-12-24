// Web Push Vercel Functions 공통 헬퍼 (CommonJS).
// 파일 이름이 _ 로 시작하므로 Vercel 이 라우트(/api/push/_lib)로 노출하지 않는다.
'use strict';

const crypto = require('node:crypto');

const SUBS_KEY = 'offidia:push:subs';
// Hash: field = 구독 endpoint, value = 정규화된 수신 대상 ID(target).
const TARGETS_KEY = 'offidia:push:endpoint_target';
const TARGET_RE = /^[a-z0-9._@+-]{1,100}$/;
const MAX_BODY_BYTES = 16 * 1024;

// Web Push 서비스(브라우저 푸시 엔드포인트)로 허용하는 호스트.
const PUSH_SERVICE_HOSTS = new Set([
  'fcm.googleapis.com',
  'android.googleapis.com',
  'web.push.apple.com',
  'updates.push.services.mozilla.com',
  'notify.windows.com'
]);

function sendJson(res, status, payload, extraHeaders) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (extraHeaders) {
    for (const name of Object.keys(extraHeaders)) res.setHeader(name, extraHeaders[name]);
  }
  res.end(body);
}

function httpError(status, message, extra) {
  const err = new Error(message);
  err.statusCode = status;
  if (extra !== undefined) err.extra = extra;
  return err;
}

function sendError(res, err) {
  const status = (err && Number.isInteger(err.statusCode)) ? err.statusCode : 500;
  const message = status === 500 ? 'Internal server error' : (err && err.message ? err.message : 'Request failed');
  if (status === 500) console.error('push api error:', err);
  const payload = { error: message };
  if (err && err.extra !== undefined) payload.missing = err.extra;
  return sendJson(res, status, payload);
}

function parseJsonText(text) {
  const raw = typeof text === 'string' ? text : '';
  if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) throw httpError(413, 'Payload too large');
  if (!raw.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw httpError(400, 'Invalid JSON body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw httpError(400, 'JSON body must be an object');
  }
  return parsed;
}

// 요청 본문 JSON 을 크기 제한(16KB)과 함께 안전하게 읽는다.
// Vercel 이 미리 파싱한 req.body 와 스트림 req 둘 다 지원한다.
async function readJson(req) {
  if (req && req.body !== undefined && req.body !== null) {
    if (Buffer.isBuffer(req.body)) return parseJsonText(req.body.toString('utf8'));
    if (typeof req.body === 'object') return req.body;
    return parseJsonText(String(req.body));
  }
  const chunks = [];
  let size = 0;
  if (req && typeof req[Symbol.asyncIterator] === 'function') {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > MAX_BODY_BYTES) throw httpError(413, 'Payload too large');
      chunks.push(buf);
    }
  }
  return parseJsonText(Buffer.concat(chunks).toString('utf8'));
}

// Upstash 표준 이름을 먼저 쓰고, Vercel Marketplace 통합이 주입하는 KV_REST_API_* 를 대체 이름으로 받는다.
const REDIS_URL_ENVS = ['UPSTASH_REDIS_REST_URL', 'KV_REST_API_URL'];
const REDIS_TOKEN_ENVS = ['UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_TOKEN'];

function firstEnv(keys) {
  for (const key of keys) {
    const value = String(process.env[key] || '').trim();
    if (value) return value;
  }
  return '';
}

function redisConfig() {
  const url = firstEnv(REDIS_URL_ENVS).replace(/\/+$/, '');
  const token = firstEnv(REDIS_TOKEN_ENVS);
  if (!url || !token) return null;
  return { url, token };
}

function missingRedisEnv() {
  const missing = [];
  if (!firstEnv(REDIS_URL_ENVS)) missing.push('UPSTASH_REDIS_REST_URL (or KV_REST_API_URL)');
  if (!firstEnv(REDIS_TOKEN_ENVS)) missing.push('UPSTASH_REDIS_REST_TOKEN (or KV_REST_API_TOKEN)');
  return missing;
}

// Upstash Redis REST API 로 명령 하나를 실행한다.
// 예: redisCmd(['SMEMBERS', SUBS_KEY]) -> string[]
async function redisCmd(args, options) {
  const cfg = redisConfig();
  if (!cfg) throw httpError(503, 'Upstash Redis not configured', missingRedisEnv());
  const fetchImpl = (options && options.fetch) || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw httpError(500, 'fetch unavailable');
  let res;
  try {
    res = await fetchImpl(cfg.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(args),
      cache: 'no-store'
    });
  } catch (e) {
    throw httpError(502, 'Upstash Redis request failed');
  }
  let data = null;
  try {
    data = await res.json();
  } catch (e) {
    data = null;
  }
  if (!res.ok || !data || data.error) {
    const detail = data && data.error ? `: ${data.error}` : '';
    throw httpError(502, `Upstash Redis error${detail}`);
  }
  return data.result;
}

function isAllowedEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 2048) return false;
  let u;
  try {
    u = new URL(endpoint);
  } catch (e) {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (PUSH_SERVICE_HOSTS.has(host)) return true;
  if (host.endsWith('.push.apple.com')) return true;
  if (host.endsWith('.notify.windows.com')) return true;
  return false;
}

// 알림 클릭 시 이동할 URL 을 같은 origin 의 경로로만 정규화한다.
// 비허용(외부 도메인 · 다른 프로토콜 · 파싱 불가)이면 '/' 를 돌려준다.
function safeUrl(rawUrl, origin) {
  const fallback = '/';
  if (typeof rawUrl !== 'string') return fallback;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 1024) return fallback;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return fallback;
  let base;
  try {
    base = new URL(origin);
  } catch (e) {
    return fallback;
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') return fallback;
  let target;
  try {
    target = new URL(trimmed, base.origin);
  } catch (e) {
    return fallback;
  }
  if (target.origin !== base.origin) return fallback;
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return fallback;
  const path = target.pathname + target.search + target.hash;
  return path.startsWith('/') ? path : fallback;
}

// 수신 대상 식별자를 정규화한다. 반환값:
//   문자열    → trim().toLowerCase() 한 유효 target
//   null      → 미지정(전달되지 않음 · null · 빈 문자열/공백)
//   undefined → 형식 오류(호출부에서 400)
function normalizeTarget(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  return TARGET_RE.test(value) ? value : undefined;
}

// Upstash REST HGETALL 응답을 Map<endpoint, target> 으로 변환한다.
// Upstash REST 는 보통 배열([field, value, ...])로 주지만 객체({ field: value })도 받는다.
function parseTargetMap(result) {
  const map = new Map();
  if (Array.isArray(result)) {
    for (let i = 0; i + 1 < result.length; i += 2) {
      const field = result[i];
      const value = result[i + 1];
      if (typeof field === 'string' && field && typeof value === 'string' && value) {
        map.set(field, value);
      }
    }
    return map;
  }
  if (result && typeof result === 'object') {
    for (const field of Object.keys(result)) {
      const value = result[field];
      if (field && typeof value === 'string' && value) map.set(field, value);
    }
  }
  return map;
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) return false;
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

function bearerToken(req) {
  const headers = (req && req.headers) || {};
  const raw = headers.authorization || headers.Authorization;
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed.length < 8) return '';
  if (trimmed.slice(0, 6).toLowerCase() !== 'bearer') return '';
  const rest = trimmed.slice(6);
  // 'Bearer' 뒤에는 공백 문자가 하나 이상 있어야 한다(정규식 백트래킹 없이 검사).
  const sep = rest.charAt(0);
  if (!sep || sep.trim() !== '') return '';
  return rest.trim();
}

// 관리자 API 공통 인증. 통과하면 true, 실패하면 503/401 JSON 을 보내고 false.
// 기존 broadcast.js 와 동일한 응답({ error: 'PUSH_ADMIN_TOKEN not configured' } / { error: 'Unauthorized' })을 유지한다.
function requireAdminToken(req, res) {
  const expectedToken = String(process.env.PUSH_ADMIN_TOKEN || '').trim();
  if (!expectedToken) {
    sendJson(res, 503, { error: 'PUSH_ADMIN_TOKEN not configured' });
    return false;
  }
  const providedToken = bearerToken(req);
  if (!providedToken || !timingSafeEqualStr(providedToken, expectedToken)) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return false;
  }
  return true;
}

function isValidSubscription(sub) {
  if (!sub || typeof sub !== 'object') return false;
  if (!isAllowedEndpoint(sub.endpoint)) return false;
  const keys = sub.keys;
  if (!keys || typeof keys !== 'object') return false;
  if (typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') return false;
  if (!/^[A-Za-z0-9_-]{16,256}$/.test(keys.p256dh)) return false;
  if (!/^[A-Za-z0-9_-]{8,256}$/.test(keys.auth)) return false;
  return true;
}

// 요청에서 구독 정보만 뽑아 정규화한다. 잘못된 값이면 null.
function normalizeSubscription(input) {
  if (!input || typeof input !== 'object') return null;
  const endpoint = typeof input.endpoint === 'string' ? input.endpoint.trim() : input.endpoint;
  const keys = input.keys && typeof input.keys === 'object' ? input.keys : null;
  const normalized = {
    endpoint,
    keys: keys ? { p256dh: keys.p256dh, auth: keys.auth } : null
  };
  return isValidSubscription(normalized) ? normalized : null;
}

function missingPushEnv() {
  const missing = [];
  for (const key of ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT']) {
    if (!String(process.env[key] || '').trim()) missing.push(key);
  }
  return missing;
}

// VAPID 환경변수가 다 있으면 web-push 에 설정하고 webpush 를 돌려준다.
// 하나라도 없거나 형식이 틀리면 예외 대신 null (호출부에서 503).
function configureWebPush(webpush) {
  const missing = missingPushEnv();
  if (missing.length > 0) return null;
  try {
    webpush.setVapidDetails(
      String(process.env.VAPID_SUBJECT).trim(),
      String(process.env.VAPID_PUBLIC_KEY).trim(),
      String(process.env.VAPID_PRIVATE_KEY).trim()
    );
    return webpush;
  } catch (e) {
    console.error('configureWebPush failed:', e && e.message ? e.message : e);
    return null;
  }
}

module.exports = {
  SUBS_KEY,
  TARGETS_KEY,
  MAX_BODY_BYTES,
  sendJson,
  httpError,
  sendError,
  readJson,
  redisConfig,
  missingRedisEnv,
  redisCmd,
  isAllowedEndpoint,
  safeUrl,
  timingSafeEqualStr,
  normalizeTarget,
  parseTargetMap,
  bearerToken,
  requireAdminToken,
  isValidSubscription,
  normalizeSubscription,
  missingPushEnv,
  configureWebPush
};
