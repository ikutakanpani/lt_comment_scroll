'use strict';

const express = require('express');
const config = require('../config');
const eventRepo = require('../repositories/eventRepo');
const roomRepo = require('../repositories/roomRepo');
const commentRepo = require('../repositories/commentRepo');
const reactionRepo = require('../repositories/reactionRepo');
const settingsService = require('../services/settingsService');
const presenters = require('../presenters');
const stream = require('../realtime/stream');

const router = express.Router();

// 公開サイト設定（サイト名・投稿者向け注意事項）。全画面が起動時に取得する。
router.get('/settings', (req, res) => {
  res.json({ settings: settingsService.getPublic() });
});

// イベント情報（参加者ヘッダ表示用）
router.get('/events/:slug', (req, res) => {
  const event = eventRepo.getBySlug(req.params.slug);
  if (!event) return res.status(404).json({ error: { code: 'EVENT_NOT_FOUND', message: 'event not found' } });
  res.json({ event: presenters.publicEvent(event) });
});

// 部屋一覧（当該イベント）。live: 画面共有配信中か（コントロール画面の表示用）
router.get('/events/:slug/rooms', (req, res) => {
  const event = eventRepo.getBySlug(req.params.slug);
  if (!event) return res.status(404).json({ error: { code: 'EVENT_NOT_FOUND' } });
  res.json({
    rooms: roomRepo.listByEvent(event.id).map((r) => ({ ...presenters.publicRoom(r), live: stream.isLive(r.id) })),
  });
});

// 部屋詳細（イベント所属を検証）
router.get('/events/:slug/rooms/:roomId', (req, res) => {
  const event = eventRepo.getBySlug(req.params.slug);
  if (!event) return res.status(404).json({ error: { code: 'EVENT_NOT_FOUND' } });
  const room = roomRepo.get(req.params.roomId);
  if (!room || room.event_id !== event.id) return res.status(404).json({ error: { code: 'ROOM_NOT_FOUND' } });
  res.json({ room: presenters.publicRoom(room) });
});

// 直近コメント履歴（visible のみ・昇順・reactions 集計込み）
router.get('/events/:slug/rooms/:roomId/comments', (req, res) => {
  const event = eventRepo.getBySlug(req.params.slug);
  if (!event) return res.status(404).json({ error: { code: 'EVENT_NOT_FOUND' } });
  const room = roomRepo.get(req.params.roomId);
  if (!room || room.event_id !== event.id) return res.status(404).json({ error: { code: 'ROOM_NOT_FOUND' } });

  let limit = parseInt(req.query.limit, 10);
  if (!Number.isFinite(limit)) limit = config.historyLimit;
  limit = Math.min(Math.max(limit, 1), config.historyMax);

  const rows = commentRepo.listVisibleByRoom(room.id, limit);
  const reactions = reactionRepo.countsForRoom(room.id);
  res.json({ comments: rows.map((r) => presenters.publicComment(r, reactions[r.id] || {})) });
});

module.exports = router;
