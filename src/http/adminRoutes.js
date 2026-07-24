'use strict';

const express = require('express');
const crypto = require('node:crypto');
const config = require('../config');
const settingsService = require('../services/settingsService');
const eventRepo = require('../repositories/eventRepo');
const roomRepo = require('../repositories/roomRepo');
const commentRepo = require('../repositories/commentRepo');
const reactionRepo = require('../repositories/reactionRepo');
const ngWordRepo = require('../repositories/ngWordRepo');
const presenters = require('../presenters');
const stream = require('../realtime/stream');
const stage = require('../realtime/stage');

const roomKey = (id) => `room:${id}`;

// パスコードの定数時間比較（タイミング攻撃対策）。長さが異なる場合は即 false。
function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// io を受け取り、状態変更を関連部屋へ Socket 通知できるようにする。
module.exports = (io) => {
  const router = express.Router();

  // 管理パスコード認可（全管理ルートに適用）。比較は定数時間で行う。
  router.use((req, res, next) => {
    const pass = req.get('X-Admin-Passcode');
    if (!pass || !safeEqual(pass, config.adminPasscode)) {
      return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'invalid passcode' } });
    }
    next();
  });

  // 指定 slug のイベントを解決。無ければ res に 404 を返し null。
  const resolveEvent = (req, res) => {
    const event = eventRepo.getBySlug(req.params.slug);
    if (!event) { res.status(404).json({ error: { code: 'EVENT_NOT_FOUND' } }); return null; }
    return event;
  };

  // パスコード確認
  router.post('/login', (req, res) => res.json({ ok: true }));

  // ===== サイト設定（サイト名・投稿者向け注意事項）=====
  router.get('/settings', (req, res) => {
    res.json({ settings: settingsService.getPublic() });
  });

  router.put('/settings', (req, res) => {
    try {
      const { siteTitle, posterNotice, streamQuality } = req.body || {};
      const settings = settingsService.update({ siteTitle, posterNotice, streamQuality });
      res.json({ settings });
    } catch (e) {
      res.status(400).json({ error: { code: e.code || 'INVALID', message: e.message } });
    }
  });

  // ===== イベント（LT 大会）=====
  router.get('/events', (req, res) => {
    const events = eventRepo.list().map((e) => ({
      ...presenters.adminEvent(e),
      roomCount: roomRepo.listByEvent(e.id).length,
    }));
    res.json({ events });
  });

  router.post('/events', (req, res) => {
    const { title } = req.body || {};
    if (typeof title !== 'string' || !title.trim()) {
      return res.status(400).json({ error: { code: 'INVALID_TITLE', message: 'title required' } });
    }
    const event = eventRepo.create({ title: title.trim().slice(0, config.maxTitleLen) });
    res.json({ event: presenters.adminEvent(event) });
  });

  router.patch('/events/:slug', (req, res) => {
    const event = resolveEvent(req, res);
    if (!event) return;
    const { title } = req.body || {};
    if (typeof title !== 'string' || !title.trim()) {
      return res.status(400).json({ error: { code: 'INVALID_TITLE' } });
    }
    const updated = eventRepo.updateTitle(event.id, title.trim());
    res.json({ event: presenters.publicEvent(updated) });
  });

  router.delete('/events/:slug', (req, res) => {
    const event = resolveEvent(req, res);
    if (!event) return;
    // 配下の各部屋へ削除通知（接続中の参加者・モニターを離脱させる）
    for (const room of roomRepo.listByEvent(event.id)) {
      stream.endForRoom(io, room.id);
      io.to(roomKey(room.id)).emit('room:closed-deleted', { roomId: room.id });
    }
    eventRepo.remove(event.id);
    res.json({ ok: true });
  });

  // ===== 部屋（イベント配下）=====
  router.get('/events/:slug/rooms', (req, res) => {
    const event = resolveEvent(req, res);
    if (!event) return;
    const rooms = roomRepo.listByEvent(event.id).map((r) => ({
      ...presenters.adminRoom(r),
      commentCount: commentRepo.countForRoom(r.id),
    }));
    res.json({ rooms });
  });

  router.post('/events/:slug/rooms', (req, res) => {
    const event = resolveEvent(req, res);
    if (!event) return;
    const { title, description } = req.body || {};
    if (typeof title !== 'string' || !title.trim()) {
      return res.status(400).json({ error: { code: 'INVALID_TITLE', message: 'title required' } });
    }
    const room = roomRepo.create({
      eventId: event.id,
      title: title.trim().slice(0, config.maxTitleLen),
      description: (description || '').toString().slice(0, config.maxDescLen),
    });
    res.json({ room: presenters.adminRoom(room) });
  });

  router.patch('/events/:slug/rooms/:roomId', (req, res) => {
    const event = resolveEvent(req, res);
    if (!event) return;
    const room = roomRepo.get(req.params.roomId);
    if (!room || room.event_id !== event.id) return res.status(404).json({ error: { code: 'ROOM_NOT_FOUND' } });
    const updated = roomRepo.update(room.id, req.body || {});
    // Socket 通知は公開表現（presenterKey を漏らさない）、管理応答のみ admin 表現
    io.to(roomKey(room.id)).emit('room:update', presenters.publicRoom(updated));
    res.json({ room: presenters.adminRoom(updated) });
  });

  router.delete('/events/:slug/rooms/:roomId', (req, res) => {
    const event = resolveEvent(req, res);
    if (!event) return;
    const room = roomRepo.get(req.params.roomId);
    if (!room || room.event_id !== event.id) return res.status(404).json({ error: { code: 'ROOM_NOT_FOUND' } });
    // 削除する部屋がステージ表示中なら待機状態へ戻す（削除前に判定が必要）
    stage.clearIfActive(io, room);
    roomRepo.remove(room.id);
    stream.endForRoom(io, room.id);
    io.to(roomKey(room.id)).emit('room:closed-deleted', { roomId: room.id });
    res.json({ ok: true });
  });

  // モデレーション用：全コメント（hidden 含む）
  router.get('/events/:slug/rooms/:roomId/comments', (req, res) => {
    const event = resolveEvent(req, res);
    if (!event) return;
    const room = roomRepo.get(req.params.roomId);
    if (!room || room.event_id !== event.id) return res.status(404).json({ error: { code: 'ROOM_NOT_FOUND' } });
    const rows = commentRepo.listAllByRoom(room.id, 1000);
    const reactions = reactionRepo.countsForRoom(room.id);
    res.json({
      comments: rows.map((r) => ({ ...presenters.publicComment(r, reactions[r.id] || {}), status: r.status })),
    });
  });

  // コメント非表示化 / 削除（commentId はグローバル一意）
  router.post('/comments/:commentId/hide', (req, res) => {
    const row = commentRepo.get(req.params.commentId);
    if (!row) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
    commentRepo.hide(row.id);
    io.to(roomKey(row.room_id)).emit('comment:remove', { commentId: row.id });
    res.json({ ok: true });
  });

  router.post('/comments/:commentId/delete', (req, res) => {
    const row = commentRepo.get(req.params.commentId);
    if (!row) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
    commentRepo.remove(row.id);
    io.to(roomKey(row.room_id)).emit('comment:remove', { commentId: row.id });
    res.json({ ok: true });
  });

  // ===== NG ワード（イベント配下）=====
  router.get('/events/:slug/ng-words', (req, res) => {
    const event = resolveEvent(req, res);
    if (!event) return;
    res.json({ words: ngWordRepo.listByEvent(event.id) });
  });

  router.post('/events/:slug/ng-words', (req, res) => {
    const event = resolveEvent(req, res);
    if (!event) return;
    const { word } = req.body || {};
    if (typeof word !== 'string' || !word.trim()) {
      return res.status(400).json({ error: { code: 'INVALID_WORD' } });
    }
    ngWordRepo.add(event.id, word.trim());
    res.json({ words: ngWordRepo.listByEvent(event.id) });
  });

  router.delete('/events/:slug/ng-words/:word', (req, res) => {
    const event = resolveEvent(req, res);
    if (!event) return;
    ngWordRepo.remove(event.id, decodeURIComponent(req.params.word));
    res.json({ words: ngWordRepo.listByEvent(event.id) });
  });

  return router;
};
