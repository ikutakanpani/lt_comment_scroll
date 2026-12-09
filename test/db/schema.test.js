'use strict';

// DB のスキーマ（0001・0002）が仕様どおりに守るかを、本物の PostgreSQL で確かめる。
// 仕様: doc/v2/05_database.md §4〜§7・doc/v2/12_implementation_plan.md §5（DB の試験）
// 実行: npm test（initdb・pg_ctl が要る）

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startCluster, createDatabase } = require('../helpers/pg');
const { migrate, listMigrations, plan } = require('../../src/db/migrate');
const { createPools } = require('../../src/db/pool');
const { withTenant, withSystem } = require('../../src/db/context');

let cluster;
let db;
let pools;
let F; // 試験用のデータの ID

const sys = (fn) => withSystem(pools.system, fn);
const asA = (fn) => withTenant(pools.app, { tenantId: F.tA, userId: F.uA }, fn);
const val = async (p) => {
  const r = await p;
  return r.rows[0] ? Object.values(r.rows[0])[0] : undefined;
};

async function seed() {
  return sys(async (q) => {
    const one = async (sql, params) => (await q(sql, params)).rows[0].id;
    const secret = Buffer.from('enc');
    const ms = await one(`INSERT INTO media_servers (name, ws_url, api_url, api_key, api_secret_enc)
      VALUES ('VM1','wss://webrtc.example.test','https://webrtc.example.test','key-vm1',$1) RETURNING id`, [secret]);
    const ms2 = await one(`INSERT INTO media_servers (name, ws_url, api_url, api_key, api_secret_enc)
      VALUES ('VM2','wss://webrtc2.example.test','https://webrtc2.example.test','key-vm2',$1) RETURNING id`, [secret]);
    const tA = await one(`INSERT INTO tenants (slug, name) VALUES ('demo','Demo') RETURNING id`);
    const tB = await one(`INSERT INTO tenants (slug, name) VALUES ('other','Other') RETURNING id`);
    // VM1 は両テナントの既定、VM2 はテナント A だけに許可
    await q(`INSERT INTO tenant_media_servers (tenant_id, media_server_id, is_default)
      VALUES ($1,$3,true), ($2,$3,true), ($1,$4,false)`, [tA, tB, ms, ms2]);
    const uA = await one(`INSERT INTO users (email, nickname) VALUES ('alice@example.com','アリス') RETURNING id`);
    const uB = await one(`INSERT INTO users (email, nickname) VALUES ('bob@example.com','ボブ') RETURNING id`);
    const uC = await one(`INSERT INTO users (email, nickname) VALUES ('carol@example.com','キャロル') RETURNING id`);
    await q(`INSERT INTO tenant_memberships (tenant_id, user_id, status)
      VALUES ($1,$3,'active'), ($1,$5,'active'), ($2,$4,'active')`, [tA, tB, uA, uB, uC]);
    const event = (t, slug, title, status = 'draft') =>
      one('INSERT INTO events (tenant_id, slug, title, status) VALUES ($1,$2,$3,$4) RETURNING id', [t, slug, title, status]);
    const eA = await event(tA, 'demoEvent004', '第4回 Demo', 'published');
    const eA2 = await event(tA, 'demoEvent003', '第3回 Demo', 'archived');
    const eB = await event(tB, 'event-b', 'B の大会');
    const track = (t, e, slug) =>
      one('INSERT INTO tracks (tenant_id, event_id, slug, name) VALUES ($1,$2,$3,$3) RETURNING id', [t, e, slug]);
    const trA1 = await track(tA, eA, 'main');
    const trA2 = await track(tA, eA, 'b');
    const trE2 = await track(tA, eA2, 'main');
    const trB = await track(tB, eB, 'main');
    const prog = (t, e, tr, title) => one(`INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id)
      VALUES ($1,$2,$3,$4,$5) RETURNING id`, [t, e, tr, title, ms]);
    const pA1 = await prog(tA, eA, trA1, '演目1');
    const pA2 = await prog(tA, eA, trA1, '演目2');
    const pA3 = await prog(tA, eA, trA2, '演目3');
    const pE2 = await prog(tA, eA2, trE2, '第3回の演目');
    const pB = await prog(tB, eB, trB, 'B の演目');
    const dev = (t, code, kind, mediaServer = null) => one(`INSERT INTO devices (tenant_id, code, kind, io_class, name, media_server_id)
      VALUES ($1,$2,$3,$4,$2,$5) RETURNING id`, [t, code, kind, ['nanokvm', 'overlay'].includes(kind) ? 'input' : 'output', mediaServer]);
    const kvmA = await dev(tA, 'nanokvm-01', 'nanokvm', ms);
    const ovA = await dev(tA, 'overlay-01', 'overlay');
    const kioskA = await dev(tA, 'raspi-01', 'kiosk');
    await q('INSERT INTO device_event_bindings (device_id, event_id, tenant_id) VALUES ($1,$2,$3)', [kvmA, eA, tA]);
    return { ms, ms2, tA, tB, uA, uB, uC, eA, eA2, eB, trA1, trA2, trE2, trB, pA1, pA2, pA3, pE2, pB, kvmA, ovA, kioskA };
  });
}

before(async () => {
  cluster = await startCluster();
  db = await createDatabase(cluster.superUrl);
  await migrate(db.ownerUrl);
  pools = createPools({ appUrl: db.appUrl, systemUrl: db.systemUrl });
  F = await seed();
});

after(async () => {
  if (pools) await pools.end();
  if (cluster) await cluster.stop();
});

// ---------- マイグレーション ----------

test('マイグレーション: 0001〜0009 があり、2 回目は何もせず、--check は未適用なし', async () => {
  assert.deepEqual(listMigrations().map((m) => m.version), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual((await migrate(db.ownerUrl)).applied, []);
  assert.deepEqual((await migrate(db.ownerUrl, { check: true })).pending, []);
});

test('マイグレーション: 適用済みのファイルが変わった・知らない版がある、では止まる', () => {
  const list = listMigrations();
  assert.throws(() => plan(list, [{ version: 1, checksum: 'changed' }]), /内容が変わっています/);
  assert.throws(() => plan(list, [{ version: 99, checksum: 'x' }]), /知らない版/);
  assert.deepEqual(plan(list, []).map((m) => m.version), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('マイグレーション 0009: いまある演目を、トラックの中継サーバ（トラック → 大会 → テナントの既定）へそろえる（07 §4）', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { Client } = require('pg');
  // 0008 までの DB を作る（0009 を除いた写しを当てる）
  const src = path.join(__dirname, '../../src/db/migrations');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ltcs-mig-'));
  for (const f of fs.readdirSync(src)) if (f.endsWith('.sql') && Number(f.slice(0, 4)) <= 8) fs.copyFileSync(path.join(src, f), path.join(dir, f));
  const old = await createDatabase(cluster.superUrl);
  assert.deepEqual((await migrate(old.ownerUrl, { dir })).applied, [1, 2, 3, 4, 5, 6, 7, 8]);
  const su = new Client({ connectionString: old.superUrl });
  await su.connect();
  try {
    const one = async (sql, params) => (await su.query(sql, params)).rows[0].id;
    const server = (name) => one(
      "INSERT INTO media_servers (name, ws_url, api_url, api_key, api_secret_enc) VALUES ($1, 'wss://' || $1 || '.example.test', 'https://' || $1 || '.example.test', 'key-' || $1, '\\x01') RETURNING id", [name]);
    const [a, b] = [await server('a'), await server('b')];
    // テナント 1: 既定は A、B も使える。テナント 2: 既定なし（A を使えるだけ）
    const t1 = await one("INSERT INTO tenants (slug, name) VALUES ('one', 'One') RETURNING id");
    const t2 = await one("INSERT INTO tenants (slug, name) VALUES ('two', 'Two') RETURNING id");
    await su.query('INSERT INTO tenant_media_servers (tenant_id, media_server_id, is_default) VALUES ($1, $3, true), ($1, $4, false), ($2, $3, false), ($2, $4, false)', [t1, t2, a, b]);
    const event = (t, slug, def, status = 'published') => one('INSERT INTO events (tenant_id, slug, title, status, default_media_server_id) VALUES ($1, $2, $2, $4, $3) RETURNING id', [t, slug, def, status]);
    const track = (t, e, slug, def) => one('INSERT INTO tracks (tenant_id, event_id, slug, name, default_media_server_id) VALUES ($1, $2, $3, $3, $4) RETURNING id', [t, e, slug, def]);
    const prog = (t, e, tr, title, srv) => one('INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id) VALUES ($1, $2, $3, $4, $5) RETURNING id', [t, e, tr, title, srv]);
    const e1 = await event(t1, 'e1', null); //             大会の既定なし → テナントの既定（A）
    const e2 = await event(t1, 'e2', b, 'archived'); //    終わった大会。大会の既定は B
    const e3 = await event(t2, 'e3', null); //             テナントの既定も無い
    const trFollow = await track(t1, e1, 'follow', null); // → A
    const trOwn = await track(t1, e1, 'own', b); //          → B
    const trEvent = await track(t1, e2, 'main', null); //    → B（大会の既定）
    const trNone = await track(t2, e3, 'main', null); //     → 決まらない
    await prog(t1, e1, trFollow, 'そろっている', a);
    await prog(t1, e1, trFollow, '演目ごとに B へ変えていた', b);
    await prog(t1, e1, trOwn, 'トラックだけ B に変えて残っていた', a);
    await prog(t1, e2, trEvent, '終わった大会の演目', a);
    await prog(t2, e3, trNone, '決まらないトラックの演目', b);
    assert.deepEqual((await migrate(old.ownerUrl)).applied, [9]);
    const rows = (await su.query('SELECT p.title, m.name FROM programs p JOIN media_servers m ON m.id = p.media_server_id ORDER BY p.title')).rows;
    assert.deepEqual(Object.fromEntries(rows.map((r) => [r.title, r.name])), {
      'そろっている': 'a',
      '演目ごとに B へ変えていた': 'a',
      'トラックだけ B に変えて残っていた': 'b',
      '終わった大会の演目': 'b',
      '決まらないトラックの演目': 'b', // トラックの中継サーバが決まらなければ、そのまま
    });
  } finally {
    await su.end();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- テナント分離（RLS）と権限 ----------

test('RLS: テナントの文脈が無いと 0 行（閉じる側に倒れる）', async () => {
  assert.equal(await withTenant(pools.app, {}, (q) => val(q('SELECT count(*)::int FROM events'))), 0);
});

test('RLS: テナント A の文脈では A の大会だけが見える', async () => {
  const slugs = await asA(async (q) => (await q('SELECT slug FROM events ORDER BY slug')).rows.map((r) => r.slug));
  assert.deepEqual(slugs, ['demoEvent003', 'demoEvent004']);
});

test('RLS: 別テナントの行は作れず、変えられない', async () => {
  await assert.rejects(asA((q) => q("INSERT INTO events (tenant_id, slug, title) VALUES ($1,'x','x')", [F.tB])), { code: '42501' });
  const r = await asA((q) => q("UPDATE events SET title='乗っ取り' WHERE id=$1", [F.eB]));
  assert.equal(r.rowCount, 0);
  await assert.rejects(
    asA((q) => q("INSERT INTO comments (tenant_id, event_id, program_id, display_name, body) VALUES ($1,$2,$3,'a','b')", [F.tB, F.eB, F.pB])),
    { code: '42501' },
  );
});

test('RLS: 利用者は「自分」と「同じテナントのメンバー」だけが見える', async () => {
  const emails = await asA(async (q) => (await q('SELECT email FROM users ORDER BY email')).rows.map((r) => r.email));
  assert.deepEqual(emails, ['alice@example.com', 'carol@example.com']);
});

test('権限: アプリ用のロールは認証の表と秘密の列を読めない', async () => {
  for (const sql of ['SELECT * FROM passkeys', 'SELECT * FROM sessions', 'SELECT * FROM recovery_tokens',
    'SELECT api_secret_enc FROM media_servers', 'SELECT * FROM auth_flows']) {
    await assert.rejects(asA((q) => q(sql)), { code: '42501' }, sql);
  }
  assert.ok((await asA((q) => q('SELECT id, name, ws_url FROM media_servers'))).rowCount >= 1);
});

test('withTenant: テナントの ID が UUID でなければ、DB に触れる前に断る', () => {
  assert.throws(() => withTenant(pools.app, { tenantId: "x'; DROP TABLE events; --" }, async () => {}), TypeError);
});

// ---------- デバイス ----------

test('出力デバイス: 割当は 1 台につき 1 つ。入力デバイスは割り当てられない', async () => {
  const ins = (device, track) => sys((q) => q(`INSERT INTO device_output_assignments (device_id, tenant_id, event_id, track_id, mode)
    VALUES ($1,$2,$3,$4,'follow_track')`, [device, F.tA, F.eA, track]));
  await ins(F.kioskA, F.trA1);
  await assert.rejects(ins(F.kioskA, F.trA2), { code: '23505' });
  await assert.rejects(ins(F.kvmA, F.trA1), { code: '23503' });
});

test('入力デバイス: 出力デバイスは大会に括り付けられない', async () => {
  await assert.rejects(
    sys((q) => q('INSERT INTO device_event_bindings (device_id, event_id, tenant_id) VALUES ($1,$2,$3)', [F.kioskA, F.eA, F.tA])),
    { code: '23503' },
  );
});

test('入力ソース: 大会に括り付けた NanoKVM だけ。括り付けを外すと画面共有に戻る', async () => {
  const setSource = (program) => sys((q) => q("UPDATE programs SET source_kind='device', source_device_id=$1 WHERE id=$2", [F.kvmA, program]));
  await setSource(F.pA1);
  await assert.rejects(setSource(F.pE2), { code: '23503' }); // 第3回には括り付けていない
  await sys((q) => q('DELETE FROM device_event_bindings WHERE device_id=$1 AND event_id=$2', [F.kvmA, F.eA]));
  const row = (await sys((q) => q('SELECT source_kind, source_device_id FROM programs WHERE id=$1', [F.pA1]))).rows[0];
  assert.deepEqual(row, { source_kind: 'screen', source_device_id: null });
  await sys((q) => q('INSERT INTO device_event_bindings (device_id, event_id, tenant_id) VALUES ($1,$2,$3)', [F.kvmA, F.eA, F.tA]));
});

test('オーバーレイ: 括り付けたオーバーレイ送出だけ。外すとトラックの送出元が外れる', async () => {
  const setOverlay = () => sys((q) => q('UPDATE tracks SET overlay_device_id=$1 WHERE id=$2', [F.ovA, F.trA1]));
  await assert.rejects(setOverlay(), { code: '23503' });
  await sys((q) => q('INSERT INTO device_event_bindings (device_id, event_id, tenant_id) VALUES ($1,$2,$3)', [F.ovA, F.eA, F.tA]));
  await setOverlay();
  await sys((q) => q('DELETE FROM device_event_bindings WHERE device_id=$1 AND event_id=$2', [F.ovA, F.eA]));
  assert.equal(await sys((q) => val(q('SELECT overlay_device_id FROM tracks WHERE id=$1', [F.trA1]))), null);
});

// ---------- トラック・演目 ----------

test('オンエア: 自トラックの演目だけ。オンエア中は別トラックへ移せず、消すと待機に戻る', async () => {
  await assert.rejects(sys((q) => q('UPDATE tracks SET on_air_program_id=$1 WHERE id=$2', [F.pA3, F.trA1])), { code: '23503' });
  await sys((q) => q('UPDATE tracks SET on_air_program_id=$1 WHERE id=$2', [F.pA2, F.trA1]));
  await assert.rejects(sys((q) => q('UPDATE programs SET track_id=$1 WHERE id=$2', [F.trA2, F.pA2])), { code: '23503' });
  await sys((q) => q('DELETE FROM programs WHERE id=$1', [F.pA2]));
  assert.equal(await sys((q) => val(q('SELECT on_air_program_id FROM tracks WHERE id=$1', [F.trA1]))), null);
});

test('演目固定の出力: 演目を移すと付いていき、演目を消すとトラック追従に戻る', async () => {
  await sys((q) => q("UPDATE device_output_assignments SET mode='fixed_program', program_id=$1 WHERE device_id=$2", [F.pA1, F.kioskA]));
  await sys((q) => q('UPDATE programs SET track_id=$1 WHERE id=$2', [F.trA2, F.pA1]));
  assert.equal(await sys((q) => val(q('SELECT track_id FROM device_output_assignments WHERE device_id=$1', [F.kioskA]))), F.trA2);
  await sys((q) => q('DELETE FROM programs WHERE id=$1', [F.pA1]));
  const a = (await sys((q) => q('SELECT mode, program_id FROM device_output_assignments WHERE device_id=$1', [F.kioskA]))).rows[0];
  assert.deepEqual(a, { mode: 'follow_track', program_id: null });
});

test('大会の slug: 予約語は使えず、同じテナントでは大文字小文字違いも重複にする', async () => {
  const ins = (t, slug) => sys((q) => q("INSERT INTO events (tenant_id, slug, title) VALUES ($1,$2,'x')", [t, slug]));
  await assert.rejects(ins(F.tA, 'Admin'), { code: '23514' });
  await assert.rejects(ins(F.tA, 'demoevent004'), { code: '23505' });
  await ins(F.tB, 'demoevent004'); // 別のテナントなら使える
});

test('中継サーバ: テナントに許可されたサーバだけ演目に使え、テナントの既定は 1 つ', async () => {
  await assert.rejects(sys((q) => q('UPDATE programs SET media_server_id=$1 WHERE id=$2', [F.ms2, F.pB])), { code: '23503' });
  await sys((q) => q('UPDATE programs SET media_server_id=$1 WHERE id=$2', [F.ms2, F.pA3]));
  await assert.rejects(
    sys((q) => q('INSERT INTO tenant_media_servers (tenant_id, media_server_id, is_default) VALUES ($1,$2,true)', [F.tB, F.ms2])),
    { code: '23505' },
  );
});

// ---------- ロール・招待・ゲスト・コメント ----------

test('ロール: 有効なメンバーにだけ付き、所属が無効になると外れる', async () => {
  await assert.rejects(
    sys((q) => q("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1,$2,'tenant_admin')", [F.tA, F.uB])),
    { code: '23514' },
  );
  await sys((q) => q("INSERT INTO role_assignments (tenant_id, user_id, role, event_id) VALUES ($1,$2,'event_admin',$3)", [F.tA, F.uC, F.eA]));
  await sys((q) => q("UPDATE tenant_memberships SET status='banned' WHERE tenant_id=$1 AND user_id=$2", [F.tA, F.uC]));
  assert.equal(await sys((q) => val(q('SELECT count(*)::int FROM role_assignments WHERE user_id=$1', [F.uC]))), 0);
  await sys((q) => q("UPDATE tenant_memberships SET status='active' WHERE tenant_id=$1 AND user_id=$2", [F.tA, F.uC]));
});

test('運営スタッフ: 担当は自大会のトラックだけ・同じ担当は重複しない・ロールの形は CHECK で守る', async () => {
  const staff = (event, track = null) => sys((q) => q(`INSERT INTO role_assignments (tenant_id, user_id, role, event_id, track_id)
    VALUES ($1,$2,'event_staff',$3,$4)`, [F.tA, F.uA, event, track]));
  await assert.rejects(staff(F.eA2, F.trA1), { code: '23503' });
  await staff(F.eA); // 全トラック
  await assert.rejects(staff(F.eA), { code: '23505' });
  await staff(F.eA, F.trA2); // トラックを指定した担当は別に持てる
  await assert.rejects(
    sys((q) => q("INSERT INTO role_assignments (tenant_id, user_id, role, event_id, program_id) VALUES ($1,$2,'event_admin',$3,$4)", [F.tA, F.uA, F.eA, F.pA3])),
    { code: '23514' },
  );
});

test('招待: 発表者の招待は大会と演目が要り、参加の招待には付けられない', async () => {
  const ins = (kind, event, program) => sys((q) => q(`INSERT INTO invites (tenant_id, kind, event_id, program_id, token_hash, token_enc, approval_mode, expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,'auto', now() + interval '1 day')`, [F.tA, kind, event, program, crypto.randomBytes(32), Buffer.from('x')]));
  await assert.rejects(ins('presenter', null, null), { code: '23514' });
  await assert.rejects(ins('member', F.eA, null), { code: '23514' });
  await ins('presenter', F.eA, F.pA3);
  await ins('member', null, null);
});

test('ゲスト: 自分の大会の演目にだけ投稿できる', async () => {
  const link = (await sys((q) => q(`INSERT INTO guest_links (tenant_id, event_id, token_hash, token_enc, expires_at)
    VALUES ($1,$2,$3,$4, now() + interval '1 day') RETURNING id`, [F.tA, F.eA, crypto.randomBytes(32), Buffer.from('x')]))).rows[0].id;
  const guest = (await sys((q) => q(`INSERT INTO guests (tenant_id, event_id, guest_link_id, nickname, session_hash, expires_at)
    VALUES ($1,$2,$3,'ゲスト',$4, now() + interval '1 day') RETURNING id`, [F.tA, F.eA, link, crypto.randomBytes(32)]))).rows[0].id;
  const post = (event, program) => sys((q) => q(`INSERT INTO comments (tenant_id, event_id, program_id, author_guest_id, display_name, body)
    VALUES ($1,$2,$3,$4,'ゲスト','こんにちは')`, [F.tA, event, program, guest]));
  await post(F.eA, F.pA3);
  await assert.rejects(post(F.eA2, F.pE2), { code: '23503' });
});

test('コメント: テナント A の文脈で、A の演目には投稿できる', async () => {
  await asA((q) => q(`INSERT INTO comments (tenant_id, event_id, program_id, author_user_id, display_name, body)
    VALUES ($1,$2,$3,$4,'アリス','こんにちは')`, [F.tA, F.eA, F.pA3, F.uA]));
  assert.ok((await asA((q) => val(q('SELECT count(*)::int FROM comments')))) >= 1);
});

// ---------- 利用者・監査ログ ----------

test('メール: 小文字だけを受け付け、重複は許す（検証しないので一意にしない）', async () => {
  await assert.rejects(sys((q) => q("INSERT INTO users (email, nickname) VALUES ('Alice@Example.com','x')")), { code: '23514' });
  await sys((q) => q("INSERT INTO users (email, nickname) VALUES ('alice@example.com','別のアリス')"));
});

test('メール: 本人が書き換えると「IdP で確認済み」が外れる', async () => {
  await sys((q) => q('UPDATE users SET email_idp_verified = true WHERE id=$1', [F.uA]));
  await asA((q) => q("UPDATE users SET email='alice2@example.com' WHERE id=$1", [F.uA]));
  assert.equal(await sys((q) => val(q('SELECT email_idp_verified FROM users WHERE id=$1', [F.uA]))), false);
});

test('監査ログ: アプリは追記だけ。書き換え・削除はできない（掃除はシステムだけ）', async () => {
  await asA((q) => q("INSERT INTO audit_logs (tenant_id, actor_kind, action) VALUES ($1,'user','event.create')", [F.tA]));
  await assert.rejects(asA((q) => q("UPDATE audit_logs SET action='x.y' WHERE tenant_id=$1", [F.tA])), { code: '42501' });
  await assert.rejects(asA((q) => q('DELETE FROM audit_logs WHERE tenant_id=$1', [F.tA])), { code: '42501' });
  assert.ok((await sys((q) => q("DELETE FROM audit_logs WHERE action='event.create'"))).rowCount >= 1);
});

test('監査ログ: テナントを消しても記録は残り、tenant_id だけが NULL になる（ほかの列は所有者でも書き換えられない）', async () => {
  const owner = new (require('pg').Client)({ connectionString: db.ownerUrl });
  await owner.connect();
  try {
    const t = (await owner.query("INSERT INTO tenants (slug, name) VALUES ('gone-tenant', 'Gone') RETURNING id")).rows[0].id;
    await owner.query("INSERT INTO audit_logs (tenant_id, actor_kind, action, details) VALUES ($1, 'cli', 'tenant.create', '{\"a\":1}')", [t]);
    // tenant_id 以外も変える更新は、所有者でも拒否
    await assert.rejects(owner.query("UPDATE audit_logs SET tenant_id = NULL, action = 'x.y' WHERE tenant_id = $1", [t]), /append-only/);
    await owner.query('DELETE FROM tenants WHERE id = $1', [t]);
    const rows = (await owner.query("SELECT tenant_id, action, details FROM audit_logs WHERE action = 'tenant.create' AND details = '{\"a\":1}'")).rows;
    assert.deepEqual(rows, [{ tenant_id: null, action: 'tenant.create', details: { a: 1 } }]);
    await assert.rejects(owner.query("DELETE FROM audit_logs WHERE action = 'tenant.create'"), /append-only/);
  } finally {
    await owner.end();
  }
});

// ---------- 第 2 段階の表（0002） ----------

test('第 2 段階: 通知は自分の分だけが見える', async () => {
  await sys((q) => q("INSERT INTO notifications (user_id, kind) VALUES ($1,'turn_soon'), ($2,'turn_soon')", [F.uA, F.uC]));
  assert.equal(await asA((q) => val(q('SELECT count(*)::int FROM notifications'))), 1);
});
