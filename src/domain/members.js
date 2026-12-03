'use strict';

// メンバー（所属の承認・却下・参加禁止・除名）・ロール（テナント管理者・大会管理者・発表者）・メンバー検索。
// 仕様: doc/v2/03_accounts_auth.md §5、04 §5、06 §2.4・§2.5
//   ltcs_app のテナント文脈（withTenant）で呼ぶ。所属が有効でなくなるとロールは DB のトリガで外れる。

const { ApiError, errors } = require('../http/errors');
const { assertNotLastTenantAdmin } = require('../auth/account');
const { mapPgError } = require('./common');

const STATUSES = ['pending', 'active', 'rejected', 'banned'];

/** メンバー・申請の一覧（メールは自己申告・未確認）。 */
async function listMembers(q, { status } = {}) {
  if (status !== undefined && !STATUSES.includes(status)) throw errors.validation({ status: STATUSES.join('・') });
  const r = await q(
    `SELECT m.user_id, m.status, m.requested_at, m.decided_at, u.nickname, u.email, u.email_idp_verified, i.label AS invite_label,
            gl.label AS guest_link_label, (m.guest_link_id IS NOT NULL) AS via_guest_link,
            COALESCE((SELECT json_agg(json_build_object('role', r.role, 'eventId', r.event_id, 'programId', r.program_id) ORDER BY r.role)
                        FROM role_assignments r WHERE r.tenant_id = m.tenant_id AND r.user_id = m.user_id), '[]') AS roles
       FROM tenant_memberships m
       JOIN users u ON u.id = m.user_id
       LEFT JOIN invites i ON i.id = m.invite_id
       LEFT JOIN guest_links gl ON gl.id = m.guest_link_id
      WHERE ($1::text IS NULL OR m.status = $1)
      ORDER BY (m.status = 'pending') DESC, m.requested_at DESC`,
    [status ?? null],
  );
  return r.rows.map((x) => ({
    userId: x.user_id,
    nickname: x.nickname,
    email: x.email,
    emailVerified: false,
    emailIdpVerified: x.email_idp_verified,
    status: x.status,
    requestedAt: x.requested_at,
    decidedAt: x.decided_at,
    inviteLabel: x.invite_label,
    // ゲスト参加リンクから参加した人（03 §7.1）。名前の無いリンクは空文字、リンク経由でなければ null
    guestLinkLabel: x.via_guest_link ? (x.guest_link_label || '') : null,
    roles: x.roles,
  }));
}

async function pendingCount(q) {
  return (await q("SELECT count(*)::int AS n FROM tenant_memberships WHERE status = 'pending'")).rows[0].n;
}

/**
 * 承認・却下・参加禁止・解除（[03] §5）。
 * @param {'approve'|'reject'|'ban'|'unban'} action
 * @returns {Promise<{from: string, to: string|null}>} 前後の状態（解除は行を消すので null）
 */
async function decideMember(q, { tenantId, actorId, userId, action }) {
  if (!['approve', 'reject', 'ban', 'unban'].includes(action)) throw errors.validation({ action: 'approve・reject・ban・unban' });
  if (userId === actorId) throw errors.forbidden('自分の所属は変えられません');
  const cur = await q('SELECT status FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2 FOR UPDATE', [tenantId, userId]);
  if (!cur.rowCount) throw errors.notFound();
  const from = cur.rows[0].status;
  const conflict = () => new ApiError(409, 'CONFLICT', `いまの状態（${from}）ではできません`);
  const set = (to) => q(
    'UPDATE tenant_memberships SET status = $3, decided_at = now(), decided_by = $4 WHERE tenant_id = $1 AND user_id = $2',
    [tenantId, userId, to, actorId],
  );
  if (action === 'approve') {
    if (from !== 'pending' && from !== 'rejected') throw conflict();
    await set('active');
    return { from, to: 'active' };
  }
  if (action === 'reject') {
    if (from !== 'pending') throw conflict();
    await set('rejected');
    return { from, to: 'rejected' };
  }
  if (action === 'ban') {
    if (from === 'banned') return { from, to: 'banned' };
    await assertNotLastTenantAdmin(q, tenantId, userId);
    await set('banned');
    return { from, to: 'banned' };
  }
  // unban: 参加禁止を解くと「関係なし」に戻る（招待リンクから申請し直せる）
  if (from !== 'banned') throw conflict();
  await q('DELETE FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId]);
  return { from, to: null };
}

/** 除名（ロールも外れる）。最後のテナント管理者は不可。 */
async function removeMember(q, { tenantId, actorId, userId }) {
  if (userId === actorId) throw errors.forbidden('自分は除名できません（脱退はアカウント設定から）');
  const cur = await q('SELECT status FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2 FOR UPDATE', [tenantId, userId]);
  if (!cur.rowCount) throw errors.notFound();
  await assertNotLastTenantAdmin(q, tenantId, userId);
  await q('DELETE FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId]);
  return { from: cur.rows[0].status };
}

const ROLE_MESSAGES = {
  check: '有効なメンバーにだけロールを付けられます',
  foreign: '対象の大会・演目が見つかりません',
};

/** テナント管理者・大会管理者の指名（[04] §5）。@returns {Promise<boolean>} 新しく付けたか */
async function grantRole(q, { tenantId, userId, role, eventId = null, grantedBy }) {
  if (role !== 'tenant_admin' && role !== 'event_admin') throw errors.validation({ role: 'tenant_admin か event_admin' });
  if (role === 'event_admin' && !eventId) throw errors.validation({ eventId: '大会管理者には大会が要ります' });
  const target = role === 'tenant_admin' ? '(tenant_id, user_id) WHERE role = \'tenant_admin\'' : '(event_id, user_id) WHERE role = \'event_admin\'';
  try {
    const r = await q(
      `INSERT INTO role_assignments (tenant_id, user_id, role, event_id, granted_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT ${target} DO NOTHING RETURNING id`,
      [tenantId, userId, role, role === 'event_admin' ? eventId : null, grantedBy],
    );
    return r.rowCount > 0;
  } catch (e) {
    return mapPgError(e, ROLE_MESSAGES);
  }
}

/** 解除（テナント管理者の最後の 1 人は不可）。@returns {Promise<boolean>} 外したか */
async function revokeRole(q, { tenantId, userId, role, eventId = null }) {
  if (role === 'tenant_admin') {
    await assertNotLastTenantAdmin(q, tenantId, userId);
    return (await q("DELETE FROM role_assignments WHERE tenant_id = $1 AND user_id = $2 AND role = 'tenant_admin'", [tenantId, userId])).rowCount > 0;
  }
  if (role === 'event_admin') {
    return (await q("DELETE FROM role_assignments WHERE tenant_id = $1 AND user_id = $2 AND role = 'event_admin' AND event_id = $3", [tenantId, userId, eventId])).rowCount > 0;
  }
  throw errors.validation({ role: 'tenant_admin か event_admin' });
}

/** 発表者の指名・解除（演目ごと。[04] §1）。 */
async function addPresenter(q, { tenantId, eventId, programId, userId, grantedBy }) {
  try {
    const r = await q(
      `INSERT INTO role_assignments (tenant_id, user_id, role, event_id, program_id, granted_by) VALUES ($1, $2, 'presenter', $3, $4, $5)
       ON CONFLICT (program_id, user_id) WHERE role = 'presenter' DO NOTHING RETURNING id`,
      [tenantId, userId, eventId, programId, grantedBy],
    );
    return r.rowCount > 0;
  } catch (e) {
    return mapPgError(e, ROLE_MESSAGES);
  }
}

async function removePresenter(q, { programId, userId }) {
  return (await q("DELETE FROM role_assignments WHERE role = 'presenter' AND program_id = $1 AND user_id = $2", [programId, userId])).rowCount > 0;
}

/** メールの一部を伏せる（例 t***@example.com）。 */
function maskEmail(email) {
  const [local, domain] = String(email).split('@');
  if (!domain) return '***';
  return `${local.slice(0, 1)}***@${domain}`;
}

// 一覧から選ぶ画面に 1 度に返す人数（超えたら more: true。画面は、打った文字でサーバに探させる）
const MEMBER_PICK_LIMIT = 300;

/**
 * 発表者・スタッフを選ぶためのメンバーの一覧と検索（ニックネームの一部・メールアドレスの完全一致。最大 300 件）。
 *   語が空なら、有効なメンバーの全員（一覧から選ぶ画面のため。2026-12-02 利用者の判断。09 §7.10）。
 *   大会管理者にはメールを伏せて見せる（01 V2-NFR-05）ので、メールの前方一致では探さない（1 文字ずつ試すと復元できるため）。
 * @returns {Promise<{ members: { userId: string, nickname: string, email: string }[], more: boolean }>} more は、まだ続きがある
 */
async function searchMembers(q, query, { limit = MEMBER_PICK_LIMIT } = {}) {
  const s = typeof query === 'string' ? query.trim().slice(0, 254) : '';
  const like = s.slice(0, 64).replace(/[\\%_]/g, (c) => `\\${c}`);
  const r = await q(
    `SELECT u.id, u.nickname, u.email FROM tenant_memberships m JOIN users u ON u.id = m.user_id
      WHERE m.status = 'active' AND ($2 = '' OR u.nickname ILIKE '%' || $1 || '%' OR u.email = lower($2))
      ORDER BY u.nickname, u.id LIMIT $3`,
    [like, s, limit + 1],
  );
  return {
    members: r.rows.slice(0, limit).map((x) => ({ userId: x.id, nickname: x.nickname, email: maskEmail(x.email) })),
    more: r.rows.length > limit,
  };
}

module.exports = {
  listMembers, pendingCount, decideMember, removeMember, grantRole, revokeRole, addPresenter, removePresenter,
  searchMembers, maskEmail,
};
