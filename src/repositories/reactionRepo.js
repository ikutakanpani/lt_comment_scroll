'use strict';

const db = require('../db');

const existsStmt = db.prepare(
  'SELECT 1 FROM reactions WHERE comment_id = ? AND author_id = ? AND type = ?',
);
const insStmt = db.prepare(
  'INSERT INTO reactions (comment_id, author_id, type, created_at) VALUES (?, ?, ?, ?)',
);
const delStmt = db.prepare(
  'DELETE FROM reactions WHERE comment_id = ? AND author_id = ? AND type = ?',
);
const countForCommentStmt = db.prepare(
  'SELECT type, COUNT(*) AS cnt FROM reactions WHERE comment_id = ? GROUP BY type',
);
const countForRoomStmt = db.prepare(
  `SELECT r.comment_id AS cid, r.type AS type, COUNT(*) AS cnt
   FROM reactions r JOIN comments c ON c.id = r.comment_id
   WHERE c.room_id = ?
   GROUP BY r.comment_id, r.type`,
);

// 同一 (comment, author, type) はトグル。付与したら true、取り消したら false。
function toggle(commentId, authorId, type) {
  if (existsStmt.get(commentId, authorId, type)) {
    delStmt.run(commentId, authorId, type);
    return false;
  }
  insStmt.run(commentId, authorId, type, Date.now());
  return true;
}

function countsForComment(commentId) {
  const out = {};
  for (const r of countForCommentStmt.all(commentId)) out[r.type] = r.cnt;
  return out;
}

function countsForRoom(roomId) {
  const map = {};
  for (const r of countForRoomStmt.all(roomId)) {
    (map[r.cid] ||= {})[r.type] = r.cnt;
  }
  return map;
}

module.exports = { toggle, countsForComment, countsForRoom };
