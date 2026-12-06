'use strict';

// 進行（トラックのオンエア・演目の入力ソース・PIP・参加 QR・運用メモ・トラックの中の並び替え）。
// 仕様: doc/v2/01_requirements.md §4.9・§4.14（v1 の FR-14・19・20・21）、06 §4.3・§4.4、08 §3、05 §6
//   ltcs_app のテナント文脈で呼ぶ。権限（event.operate。トラック単位）の判定は呼び出し側。
//   DB の外部キーが「オンエアは自トラックの演目だけ」「入力ソース・PIP の送出元は大会に括り付けた入力デバイスだけ」を守る。
//   v1 との違い: オンエア・参加 QR・PIP の位置は大会ではなくトラックごと。運用メモは会場コントロール（ctl:track）にだけ配る。

const { errors } = require('../http/errors');
const { UUID_RE } = require('../db/context');
const { describeGuestLink } = require('../auth/guests');
const { mapPgError } = require('./common');

const MEMO_MAX = 100;
const isId = (v) => typeof v === 'string' && UUID_RE.test(v);

async function lockTrack(q, trackId) {
  const t = (await q('SELECT * FROM tracks WHERE id = $1 FOR UPDATE', [trackId])).rows[0];
  if (!t) throw errors.notFound();
  return t;
}

async function lockProgram(q, programId) {
  const p = (await q('SELECT * FROM programs WHERE id = $1 FOR UPDATE', [programId])).rows[0];
  if (!p) throw errors.notFound();
  return p;
}

// ---------- オンエア ----------
/**
 * トラックのオンエアを切り替える（programId: null で待機）。
 * @returns {Promise<{track: object, program: object|null}>}
 */
async function setOnAir(q, { trackId, programId }) {
  await lockTrack(q, trackId);
  let program = null;
  if (programId !== null && programId !== undefined) {
    if (!isId(programId)) throw errors.notFound('演目が見つかりません');
    program = (await q('SELECT * FROM programs WHERE id = $1 AND track_id = $2', [programId, trackId])).rows[0];
    if (!program) throw errors.notFound('このトラックの演目ではありません');
  }
  const track = (await q('UPDATE tracks SET on_air_program_id = $2 WHERE id = $1 RETURNING *', [trackId, program ? program.id : null])).rows[0];
  return { track, program };
}

// ---------- 演目の入力ソース・PIP の表示 ----------
/**
 * 入力ソースの切替（画面共有 ⇔ 大会に括り付けた NanoKVM）。v1 と同じく手動だけ（自動の切替は無い）。
 * @returns {Promise<object>} 演目の行
 */
async function setSource(q, { programId, kind, deviceId }) {
  const p = await lockProgram(q, programId);
  if (kind === 'screen') {
    return (await q("UPDATE programs SET source_kind = 'screen', source_device_id = NULL WHERE id = $1 RETURNING *", [p.id])).rows[0];
  }
  if (kind !== 'device') throw errors.validation({ kind: 'screen か device' });
  if (!isId(deviceId)) throw errors.validation({ deviceId: 'この大会に括り付けた NanoKVM を選んでください' });
  const d = (await q(
    `SELECT d.kind, d.status FROM devices d JOIN device_event_bindings b ON b.device_id = d.id AND b.event_id = $2
      WHERE d.id = $1`,
    [deviceId, p.event_id],
  )).rows[0];
  if (!d) throw errors.notFound('この大会に括り付けたデバイスではありません');
  if (d.kind !== 'nanokvm') throw errors.validation({ deviceId: 'NanoKVM を選んでください' });
  if (d.status !== 'active') throw errors.conflict('無効になっているデバイスです');
  try {
    return (await q("UPDATE programs SET source_kind = 'device', source_device_id = $2 WHERE id = $1 RETURNING *", [p.id, deviceId])).rows[0];
  } catch (e) {
    return mapPgError(e, {
      foreign: 'この大会に括り付けたデバイスではありません',
      // 用途を分ける（14 §5.2）: 演者映像に選んだ NanoKVM は、演目の入力ソースにできない
      source_device_is_camera: 'この NanoKVM は演者映像に使われています（演目の入力ソースには選べません）',
    });
  }
}

/** 演目ごとの PIP の表示可否。@returns 演目の行 */
async function setOverlayVisible(q, { programId, visible }) {
  const r = await q('UPDATE programs SET overlay_visible = $2 WHERE id = $1 RETURNING *', [programId, !!visible]);
  if (!r.rowCount) throw errors.notFound();
  return r.rows[0];
}

// ---------- トラックの PIP（位置・位置固定・送出元） ----------
/** 位置・大きさ（1920×1080 基準の百分率）を丸める。数でない項目は今の値（v1 の clampGeometry と同じ）。 */
function clampGeometry(input, base) {
  const num = (v, def) => (v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : def);
  const lim = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
  return {
    x: lim(num(input.x, base.x), 0, 100),
    y: lim(num(input.y, base.y), 0, 100),
    w: lim(num(input.w, base.w), 1, 100),
    h: lim(num(input.h, base.h), 1, 100),
  };
}

async function setOverlayGeometry(q, { trackId, input }) {
  const t = await lockTrack(q, trackId);
  const g = clampGeometry(input || {}, { x: t.overlay_x, y: t.overlay_y, w: t.overlay_w, h: t.overlay_h });
  return (await q('UPDATE tracks SET overlay_x = $2, overlay_y = $3, overlay_w = $4, overlay_h = $5 WHERE id = $1 RETURNING *',
    [trackId, g.x, g.y, g.w, g.h])).rows[0];
}

/** 位置固定（true＝会場コントロールの位置だけ。送出端末の位置の指定は無視する。既定 true）。 */
async function setOverlayLock(q, { trackId, locked }) {
  await lockTrack(q, trackId);
  return (await q('UPDATE tracks SET overlay_lock_geometry = $2 WHERE id = $1 RETURNING *', [trackId, !!locked])).rows[0];
}

/** トラックの PIP に使うオーバーレイ送出（大会に括り付けた overlay だけ。null で無し）。 */
async function setOverlayDevice(q, { trackId, deviceId }) {
  const t = await lockTrack(q, trackId);
  if (deviceId !== null && deviceId !== undefined) {
    if (!isId(deviceId)) throw errors.validation({ deviceId: 'この大会に括り付けたオーバーレイ送出を選んでください' });
    const d = (await q(
      `SELECT d.kind FROM devices d JOIN device_event_bindings b ON b.device_id = d.id AND b.event_id = $2 WHERE d.id = $1`,
      [deviceId, t.event_id],
    )).rows[0];
    if (!d) throw errors.notFound('この大会に括り付けたデバイスではありません');
    if (d.kind !== 'overlay') throw errors.validation({ deviceId: 'オーバーレイ送出を選んでください' });
  }
  try {
    return (await q('UPDATE tracks SET overlay_device_id = $2 WHERE id = $1 RETURNING *', [trackId, deviceId || null])).rows[0];
  } catch (e) {
    return mapPgError(e, { foreign: 'この大会に括り付けたデバイスではありません' });
  }
}

// ---------- 参加 QR ----------
async function setQrVisible(q, { trackId, visible }) {
  await lockTrack(q, trackId);
  return (await q('UPDATE tracks SET qr_visible = $2 WHERE id = $1 RETURNING *', [trackId, !!visible])).rows[0];
}

/**
 * 参加 QR に出す URL。会場 QR 用のゲストリンク（使えるものだけ）、無ければ大会ページ（ログインが要る）。
 * @param {{cipher: object, publicOrigin: string}} deps
 * @param {{tenantSlug: string, eventSlug: string, eventId: string}} where
 */
async function qrUrl(q, deps, { tenantSlug, eventSlug, eventId }) {
  const fallback = `${deps.publicOrigin}/t/${tenantSlug}/${encodeURIComponent(eventSlug)}`;
  const r = await q(
    'SELECT g.* FROM events e JOIN guest_links g ON g.id = e.qr_guest_link_id WHERE e.id = $1',
    [eventId],
  );
  if (!r.rowCount) return fallback;
  const link = describeGuestLink(r.rows[0], deps);
  return link.status === 'active' && link.url ? link.url : fallback;
}

// ---------- 運用メモ・並び替え ----------
/** 運用メモの正規化（v1 と同じく 1 行・100 文字まで切り詰め）。 */
function normalizeMemo(value) {
  const one = String(value ?? '').normalize('NFC').replace(/[\r\n\t\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').trim();
  return [...one].slice(0, MEMO_MAX).join('').trim();
}

async function setMemo(q, { programId, memo }) {
  const r = await q('UPDATE programs SET control_memo = $2 WHERE id = $1 RETURNING *', [programId, normalizeMemo(memo)]);
  if (!r.rowCount) throw errors.notFound();
  return r.rows[0];
}

/** トラックの運用メモ（空でないものだけ）。@returns {{[programId]: string}} */
async function memosOf(q, trackId) {
  const r = await q("SELECT id, control_memo FROM programs WHERE track_id = $1 AND control_memo <> ''", [trackId]);
  return Object.fromEntries(r.rows.map((x) => [x.id, x.control_memo]));
}

/**
 * トラックの中の演目の並び替え。orderIds はトラックの全演目を並べ替えたもの（過不足・重複・別のトラックは誤り）。
 * @returns {Promise<string[]>} 新しい並び
 */
async function reorderPrograms(q, { trackId, orderIds }) {
  await lockTrack(q, trackId);
  const all = (await q('SELECT id FROM programs WHERE track_id = $1 FOR UPDATE', [trackId])).rows.map((x) => x.id);
  if (!Array.isArray(orderIds) || orderIds.length !== all.length || new Set(orderIds).size !== orderIds.length
    || !orderIds.every((id) => all.includes(id))) {
    throw errors.validation({ orderIds: 'このトラックの演目の ID をすべて、重複なく' });
  }
  for (const [i, id] of orderIds.entries()) await q('UPDATE programs SET sort_order = $2 WHERE id = $1', [id, i + 1]);
  return orderIds.slice();
}

module.exports = {
  setOnAir, setSource, setOverlayVisible, clampGeometry, setOverlayGeometry, setOverlayLock, setOverlayDevice,
  setQrVisible, qrUrl, normalizeMemo, setMemo, memosOf, reorderPrograms, MEMO_MAX,
};
