'use strict';

const { randomUUID, randomBytes } = require('node:crypto');
const db = require('../db');
const config = require('../config');

const insertStmt = db.prepare('INSERT INTO events (id, slug, title, created_at, control_key) VALUES (?, ?, ?, ?, ?)');
const setActiveRoomStmt = db.prepare('UPDATE events SET active_room_id = ? WHERE id = ?');
const getByIdStmt = db.prepare('SELECT * FROM events WHERE id = ?');
const getBySlugStmt = db.prepare('SELECT * FROM events WHERE slug = ?');
const listStmt = db.prepare('SELECT * FROM events ORDER BY created_at DESC');
const updateTitleStmt = db.prepare('UPDATE events SET title = ? WHERE id = ?');
const delStmt = db.prepare('DELETE FROM events WHERE id = ?');

// 推測困難な URL-safe スラッグ（base64url 12 文字 ≒ 72bit）
function genSlug() {
  return randomBytes(9).toString('base64url');
}

function create({ title }) {
  const id = randomUUID();
  let slug = genSlug();
  // 衝突時はリトライ（実用上ほぼ起きない）
  for (let i = 0; i < 5 && getBySlugStmt.get(slug); i++) slug = genSlug();
  // control_key: 会場コントロール画面（ステージ切替）用の秘匿キー。管理画面経由でのみ配布する。
  insertStmt.run(id, slug, title, Date.now(), randomBytes(12).toString('base64url'));
  return getByIdStmt.get(id);
}

/** ステージ（固定 URL 画面）に表示する部屋を設定する（null で待機状態）。 */
function setActiveRoom(id, roomId) {
  setActiveRoomStmt.run(roomId || null, id);
  return getByIdStmt.get(id);
}

function getBySlug(slug) {
  return getBySlugStmt.get(slug);
}

function getById(id) {
  return getByIdStmt.get(id);
}

function list() {
  return listStmt.all();
}

function updateTitle(id, title) {
  updateTitleStmt.run(String(title).slice(0, config.maxTitleLen), id);
  return getByIdStmt.get(id);
}

function remove(id) {
  delStmt.run(id);
}

module.exports = { create, getBySlug, getById, list, updateTitle, setActiveRoom, remove };
