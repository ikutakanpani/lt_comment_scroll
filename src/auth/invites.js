'use strict';

// 招待リンクと参加申請。仕様: doc/v2/03_accounts_auth.md §3・§5
//   URL は https://{host}/invite/{token}（32 バイトの乱数）。照合は SHA-256、再表示用にマスターキーで暗号化した値も持つ。
//   承認方式: auto（即時に有効）／manual（申請中 → テナント管理者が判断）。
//   有効期限は必須（既定 14 日・最長 180 日）。使用回数の上限は任意。
//   使用回数は「所属を作った（または却下から申請し直した）時点」で 1 つ数える。画面を開いただけでは数えない。
//   第 1 段階は参加の招待（kind = member）だけ。発表者の招待（presenter）は第 2 段階なので「使えない」扱いにする。
//   作成・一覧・失効は、テナント管理の API（ltcs_app・テナント文脈）と CLI（ltcs_system）の両方から q を渡して使う。

const { randomToken, sha256, isTokenShape } = require('../services/crypto');
const { ApiError, errors } = require('../http/errors');
const { normalizeLabel } = require('./validate');

const DEFAULT_DAYS = 14;
const MAX_DAYS = 180;
const MAX_USES_LIMIT = 100_000;
const PURPOSE = 'invite';
const DAY_MS = 86_400_000;

const inviteUrl = (publicOrigin, token) => `${publicOrigin}/invite/${token}`;

/** 期限の入力（Date・ISO 文字列・日数）を確かめる。@returns {Date} */
function resolveExpiry({ expiresAt, expiresInDays }, { defaultDays, maxDays, now = Date.now() }) {
  let at;
  if (expiresAt !== undefined && expiresAt !== null) at = new Date(expiresAt);
  else if (expiresInDays !== undefined && expiresInDays !== null) at = new Date(now + Number(expiresInDays) * DAY_MS);
  else at = new Date(now + defaultDays * DAY_MS);
  if (Number.isNaN(at.getTime()) || at.getTime() <= now || at.getTime() > now + maxDays * DAY_MS + 60_000) {
    throw errors.validation({ expiresAt: `今から ${maxDays} 日以内の日時にしてください` });
  }
  return at;
}

function resolveMaxUses(maxUses) {
  if (maxUses === undefined || maxUses === null || maxUses === '') return null;
  const n = Number(maxUses);
  if (!Number.isInteger(n) || n < 1 || n > MAX_USES_LIMIT) throw errors.validation({ maxUses: `1〜${MAX_USES_LIMIT} の整数` });
  return n;
}

function statusOf(row, nowMs = Date.now()) {
  if (row.revoked_at) return 'revoked';
  if (new Date(row.expires_at).getTime() <= nowMs) return 'expired';
  if (row.max_uses !== null && row.use_count >= row.max_uses) return 'exhausted';
  return 'active';
}

/** 管理画面に返す形（URL はマスターキーで戻す。戻せなければ null）。 */
function describeInvite(row, { cipher, publicOrigin }) {
  let url = null;
  try {
    url = inviteUrl(publicOrigin, cipher.decryptString(row.token_enc, PURPOSE));
  } catch {
    url = null; // マスターキーが変わった（作り直してもらう）
  }
  return {
    id: row.id,
    label: row.label,
    approvalMode: row.approval_mode,
    expiresAt: row.expires_at,
    maxUses: row.max_uses,
    useCount: row.use_count,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
    status: statusOf(row),
    url,
  };
}

/**
 * 招待リンクを作る（参加の招待）。
 * @param {{cipher: ReturnType<import('../services/crypto').createCipher>, publicOrigin: string}} deps
 * @returns {Promise<{invite: object, token: string, url: string}>}
 */
async function createInvite(q, deps, { tenantId, approvalMode, expiresAt, expiresInDays, maxUses, label, createdBy = null }) {
  if (approvalMode !== 'auto' && approvalMode !== 'manual') throw errors.validation({ approvalMode: 'auto か manual' });
  const at = resolveExpiry({ expiresAt, expiresInDays }, { defaultDays: DEFAULT_DAYS, maxDays: MAX_DAYS });
  const uses = resolveMaxUses(maxUses);
  const name = normalizeLabel(label);
  if (name === null) throw errors.validation({ label: '64 文字まで' });
  const token = randomToken();
  const r = await q(
    `INSERT INTO invites (tenant_id, kind, token_hash, token_enc, label, approval_mode, expires_at, max_uses, created_by)
     VALUES ($1, 'member', $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [tenantId, sha256(token), deps.cipher.encrypt(token, PURPOSE), name, approvalMode, at, uses, createdBy],
  );
  return { invite: describeInvite(r.rows[0], deps), token, url: inviteUrl(deps.publicOrigin, token) };
}

/** テナントの参加の招待の一覧（新しい順）。 */
async function listInvites(q, deps, tenantId) {
  const r = await q(
    "SELECT * FROM invites WHERE tenant_id = $1 AND kind = 'member' ORDER BY created_at DESC",
    [tenantId],
  );
  return r.rows.map((row) => describeInvite(row, deps));
}

/** 失効（何度呼んでもよい）。無ければ null。 */
async function revokeInvite(q, tenantId, inviteId) {
  const r = await q(
    `UPDATE invites SET revoked_at = COALESCE(revoked_at, now())
      WHERE id = $1 AND tenant_id = $2 AND kind = 'member' RETURNING id, revoked_at`,
    [inviteId, tenantId],
  );
  return r.rows[0] || null;
}

const SELECT_INVITE = `
  SELECT i.id, i.tenant_id, i.kind, i.approval_mode, i.expires_at, i.max_uses, i.use_count, i.revoked_at, i.label,
         t.slug AS tenant_slug, t.name AS tenant_name, t.status AS tenant_status,
         (i.revoked_at IS NULL AND i.expires_at > now() AND (i.max_uses IS NULL OR i.use_count < i.max_uses)) AS live
    FROM invites i JOIN tenants t ON t.id = i.tenant_id`;

function usable(row) {
  return !!row && row.live && row.tenant_status === 'active' && row.kind === 'member';
}

/** トークンから「使える」招待を引く（使えなければ null。理由は区別しない）。 */
async function findUsableInvite(q, token, { forUpdate = false } = {}) {
  if (!isTokenShape(token)) return null;
  const r = await q(`${SELECT_INVITE} WHERE i.token_hash = $1${forUpdate ? ' FOR UPDATE OF i' : ''}`, [sha256(token)]);
  return usable(r.rows[0]) ? r.rows[0] : null;
}

/** ID から（登録の途中で使う。行を押さえて数え直す）。 */
async function findUsableInviteById(q, inviteId, { forUpdate = false } = {}) {
  const r = await q(`${SELECT_INVITE} WHERE i.id = $1${forUpdate ? ' FOR UPDATE OF i' : ''}`, [inviteId]);
  return usable(r.rows[0]) ? r.rows[0] : null;
}

/**
 * テナントに参加する（所属を作る・却下から申請し直す）。招待リンクとゲスト参加リンク（アカウントでの参加）で共通。
 *   有効・申請中ならそのまま（changed: false）。参加禁止は断る。
 * @param {{tenantId: string, userId: string, status: 'active'|'pending', inviteId?: string|null, guestLinkId?: string|null}} o
 * @returns {Promise<{status: 'active'|'pending', changed: boolean}>}
 */
async function joinTenant(q, { tenantId, userId, status, inviteId = null, guestLinkId = null }) {
  const cur = await q(
    'SELECT status FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2 FOR UPDATE',
    [tenantId, userId],
  );
  if (cur.rowCount) {
    const now = cur.rows[0].status;
    if (now === 'active' || now === 'pending') return { status: now, changed: false };
    if (now === 'banned') throw new ApiError(403, 'FORBIDDEN', 'このテナントには参加できません');
    // 却下 → 申請し直し
    await q(
      `UPDATE tenant_memberships
          SET status = $3, invite_id = $4, guest_link_id = $5, requested_at = now(),
              decided_at = CASE WHEN $3 = 'active' THEN now() END, decided_by = NULL
        WHERE tenant_id = $1 AND user_id = $2`,
      [tenantId, userId, status, inviteId, guestLinkId],
    );
  } else {
    await q(
      `INSERT INTO tenant_memberships (tenant_id, user_id, status, invite_id, guest_link_id, decided_at)
       VALUES ($1, $2, $3, $4, $5, CASE WHEN $3 = 'active' THEN now() END)`,
      [tenantId, userId, status, inviteId, guestLinkId],
    );
  }
  return { status, changed: true };
}

/**
 * 招待で参加する（所属を作る・却下から申請し直す）。invite は FOR UPDATE で引いたもの。
 * @returns {Promise<{status: 'active'|'pending', changed: boolean}>}
 */
async function joinWithInvite(q, invite, userId) {
  const status = invite.approval_mode === 'auto' ? 'active' : 'pending';
  const out = await joinTenant(q, { tenantId: invite.tenant_id, userId, status, inviteId: invite.id });
  if (out.changed) await q('UPDATE invites SET use_count = use_count + 1 WHERE id = $1', [invite.id]);
  return out;
}

module.exports = {
  createInvite, listInvites, revokeInvite, describeInvite, findUsableInvite, findUsableInviteById, joinWithInvite, joinTenant,
  inviteUrl, resolveExpiry, resolveMaxUses, DEFAULT_DAYS, MAX_DAYS,
};
