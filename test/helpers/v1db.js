'use strict';

// 試験用の v1 の SQLite（v1-final の src/db.js の最終の形。追加の列も含めた CREATE TABLE）。移行ツールの試験で使う。

const { DatabaseSync } = require('node:sqlite');

const V1_SCHEMA = `
CREATE TABLE events (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, created_at INTEGER NOT NULL,
  control_key TEXT NOT NULL DEFAULT '', active_room_id TEXT,
  overlay_x REAL NOT NULL DEFAULT 70, overlay_y REAL NOT NULL DEFAULT 70, overlay_w REAL NOT NULL DEFAULT 25, overlay_h REAL NOT NULL DEFAULT 25,
  overlay_updated_at INTEGER NOT NULL DEFAULT 0, overlay_lock_geometry INTEGER NOT NULL DEFAULT 1, qr_visible INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE rooms (
  id TEXT PRIMARY KEY, event_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0,
  presenter_key TEXT NOT NULL DEFAULT '', source_kind TEXT NOT NULL DEFAULT 'screen', source_device_id TEXT,
  overlay_visible INTEGER NOT NULL DEFAULT 0, projection TEXT, control_memo TEXT NOT NULL DEFAULT ''
);
CREATE TABLE comments (
  id TEXT PRIMARY KEY, room_id TEXT NOT NULL, author_id TEXT NOT NULL, author_secret TEXT NOT NULL, display_name TEXT NOT NULL,
  body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'visible', edited INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE reactions (
  comment_id TEXT NOT NULL, author_id TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'like', created_at INTEGER NOT NULL,
  PRIMARY KEY (comment_id, author_id, type)
);
CREATE TABLE ng_words (event_id TEXT NOT NULL, word TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (event_id, word));
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE devices (
  id TEXT PRIMARY KEY, device_id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL DEFAULT 'nanokvm', label TEXT NOT NULL DEFAULT '',
  key_hash TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, dm_scale REAL NOT NULL DEFAULT 1,
  iot_device INTEGER
);
CREATE TABLE event_devices (
  event_id TEXT NOT NULL, device_id TEXT NOT NULL, created_at INTEGER NOT NULL, display_mode TEXT NOT NULL DEFAULT 'live',
  PRIMARY KEY (event_id, device_id)
);`;

/**
 * v1 の DB を作る。data は表ごとの行の配列（列名 → 値）。
 * @param {string} file
 * @param {Record<string, object[]>} data
 */
function makeV1Db(file, data) {
  const db = new DatabaseSync(file);
  try {
    db.exec(V1_SCHEMA);
    for (const [table, rows] of Object.entries(data)) {
      for (const row of rows) {
        const cols = Object.keys(row);
        db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
      }
    }
  } finally {
    db.close();
  }
}

module.exports = { makeV1Db, V1_SCHEMA };
