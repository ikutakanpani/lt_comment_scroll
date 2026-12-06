'use strict';

// LiveKit の接続トークン（JWT・HS256）。仕様: doc/v2/07_media_servers.md §6・§14（権限と有効期間は v1 と同じ）
//   署名はその中継サーバの API Key・Secret（サーバごと。1 台の鍵が漏れても、ほかのサーバのトークンは作れない）。
//   中身は livekit-server-sdk の AccessToken と同じ（video の権限・name・iss=API Key・sub=identity・nbf・exp）。
//   SDK の AccessToken は、ブラウザ風の大域（document）があると警告を出す（画面の試験は同じプロセスで動く）ので、
//   ここでは node:crypto で作る（同じ形であることは test/media/media.test.js で SDK の検証に通して確かめる）。
//   最小の権限: 発表・NanoKVM は publish だけ、視聴・プレビューは subscribe だけ、変換は見えない参加者（hidden）。
//   コメントなどは Socket.IO で送るので canPublishData は常に false。
//   NanoKVM のトークンには、参加者の metadata として「キーの世代」を入れる（auth/deviceKeys.js の keyGeneration）。
//   キーを発行し直した後、前のキーで得たトークン（6 時間有効）で入ってきた参加者を、入室の知らせで見分けて外すため
//   （media/index.js。2026-12-01 の点検の指摘）。metadata は LT の署名の中なので、参加者は書き換えられない。

const crypto = require('node:crypto');
const rooms = require('./rooms');

const TTL = Object.freeze({
  publish: 6 * 3600, // 発表・NanoKVM
  view: 3600, // 視聴
  preview: 1800, // 1 ソースのプレビュー・一括プレビュー・変換
});

const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const nameOf = (value) => (typeof value === 'string' && value ? [...value].slice(0, 64).join('') : undefined);

/**
 * @param {{apiKey: string, secret: string}} server 台帳の中継サーバ（registry.js）
 * @param {{room: string, identity: string, ttlSec: number, canPublish?: boolean, canSubscribe?: boolean, hidden?: boolean,
 *          name?: string, metadata?: string, now?: number}} o
 */
function mint(server, { room, identity, ttlSec, canPublish = false, canSubscribe = false, hidden = false, name, metadata, now = Date.now() }) {
  if (!server || !server.apiKey || !server.secret) throw new Error('中継サーバの鍵がありません');
  const grant = { roomJoin: true, room, canPublish: !!canPublish, canSubscribe: !!canSubscribe, canPublishData: false };
  if (hidden) grant.hidden = true;
  const iat = Math.floor(now / 1000);
  const payload = { video: grant };
  const n = nameOf(name);
  if (n) payload.name = n;
  if (typeof metadata === 'string' && metadata) payload.metadata = metadata;
  Object.assign(payload, { iss: server.apiKey, exp: iat + ttlSec, nbf: iat, sub: identity });
  const body = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc(payload)}`;
  return `${body}.${crypto.createHmac('sha256', server.secret).update(body).digest('base64url')}`;
}

const viewerIdentity = () => `lt-view-${crypto.randomBytes(6).toString('base64url')}`;

/** 発表者（画面共有）。部屋 lt-<演目ID>・identity lt-present-<演目ID>（同じ演目の 2 本目は前の接続を追い出す。v1 と同じ） */
const publishToken = (server, programId, name) => mint(server, {
  room: rooms.programRoom(programId), identity: rooms.presentIdentity(programId), ttlSec: TTL.publish, canPublish: true, name,
});

/** NanoKVM の参加者の metadata（キーの世代だけ） */
const deviceMetadata = (keyGeneration) => (keyGeneration ? JSON.stringify({ keyGen: keyGeneration }) : undefined);

/** 参加者の metadata からキーの世代を読む（無い・形が違うなら null） */
function keyGenerationOf(metadata) {
  if (typeof metadata !== 'string' || !metadata || metadata.length > 256) return null;
  try {
    const m = JSON.parse(metadata);
    return m && typeof m.keyGen === 'string' && m.keyGen ? m.keyGen : null;
  } catch {
    return null;
  }
}

/**
 * 合成キーの世代（合成キーの SHA-256（16 進）から作る短い値。キーを発行し直すと変わる。キーそのものは分からない）。
 * 合成プログラムへ渡すトークンの metadata に入れ、キーを替えた後の入り直しを入室の知らせで見分ける（media/index.js。16 §11）。
 * @returns {string|null} キーが無ければ null
 */
function composeKeyGeneration(keyHashHex) {
  if (typeof keyHashHex !== 'string' || !keyHashHex) return null;
  return crypto.createHash('sha256').update('ltcs/compose-key-generation/v1\0').update(keyHashHex).digest().subarray(0, 9).toString('base64url');
}

/** NanoKVM（自分の部屋へ常時配信）。keyGeneration はキーの世代（参加者の metadata に入る） */
const deviceToken = (server, code, name, keyGeneration) => mint(server, {
  room: rooms.deviceRoom(code), identity: rooms.deviceIdentity(code), ttlSec: TTL.publish, canPublish: true, name,
  metadata: deviceMetadata(keyGeneration),
});

/** 演者映像（ブラウザのカメラ）。部屋 lt-cam-<トラックID>・identity も同じ（同じトラックの 2 本目は前の接続を追い出す。14 §5.1） */
const cameraToken = (server, trackId, name) => mint(server, {
  room: rooms.cameraRoom(trackId), identity: rooms.cameraIdentity(trackId), ttlSec: TTL.publish, canPublish: true, name,
});

/** 視聴（受信だけ。identity は毎回別） */
const viewToken = (server, room, name) => mint(server, { room, identity: viewerIdentity(), ttlSec: TTL.view, canSubscribe: true, name });

/** 1 ソースのプレビュー・一括プレビューの画面（短い有効期間） */
const previewToken = (server, room, name) => mint(server, { room, identity: viewerIdentity(), ttlSec: TTL.preview, canSubscribe: true, name });

/** 変換: プレビュー用の部屋への送出 */
const transcoderPublishToken = (server, trackId) => mint(server, {
  room: rooms.previewRoom(trackId), identity: rooms.PREVIEW_IDENTITY, ttlSec: TTL.preview, canPublish: true, name: 'preview transcoder',
});

/** 変換: ソースの部屋の受信（ほかの参加者から見えない） */
const transcoderSourceToken = (server, room) => mint(server, {
  room, identity: rooms.PREVIEW_IDENTITY, ttlSec: TTL.preview, canSubscribe: true, hidden: true, name: 'preview transcoder',
});

module.exports = {
  mint, publishToken, deviceToken, cameraToken, viewToken, previewToken, transcoderPublishToken, transcoderSourceToken, TTL,
  deviceMetadata, keyGenerationOf, composeKeyGeneration,
};
