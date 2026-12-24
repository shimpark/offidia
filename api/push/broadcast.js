// POST /api/push/broadcast — 관리자 토큰으로 전체 구독 기기에 Web Push 를 보낸다.
// Authorization: Bearer <PUSH_ADMIN_TOKEN> 이 필요하다.
// 404/410 응답(만료 구독)은 Redis 에서 자동 삭제하고 { total, sent, removed, failed } 를 돌려준다.
'use strict';

const webpush = require('web-push');
const {
  SUBS_KEY,
  sendJson,
  sendError,
  readJson,
  redisCmd,
  safeUrl,
  timingSafeEqualStr,
  isValidSubscription,
  missingPushEnv,
  missingRedisEnv,
  redisConfig,
  configureWebPush
} = require('./_lib');

const DEFAULT_ORIGIN = 'https://offidia.vercel.app';
const BATCH_SIZE = 20;

function requestOrigin(req) {
  const headers = (req && req.headers) || {};
  const protoRaw = String(headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const hostRaw = String(headers['x-forwarded-host'] || headers.host || '').split(',')[0].trim();
  const proto = protoRaw === 'http' ? 'http' : 'https';
  if (!hostRaw) return DEFAULT_ORIGIN;
  try {
    const u = new URL(`${proto}://${hostRaw}`);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return DEFAULT_ORIGIN;
    return u.origin;
  } catch (e) {
    return DEFAULT_ORIGIN;
  }
}

function bearerToken(req) {
  const headers = (req && req.headers) || {};
  const raw = headers.authorization || headers.Authorization;
  if (typeof raw !== 'string') return '';
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return m ? m[1].trim() : '';
}

function validateMessage(body, origin) {
  const errors = [];
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!title) errors.push('title is required');
  else if (title.length > 80) errors.push('title must be at most 80 characters');

  let text = '';
  if (body.body !== undefined && body.body !== null) {
    if (typeof body.body !== 'string') errors.push('body must be a string');
    else text = body.body.trim();
  }
  if (text.length > 240) errors.push('body must be at most 240 characters');

  let tag = '';
  if (body.tag !== undefined && body.tag !== null) {
    if (typeof body.tag !== 'string') errors.push('tag must be a string');
    else tag = body.tag.trim();
  }
  if (tag.length > 64) errors.push('tag must be at most 64 characters');

  let url = '/';
  if (body.url !== undefined && body.url !== null) {
    if (typeof body.url !== 'string') errors.push('url must be a string');
    else url = safeUrl(body.url === '' ? '/' : body.url, origin);
  }

  return { errors, title, body: text, url, tag };
}

module.exports = async function handler(req, res) {
  try {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    const expectedToken = String(process.env.PUSH_ADMIN_TOKEN || '').trim();
    if (!expectedToken) {
      return sendJson(res, 503, { error: 'PUSH_ADMIN_TOKEN not configured' });
    }
    const providedToken = bearerToken(req);
    if (!providedToken || !timingSafeEqualStr(providedToken, expectedToken)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    const body = await readJson(req);
    const message = validateMessage(body, requestOrigin(req));
    if (message.errors.length > 0) {
      return sendJson(res, 400, { error: message.errors.join('; '), errors: message.errors });
    }

    if (missingRedisEnv().length > 0) {
      return sendJson(res, 503, { error: 'Upstash Redis not configured', missing: missingRedisEnv() });
    }
    if (!redisConfig()) {
      return sendJson(res, 503, { error: 'Upstash Redis not configured', missing: missingRedisEnv() });
    }

    const pusher = configureWebPush(webpush);
    if (!pusher) {
      return sendJson(res, 503, { error: 'Web Push not configured', missing: missingPushEnv() });
    }

    const membersRaw = await redisCmd(['SMEMBERS', SUBS_KEY]);
    const members = (Array.isArray(membersRaw) ? membersRaw : []).filter((m) => typeof m === 'string');
    const payload = JSON.stringify({
      title: message.title,
      body: message.body,
      url: message.url,
      ...(message.tag ? { tag: message.tag } : {})
    });

    let sent = 0;
    let failed = 0;
    const expired = [];

    async function sendOne(member) {
      let sub;
      try {
        sub = JSON.parse(member);
      } catch (e) {
        failed++;
        return;
      }
      if (!isValidSubscription(sub)) {
        failed++;
        return;
      }
      try {
        await pusher.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } },
          payload,
          { TTL: 60 * 60 * 24, urgency: 'normal' }
        );
        sent++;
      } catch (err) {
        const status = err && (err.statusCode || err.status);
        if (status === 404 || status === 410) expired.push(member);
        else failed++;
      }
    }

    for (let i = 0; i < members.length; i += BATCH_SIZE) {
      await Promise.all(members.slice(i, i + BATCH_SIZE).map(sendOne));
    }

    let removed = 0;
    if (expired.length > 0) {
      try {
        const result = await redisCmd(['SREM', SUBS_KEY, ...expired]);
        removed = Number(result) || 0;
      } catch (e) {
        // 만료 구독을 Redis 에서 지우지 못하면 이번 발송에서는 실패로 집계한다.
        console.error('failed to remove expired subscriptions:', e && e.message ? e.message : e);
        failed += expired.length;
      }
    }

    return sendJson(res, 200, { total: members.length, sent, removed, failed });
  } catch (err) {
    return sendError(res, err);
  }
};
