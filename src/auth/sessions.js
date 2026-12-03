'use strict';

// ログインのセッション。仕様: doc/v2/03_accounts_auth.md §10
//   Cookie（__Host-ltcs_sid）は 32 バイトの乱数。DB には SHA-256 だけ。
//   期限: 無操作 30 日・最長 90 日（expires_at = min(最終利用 + 30 日, 作成 + 90 日)）。
//   最終利用日時の更新は 5 分に 1 回まで。ログインのたびに新しいトークン（固定化攻撃の防止）。
//   失効は revoked_at を入れる（行は掃除まで残し、端末の一覧・調査に使う）。

const net = require('node:net');
const { randomToken, sha256, isTokenShape } = require('../services/crypto');
const { cleanIp, cleanUserAgent } = require('./validate');

const IDLE_DAYS = 30;
const MAX_DAYS = 90;
const TOUCH_INTERVAL_SEC = 300;
const COOKIE_MAX_AGE_SEC = MAX_DAYS * 86400;

const METHODS = new Set(['passkey', 'oidc', 'recovery']);

/** 端末の一覧などで使う識別子（トークンのハッシュを base64url で。トークンそのものではない）。 */
const publicId = (tokenHash) => Buffer.from(tokenHash).toString('base64url');

/**
 * @returns {Promise<{token: string, tokenHash: Buffer, maxAgeSec: number}>}
 */
async function createSession(q, { userId, method, ip, userAgent }) {
  if (!METHODS.has(method)) throw new Error(`未知のログイン方法: ${method}`);
  const token = randomToken();
  const tokenHash = sha256(token);
  await q(
    `INSERT INTO sessions (token_hash, user_id, auth_method, ip, user_agent, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + make_interval(days => $6))`,
    [tokenHash, userId, method, cleanIp(ip), cleanUserAgent(userAgent), IDLE_DAYS],
  );
  return { token, tokenHash, maxAgeSec: COOKIE_MAX_AGE_SEC };
}

/**
 * Cookie の値からセッションと利用者を引く。無い・失効・期限切れ・停止中は null。
 * @param {import('pg').Pool} pool ltcs_system
 */
async function findSession(pool, token) {
  if (!isTokenShape(token)) return null;
  const tokenHash = sha256(token);
  const r = await pool.query(
    `SELECT s.user_id, s.auth_method, s.authed_at, s.created_at, s.last_seen_at, s.expires_at,
            s.last_seen_at < now() - make_interval(secs => $2) AS stale,
            u.email, u.nickname, u.is_server_admin, u.last_tenant_id, u.email_idp_verified, u.created_at AS user_created_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.status = 'active'`,
    [tokenHash, TOUCH_INTERVAL_SEC],
  );
  if (!r.rowCount) return null;
  const row = r.rows[0];
  if (row.stale) {
    await pool.query(
      `UPDATE sessions
          SET last_seen_at = now(),
              expires_at = LEAST(now() + make_interval(days => $2), created_at + make_interval(days => $3))
        WHERE token_hash = $1 AND revoked_at IS NULL`,
      [tokenHash, IDLE_DAYS, MAX_DAYS],
    );
  }
  return {
    session: {
      tokenHash,
      id: publicId(tokenHash),
      method: row.auth_method,
      authedAt: row.authed_at,
      createdAt: row.created_at,
    },
    user: {
      id: row.user_id,
      email: row.email,
      nickname: row.nickname,
      isServerAdmin: row.is_server_admin,
      lastTenantId: row.last_tenant_id,
      emailIdpVerified: row.email_idp_verified,
      createdAt: row.user_created_at,
    },
  };
}

/** 1 つを失効。@returns {Promise<boolean>} */
async function revokeSession(q, tokenHash) {
  const r = await q('UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL', [tokenHash]);
  return r.rowCount > 0;
}

/**
 * ログイン・登録・回復で入れ替わる「このブラウザにあった前のセッション」を失効する。
 * 失効できたら、開いている画面（Socket）を切る知らせ sessions.revoked にそのまま渡せる { userId, tokenHashes } を返す
 * （呼び出し側が、コミットの後で bus.emit('sessions.revoked', …) する）。無い・失効済みなら null。
 * 2026-12-01 の点検: DB では失効させていたが知らせを出しておらず、前の人のタブの Socket が前の人の権限のまま残った。
 * @returns {Promise<{userId: string, tokenHashes: Buffer[]}|null>}
 */
async function revokeReplacedSession(q, tokenHash) {
  const r = await q('UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL RETURNING user_id', [tokenHash]);
  return r.rowCount ? { userId: r.rows[0].user_id, tokenHashes: [tokenHash] } : null;
}

/** その利用者の有効なセッションを失効（exceptHash は残す）。@returns {Promise<Buffer[]>} 失効したもの */
async function revokeUserSessions(q, userId, { exceptHash = null } = {}) {
  const r = await q(
    `UPDATE sessions SET revoked_at = now()
      WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() AND ($2::bytea IS NULL OR token_hash <> $2)
      RETURNING token_hash`,
    [userId, exceptHash],
  );
  return r.rows.map((x) => x.token_hash);
}

/** 端末の一覧から 1 つを失効（本人のものだけ）。@returns {Promise<Buffer|null>} */
async function revokeSessionById(q, userId, id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(id)) return null;
  const tokenHash = Buffer.from(id, 'base64url');
  const r = await q(
    'UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING token_hash',
    [tokenHash, userId],
  );
  return r.rowCount ? tokenHash : null;
}

/** ログイン中の端末（有効なものだけ。新しい順）。 */
async function listSessions(q, userId) {
  const r = await q(
    `SELECT token_hash, auth_method, created_at, last_seen_at, ip, user_agent
       FROM sessions WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()
      ORDER BY last_seen_at DESC`,
    [userId],
  );
  return r.rows;
}

/** 端末の一覧に出す IP（上位だけ。IPv4 は /24、IPv6 は先頭 3 区切り）。 */
function maskIp(ip) {
  if (typeof ip !== 'string' || !ip) return null;
  if (net.isIPv4(ip)) return `${ip.split('.').slice(0, 3).join('.')}.x`;
  if (net.isIPv6(ip)) return `${ip.split(':').slice(0, 3).join(':')}:…`;
  return null;
}

/** 端末の一覧に出すブラウザ名（おおまかに）。 */
function describeUserAgent(ua) {
  if (typeof ua !== 'string' || !ua) return '不明なブラウザ';
  const browser = /Edg(e|A|iOS)?\//.test(ua) ? 'Edge'
    : /OPR\//.test(ua) ? 'Opera'
      : /SamsungBrowser\//.test(ua) ? 'Samsung Internet'
        : /Firefox\/|FxiOS\//.test(ua) ? 'Firefox'
          : /CriOS\/|Chrome\//.test(ua) ? 'Chrome'
            : /Safari\//.test(ua) ? 'Safari'
              : 'ブラウザ';
  const os = /iPhone/.test(ua) ? 'iPhone'
    : /iPad/.test(ua) ? 'iPad'
      : /Android/.test(ua) ? 'Android'
        : /Windows/.test(ua) ? 'Windows'
          : /Macintosh|Mac OS X/.test(ua) ? 'Mac'
            : /CrOS/.test(ua) ? 'ChromeOS'
              : /Linux/.test(ua) ? 'Linux'
                : '';
  return os ? `${browser}（${os}）` : browser;
}

module.exports = {
  createSession, findSession, revokeSession, revokeReplacedSession, revokeUserSessions, revokeSessionById, listSessions, publicId,
  maskIp, describeUserAgent,
  IDLE_DAYS, MAX_DAYS, TOUCH_INTERVAL_SEC, COOKIE_MAX_AGE_SEC,
};
