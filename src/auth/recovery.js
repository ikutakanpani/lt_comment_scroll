'use strict';

// 回復リンク（管理者が発行し、本人へ手渡す）。仕様: doc/v2/03_accounts_auth.md §12.2
//   32 バイトの乱数・有効 24 時間・1 回限り（/recover/{token}）。同じ人に新しく出すと、使われていない古いものは無効。
//   出せる相手:
//     テナント管理者 … 自テナントの有効なメンバーで、ほかのテナントに所属していない人（申請中・却下・参加禁止を含め、
//                       ほかに所属が無いこと）。テナント管理者・サーバ管理者は対象外
//     サーバ管理者（画面）… サーバ管理者以外の全員
//     CLI … 全員（サーバ管理者自身を含む）
//   停止中のアカウントには出さない（先に再開する）。
//   使うと: 新しいパスキーを登録 → ほかのセッションをすべて失効 → 新しいセッション。発行・使用は監査ログに残す。
//   使うとき（画面を開く options と、登録する complete の両方）にも、発行のときと同じ条件を確かめ直す（2026-12-01 の点検:
//   確かめるのが発行のときだけで、発行の後に対象がほかのテナントに入る・管理者になる、発行者が管理者でなくなる、などの後でも
//   24 時間は使えた。1 つのテナントの管理者が、別のテナントでのその人の立場まで取れてしまう）。
//     テナント管理者のリンク … 対象が上の条件のまま・テナントが有効・発行者が今もそのテナントの有効なテナント管理者
//     サーバ管理者のリンク   … 対象が今もサーバ管理者でない・発行者が今も有効なサーバ管理者
//     CLI のリンク           … 確かめ直さない（発行者なし。サーバを操作できる人が出したもの）
//   外れていたら「使えないリンク」（理由は出さない）にして失効させ、監査ログ（recovery.reject）に理由を残す。

const { randomToken, sha256, isTokenShape } = require('../services/crypto');
const { errors } = require('../http/errors');

const TTL_HOURS = 24;
const VIA = new Set(['tenant_admin', 'server_admin', 'cli']);

const recoveryUrl = (publicOrigin, token) => `${publicOrigin}/recover/${token}`;

/**
 * 対象にできる人か（発行のときと、使うときの両方で確かめる）。できるなら null、できないなら理由の語。
 * @param {{ via: string, tenantId?: string|null, user: {id: string, is_server_admin: boolean} }} o
 * @returns {Promise<string|null>}
 */
async function targetDenial(q, { via, tenantId, user }) {
  if (via === 'tenant_admin') {
    const m = await q('SELECT tenant_id, status FROM tenant_memberships WHERE user_id = $1', [user.id]);
    const own = m.rows.find((x) => x.tenant_id === tenantId);
    if (!own) return 'target_not_member';
    if (own.status !== 'active') return 'target_not_active';
    // 申請中・却下・参加禁止を含め、ほかに所属が無いこと
    if (m.rowCount !== 1) return 'target_other_tenant';
    const admin = await q("SELECT 1 FROM role_assignments WHERE user_id = $1 AND role = 'tenant_admin' LIMIT 1", [user.id]);
    if (admin.rowCount) return 'target_tenant_admin';
    if (user.is_server_admin) return 'target_server_admin';
  } else if (via === 'server_admin') {
    if (user.is_server_admin) return 'target_server_admin';
  }
  return null;
}

/**
 * 回復リンクを発行する。対象にできない人は RECOVERY_NOT_ALLOWED、居ない人は NOT_FOUND。
 * @param {{ userId: string, via: 'tenant_admin'|'server_admin'|'cli', issuerId?: string|null, tenantId?: string|null }} opts
 * @returns {Promise<{id: string, token: string, url: string, expiresAt: Date}>}
 */
async function issueRecoveryLink(q, { publicOrigin }, { userId, via, issuerId = null, tenantId = null }) {
  if (!VIA.has(via)) throw new Error(`未知の発行元: ${via}`);
  const u = await q('SELECT id, is_server_admin, status FROM users WHERE id = $1 FOR UPDATE', [userId]);
  if (!u.rowCount) throw errors.notFound();
  const user = u.rows[0];
  if (via === 'tenant_admin' && !tenantId) throw new Error('tenantId が要ります');
  const why = await targetDenial(q, { via, tenantId, user });
  // 自テナントのメンバーでなければ「見えない」（404）
  if (why === 'target_not_member') throw errors.notFound();
  if (why) throw errors.recoveryNotAllowed();
  if (user.status !== 'active') throw errors.recoveryNotAllowed();

  await q(
    'UPDATE recovery_tokens SET revoked_at = now() WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL',
    [userId],
  );
  const token = randomToken();
  const r = await q(
    `INSERT INTO recovery_tokens (user_id, token_hash, issued_by, issued_via, tenant_id, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + make_interval(hours => $6)) RETURNING id, expires_at`,
    [userId, sha256(token), issuerId, via, via === 'tenant_admin' ? tenantId : null, TTL_HOURS],
  );
  return { id: r.rows[0].id, token, url: recoveryUrl(publicOrigin, token), expiresAt: r.rows[0].expires_at };
}

const SELECT_USABLE = `
  SELECT r.id, r.user_id, r.issued_via, r.issued_by, r.tenant_id, r.expires_at, u.nickname, u.email, u.is_server_admin
    FROM recovery_tokens r JOIN users u ON u.id = r.user_id
   WHERE r.used_at IS NULL AND r.revoked_at IS NULL AND r.expires_at > now() AND u.status = 'active'`;

/** トークンから使える回復リンクを引く（使えなければ null）。 */
async function findUsableRecovery(q, token) {
  if (!isTokenShape(token)) return null;
  const r = await q(`${SELECT_USABLE} AND r.token_hash = $1`, [sha256(token)]);
  return r.rows[0] || null;
}

/** ID から（完了のとき。行を押さえて使用済みにする前に数え直す）。 */
async function findUsableRecoveryById(q, id, { forUpdate = false } = {}) {
  const r = await q(`${SELECT_USABLE} AND r.id = $1${forUpdate ? ' FOR UPDATE OF r' : ''}`, [id]);
  return r.rows[0] || null;
}

async function markRecoveryUsed(q, id) {
  await q('UPDATE recovery_tokens SET used_at = now() WHERE id = $1', [id]);
}

/**
 * 使う時点でも、発行のときと同じ条件を満たすか（rec は findUsableRecovery・findUsableRecoveryById の行）。
 * 満たすなら null、外れていたら理由の語（監査ログに残す。利用者には出さない）。
 *   登録する（complete）ときは、対象の利用者の行を押さえた（FOR UPDATE）のと同じトランザクションの q で呼ぶ
 *   （所属の追加・サーバ管理者への昇格は利用者の行で待つので、確かめた後・使い終わる前には起きない。
 *   ロールの付与は待たない。同時なら、付与の直前に使ったのと同じ扱い）。
 * @returns {Promise<string|null>}
 */
async function recoveryDenial(q, rec) {
  const via = rec.issued_via;
  if (via === 'cli') return null;
  if (via === 'tenant_admin') {
    // テナントが消えると tenant_id は空になる（ON DELETE SET NULL）。停止中のテナントでは、管理者も発行できない
    if (!rec.tenant_id) return 'tenant_gone';
    const t = await q('SELECT status FROM tenants WHERE id = $1', [rec.tenant_id]);
    if (!t.rowCount || t.rows[0].status !== 'active') return 'tenant_inactive';
  }
  const why = await targetDenial(q, {
    via, tenantId: rec.tenant_id, user: { id: rec.user_id, is_server_admin: rec.is_server_admin },
  });
  if (why) return why;
  // 発行者: 退会すると issued_by は空になる（ON DELETE SET NULL）
  if (!rec.issued_by) return 'issuer_gone';
  const i = await q(
    `SELECT u.status, u.is_server_admin,
            EXISTS (SELECT 1 FROM tenant_memberships m
                     WHERE m.user_id = u.id AND m.tenant_id = $2::uuid AND m.status = 'active') AS member,
            EXISTS (SELECT 1 FROM role_assignments a
                     WHERE a.user_id = u.id AND a.tenant_id = $2::uuid AND a.role = 'tenant_admin') AS tenant_admin
       FROM users u WHERE u.id = $1`,
    [rec.issued_by, rec.tenant_id],
  );
  const issuer = i.rows[0];
  if (!issuer) return 'issuer_gone';
  const still = via === 'tenant_admin' ? issuer.member && issuer.tenant_admin : issuer.is_server_admin;
  if (issuer.status !== 'active' || !still) return 'issuer_not_admin';
  return null;
}

/**
 * 条件が外れていた回復リンクを失効させ、監査ログに残す（同じトランザクションの q で）。
 * 失効できたとき（まだ使える状態だったとき）だけ記録するので、開き直しても記録は 1 件。
 * @param {{ reason: string, step: 'options'|'complete', ip?: string|null }} o
 */
async function rejectRecovery(q, rec, { reason, step, ip = null }) {
  const { record, actors } = require('../services/audit');
  const r = await q(
    'UPDATE recovery_tokens SET revoked_at = now() WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL RETURNING id',
    [rec.id],
  );
  if (!r.rowCount) return;
  await record(q, {
    tenantId: rec.tenant_id, actor: actors.system('recovery'), action: 'recovery.reject',
    targetType: 'user', targetId: rec.user_id,
    details: { recoveryId: rec.id, issuedVia: rec.issued_via, issuedBy: rec.issued_by, reason, step }, ip,
  });
}

/**
 * 管理画面からの発行（テナント管理者・サーバ管理者）。対象の所属はテナントをまたいで確かめるので ltcs_system で行い、
 * 監査ログも同じトランザクションで残す。
 * @param {{system: import('pg').Pool}} pools
 * @param {{ via: 'tenant_admin'|'server_admin', issuer: {id: string, nickname: string}, userId: string, tenantId?: string|null,
 *           publicOrigin: string, ip?: string|null }} opts
 */
async function issueFromAdmin(pools, { via, issuer, userId, tenantId = null, publicOrigin, ip = null }) {
  const { withSystem } = require('../db/context');
  const { record, actors } = require('../services/audit');
  return withSystem(pools.system, async (q) => {
    const link = await issueRecoveryLink(q, { publicOrigin }, { userId, via, issuerId: issuer.id, tenantId });
    await record(q, {
      tenantId: via === 'tenant_admin' ? tenantId : null, actor: actors.user(issuer), action: 'recovery.issue',
      targetType: 'user', targetId: userId, details: { via, recoveryId: link.id }, ip,
    });
    return link;
  });
}

module.exports = {
  issueRecoveryLink, issueFromAdmin, findUsableRecovery, findUsableRecoveryById, markRecoveryUsed,
  recoveryDenial, rejectRecovery, recoveryUrl, TTL_HOURS,
};
