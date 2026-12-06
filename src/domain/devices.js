'use strict';

// デバイスの台帳・入力の括り付け・出力の割当。仕様: doc/v2/08_devices.md §2〜§5、05（devices・device_event_bindings・
// device_output_assignments）。q はテナントの文脈（withTenant。RLS）。
//   入力（NanoKVM・オーバーレイ送出）は複数の大会に括り付けられる。出力（キオスク・発表者モニター）は割当先を 1 つだけ持つ
//   （トラック追従／演目固定。キオスクは表示モード 映像/コメント も）。「入力だけが括り付け・出力だけが割当」は DB も保証する。
//   括り付けを外すと、その大会で入力ソースにしていた演目は画面共有へ、PIP の送出元にしていたトラックは「なし」へ戻る（DB）。

const crypto = require('node:crypto');
const { ApiError, errors } = require('../http/errors');
const { text, check, mapPgError, has } = require('./common');
const { UUID_RE } = require('../db/context');

const KINDS = ['nanokvm', 'overlay', 'kiosk', 'lcd'];
const IO_CLASS = Object.freeze({ nanokvm: 'input', overlay: 'input', kiosk: 'output', lcd: 'output' });
const DISPLAY_MODES = ['live', 'display'];

const MESSAGES = {
  devices_code_key: 'その code はすでに使われています',
  devices_iot_number: 'その IoT の番号は、ほかの発表者モニターが使っています',
  devices_tenant_id_iot_number_fkey: 'このテナントで使えない IoT の番号です',
  devices_tenant_id_media_server_id_fkey: 'このテナントで使えない中継サーバです',
};

const isId = (v) => typeof v === 'string' && UUID_RE.test(v);

/** 新しい code（例 d-7k3m9qx2。LiveKit の部屋名・identity にも使う） */
function newCode() {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  return `d-${[...crypto.randomBytes(8)].map((b) => alphabet[b % alphabet.length]).join('')}`;
}

function dmScaleOf(value, details) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0.5 || n > 4) {
    details.dmScale = '0.5〜4';
    return null;
  }
  return Math.round(n * 100) / 100;
}

/** 画面へ出す形（キーは出さない。キーを発行済みかだけ） */
function publicDevice(d) {
  return {
    id: d.id, code: d.code, kind: d.kind, ioClass: d.io_class, name: d.name, status: d.status,
    hasKey: !!d.key_hash, mediaServerId: d.media_server_id, iotNumber: d.iot_number,
    dmScale: d.kind === 'kiosk' ? Number((d.settings || {}).dmScale ?? 1) : undefined,
    lastSeenAt: d.last_seen_at, createdAt: d.created_at,
  };
}

const ASSIGNMENT_COLUMNS = `a.event_id, a.track_id, a.program_id, a.mode, a.display_mode,
  e.slug AS event_slug, e.title AS event_title, tr.slug AS track_slug, tr.name AS track_name, p.title AS program_title`;
const ASSIGNMENT_FROM = `device_output_assignments a JOIN events e ON e.id = a.event_id JOIN tracks tr ON tr.id = a.track_id
  LEFT JOIN programs p ON p.id = a.program_id`;

const assignmentOf = (a) => (a && a.event_id ? {
  eventId: a.event_id, eventSlug: a.event_slug, eventTitle: a.event_title, trackId: a.track_id, trackSlug: a.track_slug,
  trackName: a.track_name, programId: a.program_id, programTitle: a.program_title, mode: a.mode, displayMode: a.display_mode,
} : null);

/** テナントのデバイスの一覧（括り付け・割当つき） */
async function listDevices(q) {
  const devices = (await q('SELECT * FROM devices ORDER BY kind, name, code')).rows;
  const bindings = (await q(
    `SELECT b.device_id, e.id, e.slug, e.title FROM device_event_bindings b JOIN events e ON e.id = b.event_id ORDER BY e.title`,
  )).rows;
  const assigns = (await q(`SELECT a.device_id, ${ASSIGNMENT_COLUMNS} FROM ${ASSIGNMENT_FROM}`)).rows;
  return devices.map((d) => ({
    ...publicDevice(d),
    events: d.io_class === 'input' ? bindings.filter((b) => b.device_id === d.id).map((b) => ({ id: b.id, slug: b.slug, title: b.title })) : undefined,
    assignment: d.io_class === 'output' ? assignmentOf(assigns.find((a) => a.device_id === d.id)) : undefined,
  }));
}

async function getDevice(q, id) {
  if (!isId(id)) return null;
  return (await q('SELECT * FROM devices WHERE id = $1', [id])).rows[0] || null;
}

async function mustDevice(q, id) {
  const d = await getDevice(q, id);
  if (!d) throw errors.notFound();
  return d;
}

/** 登録。code は自動（v1 から移した機器だけ v1 の device_id を引き継ぐ。移行ツール） */
async function createDevice(q, { tenantId, input }) {
  const details = {};
  const kind = KINDS.includes(input.kind) ? input.kind : null;
  if (!kind) details.kind = KINDS.join('・');
  const name = text(input.name, { min: 1, max: 64 });
  if (!name) details.name = '1〜64 文字';
  let mediaServerId = null;
  let iotNumber = null;
  const settings = {};
  if (kind === 'nanokvm') {
    if (input.mediaServerId !== undefined && !isId(input.mediaServerId)) details.mediaServerId = '中継サーバの ID';
    mediaServerId = input.mediaServerId
      || ((await q('SELECT media_server_id FROM tenant_media_servers WHERE tenant_id = $1 AND is_default', [tenantId])).rows[0] || {}).media_server_id
      || null;
    if (!mediaServerId && !details.mediaServerId) throw new ApiError(503, 'MEDIA_SERVER_UNAVAILABLE', '中継サーバが割り当てられていません。サーバ管理者に依頼してください');
  }
  if (kind === 'lcd') {
    iotNumber = Number(input.iotNumber);
    if (!Number.isInteger(iotNumber) || iotNumber < 1) details.iotNumber = 'このテナントに割り当てられた IoT の番号';
  }
  if (kind === 'kiosk' && input.dmScale !== undefined) settings.dmScale = dmScaleOf(input.dmScale, details);
  check(details);
  for (let i = 0; ; i += 1) {
    try {
      return (await q(
        `INSERT INTO devices (tenant_id, code, kind, io_class, name, media_server_id, iot_number, settings)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [tenantId, newCode(), kind, IO_CLASS[kind], name, mediaServerId, iotNumber, JSON.stringify(settings)],
      )).rows[0];
    } catch (e) {
      if (e.code === '23505' && e.constraint === 'devices_code_key' && i < 3) continue; // 採番の衝突はやり直す
      return mapPgError(e, MESSAGES);
    }
  }
}

/**
 * 変更（名前・状態・ホームの中継サーバ・IoT の番号・文字サイズ倍率）。
 * @returns {Promise<{row: object, before: object}>}
 */
async function updateDevice(q, { id, input }) {
  const before = (await q('SELECT * FROM devices WHERE id = $1 FOR UPDATE', [id])).rows[0];
  if (!before) throw errors.notFound();
  const details = {};
  const name = has(input, 'name') ? text(input.name, { min: 1, max: 64 }) : before.name;
  if (!name) details.name = '1〜64 文字';
  const status = has(input, 'status') ? input.status : before.status;
  if (!['active', 'disabled'].includes(status)) details.status = 'active か disabled';
  let mediaServerId = before.media_server_id;
  if (has(input, 'mediaServerId')) {
    if (before.kind !== 'nanokvm') details.mediaServerId = 'NanoKVM だけ';
    else if (!isId(input.mediaServerId)) details.mediaServerId = '中継サーバの ID';
    else mediaServerId = input.mediaServerId;
  }
  let iotNumber = before.iot_number;
  if (has(input, 'iotNumber')) {
    iotNumber = Number(input.iotNumber);
    if (before.kind !== 'lcd') details.iotNumber = '発表者モニターだけ';
    else if (!Number.isInteger(iotNumber) || iotNumber < 1) details.iotNumber = 'このテナントに割り当てられた IoT の番号';
  }
  const settings = { ...(before.settings || {}) };
  if (has(input, 'dmScale')) {
    if (before.kind !== 'kiosk') details.dmScale = 'キオスクだけ';
    else settings.dmScale = dmScaleOf(input.dmScale, details);
  }
  check(details);
  try {
    const row = (await q(
      'UPDATE devices SET name = $2, status = $3, media_server_id = $4, iot_number = $5, settings = $6 WHERE id = $1 RETURNING *',
      [id, name, status, mediaServerId, iotNumber, JSON.stringify(settings)],
    )).rows[0];
    return { row, before };
  } catch (e) {
    return mapPgError(e, MESSAGES);
  }
}

/** 削除（括り付け・割当・セッションも消える。入力ソース・PIP の送出元は DB で戻る）。@returns 消した行と、影響した大会 */
async function deleteDevice(q, id) {
  const events = (await q(
    `SELECT event_id FROM device_event_bindings WHERE device_id = $1
     UNION SELECT event_id FROM device_output_assignments WHERE device_id = $1`,
    [id],
  )).rows.map((r) => r.event_id);
  const r = await q('DELETE FROM devices WHERE id = $1 RETURNING *', [id]);
  if (!r.rowCount) throw errors.notFound();
  return { row: r.rows[0], events };
}

/** キーの発行・再発行（発表者モニターにはキーが無い） */
async function setKeyHash(q, id, hash) {
  const d = await mustDevice(q, id);
  if (d.kind === 'lcd') throw errors.validation({ kind: '発表者モニターにはキーがありません' });
  await q('UPDATE devices SET key_hash = $2 WHERE id = $1', [id, hash]);
  return d;
}

/**
 * PIP の送出元（オーバーレイ送出）が有効か。画像を出す側（画面への知らせ・画像の経路）が確かめる。
 * 2026-12-01 の点検の指摘: 無効にしたデバイスの前の画像が出続けた。無効化・キーの再発行で画像そのものも消す（http/deviceRoutes.js）が、
 * 出す側でも確かめて二重にする。
 */
async function overlaySourceActive(q, deviceId) {
  if (!isId(deviceId)) return false;
  return (await q("SELECT 1 FROM devices WHERE id = $1 AND kind = 'overlay' AND status = 'active'", [deviceId])).rowCount > 0;
}

async function eventOf(q, eventId) {
  if (!isId(eventId)) throw errors.notFound();
  const e = (await q('SELECT id, slug, title FROM events WHERE id = $1', [eventId])).rows[0];
  if (!e) throw errors.notFound();
  return e;
}

/** 入力デバイスを大会に括り付ける。@returns {Promise<boolean>} 新しく括り付けたか */
async function bindInput(q, { tenantId, deviceId, eventId, userId }) {
  const d = await mustDevice(q, deviceId);
  if (d.io_class !== 'input') throw errors.validation({ deviceId: '括り付けられるのは入力デバイス（NanoKVM・オーバーレイ送出）だけです' });
  await eventOf(q, eventId);
  const r = await q(
    `INSERT INTO device_event_bindings (device_id, event_id, tenant_id, created_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (device_id, event_id) DO NOTHING`,
    [deviceId, eventId, tenantId, userId],
  );
  return r.rowCount > 0;
}

/** 括り付けを外す（入力ソース・PIP の送出元は DB が戻す）。@returns {Promise<boolean>} */
async function unbindInput(q, { deviceId, eventId }) {
  if (!isId(deviceId) || !isId(eventId)) throw errors.notFound();
  return (await q('DELETE FROM device_event_bindings WHERE device_id = $1 AND event_id = $2', [deviceId, eventId])).rowCount > 0;
}

/** 割当先（トラック・演目）を決める。programId があれば演目固定（演目のトラック）、無ければトラック追従 */
async function targetOf(q, eventId, { trackId, programId }) {
  if (programId) {
    if (!isId(programId)) throw errors.validation({ programId: 'この大会の演目' });
    const p = (await q('SELECT id, track_id FROM programs WHERE id = $1 AND event_id = $2', [programId, eventId])).rows[0];
    if (!p) throw errors.validation({ programId: 'この大会の演目' });
    return { trackId: p.track_id, programId: p.id, mode: 'fixed_program' };
  }
  if (trackId) {
    if (!isId(trackId)) throw errors.validation({ trackId: 'この大会のトラック' });
    const t = (await q('SELECT id FROM tracks WHERE id = $1 AND event_id = $2', [trackId, eventId])).rows[0];
    if (!t) throw errors.validation({ trackId: 'この大会のトラック' });
    return { trackId: t.id, programId: null, mode: 'follow_track' };
  }
  const first = (await q('SELECT id FROM tracks WHERE event_id = $1 ORDER BY sort_order, created_at LIMIT 1', [eventId])).rows[0];
  if (!first) throw errors.validation({ trackId: 'トラックがありません' });
  return { trackId: first.id, programId: null, mode: 'follow_track' };
}

const displayModeOf = (value, fallback) => {
  if (value === undefined) return fallback;
  if (!DISPLAY_MODES.includes(value)) throw errors.validation({ displayMode: 'live か display' });
  return value;
};

/** 出力デバイスを大会へ割り当てる（前の割当は置き換える）。@returns 割当と、前の大会 */
async function assignOutput(q, { tenantId, deviceId, input, userId }) {
  const d = await mustDevice(q, deviceId);
  if (d.io_class !== 'output') throw errors.validation({ deviceId: '割り当てられるのは出力デバイス（キオスク・発表者モニター）だけです' });
  const event = await eventOf(q, input.eventId);
  const t = await targetOf(q, event.id, input);
  const prev = (await q('SELECT event_id FROM device_output_assignments WHERE device_id = $1', [deviceId])).rows[0];
  await q(
    `INSERT INTO device_output_assignments (device_id, tenant_id, event_id, track_id, program_id, mode, display_mode, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
     ON CONFLICT (device_id) DO UPDATE SET event_id = EXCLUDED.event_id, track_id = EXCLUDED.track_id, program_id = EXCLUDED.program_id,
       mode = EXCLUDED.mode, display_mode = EXCLUDED.display_mode, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [deviceId, tenantId, event.id, t.trackId, t.programId, t.mode, displayModeOf(input.displayMode, 'live'), userId],
  );
  return { device: d, assignment: await assignmentFor(q, deviceId), previousEventId: prev ? prev.event_id : null };
}

async function unassignOutput(q, deviceId) {
  if (!isId(deviceId)) throw errors.notFound();
  const r = await q('DELETE FROM device_output_assignments WHERE device_id = $1 RETURNING event_id', [deviceId]);
  return r.rowCount ? r.rows[0].event_id : null;
}

/** 大会の中での割当先・表示モードの変更（その大会に割り当てられた出力デバイスだけ） */
async function updateOutput(q, { eventId, deviceId, input, userId }) {
  if (!isId(deviceId)) throw errors.notFound();
  const cur = (await q('SELECT * FROM device_output_assignments WHERE device_id = $1 AND event_id = $2 FOR UPDATE', [deviceId, eventId])).rows[0];
  if (!cur) throw errors.notFound();
  let t = { trackId: cur.track_id, programId: cur.program_id, mode: cur.mode };
  if (has(input, 'programId') || has(input, 'trackId')) {
    t = await targetOf(q, eventId, {
      programId: has(input, 'programId') ? input.programId : null,
      trackId: has(input, 'trackId') ? input.trackId : cur.track_id,
    });
  }
  await q(
    `UPDATE device_output_assignments SET track_id = $2, program_id = $3, mode = $4, display_mode = $5, updated_by = $6, updated_at = now()
      WHERE device_id = $1`,
    [deviceId, t.trackId, t.programId, t.mode, displayModeOf(input.displayMode, cur.display_mode), userId],
  );
  return assignmentFor(q, deviceId);
}

async function assignmentFor(q, deviceId) {
  return assignmentOf((await q(`SELECT ${ASSIGNMENT_COLUMNS} FROM ${ASSIGNMENT_FROM} WHERE a.device_id = $1`, [deviceId])).rows[0]);
}

/** 大会のデバイス（括り付けた入力と、割り当てられた出力） */
async function eventDevices(q, eventId) {
  // camera_track_*: この大会で、その NanoKVM を演者映像の入力にしているトラック（演目の入力ソースの選択肢から外す。14 §5.2）
  const inputs = (await q(
    `SELECT d.*, ct.id AS camera_track_id, ct.name AS camera_track_name
       FROM devices d JOIN device_event_bindings b ON b.device_id = d.id AND b.event_id = $1
       LEFT JOIN tracks ct ON ct.event_id = b.event_id AND ct.camera_device_id = d.id
      ORDER BY d.kind, d.name, d.code`,
    [eventId],
  )).rows;
  const outputs = (await q(
    `SELECT d.*, ${ASSIGNMENT_COLUMNS} FROM devices d JOIN ${ASSIGNMENT_FROM} ON a.device_id = d.id
      WHERE a.event_id = $1 ORDER BY d.kind, d.name, d.code`,
    [eventId],
  )).rows;
  return [
    ...inputs.map((d) => ({
      ...publicDevice(d), hasKey: undefined,
      ...(d.kind === 'nanokvm' ? { cameraTrackId: d.camera_track_id || null, cameraTrackName: d.camera_track_name || null } : {}),
    })),
    ...outputs.map((d) => ({ ...publicDevice(d), hasKey: undefined, assignment: assignmentOf(d) })),
  ];
}

module.exports = {
  listDevices, getDevice, createDevice, updateDevice, deleteDevice, setKeyHash, bindInput, unbindInput,
  assignOutput, unassignOutput, updateOutput, assignmentFor, eventDevices, publicDevice, overlaySourceActive, KINDS, IO_CLASS,
};
