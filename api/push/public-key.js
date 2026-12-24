// GET /api/push/public-key — 구독 등록에 쓰는 VAPID 공개키.
'use strict';

const { sendJson } = require('./_lib');

module.exports = function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return sendJson(res, 405, { error: 'Method not allowed' });
  }
  const publicKey = String(process.env.VAPID_PUBLIC_KEY || '').trim();
  if (!publicKey) return sendJson(res, 503, { error: 'VAPID_PUBLIC_KEY not configured' });
  return sendJson(res, 200, { publicKey });
};
