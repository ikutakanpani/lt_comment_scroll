'use strict';

// 演者映像（演者 PIP・カメラ割込み）。仕様: doc/v2/14_presenter_camera.md、05 §4.8
//   演者映像＝演者を写すカメラの映像。トラックごとに 1 つ。入力はブラウザのカメラか、大会に括り付けた NanoKVM。
//   演者 PIP    : 演目の映像の上に小さく重ねる（表示の ON/OFF は演目ごと・位置と幅と切り抜きはトラックごと）。
//   カメラ割込み: 演目の映像を演者映像に入れ替える（トラックごと。解除は手動だけ）。
//   ltcs_app のテナント文脈で呼ぶ。権限（event.operate。トラック単位）の判定は呼び出し側。
//   使うかどうか（camera_pip_enabled・camera_cut_enabled）はトラックの設定（event.manage。domain/events.js の updateTrack）。
//   どちらも「使わない」のトラックでは、ここの操作はどれも断る（今までどおり、無いものとして扱う）。
//   用途を分ける: 演者映像に選んだ NanoKVM は、その大会の演目の入力ソースにできない（その逆も。DB のトリガでも断る）。

const { errors } = require('../http/errors');
const { UUID_RE } = require('../db/context');
const { mapPgError } = require('./common');

const PIP_DEFAULT = Object.freeze({ x: 5, y: 70, w: 25 });
const CROP_DEFAULT = Object.freeze({ x: 0, y: 0, w: 100, h: 100 });
const CROP_MIN = 5; // 切り抜きの幅・高さの下限（%）
const DECK_ROW2 = Object.freeze(['source', 'camera_pip']);

const isId = (v) => typeof v === 'string' && UUID_RE.test(v);
const num = (v, def) => (v !== null && v !== '' && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : def);
const lim = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

const CAMERA_FROM = 'tracks t LEFT JOIN devices d ON d.id = t.camera_device_id';
const CAMERA_COLUMNS = 't.*, d.code AS camera_device_code, d.name AS camera_device_name, d.status AS camera_device_status, d.kind AS camera_device_kind';

/** トラックの行と、演者映像に選んだ NanoKVM の code・状態（無ければ null） */
async function cameraRow(q, trackId) {
  return (await q(`SELECT ${CAMERA_COLUMNS} FROM ${CAMERA_FROM} WHERE t.id = $1`, [trackId])).rows[0] || null;
}

const enabledOf = (t) => !!(t.camera_pip_enabled || t.camera_cut_enabled);

/**
 * 演者映像の配信中（ブラウザのカメラはトラックの部屋、NanoKVM はその機器の部屋）。
 * @param {object} t cameraRow の行
 * @param {object} [live] media の live（cameraStatus・deviceStatus）。無ければ配信していない扱い
 */
function cameraLive(t, live) {
  if (!live || !enabledOf(t)) return false;
  if (t.camera_source_kind === 'device') {
    if (!t.camera_device_code || t.camera_device_status !== 'active' || typeof live.deviceStatus !== 'function') return false;
    return !!live.deviceStatus(t.camera_device_code).live;
  }
  return typeof live.cameraStatus === 'function' ? !!live.cameraStatus(t.id).live : false;
}

/** ブラウザのカメラを、カメラ入力のウィンドウで自分で止めたか（media/index.js の印） */
function cameraStopped(t, live) {
  if (!live || t.camera_source_kind !== 'browser' || typeof live.cameraStatus !== 'function') return false;
  return !!live.cameraStatus(t.id).stopped;
}

/**
 * 画面へ送る演者映像の状態（track:join の応答・camera:update）。どちらも「使わない」なら enabled: false（画面は何も出さない）。
 * @param {object} t cameraRow の行
 */
function cameraView(t, live) {
  const pipEnabled = !!t.camera_pip_enabled;
  const cutEnabled = !!t.camera_cut_enabled;
  return {
    trackId: t.id,
    enabled: pipEnabled || cutEnabled,
    pipEnabled,
    cutEnabled,
    source: { kind: t.camera_source_kind, deviceId: t.camera_device_id },
    live: cameraLive(t, live),
    // カメラ入力を自分で止めた（2026-12-08。14 §7.1）: 割込み中でも最後の絵を残さず、演目の映像に戻す。ブラウザのカメラだけ
    stopped: cameraStopped(t, live),
    pip: { x: t.camera_pip_x, y: t.camera_pip_y, w: t.camera_pip_w },
    crop: { x: t.camera_crop_x, y: t.camera_crop_y, w: t.camera_crop_w, h: t.camera_crop_h },
    cut: cutEnabled && !!t.camera_cut,
    // Stream Deck の行 2 の役割（演者 PIP を使わないトラックでは、いつも入力ソース）
    deckRow2: pipEnabled ? t.deck_row2 : 'source',
  };
}

async function lockTrack(q, trackId) {
  const t = (await q('SELECT * FROM tracks WHERE id = $1 FOR UPDATE', [trackId])).rows[0];
  if (!t) throw errors.notFound();
  return t;
}
const needEnabled = (t) => {
  if (!enabledOf(t)) throw errors.conflict('このトラックでは演者映像を使いません（大会の管理のトラックの設定）');
};
const needPip = (t) => {
  if (!t.camera_pip_enabled) throw errors.conflict('このトラックでは演者 PIP を使いません（大会の管理のトラックの設定）');
};
const needCut = (t) => {
  if (!t.camera_cut_enabled) throw errors.conflict('このトラックではカメラ割込みを使いません（大会の管理のトラックの設定）');
};

/**
 * 演者映像の入力（browser＝ブラウザのカメラ / device＝大会に括り付けた NanoKVM）。
 * @returns {Promise<object>} cameraRow の行
 */
async function setCameraSource(q, { trackId, kind, deviceId }) {
  const t = await lockTrack(q, trackId);
  needEnabled(t);
  if (kind === 'browser') {
    await q("UPDATE tracks SET camera_source_kind = 'browser', camera_device_id = NULL WHERE id = $1", [trackId]);
    return cameraRow(q, trackId);
  }
  if (kind !== 'device') throw errors.validation({ kind: 'browser か device' });
  if (!isId(deviceId)) throw errors.validation({ deviceId: 'この大会に括り付けた NanoKVM を選んでください' });
  const d = (await q(
    `SELECT d.kind, d.status FROM devices d JOIN device_event_bindings b ON b.device_id = d.id AND b.event_id = $2
      WHERE d.id = $1`,
    [deviceId, t.event_id],
  )).rows[0];
  if (!d) throw errors.notFound('この大会に括り付けたデバイスではありません');
  if (d.kind !== 'nanokvm') throw errors.validation({ deviceId: 'NanoKVM を選んでください' });
  if (d.status !== 'active') throw errors.conflict('無効になっているデバイスです');
  try {
    await q("UPDATE tracks SET camera_source_kind = 'device', camera_device_id = $2 WHERE id = $1", [trackId, deviceId]);
  } catch (e) {
    mapPgError(e, {
      foreign: 'この大会に括り付けたデバイスではありません',
      camera_device_in_use: 'この NanoKVM は演目の入力ソースに使われています（先に演目の側を画面共有に戻してください）',
      tracks_camera_device: 'この NanoKVM は、ほかのトラックの演者映像に使われています',
    });
  }
  return cameraRow(q, trackId);
}

/** 演目ごとの演者 PIP の表示。@returns 演目の行 */
async function setCameraPipVisible(q, { programId, visible }) {
  const p = (await q('SELECT p.id, t.camera_pip_enabled FROM programs p JOIN tracks t ON t.id = p.track_id WHERE p.id = $1', [programId])).rows[0];
  if (!p) throw errors.notFound();
  needPip(p);
  return (await q('UPDATE programs SET camera_pip_visible = $2 WHERE id = $1 RETURNING *', [programId, !!visible])).rows[0];
}

/** 演者 PIP の位置と幅（%）。数でない項目は今の値。@returns cameraRow の行 */
async function setCameraPipGeometry(q, { trackId, input }) {
  const t = await lockTrack(q, trackId);
  needPip(t);
  const i = input || {};
  const g = {
    x: lim(num(i.x, t.camera_pip_x), 0, 100),
    y: lim(num(i.y, t.camera_pip_y), 0, 100),
    w: lim(num(i.w, t.camera_pip_w), 1, 100),
  };
  await q('UPDATE tracks SET camera_pip_x = $2, camera_pip_y = $3, camera_pip_w = $4 WHERE id = $1', [trackId, g.x, g.y, g.w]);
  return cameraRow(q, trackId);
}

/** 切り抜きを、元の映像の中に収める（幅・高さは CROP_MIN 以上。はみ出す分は位置を寄せる） */
function clampCrop(input, base) {
  const i = input || {};
  const w = lim(num(i.w, base.w), CROP_MIN, 100);
  const h = lim(num(i.h, base.h), CROP_MIN, 100);
  return { x: lim(num(i.x, base.x), 0, 100 - w), y: lim(num(i.y, base.y), 0, 100 - h), w, h };
}

/** 切り抜き（元の映像のうち出す四角形。%）。@returns cameraRow の行 */
async function setCameraCrop(q, { trackId, input }) {
  const t = await lockTrack(q, trackId);
  needPip(t);
  const c = clampCrop(input, { x: t.camera_crop_x, y: t.camera_crop_y, w: t.camera_crop_w, h: t.camera_crop_h });
  await q('UPDATE tracks SET camera_crop_x = $2, camera_crop_y = $3, camera_crop_w = $4, camera_crop_h = $5 WHERE id = $1',
    [trackId, c.x, c.y, c.w, c.h]);
  return cameraRow(q, trackId);
}

/** カメラ割込み（ON の間、演目の映像の代わりに演者映像を出す。解除は手動だけ）。@returns cameraRow の行 */
async function setCameraCut(q, { trackId, on }) {
  const t = await lockTrack(q, trackId);
  needCut(t);
  await q('UPDATE tracks SET camera_cut = $2 WHERE id = $1', [trackId, !!on]);
  return cameraRow(q, trackId);
}

/** Stream Deck の行 2 の役割（source＝入力ソース / camera_pip＝演者 PIP）。@returns cameraRow の行 */
async function setDeckRow2(q, { trackId, role }) {
  const t = await lockTrack(q, trackId);
  needPip(t);
  if (!DECK_ROW2.includes(role)) throw errors.validation({ role: 'source か camera_pip' });
  await q('UPDATE tracks SET deck_row2 = $2 WHERE id = $1', [trackId, role]);
  return cameraRow(q, trackId);
}

/** 大会で、演者映像に選ばれている NanoKVM（デバイスの ID → トラックの名前）。演目の入力ソースの選択肢から外す・使われている場所 */
async function cameraDevicesOfEvent(q, eventId) {
  const r = await q('SELECT camera_device_id, id, name FROM tracks WHERE event_id = $1 AND camera_device_id IS NOT NULL', [eventId]);
  return new Map(r.rows.map((x) => [x.camera_device_id, { trackId: x.id, trackName: x.name }]));
}

module.exports = {
  cameraRow, cameraView, cameraLive, enabledOf, clampCrop,
  setCameraSource, setCameraPipVisible, setCameraPipGeometry, setCameraCrop, setCameraCut, setDeckRow2, cameraDevicesOfEvent,
  PIP_DEFAULT, CROP_DEFAULT, CROP_MIN, DECK_ROW2,
};
