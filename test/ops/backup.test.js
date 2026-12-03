'use strict';

// 運用: バックアップのスクリプト（deploy/ltcs-backup.sh）を、使い捨ての PostgreSQL に本物の pg_dump で動かして確かめる。
// 本番は OS の postgres ユーザ（ピア認証）で動くが、試験は接続 URI（LTCS_BACKUP_DB）で同じ処理を通す。
// 仕様: doc/v2/05_database.md §9・§12

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const { startTestApp } = require('../helpers/app');
const { seedTenant, seedEvent } = require('../helpers/flows');

const SCRIPT = path.join(__dirname, '..', '..', 'deploy', 'ltcs-backup.sh');
let env;
let tA;
let dir;
const group = execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim();
const otherHour = (new Date().getHours() + 12) % 24; // 毎日の回ではない時刻

test.before(async () => {
  env = await startTestApp();
  tA = await seedTenant(env, 'demo', 'Demo');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ltcs-backup-'));
});
test.after(async () => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  await env?.stop();
});

/** スクリプトを動かす（終了コード・出力を返す。失敗しても例外にしない） */
function run(args = [], extra = {}) {
  return new Promise((resolve) => {
    execFile('bash', [SCRIPT, ...args], {
      env: {
        PATH: process.env.PATH, LANG: 'C.UTF-8', TZ: process.env.TZ || '',
        LTCS_BACKUP_DIR: dir, LTCS_BACKUP_DB: env.db.superUrl, LTCS_BACKUP_GROUP: group, LTCS_BACKUP_DAILY_HOUR: String(otherHour), ...extra,
      },
    }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr }));
  });
}
const latest = () => path.join(dir, 'ltcs-latest.dump');
const files = () => fs.readdirSync(dir).filter((f) => !f.startsWith('.')).sort();
const lastAudit = async () => (await env.su.query("SELECT actor_kind, actor_label, details FROM audit_logs WHERE action = 'system.backup' ORDER BY id DESC LIMIT 1")).rows[0];

test('定期: 毎日の時刻でも大会の開催中でもなければ取らない。開催中（公開中・開始〜終了）なら取って最新を置き換える', async () => {
  const skip = await run();
  assert.equal(skip.code, 0, skip.stderr);
  assert.match(skip.stdout, /取りません/);
  assert.deepEqual(files(), []);

  const ev = await seedEvent(env, tA, { slug: 'now1' });
  await env.su.query("UPDATE events SET starts_at = now() - interval '30 minutes', ends_at = now() + interval '30 minutes' WHERE id = $1", [ev.eventId]);
  const r = await run();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /取りました/);
  assert.deepEqual(files(), ['ltcs-backup.state', 'ltcs-latest.dump']);
  const st = fs.statSync(latest());
  assert.equal(st.mode & 0o777, 0o640, 'ファイルは 0640');
  assert.equal(execFileSync('id', ['-g'], { encoding: 'utf8' }).trim(), String(st.gid));
  // 読める（pg_restore --list）・中身に表がある
  assert.match(execFileSync('pg_restore', ['--list', latest()], { encoding: 'utf8' }), /TABLE public comments/);
  const [at, reason, name, bytes] = fs.readFileSync(path.join(dir, 'ltcs-backup.state'), 'utf8').trim().split('\t');
  assert.ok(Date.parse(at) > Date.now() - 60_000);
  assert.deepEqual([reason, name, Number(bytes)], ['event', 'ltcs-latest.dump', st.size]);
  const a = await lastAudit();
  assert.deepEqual([a.actor_kind, a.actor_label, a.details.reason, a.details.file, a.details.bytes], ['system', 'backup', 'event', 'ltcs-latest.dump', st.size]);

  // 下書き・終了の大会は数えない
  await env.su.query("UPDATE events SET status = 'draft' WHERE id = $1", [ev.eventId]);
  assert.match((await run()).stdout, /取りません/);
});

test('開催中の判定: 終了が無ければ開始の日、日時が無ければ直近 1 時間のコメント。前後 1 時間も開催中に含める', async () => {
  const ev = await seedEvent(env, tA, { slug: 'day1' });
  const set = (sql) => env.su.query(`UPDATE events SET ${sql} WHERE id = $1`, [ev.eventId]);
  const took = async () => /取りました/.test((await run()).stdout);
  await set("starts_at = now(), ends_at = NULL, timezone = 'Asia/Tokyo'");
  assert.equal(await took(), true, '開始の日');
  await set("starts_at = now() - interval '3 days', ends_at = NULL");
  assert.equal(await took(), false, '開始の日ではない');
  await set("starts_at = now() - interval '3 hours', ends_at = now() - interval '30 minutes'");
  assert.equal(await took(), true, '終了から 1 時間以内');
  await set('starts_at = NULL, ends_at = NULL');
  assert.equal(await took(), false, '日時もコメントも無い');
  await env.su.query(
    "INSERT INTO comments (tenant_id, event_id, program_id, display_name, body) VALUES ($1, $2, $3, '名前', '本文')",
    [tA, ev.eventId, ev.programId],
  );
  assert.equal(await took(), true, '直近 1 時間のコメント');
  await set("status = 'archived'");
});

test('手動（--label）は別の名前で残し、最新は変えない。--force は今すぐ最新を取り直す。実行者は監査ログへ', async () => {
  const before = fs.statSync(latest()).mtimeMs;
  const m = await run(['--label', 'pre-deploy'], { LTCS_BACKUP_ACTOR: 'alice' });
  assert.equal(m.code, 0, m.stderr);
  const manual = files().find((f) => f.startsWith('ltcs-manual-'));
  assert.match(manual, /^ltcs-manual-pre-deploy-\d{8}-\d{4}\.dump$/);
  assert.equal(fs.statSync(latest()).mtimeMs, before, '最新は変えない');
  const a = await lastAudit();
  assert.deepEqual([a.actor_kind, a.actor_label, a.details.reason, a.details.file], ['cli', 'alice', 'manual', manual]);

  await new Promise((r) => setTimeout(r, 20));
  const f = await run(['--force'], { LTCS_BACKUP_ACTOR: 'bob' });
  assert.equal(f.code, 0, f.stderr);
  assert.ok(fs.statSync(latest()).mtimeMs > before, '取り直した');
  assert.equal((await lastAudit()).details.reason, 'forced');
  // 実行者の名前に使えない文字があれば cli にする（SQL・ログに混ぜない）
  await run(['--force'], { LTCS_BACKUP_ACTOR: "x'; DROP TABLE users; --" });
  assert.equal((await lastAudit()).actor_label, 'cli');
});

test('失敗: pg_dump が失敗したら終了コード 1 で、前のファイルはそのまま・作業中のファイルは残さない。使い方の誤りは 2', async () => {
  const before = fs.readFileSync(latest());
  const u = new URL(env.db.superUrl);
  u.pathname = '/no_such_db';
  const r = await run(['--force'], { LTCS_BACKUP_DB: u.toString() });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /失敗: pg_dump/);
  assert.ok(fs.readFileSync(latest()).equals(before), '前のファイルはそのまま');
  assert.ok(!files().some((f) => f.endsWith('.tmp')));

  for (const [args, extra] of [[['--label', 'bad name']], [['--label']], [['--nope']], [['--force'], { LTCS_BACKUP_KEEP: '0' }],
    [['--force'], { LTCS_BACKUP_DAILY_HOUR: '24' }]]) {
    const x = await run(args, extra);
    assert.equal(x.code, 2, `${args.join(' ')} ${JSON.stringify(extra || {})}`);
  }
  const missing = await run(['--force'], { LTCS_BACKUP_DIR: path.join(dir, 'nothing') });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /置き場所がありません/);
});

test('世代（LTCS_BACKUP_KEEP が 2 以上）: 定期の分を日付つきの名前でも残し（最新とハードリンク）、古いものから消す', async () => {
  fs.writeFileSync(path.join(dir, 'ltcs-20200101-0000.dump'), 'old1');
  fs.writeFileSync(path.join(dir, 'ltcs-20200102-0000.dump'), 'old2');
  const r = await run(['--force'], { LTCS_BACKUP_KEEP: '2' });
  assert.equal(r.code, 0, r.stderr);
  const dated = files().filter((f) => /^ltcs-\d{8}-\d{4}\.dump$/.test(f));
  assert.equal(dated.length, 2);
  assert.equal(dated[0], 'ltcs-20200102-0000.dump');
  assert.equal(fs.statSync(path.join(dir, dated[1])).ino, fs.statSync(latest()).ino, '最新とハードリンク（容量を増やさない）');
  assert.ok(files().some((f) => f.startsWith('ltcs-manual-')), '手動の分は世代の数に入れない');
});
