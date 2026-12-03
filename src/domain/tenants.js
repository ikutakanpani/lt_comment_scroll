'use strict';

// テナント（作成・状態・テナント管理者・設定）。仕様: doc/v2/01_requirements.md §4.1、04 §5、05 §4.3
//   サーバ管理の API（ltcs_system）・CLI・テナント管理の API（ltcs_app・テナント文脈）から q を渡して使う。

const { ApiError, errors } = require('../http/errors');
const { TENANT_SLUG_RE } = require('../authz/resolve');
const { assertNotLastTenantAdmin } = require('../auth/account');
const { text, check, mapPgError, has } = require('./common');

const NG_WORD_MODES = ['mask', 'block'];
const STREAM_QUALITIES = ['lite', 'standard', 'high'];
const DISTRIBUTIONS = ['auto', 'manual'];

// 組み込みの投稿の注意書き（v1 の既定と同じ文言。v1 の services/settingsService.js）。大会・テナント・サーバのどれも
// 決めていないときに出す（2026-12-01。v2 へ移すときに抜けて、何も決めていないと空になっていた）
const DEFAULT_POSTER_NOTICE = '投稿の前にお読みください。\n'
  + '・誹謗中傷、差別的・攻撃的な発言は禁止です。\n'
  + '・個人情報やプライバシーを侵害する内容は投稿しないでください。\n'
  + '・登壇者と参加者への敬意を持ってご利用ください。';

async function createTenant(q, { slug, name }) {
  const details = {};
  if (typeof slug !== 'string' || !TENANT_SLUG_RE.test(slug)) details.slug = '英小文字・数字・ハイフン 3〜32 文字（先頭と末尾は英数字）';
  const n = text(name, { min: 1, max: 64 });
  if (!n) details.name = '1〜64 文字';
  check(details);
  try {
    return (await q('INSERT INTO tenants (slug, name) VALUES ($1, $2) RETURNING id, slug, name, status, created_at', [slug, n])).rows[0];
  } catch (e) {
    return mapPgError(e, { unique: 'その slug はすでに使われています' });
  }
}

/** @returns {Promise<{tenant: object, changed: boolean}>} */
async function setTenantStatus(q, tenantId, status) {
  if (status !== 'active' && status !== 'suspended') throw errors.validation({ status: 'active か suspended' });
  const cur = (await q('SELECT id, slug, name, status FROM tenants WHERE id = $1 FOR UPDATE', [tenantId])).rows[0];
  if (!cur) throw errors.notFound();
  if (cur.status === status) return { tenant: cur, changed: false };
  await q('UPDATE tenants SET status = $2 WHERE id = $1', [tenantId, status]);
  return { tenant: { ...cur, status }, changed: true };
}

/**
 * テナント管理者に指名する（メンバーでなければ有効なメンバーとして加える）。参加禁止の人は force が要る。
 * @returns {Promise<{memberAdded: boolean, granted: boolean, previousStatus: string|null}>}
 */
async function addTenantAdmin(q, { tenantId, userId, force = false, grantedBy = null }) {
  await q('SELECT 1 FROM tenants WHERE id = $1 FOR UPDATE', [tenantId]);
  const u = await q("SELECT id FROM users WHERE id = $1 AND status = 'active'", [userId]);
  if (!u.rowCount) throw errors.notFound('アカウントが見つかりません（停止中を含む）');
  const m = await q('SELECT status FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2 FOR UPDATE', [tenantId, userId]);
  const previousStatus = m.rows[0] ? m.rows[0].status : null;
  let memberAdded = false;
  if (!previousStatus) {
    await q("INSERT INTO tenant_memberships (tenant_id, user_id, status, decided_at, decided_by) VALUES ($1, $2, 'active', now(), $3)", [tenantId, userId, grantedBy]);
    memberAdded = true;
  } else if (previousStatus !== 'active') {
    if (previousStatus === 'banned' && !force) throw new ApiError(409, 'CONFLICT', 'この人はテナントで参加禁止になっています');
    await q("UPDATE tenant_memberships SET status = 'active', decided_at = now(), decided_by = $3 WHERE tenant_id = $1 AND user_id = $2", [tenantId, userId, grantedBy]);
    memberAdded = true;
  }
  const g = await q(
    `INSERT INTO role_assignments (tenant_id, user_id, role, granted_by) VALUES ($1, $2, 'tenant_admin', $3)
     ON CONFLICT (tenant_id, user_id) WHERE role = 'tenant_admin' DO NOTHING RETURNING id`,
    [tenantId, userId, grantedBy],
  );
  return { memberAdded, granted: g.rowCount > 0, previousStatus };
}

/** テナント管理者を外す（最後の 1 人は LAST_ADMIN）。@returns {Promise<boolean>} 外したか */
async function removeTenantAdmin(q, { tenantId, userId }) {
  await assertNotLastTenantAdmin(q, tenantId, userId);
  const r = await q("DELETE FROM role_assignments WHERE tenant_id = $1 AND user_id = $2 AND role = 'tenant_admin'", [tenantId, userId]);
  return r.rowCount > 0;
}

/** テナントの設定（無いキーは既定）。 */
function settingsOf(raw = {}) {
  return {
    posterNotice: typeof raw.posterNotice === 'string' ? raw.posterNotice : null, // null = サーバの既定（無ければ組み込みの既定）を使う
    ngWordMode: NG_WORD_MODES.includes(raw.ngWordMode) ? raw.ngWordMode : 'mask',
    streamQuality: STREAM_QUALITIES.includes(raw.streamQuality) ? raw.streamQuality : 'standard',
    mediaDistribution: DISTRIBUTIONS.includes(raw.mediaDistribution) ? raw.mediaDistribution : 'auto',
    // 一般参加者（メンバー・ゲスト・発表者）への映像の公開。無ければ公開する（2026-11-30。大会・トラックで上書き）
    viewerVideo: typeof raw.viewerVideo === 'boolean' ? raw.viewerVideo : true,
    // 発表者による自分の演目の題名・説明の編集。無ければできない（2026-11-30。大会・演目で上書き。04 §4.6）
    presenterEdit: typeof raw.presenterEdit === 'boolean' ? raw.presenterEdit : false,
  };
}

/**
 * 設定の部分更新（大会の上書きにも使う。scope='event' は mediaDistribution を持たない）。
 * @returns {object} 保存する jsonb（未知のキーは捨てる）
 */
function mergeSettings(raw, patch, { scope = 'tenant' } = {}) {
  const out = { ...raw };
  const details = {};
  if (has(patch, 'posterNotice')) {
    if (patch.posterNotice === null) delete out.posterNotice;
    else {
      const v = text(patch.posterNotice, { max: 2000, multiline: true });
      if (v === null) details.posterNotice = '2000 文字まで';
      else out.posterNotice = v;
    }
  }
  for (const [key, allowed] of [['ngWordMode', NG_WORD_MODES], ['streamQuality', STREAM_QUALITIES],
    ...(scope === 'tenant' ? [['mediaDistribution', DISTRIBUTIONS]] : [])]) {
    if (!has(patch, key)) continue;
    if (patch[key] === null && scope === 'event') delete out[key];
    else if (allowed.includes(patch[key])) out[key] = patch[key];
    else details[key] = allowed.join(' か ');
  }
  // 一般参加者への映像の公開・発表者による演目の編集: true / false（大会は null で「テナントに従う」に戻す）
  for (const key of ['viewerVideo', 'presenterEdit']) {
    if (!has(patch, key)) continue;
    if (patch[key] === null && scope === 'event') delete out[key];
    else if (typeof patch[key] === 'boolean') out[key] = patch[key];
    else details[key] = scope === 'event' ? 'true・false・null（テナントに従う）のどれか' : 'true か false';
  }
  check(details);
  return out;
}

/**
 * 投稿者への注意書き: 大会 → テナント → サーバの既定（server_settings の default_poster_notice）→ 組み込みの既定
 * （DEFAULT_POSTER_NOTICE）の順に、最初に決めてあるもの。どこかで空の文字列にしてあれば空のまま（出さない。v1 と同じ）。
 * 大会ページ（eventRoutes の GET /）とゲスト参加の画面（auth/guests.js）が使う。
 * @param {Function} q server_settings を読める接続（ltcs_app のテナントの文脈・ltcs_system のどちらでもよい）
 * @param {object|null} eventSettings events.settings
 * @param {object|null} tenantSettings tenants.settings
 * @returns {Promise<string>}
 */
async function posterNoticeOf(q, eventSettings, tenantSettings) {
  const own = (s) => (s && typeof s.posterNotice === 'string' ? s.posterNotice : null);
  const v = own(eventSettings) ?? own(tenantSettings);
  if (v !== null) return v;
  const r = await q("SELECT value FROM server_settings WHERE key = 'default_poster_notice'");
  return r.rowCount && typeof r.rows[0].value === 'string' ? r.rows[0].value : DEFAULT_POSTER_NOTICE;
}

module.exports = {
  createTenant, setTenantStatus, addTenantAdmin, removeTenantAdmin, settingsOf, mergeSettings, posterNoticeOf,
  NG_WORD_MODES, STREAM_QUALITIES, DEFAULT_POSTER_NOTICE,
};
