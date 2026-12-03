'use strict';

// API のエラーの形と、Express のエラー処理。仕様: doc/v2/06_api_realtime.md §1
//   {"error": {"code": "…", "message": "…", "details"?: {…}}}
//   見えないリソースは 404（存在を明かさない）。

class ApiError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {object} [details]
   */
  constructor(status, code, message, details) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

const errors = {
  unauthenticated: (message = 'ログインしてください') => new ApiError(401, 'UNAUTHENTICATED', message),
  forbidden: (message = 'この操作はできません') => new ApiError(403, 'FORBIDDEN', message),
  notFound: (message = '見つかりません') => new ApiError(404, 'NOT_FOUND', message),
  /** リンク（招待・ゲスト・回復）が使えない。理由は出さない（[03] §5）。 */
  linkUnavailable: () => new ApiError(404, 'NOT_FOUND', 'このリンクは使えません'),
  validation: (details, message = '入力に誤りがあります') => new ApiError(400, 'VALIDATION_ERROR', message, details),
  conflict: (message) => new ApiError(409, 'CONFLICT', message),
  lastAdmin: (message) => new ApiError(409, 'LAST_ADMIN', message),
  recoveryNotAllowed: () => new ApiError(403, 'RECOVERY_NOT_ALLOWED', 'この人には回復リンクを出せません（ほかのテナントにも所属している・管理者・停止中）'),
  /** 一般参加者への映像の公開が OFF（運営と会場の機器だけが見られる。07 §17） */
  videoClosed: () => new ApiError(403, 'VIDEO_CLOSED', '映像は会場でご覧ください（ネット配信はしていません）'),
  rateLimited: (retryAfterSec) => {
    const e = new ApiError(429, 'RATE_LIMITED', '回数の上限に達しました。しばらく待ってからやり直してください');
    e.retryAfter = retryAfterSec;
    return e;
  },
};

/** async のルートの例外を next へ渡す（Express 4 は Promise を待たない）。 */
function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve()
      .then(() => fn(req, res, next))
      .catch(next);
  };
}

// ログに出すパスから、リンクのトークン（base64url 43 文字）を伏せる。
function redactPath(url) {
  return String(url || '').split('?')[0].replace(/[A-Za-z0-9_-]{43}/g, '…');
}

/** 最後に置くエラー処理。想定外の例外は中身を返さず、ログにはメッセージとスタックだけ出す。 */
function errorHandler(log = console) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof ApiError) {
      if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
      const body = { code: err.code, message: err.message };
      if (err.details !== undefined) body.details = err.details;
      return res.status(err.status).json({ error: body });
    }
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'JSON の形式が違います' } });
    }
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: { code: 'VALIDATION_ERROR', message: '送信する内容が大きすぎます' } });
    }
    // pg のエラーの detail には行の値（メールアドレスなど）が入るため出さない
    log.error(`[api] ${req.method} ${redactPath(req.originalUrl)}: ${(err && err.stack) || err}`);
    return res.status(500).json({ error: { code: 'INTERNAL', message: 'サーバでエラーが発生しました' } });
  };
}

module.exports = { ApiError, errors, asyncHandler, errorHandler, redactPath };
