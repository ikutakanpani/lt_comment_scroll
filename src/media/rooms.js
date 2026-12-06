'use strict';

// LiveKit の部屋名と参加者の名前（identity）。仕様: doc/v2/07_media_servers.md §6（v1 と同じ規則。ID が変わらないので移行後も同じ名前）
//   演目の画面共有   lt-<演目ID>              演目の中継サーバ
//   NanoKVM          lt-dev-<デバイスの code>  NanoKVM のホームの中継サーバ
//   一括プレビュー   lt-pv-<トラックID>        ソースがある中継サーバごとに 1 つ（v1 は大会の ID）
//   演者映像         lt-cam-<トラックID>       トラックの中継サーバ（ブラウザのカメラ入力。14 §10.1。NanoKVM のときは lt-dev-<code>）
//   完成映像         lt-out-<トラックID>       合成サーバ（サーバ合成。合成プログラムが送出する。16 §1）
//   一括プレビューの中のトラック名（ソースの識別子）は、画面共有 = 演目 ID、NanoKVM = dev-<code>（v1 と同じ）、
//   演者映像（ブラウザのカメラ）= cam-<トラックID>。

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const PROGRAM_RE = new RegExp(`^lt-(${UUID})$`, 'i');
const DEVICE_RE = /^lt-dev-([A-Za-z0-9][A-Za-z0-9_-]{0,47})$/;
const PREVIEW_RE = new RegExp(`^lt-pv-(${UUID})$`, 'i');
const CAMERA_RE = new RegExp(`^lt-cam-(${UUID})$`, 'i');
const COMPOSE_RE = new RegExp(`^lt-out-(${UUID})$`, 'i');

const programRoom = (programId) => `lt-${programId}`;
const deviceRoom = (code) => `lt-dev-${code}`;
const previewRoom = (trackId) => `lt-pv-${trackId}`;
const cameraRoom = (trackId) => `lt-cam-${trackId}`;
const composeRoom = (trackId) => `lt-out-${trackId}`;
/** 一括プレビューでのソースの識別子（変換プログラムが付けるトラック名） */
const deviceSourceId = (code) => `dev-${code}`;
const cameraSourceId = (trackId) => `cam-${trackId}`;

const presentIdentity = (programId) => `lt-present-${programId}`;
const deviceIdentity = (code) => `lt-dev-${code}`;
const cameraIdentity = (trackId) => `lt-cam-${trackId}`;
const composeIdentity = (trackId) => `lt-compose-${trackId}`;
const PREVIEW_IDENTITY = 'lt-pv-transcoder';

/**
 * 部屋名を読む。
 * @returns {{kind: 'program', programId: string} | {kind: 'device', code: string} | {kind: 'preview', trackId: string}
 *            | {kind: 'camera', trackId: string} | {kind: 'compose', trackId: string} | null}
 */
function parseRoom(name) {
  if (typeof name !== 'string') return null;
  let m = PROGRAM_RE.exec(name);
  if (m) return { kind: 'program', programId: m[1].toLowerCase() };
  m = DEVICE_RE.exec(name);
  if (m) return { kind: 'device', code: m[1] };
  m = PREVIEW_RE.exec(name);
  if (m) return { kind: 'preview', trackId: m[1].toLowerCase() };
  m = CAMERA_RE.exec(name);
  if (m) return { kind: 'camera', trackId: m[1].toLowerCase() };
  m = COMPOSE_RE.exec(name);
  if (m) return { kind: 'compose', trackId: m[1].toLowerCase() };
  return null;
}

module.exports = {
  programRoom, deviceRoom, previewRoom, cameraRoom, composeRoom, deviceSourceId, cameraSourceId, presentIdentity, deviceIdentity, cameraIdentity,
  composeIdentity,
  PREVIEW_IDENTITY, parseRoom,
};
