'use strict';

// CSRF・Origin の検査。仕様: doc/v2/03_accounts_auth.md §13
//   状態を変える REST（POST・PUT・PATCH・DELETE）は、
//     (1) Content-Type: application/json
//     (2) 独自ヘッダ X-LTCS: 1（別オリジンのフォーム・単純リクエストでは付けられない）
//     (3) Origin が自オリジン（無ければ Sec-Fetch-Site: same-origin）
//   をすべて満たすときだけ通す。機器・サービス向け（デバイスキー・サービスキー・LiveKit の署名で認証し、
//   Cookie を使わないもの）は対象外にする。対象外は「パスの完全一致」で列挙する（既定で閉じる）。

const { ApiError } = require('../http/errors');

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// 機器・サービス向け（パス・認証は v1 と同じ。doc/v2/06_api_realtime.md §2.7）
const MACHINE_PATHS = Object.freeze([
  '/api/kiosk/resolve',
  '/api/overlay/push',
  '/api/livekit/device-token',
  '/api/livekit/preview-jobs',
  '/api/livekit/compose-jobs',
  '/api/livekit/webhook',
]);

function normalizeOrigin(value) {
  return String(value || '').trim().replace(/\/+$/, '').toLowerCase();
}

/**
 * @param {{ publicOrigin: string, exemptPaths?: string[] }} opts
 */
function createCsrfGuard({ publicOrigin, exemptPaths = MACHINE_PATHS }) {
  const self = normalizeOrigin(publicOrigin);
  if (!self) throw new Error('PUBLIC_ORIGIN が要ります');
  const exempt = new Set(exemptPaths);
  const deny = (message) => new ApiError(403, 'FORBIDDEN', message);

  /** 自オリジンからの要求か（Socket.IO の接続時の検査にも使う）。 */
  function isSameOrigin(headers) {
    const origin = headers.origin;
    if (origin !== undefined) return normalizeOrigin(origin) === self;
    return headers['sec-fetch-site'] === 'same-origin';
  }

  function guard(req, res, next) {
    if (!UNSAFE.has(req.method)) return next();
    const path = req.originalUrl.split('?')[0];
    if (exempt.has(path)) return next();
    if (!req.is('application/json')) return next(deny('Content-Type は application/json にしてください'));
    if (req.get('x-ltcs') !== '1') return next(deny('要求の形が違います（X-LTCS がありません）'));
    if (!isSameOrigin(req.headers)) return next(deny('別のサイトからの要求は受け付けません'));
    return next();
  }

  return { guard, isSameOrigin };
}

module.exports = { createCsrfGuard, MACHINE_PATHS, normalizeOrigin };
