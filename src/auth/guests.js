'use strict';

// ゲスト参加リンクとゲストのセッション。仕様: doc/v2/03_accounts_auth.md §7・§10
//   URL は https://{host}/g/{token}。作るのはテナント管理者（D-13）。対象は 1 つの大会。
//   有効期限は必須（既定は大会の終了日時。最長 30 日）。使用回数の上限は任意。
//   参加すると guests の行（ゲスト 1 人＝ブラウザのセッション 1 つ）と Cookie（__Host-ltcs_gid）ができる。
//   失効すると、そのリンクから入ったゲストも即座に失効する（接続中の画面を切るのは呼び出し側。bus で知らせる）。
//   大会が下書きなら入れない。終了（archived）した大会は閲覧だけ（投稿の可否は権限判定の側）。
//   入口の組み合わせ（2026-12-04。§7.1）: リンクごとに「ゲスト参加（guest_enabled）」と「アカウントでの参加（account_mode:
//   none / manual＝承認制 / auto＝自動承認）」を持つ。アカウントでの参加は、招待リンクと同じくテナントの所属を作る
//   （所属の行に guest_link_id を残す）。使用回数は、ゲストの参加とアカウントでの参加を合わせて数える。

const { randomToken, sha256, isTokenShape } = require('../services/crypto');
const { errors } = require('../http/errors');
const { normalizeLabel, cleanIp } = require('./validate');
const { resolveExpiry, resolveMaxUses, joinTenant } = require('./invites');
const { posterNoticeOf } = require('../domain/tenants');

const MAX_DAYS = 30;
const PURPOSE = 'guest_link';
const TOUCH_INTERVAL_SEC = 300;
const DAY_MS = 86_400_000;
const ACCOUNT_MODES = ['none', 'manual', 'auto'];

/**
 * 入口の組み合わせの入力を確かめる。省いた方は cur（今の値。作るときは既定＝ゲスト参加だけ）のまま。
 * @returns {{guestEnabled: boolean, accountMode: 'none'|'manual'|'auto'}}
 */
function resolveEntrance({ guestEnabled, accountMode }, cur = { guestEnabled: true, accountMode: 'none' }) {
  const details = {};
  if (guestEnabled !== undefined && typeof guestEnabled !== 'boolean') details.guestEnabled = 'true か false';
  if (accountMode !== undefined && !ACCOUNT_MODES.includes(accountMode)) details.accountMode = 'none・manual・auto のどれか';
  if (Object.keys(details).length) throw errors.validation(details);
  const out = {
    guestEnabled: guestEnabled === undefined ? cur.guestEnabled : guestEnabled,
    accountMode: accountMode === undefined ? cur.accountMode : accountMode,
  };
  if (!out.guestEnabled && out.accountMode === 'none') {
    throw errors.validation({ accountMode: 'ゲスト参加とアカウントでの参加の、どちらかは受けてください' });
  }
  return out;
}

const guestLinkUrl = (publicOrigin, token) => `${publicOrigin}/g/${token}`;

function statusOf(row, nowMs = Date.now()) {
  if (row.revoked_at) return 'revoked';
  if (new Date(row.expires_at).getTime() <= nowMs) return 'expired';
  if (row.max_uses !== null && row.use_count >= row.max_uses) return 'exhausted';
  return 'active';
}

function describeGuestLink(row, { cipher, publicOrigin }) {
  let url = null;
  try {
    url = guestLinkUrl(publicOrigin, cipher.decryptString(row.token_enc, PURPOSE));
  } catch {
    url = null;
  }
  return {
    id: row.id,
    eventId: row.event_id,
    label: row.label,
    guestEnabled: row.guest_enabled,
    accountMode: row.account_mode,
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
 * ゲスト参加リンクを作る。期限の既定は大会の終了日時（無い・過ぎていれば 1 日後）、最長 30 日。
 * @returns {Promise<{link: object, token: string, url: string}>}
 */
async function createGuestLink(q, deps, { tenantId, eventId, expiresAt, expiresInDays, maxUses, label, guestEnabled, accountMode, createdBy = null }) {
  const entrance = resolveEntrance({ guestEnabled, accountMode });
  const ev = await q('SELECT id, ends_at FROM events WHERE id = $1 AND tenant_id = $2', [eventId, tenantId]);
  if (!ev.rowCount) throw errors.notFound();
  let at = expiresAt;
  if ((at === undefined || at === null) && (expiresInDays === undefined || expiresInDays === null)) {
    const now = Date.now();
    const ends = ev.rows[0].ends_at ? new Date(ev.rows[0].ends_at).getTime() : 0;
    at = new Date(ends > now ? Math.min(ends, now + MAX_DAYS * DAY_MS) : now + DAY_MS);
  }
  const expiry = resolveExpiry({ expiresAt: at, expiresInDays }, { defaultDays: 1, maxDays: MAX_DAYS });
  const uses = resolveMaxUses(maxUses);
  const name = normalizeLabel(label);
  if (name === null) throw errors.validation({ label: '64 文字まで' });
  const token = randomToken();
  const r = await q(
    `INSERT INTO guest_links (tenant_id, event_id, token_hash, token_enc, label, expires_at, max_uses, created_by,
                              guest_enabled, account_mode)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
    [tenantId, eventId, sha256(token), deps.cipher.encrypt(token, PURPOSE), name, expiry, uses, createdBy,
      entrance.guestEnabled, entrance.accountMode],
  );
  return { link: describeGuestLink(r.rows[0], deps), token, url: guestLinkUrl(deps.publicOrigin, token) };
}

/**
 * 入口の組み合わせを変える（失効したリンクは変えられない）。URL・期限・回数はそのまま。
 *   ゲスト参加をやめても、すでに入っているゲストはそのまま（締め出すのは失効）。無ければ null。
 * @returns {Promise<{link: object, before: {guestEnabled: boolean, accountMode: string}}|null>}
 */
async function updateGuestLink(q, deps, tenantId, linkId, patch) {
  const cur = await q('SELECT * FROM guest_links WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [linkId, tenantId]);
  if (!cur.rowCount) return null;
  const row = cur.rows[0];
  if (row.revoked_at) throw errors.conflict('失効したリンクは変えられません');
  const before = { guestEnabled: row.guest_enabled, accountMode: row.account_mode };
  const next = resolveEntrance(patch || {}, before);
  const r = await q(
    'UPDATE guest_links SET guest_enabled = $2, account_mode = $3 WHERE id = $1 RETURNING *',
    [linkId, next.guestEnabled, next.accountMode],
  );
  return { link: describeGuestLink(r.rows[0], deps), before };
}

/** テナント（と大会）のゲストリンク（新しい順）。 */
async function listGuestLinks(q, deps, tenantId, eventId = null) {
  const r = await q(
    `SELECT * FROM guest_links WHERE tenant_id = $1 AND ($2::uuid IS NULL OR event_id = $2) ORDER BY created_at DESC`,
    [tenantId, eventId],
  );
  return r.rows.map((row) => describeGuestLink(row, deps));
}

/**
 * 失効。そのリンクのゲストも失効させる。無ければ null。
 * @returns {Promise<{id: string, eventId: string, guestIds: string[]}|null>}
 */
async function revokeGuestLink(q, tenantId, linkId) {
  const r = await q(
    `UPDATE guest_links SET revoked_at = COALESCE(revoked_at, now())
      WHERE id = $1 AND tenant_id = $2 RETURNING id, event_id`,
    [linkId, tenantId],
  );
  if (!r.rowCount) return null;
  const g = await q(
    'UPDATE guests SET revoked_at = now() WHERE guest_link_id = $1 AND revoked_at IS NULL RETURNING id',
    [linkId],
  );
  return { id: r.rows[0].id, eventId: r.rows[0].event_id, guestIds: g.rows.map((x) => x.id) };
}

async function selectUsable(q, by, value, { forUpdate = false } = {}) {
  const r = await q(
    `SELECT gl.id, gl.tenant_id, gl.event_id, gl.expires_at, gl.max_uses, gl.use_count,
            gl.guest_enabled, gl.account_mode,
            e.slug AS event_slug, e.title AS event_title, e.status AS event_status, e.settings AS event_settings,
            t.slug AS tenant_slug, t.name AS tenant_name, t.status AS tenant_status, t.settings AS tenant_settings,
            (gl.revoked_at IS NULL AND gl.expires_at > now() AND (gl.max_uses IS NULL OR gl.use_count < gl.max_uses)) AS live
       FROM guest_links gl
       JOIN events e ON e.id = gl.event_id
       JOIN tenants t ON t.id = gl.tenant_id
      WHERE ${by}${forUpdate ? ' FOR UPDATE OF gl' : ''}`,
    [value],
  );
  const row = r.rows[0];
  if (!row || !row.live || row.tenant_status !== 'active' || row.event_status === 'draft') return null;
  return row;
}

/** トークンから「使える」リンクを引く（大会・テナントの情報付き）。使えなければ null。 */
async function findUsableGuestLink(q, token, opts) {
  if (!isTokenShape(token)) return null;
  return selectUsable(q, 'gl.token_hash = $1', sha256(token), opts);
}

/** ID から（登録の途中で使う。行を押さえて確かめ直す）。 */
async function findUsableGuestLinkById(q, linkId, opts) {
  return selectUsable(q, 'gl.id = $1', linkId, opts);
}

/** リンクの大会ページ。 */
const eventPathOf = (link) => `/t/${link.tenant_slug}/${link.event_slug}`;

/**
 * ゲスト参加リンクから、アカウントで参加する（所属を作る・却下から申請し直す）。link は FOR UPDATE で引いたもの。
 *   リンクがアカウントでの参加を受けない（account_mode = none）なら断る。
 * @returns {Promise<{status: 'active'|'pending', changed: boolean}>}
 */
async function joinWithGuestLink(q, link, userId) {
  if (link.account_mode !== 'auto' && link.account_mode !== 'manual') throw errors.forbidden('このリンクからは、アカウントで参加できません');
  const status = link.account_mode === 'auto' ? 'active' : 'pending';
  const out = await joinTenant(q, { tenantId: link.tenant_id, userId, status, guestLinkId: link.id });
  if (out.changed) await q('UPDATE guest_links SET use_count = use_count + 1 WHERE id = $1', [link.id]);
  return out;
}

/**
 * ゲストとして参加する。link は FOR UPDATE で引いたもの。
 * @returns {Promise<{guestId: string, token: string, expiresAt: Date}>}
 */
async function joinAsGuest(q, link, { nickname, ip }) {
  const token = randomToken();
  const r = await q(
    `INSERT INTO guests (tenant_id, event_id, guest_link_id, nickname, session_hash, expires_at, ip)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, expires_at`,
    [link.tenant_id, link.event_id, link.id, nickname, sha256(token), link.expires_at, cleanIp(ip)],
  );
  await q('UPDATE guest_links SET use_count = use_count + 1 WHERE id = $1', [link.id]);
  return { guestId: r.rows[0].id, token, expiresAt: r.rows[0].expires_at };
}

/**
 * Cookie の値からゲストを引く。無い・失効・期限切れ・大会が下書き・テナント停止中は null。
 * @param {import('pg').Pool} pool ltcs_system
 */
async function findGuestSession(pool, token) {
  if (!isTokenShape(token)) return null;
  const hash = sha256(token);
  const r = await pool.query(
    `SELECT g.id, g.tenant_id, g.event_id, g.guest_link_id, g.nickname, g.expires_at,
            g.last_seen_at < now() - make_interval(secs => $2) AS stale,
            e.slug AS event_slug, e.title AS event_title, e.status AS event_status,
            t.slug AS tenant_slug, t.name AS tenant_name
       FROM guests g
       JOIN events e ON e.id = g.event_id
       JOIN tenants t ON t.id = g.tenant_id
      WHERE g.session_hash = $1 AND g.revoked_at IS NULL AND g.expires_at > now()
        AND e.status <> 'draft' AND t.status = 'active'`,
    [hash, TOUCH_INTERVAL_SEC],
  );
  if (!r.rowCount) return null;
  const row = r.rows[0];
  if (row.stale) await pool.query('UPDATE guests SET last_seen_at = now() WHERE session_hash = $1', [hash]);
  return {
    id: row.id,
    tenantId: row.tenant_id,
    eventId: row.event_id,
    guestLinkId: row.guest_link_id,
    nickname: row.nickname,
    expiresAt: row.expires_at,
    event: { slug: row.event_slug, title: row.event_title, status: row.event_status },
    tenant: { slug: row.tenant_slug, name: row.tenant_name },
  };
}

async function renameGuest(q, guestId, nickname) {
  await q('UPDATE guests SET nickname = $2 WHERE id = $1 AND revoked_at IS NULL', [guestId, nickname]);
}

async function revokeGuest(q, guestId) {
  await q('UPDATE guests SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [guestId]);
}

/** 投稿者への注意書き（大会 → テナント → サーバ → 組み込みの既定。決め方は domain/tenants.js の posterNoticeOf と同じ）。 */
async function posterNotice(q, link) {
  return posterNoticeOf(q, link.event_settings, link.tenant_settings);
}

module.exports = {
  createGuestLink, updateGuestLink, listGuestLinks, revokeGuestLink, describeGuestLink,
  findUsableGuestLink, findUsableGuestLinkById, joinAsGuest, joinWithGuestLink, eventPathOf, resolveEntrance,
  findGuestSession, renameGuest, revokeGuest, posterNotice, guestLinkUrl, MAX_DAYS, ACCOUNT_MODES,
};
