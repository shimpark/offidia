// POST /api/push/broadcast — 관리자 토큰으로 Web Push 를 보낸다.
// Authorization: Bearer <PUSH_ADMIN_TOKEN> 이 필요하다.
// 본문에 target(문자열) 또는 targets(문자열 배열, 최대 100개)가 있으면
// offidia:push:endpoint_target 매핑과 일치하는 구독에만 발송한다. 둘 다 없으면 전체 발송(기존과 동일).
// 404/410 응답(만료 구독)은 subs 와 endpoint_target 양쪽에서 자동 삭제하고
// { mode, total, sent, removed, failed } 를 돌려준다.
'use strict';

const webpush = require('web-push');
const {
  SUBS_KEY,
  TARGETS_KEY,
  sendJson,
  sendError,
  readJson,
  redisCmd,
  safeUrl,
  normalizeTarget,
  parseTargetMap,
  requireAdminToken,
  isValidSubscription,
  missingPushEnv,
  missingRedisEnv,
  redisConfig,
  configureWebPush
} = require('./_lib');

const DEFAULT_ORIGIN = 'https://offidia.vercel.app';
const BATCH_SIZE = 20;
const MAX_TARGETS = 100;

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

// 선택 필드 target(문자열) · targets(문자열 배열) 를 검증하고 중복 없는 대상 목록으로 만든다.
// 지정된 키가 하나도 없으면 { targeted: false, targets: [] } → 전체 발송.
function validateTargets(body) {
  const errors = [];
  const targets = new Set();
  const hasTarget = body.target !== undefined && body.target !== null;
  const hasTargets = body.targets !== undefined && body.targets !== null;
  if (!hasTarget && !hasTargets) return { errors, targeted: false, targets: [] };

  if (hasTarget) {
    const target = normalizeTarget(body.target);
    // 발송 대상 지정에서 빈 문자열은 실수로 전체 발송이 되지 않도록 400 으로 거부한다.
    if (!target) errors.push('Invalid target identifier');
    else targets.add(target);
  }
  if (hasTargets) {
    if (!Array.isArray(body.targets)) {
      errors.push('targets must be an array of strings');
    } else if (body.targets.length > MAX_TARGETS) {
      errors.push(`targets must be at most ${MAX_TARGETS} items`);
    } else {
      for (const raw of body.targets) {
        const target = normalizeTarget(raw);
        if (!target) {
          errors.push('Invalid target identifier');
          break;
        }
        targets.add(target);
      }
    }
  }
  return { errors, targeted: true, targets: [...targets] };
}

module.exports = async function handler(req, res) {
  try {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    if (!requireAdminToken(req, res)) return;

    const body = await readJson(req);
    const message = validateMessage(body, requestOrigin(req));
    const targetSpec = validateTargets(body);
    const errors = message.errors.concat(targetSpec.errors);
    if (errors.length > 0) {
      return sendJson(res, 400, { error: errors.join('; '), errors });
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
    const mode = targetSpec.targeted ? 'targeted' : 'all';
    let recipients = members;
    if (mode === 'targeted') {
      const targetMap = parseTargetMap(await redisCmd(['HGETALL', TARGETS_KEY]));
      const wanted = new Set(targetSpec.targets);
      const allowedEndpoints = new Set();
      for (const [endpoint, target] of targetMap) {
        if (wanted.has(target)) allowedEndpoints.add(endpoint);
      }
      recipients = members.filter((member) => {
        try {
          const parsed = JSON.parse(member);
          return !!(parsed && typeof parsed.endpoint === 'string' && allowedEndpoints.has(parsed.endpoint));
        } catch (e) {
          return false;
        }
      });
    }

    const payload = JSON.stringify({
      title: message.title,
      body: message.body,
      url: message.url,
      ...(message.tag ? { tag: message.tag } : {})
    });

    let sent = 0;
    let failed = 0;
    const expired = [];
    const expiredEndpoints = new Set();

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
        if (status === 404 || status === 410) {
          expired.push(member);
          expiredEndpoints.add(sub.endpoint);
        } else {
          failed++;
        }
      }
    }

    for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
      await Promise.all(recipients.slice(i, i + BATCH_SIZE).map(sendOne));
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
      try {
        // 만료된 endpoint 의 대상 매핑도 함께 지운다(양쪽 동시 정리).
        await redisCmd(['HDEL', TARGETS_KEY, ...expiredEndpoints]);
      } catch (e) {
        console.error('failed to remove expired endpoint targets:', e && e.message ? e.message : e);
      }
    }

    return sendJson(res, 200, { mode, total: recipients.length, sent, removed, failed });
  } catch (err) {
    return sendError(res, err);
  }
};
