'use strict';

const { randomUUID, randomBytes } = require('node:crypto');
const db = require('../db');
const config = require('../config');

const insertStmt = db.prepare(
  `INSERT INTO rooms (id, event_id, title, description, status, created_at, sort_order, presenter_key)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
);
const getStmt = db.prepare('SELECT * FROM rooms WHERE id = ?');
const listByEventStmt = db.prepare(
  'SELECT * FROM rooms WHERE event_id = ? ORDER BY sort_order ASC, created_at ASC',
);
const delStmt = db.prepare('DELETE FROM rooms WHERE id = ?');

function create({ eventId, title, description }) {
  const id = randomUUID();
  const now = Date.now();
  // presenter_key: ライブ配信（画面共有）開始用の秘匿キー。管理画面経由でのみ配布する。
  insertStmt.run(id, eventId, title, description || '', 'open', now, now, randomBytes(12).toString('base64url'));
  return getStmt.get(id);
}

function get(id) {
  return getStmt.get(id);
}

function listByEvent(eventId) {
  return listByEventStmt.all(eventId);
}

function update(id, fields) {
  const sets = [];
  const vals = [];
  if (fields.title !== undefined) {
    sets.push('title = ?');
    vals.push(String(fields.title).slice(0, config.maxTitleLen));
  }
  if (fields.description !== undefined) {
    sets.push('description = ?');
    vals.push(String(fields.description).slice(0, config.maxDescLen));
  }
  if (fields.status === 'open' || fields.status === 'closed') {
    sets.push('status = ?');
    vals.push(fields.status);
  }
  const sortOrder = fields.sortOrder ?? fields.sort_order;
  if (sortOrder !== undefined) {
    sets.push('sort_order = ?');
    vals.push(parseInt(sortOrder, 10) || 0);
  }
  if (sets.length) {
    vals.push(id);
    db.prepare(`UPDATE rooms SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }
  return get(id);
}

function remove(id) {
  delStmt.run(id);
}

module.exports = { create, get, listByEvent, update, remove };
