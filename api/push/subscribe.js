// /api/push/subscribe — POST 로 구독 등록, DELETE 로 해제.
// 구독은 Upstash Redis Set(offidia:push:subs)에 JSON 문자열로 저장한다.
// 선택 입력 target 은 Hash(offidia:push:endpoint_target: field=endpoint → value=target)에 매핑한다.
'use strict';

const {
  SUBS_KEY,
  TARGETS_KEY,
  sendJson,
  sendError,
  readJson,
  redisCmd,
  normalizeSubscription,
  normalizeTarget
} = require('./_lib');

function sameEndpoint(member, endpoint) {
  try {
    const parsed = JSON.parse(member);
    return parsed && parsed.endpoint === endpoint;
  } catch (e) {
    return false;
  }
}

async function handleSubscribe(req, res) {
  const body = await readJson(req);
  const sub = normalizeSubscription(body);
  if (!sub) {
    const endpointOk = typeof body.endpoint === 'string' && body.endpoint.length > 0;
    return sendJson(res, 400, {
      error: endpointOk ? 'Invalid subscription endpoint or keys' : 'Invalid push subscription'
    });
  }

  const serialized = JSON.stringify(sub);
  // target: 문자열 → 정규화된 대상, 빈 값/미전달 → null(익명 전체 구독), 그 외 → 400.
  const target = normalizeTarget(body.target);
  if (target === undefined) {
    return sendJson(res, 400, { error: 'Invalid target identifier' });
  }

  // 같은 endpoint 의 예전 항목(키가 바뀌었거나 형식이 다른 항목)은 지워 중복을 막는다.
  const members = await redisCmd(['SMEMBERS', SUBS_KEY]);
  const stale = (Array.isArray(members) ? members : []).filter(
    (m) => typeof m === 'string' && m !== serialized && sameEndpoint(m, sub.endpoint)
  );
  if (stale.length > 0) await redisCmd(['SREM', SUBS_KEY, ...stale]);

  await redisCmd(['SADD', SUBS_KEY, serialized]);
  if (target === null) {
    // 익명 전체 구독으로 복귀: 남아 있던 대상 매핑을 해제한다(없으면 0).
    await redisCmd(['HDEL', TARGETS_KEY, sub.endpoint]);
  } else {
    await redisCmd(['HSET', TARGETS_KEY, sub.endpoint, target]);
  }
  return sendJson(res, 201, { ok: true });
}

async function handleUnsubscribe(req, res) {
  const body = await readJson(req);
  const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
  if (!endpoint || endpoint.length > 2048) {
    return sendJson(res, 400, { error: 'Invalid endpoint' });
  }

  const members = await redisCmd(['SMEMBERS', SUBS_KEY]);
  const matched = (Array.isArray(members) ? members : []).filter(
    (m) => typeof m === 'string' && sameEndpoint(m, endpoint)
  );
  let removed = 0;
  if (matched.length > 0) {
    const result = await redisCmd(['SREM', SUBS_KEY, ...matched]);
    removed = Number(result) || 0;
  }
  // 구독 해제 시 대상 매핑도 함께 지운다(남아 있으면 orphan 이 된다).
  await redisCmd(['HDEL', TARGETS_KEY, endpoint]);
  return sendJson(res, 200, { ok: true, removed });
}

module.exports = async function handler(req, res) {
  try {
    if (req.method === 'POST') return await handleSubscribe(req, res);
    if (req.method === 'DELETE') return await handleUnsubscribe(req, res);
    res.setHeader('Allow', 'POST, DELETE');
    return sendJson(res, 405, { error: 'Method not allowed' });
  } catch (err) {
    return sendError(res, err);
  }
};
