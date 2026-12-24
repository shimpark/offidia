// GET /api/push/targets — 관리자 토큰으로 수신 대상 ID 별 구독 기기 수를 돌려준다.
// Authorization: Bearer <PUSH_ADMIN_TOKEN> 이 필요하다.
// 실제 subs(offidia:push:subs)에 살아 있는 endpoint 기준으로만 집계한다(Hash 의 orphan 항목 제외).
// 응답: 200 { totalSubs, targetedSubs, targets: [{ target, count }] } (count 내림차순, 같으면 target 오름차순)
'use strict';

const {
  SUBS_KEY,
  TARGETS_KEY,
  sendJson,
  sendError,
  redisCmd,
  requireAdminToken,
  parseTargetMap
} = require('./_lib');

function liveEndpoints(membersRaw) {
  const endpoints = new Set();
  const members = Array.isArray(membersRaw) ? membersRaw : [];
  for (const member of members) {
    if (typeof member !== 'string') continue;
    try {
      const parsed = JSON.parse(member);
      if (parsed && typeof parsed.endpoint === 'string' && parsed.endpoint) {
        endpoints.add(parsed.endpoint);
      }
    } catch (e) {
      // 깨진 구독 항목은 집계에서 제외한다.
    }
  }
  return endpoints;
}

module.exports = async function handler(req, res) {
  try {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return sendJson(res, 405, { error: 'Method not allowed' });
    }
    if (!requireAdminToken(req, res)) return;

    const membersRaw = await redisCmd(['SMEMBERS', SUBS_KEY]);
    const endpoints = liveEndpoints(membersRaw);
    const targetMap = parseTargetMap(await redisCmd(['HGETALL', TARGETS_KEY]));

    const counts = new Map();
    let targetedSubs = 0;
    for (const endpoint of endpoints) {
      const target = targetMap.get(endpoint);
      if (typeof target !== 'string' || !target) continue;
      counts.set(target, (counts.get(target) || 0) + 1);
      targetedSubs++;
    }

    const targets = [...counts.entries()]
      .map(([target, count]) => ({ target, count }))
      .sort((a, b) => {
        if (b.count !== a.count) return b.count - a.count;
        if (a.target < b.target) return -1;
        if (a.target > b.target) return 1;
        return 0;
      });

    return sendJson(res, 200, {
      totalSubs: endpoints.size,
      targetedSubs,
      targets
    });
  } catch (err) {
    return sendError(res, err);
  }
};
