'use strict';

// アプリ全体の設定を保持する key-value ストア（settings テーブル）。
// 値は文字列のみ。読み書きはすべてパラメータ化クエリ（SQL インジェクション対策）。

const db = require('../db');

const getStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
const allStmt = db.prepare('SELECT key, value FROM settings');
const upsertStmt = db.prepare(
  `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
   ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
);

/** 単一キーの値を返す（未設定なら null）。 */
function get(key) {
  const row = getStmt.get(key);
  return row ? row.value : null;
}

/** 全設定を { key: value } として返す。 */
function getAll() {
  const out = {};
  for (const r of allStmt.all()) out[r.key] = r.value;
  return out;
}

/** キーに値を upsert する（値は文字列化して保存）。 */
function set(key, value) {
  upsertStmt.run(key, String(value), Date.now());
}

module.exports = { get, getAll, set };
