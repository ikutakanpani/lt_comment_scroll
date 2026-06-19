'use strict';

const db = require('../db');

const listStmt = db.prepare('SELECT word FROM ng_words WHERE event_id = ? ORDER BY created_at ASC');
const addStmt = db.prepare('INSERT OR IGNORE INTO ng_words (event_id, word, created_at) VALUES (?, ?, ?)');
const delStmt = db.prepare('DELETE FROM ng_words WHERE event_id = ? AND word = ?');

function listByEvent(eventId) {
  return listStmt.all(eventId).map((r) => r.word);
}

function add(eventId, word) {
  addStmt.run(eventId, word, Date.now());
}

function remove(eventId, word) {
  delStmt.run(eventId, word);
}

module.exports = { listByEvent, add, remove };
