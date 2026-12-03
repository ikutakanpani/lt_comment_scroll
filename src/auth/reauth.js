'use strict';

// 本人確認（再認証）。仕様: doc/v2/03_accounts_auth.md §11
//   10 分以内に本人確認（パスキー・SSO）したセッションでだけ行える操作がある（2026-11-30: SSO の連携・解除と外部 IdP の設定。2026-12-01: パスキーの追加）。
//   古ければ REAUTH_REQUIRED（403）。画面は本人確認（POST /api/auth/reauth/*、または SSO の intent: 'reauth'）をしてから送り直す。

const { ApiError } = require('../http/errors');

const REAUTH_MS = 10 * 60 * 1000;

/** 10 分以内に本人確認したセッションか（req.auth） */
const recentlyAuthed = (auth) => !!auth && Date.now() - new Date(auth.session.authedAt).getTime() <= REAUTH_MS;
const reauthRequired = () => new ApiError(403, 'REAUTH_REQUIRED', '本人確認が要ります');

/** Express のミドルウェア */
function requireRecentAuth(req, res, next) {
  return next(recentlyAuthed(req.auth) ? undefined : reauthRequired());
}

module.exports = { REAUTH_MS, recentlyAuthed, reauthRequired, requireRecentAuth };
