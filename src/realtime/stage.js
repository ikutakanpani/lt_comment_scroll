'use strict';

// ステージ（会場・オンラインの固定 URL 画面を演目へリアルタイム追従させる仕組み）。
//
// イベントごとに「表示中の部屋（active_room_id）」を 1 つ持ち、コントロール
// 画面（/<slug>/control・要 control_key）から切り替える。ステージ画面
// （/<slug>/stage/display・/<slug>/stage/live）は event 単位の Socket ルームに
// join し、`stage:update` を受けて部屋を切り替える（URL 変更・リロード不要）。
// active_room_id は DB 永続のため、サーバー再起動や画面のリロード後も保たれる。

const crypto = require('node:crypto');
const eventRepo = require('../repositories/eventRepo');
const roomRepo = require('../repositories/roomRepo');
const presenters = require('../presenters');

const eventKey = (id) => `event:${id}`;
const reply = (ack, payload) => {
  if (typeof ack === 'function') ack(payload);
};

// 秘匿キーの定数時間比較（stream.js と同旨）
function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// 現在のステージ状態（activeRoomId と、その部屋の公開表現）
function statePayload(event) {
  const room = event.active_room_id ? roomRepo.get(event.active_room_id) : null;
  return {
    slug: event.slug,
    activeRoomId: room ? room.id : null,
    room: room ? presenters.publicRoom(room) : null,
  };
}

/** ステージ状態を更新してイベント配下の全ステージ画面へ通知する。 */
function setActiveRoom(io, event, roomId) {
  const updated = eventRepo.setActiveRoom(event.id, roomId);
  const payload = statePayload(updated);
  io.to(eventKey(event.id)).emit('stage:update', payload);
  return payload;
}

/** 部屋削除時: その部屋がステージ表示中なら待機状態へ戻す（adminRoutes から利用）。 */
function clearIfActive(io, room) {
  const event = eventRepo.getById(room.event_id);
  if (event && event.active_room_id === room.id) setActiveRoom(io, event, null);
}

function register(io, socket) {
  // ステージ画面・コントロール画面がイベント単位の通知を受けるために join する
  socket.on('event:join', (payload, ack) => {
    const p = payload || {};
    const event = p.slug && eventRepo.getBySlug(p.slug);
    if (!event) return reply(ack, { error: { code: 'EVENT_NOT_FOUND' } });
    if (socket.data.eventId && socket.data.eventId !== event.id) {
      socket.leave(eventKey(socket.data.eventId));
    }
    socket.join(eventKey(event.id));
    socket.data.eventId = event.id;
    reply(ack, { ok: true, event: presenters.publicEvent(event), ...statePayload(event) });
  });

  // コントロール画面からの演目切替（roomId: null で待機状態へ）
  socket.on('stage:set', (payload, ack) => {
    try {
      const p = payload || {};
      const event = p.slug && eventRepo.getBySlug(p.slug);
      if (!event) return reply(ack, { error: { code: 'EVENT_NOT_FOUND' } });
      if (typeof p.controlKey !== 'string' || !event.control_key || !safeEqual(p.controlKey, event.control_key)) {
        return reply(ack, { error: { code: 'FORBIDDEN' } });
      }
      let roomId = null;
      if (p.roomId) {
        const room = roomRepo.get(p.roomId);
        if (!room || room.event_id !== event.id) return reply(ack, { error: { code: 'ROOM_NOT_FOUND' } });
        roomId = room.id;
      }
      reply(ack, { ok: true, ...setActiveRoom(io, event, roomId) });
    } catch (e) {
      reply(ack, { error: { code: 'SERVER_ERROR' } });
    }
  });
}

module.exports = { register, clearIfActive };
