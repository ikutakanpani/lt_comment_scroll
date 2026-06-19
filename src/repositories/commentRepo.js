'use strict';

const { randomUUID } = require('node:crypto');
const db = require('../db');

const insertStmt = db.prepare(
  `INSERT INTO comments
     (id, room_id, author_id, author_secret, display_name, body, status, edited, created_at, updated_at)
   VALUES (?, ?, ?, ?, ?, ?, 'visible', 0, ?, ?)`,
);
const getStmt = db.prepare('SELECT * FROM comments WHERE id = ?');
// 直近 limit 件を新しい順で取り、表示用に昇順へ並べ直す
const listVisibleStmt = db.prepare(
  `SELECT * FROM (
     SELECT * FROM comments
     WHERE room_id = ? AND status = 'visible'
     ORDER BY created_at DESC, id DESC
     LIMIT ?
   ) ORDER BY created_at ASC, id ASC`,
);
const listAllStmt = db.prepare(
  `SELECT * FROM comments WHERE room_id = ? ORDER BY created_at ASC, id ASC LIMIT ?`,
);
const countStmt = db.prepare(
  `SELECT COUNT(*) AS c FROM comments WHERE room_id = ? AND status = 'visible'`,
);
const updateBodyStmt = db.prepare('UPDATE comments SET body = ?, edited = 1, updated_at = ? WHERE id = ?');
const hideStmt = db.prepare("UPDATE comments SET status = 'hidden', updated_at = ? WHERE id = ?");
const delStmt = db.prepare('DELETE FROM comments WHERE id = ?');

function create({ roomId, authorId, authorSecret, displayName, body }) {
  const id = randomUUID();
  const now = Date.now();
  insertStmt.run(id, roomId, authorId, authorSecret, displayName, body, now, now);
  return getStmt.get(id);
}

function get(id) {
  return getStmt.get(id);
}

function listVisibleByRoom(roomId, limit) {
  return listVisibleStmt.all(roomId, limit);
}

function listAllByRoom(roomId, limit) {
  return listAllStmt.all(roomId, limit);
}

function countForRoom(roomId) {
  return getCount(countStmt.get(roomId));
}

function getCount(row) {
  return row ? row.c : 0;
}

function updateBody(id, body) {
  updateBodyStmt.run(body, Date.now(), id);
  return getStmt.get(id);
}

function hide(id) {
  hideStmt.run(Date.now(), id);
  return getStmt.get(id);
}

function remove(id) {
  delStmt.run(id);
}

module.exports = {
  create,
  get,
  listVisibleByRoom,
  listAllByRoom,
  countForRoom,
  updateBody,
  hide,
  remove,
};
