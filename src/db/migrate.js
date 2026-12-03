'use strict';

// DB のマイグレーション（版付きの SQL ファイルを番号順に当てる）。仕様: doc/v2/05_database.md §7
//   - ファイル: src/db/migrations/NNNN_名前.sql（4 桁の連番）。1 ファイル＝ 1 トランザクション。
//   - 記録: schema_migrations（版・名前・チェックサム・適用時刻）。
//   - 適用済みのファイルの中身が変わっていたら（チェックサム不一致）止める。
//   - DB の方がコードより新しい版を持っていても止める（古いコードで動かさない）。
//   - 前進だけ（down は無い）。戻すときはバックアップから復元する。
//   - 表の所有者（ltcs_owner）の接続で実行する。アプリ（ltcs_app / ltcs_system）からは呼ばない。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Client } = require('pg');

const DIR = path.join(__dirname, 'migrations');
const FILE_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const LOCK_KEY = 'ltcs.migrate';

/** マイグレーションのファイル一覧（番号順）。 */
function listMigrations(dir = DIR) {
  const seen = new Set();
  return fs.readdirSync(dir)
    .filter((f) => FILE_RE.test(f))
    .sort()
    .map((f) => {
      const [, num, name] = f.match(FILE_RE);
      const version = Number(num);
      if (seen.has(version)) throw new Error(`マイグレーションの番号が重複しています: ${num}`);
      seen.add(version);
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      return { version, name, file: f, sql, checksum: crypto.createHash('sha256').update(sql).digest('hex') };
    });
}

/** 適用済みの版と、コードのファイルを照らし合わせる。食い違いは例外。未適用の一覧を返す。 */
function plan(migrations, appliedRows) {
  const applied = new Map(appliedRows.map((r) => [Number(r.version), r]));
  for (const m of migrations) {
    const a = applied.get(m.version);
    if (a && a.checksum !== m.checksum) {
      throw new Error(`適用済みのマイグレーション ${m.file} の内容が変わっています（直さずに新しい番号で足してください）`);
    }
  }
  const known = new Set(migrations.map((m) => m.version));
  for (const v of applied.keys()) {
    if (!known.has(v)) throw new Error(`DB にこのコードが知らない版 ${v} が適用されています（コードが古い）`);
  }
  return migrations.filter((m) => !applied.has(m.version));
}

async function readApplied(client) {
  const exists = (await client.query("SELECT to_regclass('public.schema_migrations') AS t")).rows[0].t;
  if (!exists) return null;
  return (await client.query('SELECT version, name, checksum FROM schema_migrations ORDER BY version')).rows;
}

/**
 * マイグレーションを当てる。
 * @param {string|object} conn 所有者（ltcs_owner）の接続文字列または pg の接続設定
 * @param {{check?: boolean, dir?: string, log?: (s: string) => void}} [opts]
 *   check: 当てずに未適用の版だけを返す（起動前・デプロイ前の確認用）
 * @returns {Promise<{pending: number[], applied: number[]}>}
 */
async function migrate(conn, { check = false, dir = DIR, log = () => {} } = {}) {
  const migrations = listMigrations(dir);
  const client = new Client(typeof conn === 'string' ? { connectionString: conn, application_name: 'ltcs-cli' } : conn);
  await client.connect();
  let locked = false;
  try {
    // 同時に 2 つ走らないように（デプロイの二重実行など）
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [LOCK_KEY]);
    locked = true;
    const appliedRows = await readApplied(client);
    const pending = plan(migrations, appliedRows || []);
    if (check) return { pending: pending.map((m) => m.version), applied: [] };

    if (appliedRows === null) {
      await client.query(`CREATE TABLE schema_migrations (
        version    int PRIMARY KEY,
        name       text NOT NULL,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    }
    // 起動時の版の確認（assertSchemaCurrent）は ltcs_system の接続で読む（05 §7）。ロールが無い環境では何もしない
    await client.query(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ltcs_system') THEN
        GRANT SELECT ON schema_migrations TO ltcs_system;
      END IF;
    END $$`);
    const done = [];
    for (const m of pending) {
      await client.query('BEGIN');
      try {
        await client.query(m.sql);
        await client.query('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', [m.version, m.name, m.checksum]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        e.message = `${m.file}: ${e.message}`;
        throw e;
      }
      done.push(m.version);
      log(`適用しました: ${m.file}`);
    }
    return { pending: [], applied: done };
  } finally {
    if (locked) await client.query('SELECT pg_advisory_unlock(hashtext($1))', [LOCK_KEY]).catch(() => {});
    await client.end().catch(() => {});
  }
}

/** コードが期待する最新の版（起動時の確認に使う）。 */
function latestVersion(dir = DIR) {
  const list = listMigrations(dir);
  return list.length ? list[list.length - 1].version : 0;
}

/**
 * 起動時: DB の版がこのコードと合うかだけを確かめる（自動で DDL は流さない。05 §7）。合わなければ例外（起動しない）。
 * @param {import('pg').Pool} pool ltcs_system のプール
 */
async function assertSchemaCurrent(pool, { dir = DIR } = {}) {
  const exists = (await pool.query("SELECT to_regclass('public.schema_migrations') AS t")).rows[0].t;
  if (!exists) throw new Error('DB に表がありません。先に sudo ltcs migrate を実行してください');
  const rows = (await pool.query('SELECT version, name, checksum FROM schema_migrations ORDER BY version')).rows;
  const pending = plan(listMigrations(dir), rows); // 内容の食い違い・コードが知らない版は例外
  if (pending.length) {
    throw new Error(`DB の版が古いままです（未適用: ${pending.map((m) => m.file).join('・')}）。先に sudo ltcs migrate を実行してください`);
  }
}

module.exports = { migrate, listMigrations, plan, latestVersion, assertSchemaCurrent, DIR };
