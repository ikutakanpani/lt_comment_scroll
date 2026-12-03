'use strict';

// 演目の実効ソース（画面共有か NanoKVM か）と、その映像が載る中継サーバ。仕様: doc/v2/07_media_servers.md §5・§6・§9、
// v1 の sourceResolve（サーバ込みに拡張）。
//   入力ソースが NanoKVM なら、視聴者は（演目のサーバではなく）その NanoKVM のホームのサーバの lt-dev-<code> へつなぐ。
//   NanoKVM が見つからない・無効・NanoKVM でないときは画面共有に戻す（v1 と同じ）。
//   q はテナントの文脈（withTenant。画面の API）でもシステムの接続（変換のジョブ）でもよい。

const rooms = require('./rooms');

const PROGRAM_SOURCE_COLUMNS = `
  p.id, p.tenant_id, p.event_id, p.track_id, p.title, p.status, p.sort_order, p.media_server_id,
  p.source_kind, p.source_device_id,
  d.code AS device_code, d.name AS device_name, d.kind AS device_kind, d.status AS device_status,
  d.media_server_id AS device_server_id`;

const PROGRAM_SOURCE_FROM = 'programs p LEFT JOIN devices d ON d.id = p.source_device_id';

/** 行（PROGRAM_SOURCE_COLUMNS）→ 実効ソース */
function effectiveSource(row) {
  if (row.source_kind === 'device' && row.device_code && row.device_kind === 'nanokvm' && row.device_status === 'active' && row.device_server_id) {
    return {
      kind: 'device',
      sourceId: rooms.deviceSourceId(row.device_code),
      room: rooms.deviceRoom(row.device_code),
      serverId: row.device_server_id,
      deviceId: row.source_device_id,
      code: row.device_code,
      label: row.device_name || row.device_code,
    };
  }
  return { kind: 'screen', sourceId: row.id, room: rooms.programRoom(row.id), serverId: row.media_server_id, label: '画面共有' };
}

/** 演目 1 つ（無ければ null） */
async function programSource(q, programId) {
  const r = await q(`SELECT ${PROGRAM_SOURCE_COLUMNS} FROM ${PROGRAM_SOURCE_FROM} WHERE p.id = $1`, [programId]);
  const row = r.rows[0];
  return row ? { program: row, source: effectiveSource(row) } : null;
}

/** トラックの演目（並び順）と実効ソース */
async function trackSources(q, trackId) {
  const r = await q(
    `SELECT ${PROGRAM_SOURCE_COLUMNS} FROM ${PROGRAM_SOURCE_FROM} WHERE p.track_id = $1 ORDER BY p.sort_order, p.created_at, p.id`,
    [trackId],
  );
  return r.rows.map((row) => ({ program: row, source: effectiveSource(row) }));
}

/** 大会に括り付けた NanoKVM（有効なもの。一括プレビューのタイル・変換の対象） */
async function eventNanoKvms(q, eventId) {
  const r = await q(
    `SELECT d.id, d.code, d.name, d.media_server_id FROM devices d
       JOIN device_event_bindings b ON b.device_id = d.id AND b.event_id = $1
      WHERE d.kind = 'nanokvm' AND d.status = 'active'
      ORDER BY d.name, d.code`,
    [eventId],
  );
  return r.rows.map((d) => ({
    id: d.id, code: d.code, name: d.name || d.code, serverId: d.media_server_id,
    sourceId: rooms.deviceSourceId(d.code), room: rooms.deviceRoom(d.code),
  }));
}

module.exports = { effectiveSource, programSource, trackSources, eventNanoKvms };
