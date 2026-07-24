'use strict';

// ライブ配信（画面共有フレーム中継）。
//
// 方式: 発表者ブラウザが getDisplayMedia で取得した画面を JPEG フレーム
// （data URL）にして Socket.IO で送り、サーバーが部屋へファンアウトする。
// WebRTC(P2P/SFU) を使わないのは、STUN/TURN 追加インフラなしで既存の
// WebSocket リバースプロキシ構成のまま動かし、視聴者数が増えても発表者
// 端末の送信負荷を一定に保つため（スライド用途なら低 fps で十分）。
//
// 状態はメモリのみ（プロセス再起動で配信は切れる。コメントと違い永続不要）。

const crypto = require('node:crypto');
const config = require('../config');
const roomRepo = require('../repositories/roomRepo');

const roomKey = (id) => `room:${id}`;
const reply = (ack, payload) => {
  if (typeof ack === 'function') ack(payload);
};

// roomId -> { socketId, frame, frameAt, startedAt }
const live = new Map();

// 秘匿キーの定数時間比較（adminRoutes.safeEqual と同旨）
function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// data URL 形式の画像フレームのみ受理
const FRAME_RE = /^data:image\/(jpeg|webp|png);base64,/;

function statusPayload(roomId) {
  const s = live.get(roomId);
  return { roomId, live: !!s, startedAt: s ? s.startedAt : null };
}

// 部屋の配信を終了して視聴者へ通知（部屋削除・配信者切断時）
function endForRoom(io, roomId) {
  if (!live.delete(roomId)) return;
  io.to(roomKey(roomId)).emit('stream:status', statusPayload(roomId));
}

/** 当該部屋が配信中か（コントロール画面・部屋一覧の LIVE 表示用）。 */
function isLive(roomId) {
  return live.has(roomId);
}

function register(io, socket) {
  // 配信開始（presenter_key で認可）。既存配信があれば引き継ぐ
  // （配信端末のリロード・回線断からの復帰を想定）。
  socket.on('stream:start', (payload, ack) => {
    try {
      const p = payload || {};
      const room = p.roomId && roomRepo.get(p.roomId);
      if (!room) return reply(ack, { error: { code: 'ROOM_NOT_FOUND' } });
      if (typeof p.presenterKey !== 'string' || !room.presenter_key || !safeEqual(p.presenterKey, room.presenter_key)) {
        return reply(ack, { error: { code: 'FORBIDDEN' } });
      }
      const prev = live.get(room.id);
      if (prev && prev.socketId !== socket.id) {
        io.to(prev.socketId).emit('stream:taken-over', { roomId: room.id });
      }
      live.set(room.id, { socketId: socket.id, frame: null, frameAt: 0, startedAt: Date.now() });
      socket.data.presentingRoomId = room.id;
      socket.join(roomKey(room.id)); // 配信者もコメント等の部屋イベントを受信
      io.to(roomKey(room.id)).emit('stream:status', statusPayload(room.id));
      reply(ack, { ok: true });
    } catch (e) {
      reply(ack, { error: { code: 'SERVER_ERROR' } });
    }
  });

  // フレーム受信 → 部屋へファンアウト。現配信者のみ受理し、
  // サイズ上限・最小間隔でサーバー側でも絞る。
  socket.on('stream:frame', (payload, ack) => {
    const p = payload || {};
    const s = p.roomId && live.get(p.roomId);
    if (!s || s.socketId !== socket.id) return reply(ack, { error: { code: 'NOT_PRESENTER' } });
    if (typeof p.frame !== 'string' || !FRAME_RE.test(p.frame) || p.frame.length > config.streamMaxFrameChars) {
      return reply(ack, { error: { code: 'INVALID_FRAME' } });
    }
    const now = Date.now();
    if (now - s.frameAt < config.streamMinFrameIntervalMs) return reply(ack, { ok: true, throttled: true });
    s.frame = p.frame;
    s.frameAt = now;
    // volatile: 詰まった視聴者へは古いフレームを捨てる（最新のみ届けばよい）
    socket.to(roomKey(p.roomId)).volatile.emit('stream:frame', { roomId: p.roomId, frame: p.frame });
    reply(ack, { ok: true });
  });

  // 配信停止（配信者本人のみ）
  socket.on('stream:stop', (payload, ack) => {
    const p = payload || {};
    const s = p.roomId && live.get(p.roomId);
    if (!s || s.socketId !== socket.id) return reply(ack, { error: { code: 'NOT_PRESENTER' } });
    socket.data.presentingRoomId = null;
    endForRoom(io, p.roomId);
    reply(ack, { ok: true });
  });

  // 視聴者の初期同期: 現在の配信状態と最新フレーム（遅れて入室しても現スライドが出る）
  socket.on('stream:state', (payload, ack) => {
    const p = payload || {};
    if (!p.roomId) return reply(ack, { error: { code: 'ROOM_NOT_FOUND' } });
    const s = live.get(p.roomId);
    reply(ack, { ok: true, ...statusPayload(p.roomId), frame: s ? s.frame : null });
  });

  // 配信者の切断で配信終了
  socket.on('disconnect', () => {
    const roomId = socket.data.presentingRoomId;
    if (!roomId) return;
    const s = live.get(roomId);
    if (s && s.socketId === socket.id) endForRoom(io, roomId);
  });
}

module.exports = { register, endForRoom, isLive };
