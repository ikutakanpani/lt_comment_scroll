'use strict';

const config = require('../config');
const roomRepo = require('../repositories/roomRepo');
const commentRepo = require('../repositories/commentRepo');
const reactionRepo = require('../repositories/reactionRepo');
const ngWordRepo = require('../repositories/ngWordRepo');
const identity = require('../services/identity');
const ngWordService = require('../services/ngWordService');
const rateLimiter = require('../services/rateLimiter');
const presenters = require('../presenters');
const stream = require('./stream');
const stage = require('./stage');

const roomKey = (id) => `room:${id}`;
const reply = (ack, payload) => {
  if (typeof ack === 'function') ack(payload);
};

module.exports = (io) => {
  io.on('connection', (socket) => {
    // ライブ配信（画面共有フレーム中継）のイベント群
    stream.register(io, socket);
    // ステージ（コントロール画面からの演目切替）のイベント群
    stage.register(io, socket);

    // 部屋へ参加（当該部屋のイベントのみ受信する）
    socket.on('room:join', (payload, ack) => {
      const roomId = payload && payload.roomId;
      const room = roomId && roomRepo.get(roomId);
      if (!room) return reply(ack, { error: { code: 'ROOM_NOT_FOUND' } });
      // 以前の部屋から退出してから join
      if (socket.data.roomId && socket.data.roomId !== roomId) {
        socket.leave(roomKey(socket.data.roomId));
      }
      socket.join(roomKey(roomId));
      socket.data.roomId = roomId;
      reply(ack, { ok: true, room: presenters.publicRoom(room) });
    });

    socket.on('room:leave', (payload, ack) => {
      const roomId = payload && payload.roomId;
      if (roomId) socket.leave(roomKey(roomId));
      reply(ack, { ok: true });
    });

    // コメント投稿
    socket.on('comment:create', (payload, ack) => {
      try {
        const p = payload || {};
        const room = p.roomId && roomRepo.get(p.roomId);
        if (!room) return reply(ack, { error: { code: 'ROOM_NOT_FOUND' } });
        if (room.status === 'closed') return reply(ack, { error: { code: 'ROOM_CLOSED' } });

        const name = identity.normalizeName(p.displayName);
        if (!name) return reply(ack, { error: { code: 'INVALID_NAME' } });
        const body = identity.normalizeBody(p.body);
        if (!body) return reply(ack, { error: { code: 'INVALID_BODY' } });
        if (!identity.validToken(p.authorId) || !identity.validToken(p.authorSecret)) return reply(ack, { error: { code: 'INVALID_AUTHOR' } });

        if (!rateLimiter.allow(p.authorId)) return reply(ack, { error: { code: 'RATE_LIMITED' } });

        const ng = ngWordService.apply(body, ngWordRepo.listByEvent(room.event_id));
        if (!ng.ok) return reply(ack, { error: { code: 'NG_WORD' } });

        const row = commentRepo.create({
          roomId: room.id,
          authorId: p.authorId,
          authorSecret: p.authorSecret,
          displayName: name,
          body: ng.body,
        });
        const pub = presenters.publicComment(row, {});
        io.to(roomKey(room.id)).emit('comment:new', pub);
        reply(ack, { ok: true, comment: pub });
      } catch (e) {
        reply(ack, { error: { code: 'SERVER_ERROR' } });
      }
    });

    // 自コメント編集
    socket.on('comment:edit', (payload, ack) => {
      try {
        const p = payload || {};
        const row = p.commentId && commentRepo.get(p.commentId);
        if (!row) return reply(ack, { error: { code: 'NOT_FOUND' } });
        if (!identity.verifySecret(row, p.authorSecret)) return reply(ack, { error: { code: 'FORBIDDEN' } });

        const body = identity.normalizeBody(p.body);
        if (!body) return reply(ack, { error: { code: 'INVALID_BODY' } });
        const room = roomRepo.get(row.room_id);
        const ng = ngWordService.apply(body, room ? ngWordRepo.listByEvent(room.event_id) : []);
        if (!ng.ok) return reply(ack, { error: { code: 'NG_WORD' } });

        const updated = commentRepo.updateBody(row.id, ng.body);
        const reactions = reactionRepo.countsForComment(row.id);
        const pub = presenters.publicComment(updated, reactions);
        io.to(roomKey(row.room_id)).emit('comment:update', pub);
        reply(ack, { ok: true, comment: pub });
      } catch (e) {
        reply(ack, { error: { code: 'SERVER_ERROR' } });
      }
    });

    // 自コメント削除
    socket.on('comment:delete', (payload, ack) => {
      try {
        const p = payload || {};
        const row = p.commentId && commentRepo.get(p.commentId);
        if (!row) return reply(ack, { error: { code: 'NOT_FOUND' } });
        if (!identity.verifySecret(row, p.authorSecret)) return reply(ack, { error: { code: 'FORBIDDEN' } });

        commentRepo.remove(row.id);
        io.to(roomKey(row.room_id)).emit('comment:remove', { commentId: row.id });
        reply(ack, { ok: true });
      } catch (e) {
        reply(ack, { error: { code: 'SERVER_ERROR' } });
      }
    });

    // リアクション（トグル）
    socket.on('reaction:toggle', (payload, ack) => {
      try {
        const p = payload || {};
        const row = p.commentId && commentRepo.get(p.commentId);
        if (!row) return reply(ack, { error: { code: 'NOT_FOUND' } });
        if (!identity.validToken(p.authorId)) return reply(ack, { error: { code: 'INVALID_AUTHOR' } });
        // 許可済みリアクション種別のみ受理（不明な値は 'like' に丸める）
        const type = config.reactionTypes.includes(p.type) ? p.type : 'like';

        const added = reactionRepo.toggle(row.id, p.authorId, type);
        const reactions = reactionRepo.countsForComment(row.id);
        io.to(roomKey(row.room_id)).emit('comment:reactions', { commentId: row.id, reactions });
        reply(ack, { ok: true, added, reactions });
      } catch (e) {
        reply(ack, { error: { code: 'SERVER_ERROR' } });
      }
    });
  });
};
