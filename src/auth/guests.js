'use strict';

// ゲスト参加リンクとゲストのセッション。仕様: doc/v2/03_accounts_auth.md §7・§10
//   URL は https://{host}/g/{token}。作るのはテナント管理者（D-13）。対象は 1 つの大会。
//   有効期限は必須（既定は大会の終了日時。最長 30 日）。使用回数の上限は任意。
//   参加すると guests の行（ゲスト 1 人＝ブラウザのセッション 1 つ）と Cookie（__Host-ltcs_gid）ができる。
//   失効すると、そのリンクから入ったゲストも即座に失効する（接続中の画面を切るのは呼び出し側。bus で知らせる）。
//   大会が下書きなら入れない。終了（archived）した大会は閲覧だけ（投稿の可否は権限判定の側）。

const { randomToken, sha256, isTokenShape } = require('../services/crypto');
const { errors } = require('../http/errors');
const { normalizeLabel, cleanIp } = require('./validate');
const { resolveExpiry, resolveMaxUses } = require('./invites');
const { posterNoticeOf } = require('../domain/tenants');

const MAX_DAYS = 30;
const PURPOSE = 'guest_link';
const TOUCH_INTERVAL_SEC = 300;
const DAY_MS = 86_400_000;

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
async function createGuestLink(q, deps, { tenantId, eventId, expiresAt, expiresInDays, maxUses, label, createdBy = null }) {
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
    `INSERT INTO guest_links (tenant_id, event_id, token_hash, token_enc, label, expires_at, max_uses, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [tenantId, eventId, sha256(token), deps.cipher.encrypt(token, PURPOSE), name, expiry, uses, createdBy],
  );
  return { link: describeGuestLink(r.rows[0], deps), token, url: guestLinkUrl(deps.publicOrigin, token) };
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

/** トークンから「使える」リンクを引く（大会・テナントの情報付き）。使えなければ null。 */
async function findUsableGuestLink(q, token, { forUpdate = false } = {}) {
  if (!isTokenShape(token)) return null;
  const r = await q(
    `SELECT gl.id, gl.tenant_id, gl.event_id, gl.expires_at, gl.max_uses, gl.use_count,
            e.slug AS event_slug, e.title AS event_title, e.status AS event_status, e.settings AS event_settings,
            t.slug AS tenant_slug, t.name AS tenant_name, t.status AS tenant_status, t.settings AS tenant_settings,
            (gl.revoked_at IS NULL AND gl.expires_at > now() AND (gl.max_uses IS NULL OR gl.use_count < gl.max_uses)) AS live
       FROM guest_links gl
       JOIN events e ON e.id = gl.event_id
       JOIN tenants t ON t.id = gl.tenant_id
      WHERE gl.token_hash = $1${forUpdate ? ' FOR UPDATE OF gl' : ''}`,
    [sha256(token)],
  );
  const row = r.rows[0];
  if (!row || !row.live || row.tenant_status !== 'active' || row.event_status === 'draft') return null;
  return row;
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
  createGuestLink, listGuestLinks, revokeGuestLink, describeGuestLink, findUsableGuestLink, joinAsGuest,
  findGuestSession, renameGuest, revokeGuest, posterNotice, guestLinkUrl, MAX_DAYS,
};
