'use strict';

// アカウント（本人の操作）。仕様: doc/v2/03_accounts_auth.md §4・§8・§10・§12.5・§12.6、06_api_realtime.md §2.1
//   所属は全テナントにまたがるので ltcs_system で引く（src/auth/ は使ってよい。[05] §5.1）。必ず本人の ID で絞る。
//   退会: コメントの表示名を「退会したユーザ」に置き換えて投稿者との結び付きを外し、リアクションの識別子を無作為な値に
//         置き換え（件数は残す）、アカウントを消す（パスキー・セッション・所属・ロール・回復リンクも消える）。
//         どこかのテナントの最後のテナント管理者・サーバ管理者は断る。

const { ApiError, errors } = require('../http/errors');

const WITHDRAWN_NAME = '退会したユーザ';

/** ログイン後の行き先（[03] §4）。returnTo は sanitizeReturnTo 済みのもの。 */
async function nextAfterLogin(q, userId, returnTo = null) {
  if (returnTo) return returnTo;
  const r = await q(
    `SELECT t.slug FROM tenant_memberships m JOIN tenants t ON t.id = m.tenant_id
      WHERE m.user_id = $1 AND m.status = 'active' AND t.status = 'active'`,
    [userId],
  );
  return r.rowCount === 1 ? `/t/${r.rows[0].slug}` : '/portal';
}

/** 利用者を引き直す（findSession の user と同じ形）。 */
async function loadUser(q, userId) {
  const r = await q(
    `SELECT id, email, nickname, is_server_admin, last_tenant_id, email_idp_verified, created_at
       FROM users WHERE id = $1`,
    [userId],
  );
  const u = r.rows[0];
  if (!u) return null;
  return {
    id: u.id,
    email: u.email,
    nickname: u.nickname,
    isServerAdmin: u.is_server_admin,
    lastTenantId: u.last_tenant_id,
    emailIdpVerified: u.email_idp_verified,
    createdAt: u.created_at,
  };
}

/** GET /api/me の中身（権限の要約は W3 で足す）。 */
async function getMe(q, user) {
  const m = await q(
    `SELECT m.tenant_id, m.status, m.requested_at, t.slug, t.name, t.status AS tenant_status
       FROM tenant_memberships m JOIN tenants t ON t.id = m.tenant_id
      WHERE m.user_id = $1
      ORDER BY (m.tenant_id = $2) DESC, t.name`,
    [user.id, user.lastTenantId],
  );
  const roles = await q(
    'SELECT tenant_id, role, event_id, track_id, program_id FROM role_assignments WHERE user_id = $1',
    [user.id],
  );
  const pk = await q('SELECT count(*)::int AS n FROM passkeys WHERE user_id = $1', [user.id]);
  const ids = await q('SELECT count(*)::int AS n FROM external_identities WHERE user_id = $1', [user.id]);
  const byTenant = new Map();
  for (const r of roles.rows) {
    if (!byTenant.has(r.tenant_id)) byTenant.set(r.tenant_id, []);
    byTenant.get(r.tenant_id).push({ role: r.role, eventId: r.event_id, trackId: r.track_id, programId: r.program_id });
  }
  const passkeyCount = pk.rows[0].n;
  const identityCount = ids.rows[0].n;
  const last = m.rows.find((x) => x.tenant_id === user.lastTenantId && x.status === 'active');
  return {
    user: {
      id: user.id,
      nickname: user.nickname,
      email: user.email,
      emailVerified: false, // メールは確認しない（D-07）。第 2 段階は IdP の確認済みを別に示す
      emailIdpVerified: !!user.emailIdpVerified,
      isServerAdmin: !!user.isServerAdmin,
      createdAt: user.createdAt,
    },
    memberships: m.rows.map((x) => ({
      tenant: { id: x.tenant_id, slug: x.slug, name: x.name, status: x.tenant_status },
      status: x.status,
      requestedAt: x.requested_at,
      roles: x.status === 'active' ? byTenant.get(x.tenant_id) || [] : [],
    })),
    lastTenant: last ? last.slug : null,
    passkeyCount,
    identityCount,
    // 2 つ目の促し（[03] §8）: ログイン方法（パスキーと SSO の連携の合計）が 1 つだけの人に
    suggestSecondPasskey: passkeyCount + identityCount < 2,
  };
}

/**
 * ニックネーム・メールアドレス・前回のテナントを変える（値は検査済み）。
 * @returns {Promise<string[]>} 変えた項目
 */
async function updateMe(q, userId, { nickname, email, lastTenant }) {
  const sets = [];
  const params = [userId];
  const changed = [];
  if (nickname !== undefined) {
    params.push(nickname);
    sets.push(`nickname = $${params.length}`);
    changed.push('nickname');
  }
  if (email !== undefined) {
    params.push(email);
    // ltcs_system の更新では DB のトリガが「IdP で確認済み」を外さない（IdP の同期のため）ので、ここで外す
    sets.push(`email = lower($${params.length})`,
      `email_idp_verified = email_idp_verified AND email = lower($${params.length})`);
    changed.push('email');
  }
  if (lastTenant !== undefined) {
    let tenantId = null;
    if (lastTenant !== null) {
      const t = await q(
        `SELECT t.id FROM tenants t JOIN tenant_memberships m ON m.tenant_id = t.id
          WHERE t.slug = $1 AND m.user_id = $2 AND m.status = 'active'`,
        [lastTenant, userId],
      );
      if (!t.rowCount) throw errors.validation({ lastTenant: '参加しているテナントではありません' });
      tenantId = t.rows[0].id;
    }
    params.push(tenantId);
    sets.push(`last_tenant_id = $${params.length}`);
    changed.push('lastTenant');
  }
  if (sets.length) await q(`UPDATE users SET ${sets.join(', ')} WHERE id = $1`, params);
  return changed;
}

/** パスキーの一覧（秘密は含まない）。 */
async function listPasskeys(q, userId) {
  const r = await q(
    `SELECT id, label, aaguid, transports, backup_eligible, backed_up, created_at, last_used_at
       FROM passkeys WHERE user_id = $1 ORDER BY created_at`,
    [userId],
  );
  return r.rows.map((p) => ({
    id: p.id,
    label: p.label,
    transports: p.transports,
    synced: p.backup_eligible,
    backedUp: p.backed_up,
    createdAt: p.created_at,
    lastUsedAt: p.last_used_at,
  }));
}

async function renamePasskey(q, userId, passkeyId, label) {
  const r = await q('UPDATE passkeys SET label = $3 WHERE id = $1 AND user_id = $2 RETURNING id', [passkeyId, userId, label]);
  if (!r.rowCount) throw errors.notFound();
}

/** ログイン方法が 1 つしか残らないときは消せない（[03] §8）。 */
async function deletePasskey(q, userId, passkeyId) {
  await q('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId]); // 同時の削除で 0 個にならないように
  const r = await q('SELECT id, label FROM passkeys WHERE user_id = $1', [userId]);
  const target = r.rows.find((p) => p.id === passkeyId);
  if (!target) throw errors.notFound();
  // ログイン方法はパスキーと SSO の連携の合計で数える（[03] §8）
  const ids = await q('SELECT count(*)::int AS n FROM external_identities WHERE user_id = $1', [userId]);
  if (r.rowCount + ids.rows[0].n <= 1) {
    throw new ApiError(409, 'CONFLICT', '最後のログイン方法は削除できません（先に別のパスキーを登録するか、外部サービスを連携してください）');
  }
  await q('DELETE FROM passkeys WHERE id = $1 AND user_id = $2', [passkeyId, userId]);
  return { label: target.label };
}

/** テナントの最後のテナント管理者なら LAST_ADMIN（テナントの行を押さえてから数える）。 */
async function assertNotLastTenantAdmin(q, tenantId, userId) {
  const t = await q('SELECT name FROM tenants WHERE id = $1 FOR UPDATE', [tenantId]);
  const r = await q(
    "SELECT user_id FROM role_assignments WHERE tenant_id = $1 AND role = 'tenant_admin'",
    [tenantId],
  );
  const admins = r.rows.map((x) => x.user_id);
  if (admins.includes(userId) && admins.length === 1) {
    throw errors.lastAdmin(`テナント「${t.rows[0]?.name ?? ''}」の最後のテナント管理者です。先にほかの人をテナント管理者にしてください`);
  }
}

/**
 * テナントから脱退する。参加禁止は脱退できない（行を消すと再申請できてしまう）。
 * @returns {Promise<{tenantId: string, status: string}>}
 */
async function leaveTenant(q, userId, tenantSlug) {
  const r = await q(
    `SELECT m.tenant_id, m.status FROM tenant_memberships m JOIN tenants t ON t.id = m.tenant_id
      WHERE t.slug = $1 AND m.user_id = $2`,
    [tenantSlug, userId],
  );
  if (!r.rowCount) throw errors.notFound();
  const { tenant_id: tenantId, status } = r.rows[0];
  if (status === 'banned') throw errors.forbidden('このテナントからは脱退できません');
  await assertNotLastTenantAdmin(q, tenantId, userId);
  await q('DELETE FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId]);
  await q('UPDATE users SET last_tenant_id = NULL WHERE id = $1 AND last_tenant_id = $2', [userId, tenantId]);
  return { tenantId, status };
}

/**
 * 退会（[03] §12.6）。確認（ニックネームの入力）は呼び出し側で済ませる。
 * @returns {Promise<{nickname: string}>}
 */
async function deleteAccount(q, userId) {
  const u = await q('SELECT nickname, is_server_admin FROM users WHERE id = $1 FOR UPDATE', [userId]);
  if (!u.rowCount) throw errors.notFound();
  if (u.rows[0].is_server_admin) {
    throw errors.forbidden('サーバ管理者は退会できません（先に ltcs user demote で解除してください）');
  }
  const ta = await q(
    "SELECT tenant_id FROM role_assignments WHERE user_id = $1 AND role = 'tenant_admin' ORDER BY tenant_id",
    [userId],
  );
  for (const row of ta.rows) await assertNotLastTenantAdmin(q, row.tenant_id, userId);

  await q(
    'UPDATE comments SET display_name = $2, author_user_id = NULL WHERE author_user_id = $1',
    [userId, WITHDRAWN_NAME],
  );
  // 1 行ずつ別の無作為な値にする（同じ人のリアクションを後から束ねられないように）
  await q(
    "UPDATE reactions SET actor_key = 'x:' || replace(gen_random_uuid()::text, '-', '') WHERE actor_key = 'u:' || $1::text",
    [userId],
  );
  await q('DELETE FROM users WHERE id = $1', [userId]);
  return { nickname: u.rows[0].nickname };
}

module.exports = {
  nextAfterLogin, loadUser, getMe, updateMe, listPasskeys, renamePasskey, deletePasskey, leaveTenant, deleteAccount,
  assertNotLastTenantAdmin, WITHDRAWN_NAME,
};
