'use strict';

// 主体とリソースの解決（ID・slug → テナント・大会・トラック・演目と状態）。仕様: doc/v2/04_roles_permissions.md §7
//   所属・ロールは全テナントにまたがり、リソースの解決は「ID → テナント」なので ltcs_system で引く（[05] §5.1）。
//   HTTP は要求ごとに読み、Socket は接続時に読む（権限の変更の通知で切断し、再接続で読み直す）。
//   キャッシュは持たない（第 2 段階の負荷試験で要れば足す）。

const { UUID_RE } = require('../db/context');

const TENANT_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
const EVENT_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const TRACK_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,19}$/;

/** 利用者の主体（所属とロール）。 */
async function loadPrincipal(q, user) {
  const m = await q('SELECT tenant_id, status FROM tenant_memberships WHERE user_id = $1', [user.id]);
  const r = await q('SELECT tenant_id, role, event_id, track_id, program_id FROM role_assignments WHERE user_id = $1', [user.id]);
  return {
    kind: 'user',
    userId: user.id,
    isServerAdmin: !!user.isServerAdmin,
    memberships: new Map(m.rows.map((x) => [x.tenant_id, x.status])),
    roles: r.rows.map((x) => ({ tenantId: x.tenant_id, role: x.role, eventId: x.event_id, trackId: x.track_id, programId: x.program_id })),
  };
}

/** ゲストの主体（findGuestSession の結果から）。 */
function guestPrincipal(guest) {
  return { kind: 'guest', guestId: guest.id, tenantId: guest.tenantId, eventId: guest.eventId };
}

/** キオスクの主体（findDeviceSession の結果から）。 */
function devicePrincipal(device) {
  return { kind: 'device', deviceId: device.deviceId, tenantId: device.tenantId, code: device.code, assignment: device.assignment };
}

const tenantOf = (row) => ({ id: row.tenant_id, slug: row.tenant_slug, name: row.tenant_name, status: row.tenant_status });
const eventOf = (row) => ({ id: row.event_id, slug: row.event_slug, title: row.event_title, status: row.event_status });

/** /t/{tenant} */
async function resolveTenant(q, slug) {
  if (typeof slug !== 'string' || !TENANT_SLUG_RE.test(slug)) return null;
  const r = await q('SELECT id, slug, name, status FROM tenants WHERE slug = $1', [slug]);
  return r.rows[0] ? { tenant: r.rows[0] } : null;
}

/** /t/{tenant}/{event}（大会の slug は大文字小文字を区別しない一意） */
async function resolveEvent(q, tenantSlug, eventSlug) {
  if (!TENANT_SLUG_RE.test(String(tenantSlug)) || !EVENT_SLUG_RE.test(String(eventSlug))) return null;
  const r = await q(
    `SELECT t.id AS tenant_id, t.slug AS tenant_slug, t.name AS tenant_name, t.status AS tenant_status,
            e.id AS event_id, e.slug AS event_slug, e.title AS event_title, e.status AS event_status
       FROM events e JOIN tenants t ON t.id = e.tenant_id
      WHERE t.slug = $1 AND lower(e.slug) = lower($2)`,
    [tenantSlug, eventSlug],
  );
  return r.rows[0] ? { tenant: tenantOf(r.rows[0]), event: eventOf(r.rows[0]) } : null;
}

/** /t/{tenant}/{event}/tr/{track} */
async function resolveTrack(q, tenantSlug, eventSlug, trackSlug) {
  if (!TRACK_SLUG_RE.test(String(trackSlug))) return null;
  const base = await resolveEvent(q, tenantSlug, eventSlug);
  if (!base) return null;
  const r = await q('SELECT id, slug, name FROM tracks WHERE event_id = $1 AND slug = $2', [base.event.id, trackSlug]);
  return r.rows[0] ? { ...base, track: r.rows[0] } : null;
}

/** /t/{tenant}/{event}/p/{program} */
async function resolveProgram(q, tenantSlug, eventSlug, programId) {
  if (typeof programId !== 'string' || !UUID_RE.test(programId)) return null;
  const base = await resolveEvent(q, tenantSlug, eventSlug);
  if (!base) return null;
  const r = await q(
    `SELECT p.id, p.title, p.status, p.track_id AS "trackId", tr.slug AS track_slug
       FROM programs p JOIN tracks tr ON tr.id = p.track_id WHERE p.id = $1 AND p.event_id = $2`,
    [programId, base.event.id],
  );
  if (!r.rows[0]) return null;
  const p = r.rows[0];
  return { ...base, track: { id: p.trackId, slug: p.track_slug }, program: { id: p.id, title: p.title, status: p.status, trackId: p.trackId } };
}

const SELECT_BY_ID = `
  SELECT t.id AS tenant_id, t.slug AS tenant_slug, t.name AS tenant_name, t.status AS tenant_status,
         e.id AS event_id, e.slug AS event_slug, e.title AS event_title, e.status AS event_status`;

/** 演目の ID だけから（Socket・配信のトークンなど） */
async function resolveByProgramId(q, programId) {
  if (typeof programId !== 'string' || !UUID_RE.test(programId)) return null;
  const r = await q(
    `${SELECT_BY_ID}, p.id AS program_id, p.title AS program_title, p.status AS program_status, p.track_id, tr.slug AS track_slug
       FROM programs p JOIN tracks tr ON tr.id = p.track_id JOIN events e ON e.id = p.event_id JOIN tenants t ON t.id = p.tenant_id
      WHERE p.id = $1`,
    [programId],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    tenant: tenantOf(row), event: eventOf(row), track: { id: row.track_id, slug: row.track_slug },
    program: { id: row.program_id, title: row.program_title, status: row.program_status, trackId: row.track_id },
  };
}

/** コメントの ID だけから（Socket のリアクション・編集・削除）。comment に状態と投稿者を含める。 */
async function resolveByCommentId(q, commentId) {
  if (typeof commentId !== 'string' || !UUID_RE.test(commentId)) return null;
  const r = await q(
    `${SELECT_BY_ID}, p.id AS program_id, p.title AS program_title, p.status AS program_status, p.track_id, tr.slug AS track_slug,
            c.id AS comment_id, c.status AS comment_status, c.author_user_id, c.author_guest_id
       FROM comments c JOIN programs p ON p.id = c.program_id JOIN tracks tr ON tr.id = p.track_id
       JOIN events e ON e.id = c.event_id JOIN tenants t ON t.id = c.tenant_id
      WHERE c.id = $1`,
    [commentId],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    tenant: tenantOf(row), event: eventOf(row), track: { id: row.track_id, slug: row.track_slug },
    program: { id: row.program_id, title: row.program_title, status: row.program_status, trackId: row.track_id },
    comment: { id: row.comment_id, status: row.comment_status, authorUserId: row.author_user_id, authorGuestId: row.author_guest_id },
  };
}

/** /t/{tenant}/{event} の中のコメント（REST のモデレーション）。別の大会のコメントは null。 */
async function resolveComment(q, tenantSlug, eventSlug, commentId) {
  const base = await resolveEvent(q, tenantSlug, eventSlug);
  if (!base) return null;
  const r = await resolveByCommentId(q, commentId);
  return r && r.event.id === base.event.id ? r : null;
}

/** トラックの ID だけから */
async function resolveByTrackId(q, trackId) {
  if (typeof trackId !== 'string' || !UUID_RE.test(trackId)) return null;
  const r = await q(
    `${SELECT_BY_ID}, tr.id AS track_id, tr.slug AS track_slug
       FROM tracks tr JOIN events e ON e.id = tr.event_id JOIN tenants t ON t.id = tr.tenant_id WHERE tr.id = $1`,
    [trackId],
  );
  const row = r.rows[0];
  return row ? { tenant: tenantOf(row), event: eventOf(row), track: { id: row.track_id, slug: row.track_slug } } : null;
}

/**
 * オーバーレイ送出（デバイスの ID）を PIP の送出元にしているトラック（画像の変化をトラックへ配るため）。
 * overlay_device_status は送出元のデバイスの状態（無効のデバイスの画像は出さない。realtime/tracks.js の overlayChanged。2026-12-01）。
 */
async function tracksUsingOverlay(q, deviceId) {
  if (typeof deviceId !== 'string' || !UUID_RE.test(deviceId)) return [];
  const r = await q(
    `SELECT tr.*, e.slug AS event_slug, t.slug AS tenant_slug, d.status AS overlay_device_status
       FROM tracks tr JOIN events e ON e.id = tr.event_id JOIN tenants t ON t.id = tr.tenant_id
       JOIN devices d ON d.id = tr.overlay_device_id
      WHERE tr.overlay_device_id = $1`,
    [deviceId],
  );
  return r.rows;
}

/** NanoKVM（code）を演者映像の入力にしているトラックの ID（配信の状態をトラックへ知らせるため。14 §10.3） */
async function tracksUsingCameraDevice(q, code) {
  if (typeof code !== 'string' || !code) return [];
  const r = await q(
    `SELECT tr.id FROM tracks tr JOIN devices d ON d.id = tr.camera_device_id
      WHERE d.code = $1 AND (tr.camera_pip_enabled OR tr.camera_cut_enabled)`,
    [code],
  );
  return r.rows.map((x) => x.id);
}

/** 大会の ID だけから */
async function resolveByEventId(q, eventId) {
  if (typeof eventId !== 'string' || !UUID_RE.test(eventId)) return null;
  const r = await q(`${SELECT_BY_ID} FROM events e JOIN tenants t ON t.id = e.tenant_id WHERE e.id = $1`, [eventId]);
  const row = r.rows[0];
  return row ? { tenant: tenantOf(row), event: eventOf(row) } : null;
}

const LEGACY_SLUG_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * v1 の大会の slug（/{slug}/…）→ 今の URL の部品（テナント・大会の slug と、先頭のトラックの slug）。無ければ null。
 * 転送（src/http/legacyRedirects.js。10 §7）用。見られるかどうかは転送先の画面が決める。
 */
async function resolveLegacySlug(q, slug) {
  if (typeof slug !== 'string' || !LEGACY_SLUG_RE.test(slug)) return null;
  const r = await q(
    `SELECT t.slug AS tenant_slug, e.slug AS event_slug,
            (SELECT tr.slug FROM tracks tr WHERE tr.event_id = e.id ORDER BY tr.sort_order, tr.created_at LIMIT 1) AS track_slug
       FROM legacy_event_slugs l JOIN events e ON e.id = l.event_id JOIN tenants t ON t.id = e.tenant_id
      WHERE l.slug = $1`,
    [slug],
  );
  const row = r.rows[0];
  return row ? { tenantSlug: row.tenant_slug, eventSlug: row.event_slug, trackSlug: row.track_slug || 'main' } : null;
}

module.exports = {
  loadPrincipal, guestPrincipal, devicePrincipal,
  resolveTenant, resolveEvent, resolveTrack, resolveProgram, resolveByProgramId, resolveByTrackId, resolveByEventId,
  resolveByCommentId, resolveComment, tracksUsingOverlay, tracksUsingCameraDevice, resolveLegacySlug,
  TENANT_SLUG_RE, EVENT_SLUG_RE, TRACK_SLUG_RE,
};
