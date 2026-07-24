'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

// SQLite ファイル格納先を用意
fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

const db = new DatabaseSync(config.dbPath);

// 読み書き並行性と外部キー連鎖削除を有効化
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

// --- 旧スキーマ（events 概念導入前）を検出したら作り直す（開発データのみ・本番運用前提なし）---
const roomsTable = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='rooms'").get();
const eventsTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='events'").get();
const legacy = roomsTable && (!eventsTable || !/event_id/.test(roomsTable.sql));
if (legacy) {
  console.warn('[migrate] 旧スキーマを検出。events 対応スキーマへ再作成します（既存の開発データは破棄されます）。');
  db.exec(`
    DROP TABLE IF EXISTS reactions;
    DROP TABLE IF EXISTS comments;
    DROP TABLE IF EXISTS ng_words;
    DROP TABLE IF EXISTS rooms;
    DROP TABLE IF EXISTS events;
  `);
}

// スキーマ初期化（冪等）。詳細設計 5.1 DDL に対応。
db.exec(`
CREATE TABLE IF NOT EXISTS events (
  id             TEXT PRIMARY KEY,
  slug           TEXT NOT NULL UNIQUE,       -- 参加者/モニター向けランダム URL の識別子
  title          TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  control_key    TEXT NOT NULL DEFAULT '',   -- 会場コントロール画面（ステージ切替）用の秘匿キー
  active_room_id TEXT                        -- ステージ（固定 URL 画面）に表示中の部屋。NULL=待機
);

CREATE TABLE IF NOT EXISTS rooms (
  id            TEXT PRIMARY KEY,
  event_id      TEXT NOT NULL,
  title         TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'open',
  created_at    INTEGER NOT NULL,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  presenter_key TEXT NOT NULL DEFAULT '',   -- ライブ配信（画面共有）開始用の秘匿キー
  FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_rooms_event ON rooms(event_id, sort_order);

CREATE TABLE IF NOT EXISTS comments (
  id            TEXT PRIMARY KEY,
  room_id       TEXT NOT NULL,
  author_id     TEXT NOT NULL,
  author_secret TEXT NOT NULL,
  display_name  TEXT NOT NULL,
  body          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'visible',
  edited        INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_comments_room ON comments(room_id, created_at);

CREATE TABLE IF NOT EXISTS reactions (
  comment_id TEXT NOT NULL,
  author_id  TEXT NOT NULL,
  type       TEXT NOT NULL DEFAULT 'like',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (comment_id, author_id, type),
  FOREIGN KEY (comment_id) REFERENCES comments(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ng_words (
  event_id   TEXT NOT NULL,
  word       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, word),
  FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE
);

-- アプリ全体の設定（サイト名・投稿者向け注意事項など）の key-value ストア
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`);

// --- 追加マイグレーション: rooms.presenter_key（ライブ配信キー）---
// 既存 DB（列なし）には列を追加し、既存部屋へキーを採番する。
{
  const cols = db.prepare('PRAGMA table_info(rooms)').all();
  if (!cols.some((c) => c.name === 'presenter_key')) {
    db.exec("ALTER TABLE rooms ADD COLUMN presenter_key TEXT NOT NULL DEFAULT ''");
  }
  const missing = db.prepare("SELECT id FROM rooms WHERE presenter_key = ''").all();
  if (missing.length) {
    const upd = db.prepare('UPDATE rooms SET presenter_key = ? WHERE id = ?');
    for (const row of missing) upd.run(crypto.randomBytes(12).toString('base64url'), row.id);
  }
}

// --- 追加マイグレーション: events.control_key / events.active_room_id（ステージ切替）---
{
  const cols = db.prepare('PRAGMA table_info(events)').all();
  if (!cols.some((c) => c.name === 'control_key')) {
    db.exec("ALTER TABLE events ADD COLUMN control_key TEXT NOT NULL DEFAULT ''");
  }
  if (!cols.some((c) => c.name === 'active_room_id')) {
    db.exec('ALTER TABLE events ADD COLUMN active_room_id TEXT');
  }
  const missing = db.prepare("SELECT id FROM events WHERE control_key = ''").all();
  if (missing.length) {
    const upd = db.prepare('UPDATE events SET control_key = ? WHERE id = ?');
    for (const row of missing) upd.run(crypto.randomBytes(12).toString('base64url'), row.id);
  }
}

module.exports = db;
