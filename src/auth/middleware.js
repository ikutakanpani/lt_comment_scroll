'use strict';

// 要求ごとの認証の文脈。仕様: doc/v2/03_accounts_auth.md §10
//   req.auth  … ログイン（{session, user}）または null
//   req.guest … ゲスト（findGuestSession の形）または null
//   req.device … キオスクのデバイスのセッション（deviceKeys.findDeviceSession の形）または null（W8）

const { NAMES, parseCookies } = require('./cookies');
const { findSession } = require('./sessions');
const { findGuestSession } = require('./guests');
const { findDeviceSession } = require('./deviceKeys');
const { asyncHandler, errors } = require('../http/errors');

/** Cookie を読み、セッション・ゲストを引いて req に載せる。 */
function createAuthContext({ pools }) {
  return asyncHandler(async (req, res, next) => {
    const cookies = parseCookies(req.headers.cookie);
    req.auth = null;
    req.guest = null;
    req.device = null;
    const sid = cookies[NAMES.session];
    if (sid) req.auth = await findSession(pools.system, sid);
    const gid = cookies[NAMES.guest];
    if (gid) req.guest = await findGuestSession(pools.system, gid);
    const did = cookies[NAMES.device];
    if (did) req.device = await findDeviceSession(pools.system, did);
    next();
  });
}

function requireUser(req, res, next) {
  if (!req.auth) return next(errors.unauthenticated());
  return next();
}

function requireGuest(req, res, next) {
  if (!req.guest) return next(errors.unauthenticated('ゲストとして参加していません'));
  return next();
}

module.exports = { createAuthContext, requireUser, requireGuest };
