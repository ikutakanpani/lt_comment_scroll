'use strict';

// ltcs CLI（実 PostgreSQL）。仕様: doc/v2/03_accounts_auth.md §14・§15、05_database.md §10、07_media_servers.md §2・§3
//   CLI は run() を同じプロセスで呼ぶ（入口の配線だけ子プロセスで確かめる）。
//   CLI は Web と別のプロセスなので、開いている画面の切断は PostgreSQL の NOTIFY → Web の bus で届く。

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { io: connect } = require('socket.io-client');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedEvent, signup, login, newUser } = require('../helpers/flows');
const { run } = require('../../src/cli/index');
const { startListener } = require('../../src/services/busBridge');
const { createListenClient } = require('../../src/db/pool');

const SID = '__Host-ltcs_sid';
const authnFactory = () => new SoftAuthenticator();

let env;
let listener;
const sockets = [];

test.before(async () => {
  env = await startTestApp({ socket: true });
  listener = startListener({ connect: () => createListenClient(env.db.systemUrl), bus: env.deps.bus, log: env.deps.log });
  await listener.ready;
});
test.after(async () => {
  for (const s of sockets) s.close();
  await listener?.stop();
  await env?.stop();
});
test.beforeEach(() => env.deps.limiter.reset());

/** CLI を動かす。@returns {Promise<{code: number, out: string, err: string}>} */
async function cli(args, { readSecret, sudoUser = 'admin1' } = {}) {
  const out = [];
  const err = [];
  const code = await run(args, {
    env: {
      DATABASE_SYSTEM_URL: env.db.systemUrl, DATABASE_OWNER_URL: env.db.ownerUrl,
      LTCS_MASTER_KEY: env.masterKey, PUBLIC_ORIGIN: ORIGIN, SUDO_USER: sudoUser,
    },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    readSecret,
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const tokenOf = (url) => url.trim().split('\n')[0].split('/').pop();

function openSocket(client) {
  const socket = connect(env.base, {
    transports: ['websocket'], reconnection: false, forceNew: true,
    extraHeaders: { origin: ORIGIN, cookie: `${SID}=${client.cookie(SID)}` },
  });
  sockets.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

function disconnected(socket, ms = 3000) {
  return new Promise((resolve) => {
    if (!socket.connected) return resolve(true);
    const t = setTimeout(() => resolve(false), ms);
    socket.once('disconnect', () => {
      clearTimeout(t);
      resolve(true);
    });
    return undefined;
  });
}

test('初期構築（[03] §15）: テナント → 招待 → 登録 → 昇格 → テナント管理者', async () => {
  const t = await cli(['tenant', 'create', '--slug', 'demo', '--name', 'Demo']);
  assert.equal(t.code, 0, t.err);
  assert.match(t.out, /テナントを作りました: demo（Demo）/);
  const inv = await cli(['invite', 'create', '--tenant', 'demo', '--approval', 'auto', '--expires', '1d', '--max-uses', '1']);
  assert.equal(inv.code, 0, inv.err);
  assert.match(inv.out, /^https:\/\/lt\.example\.test\/invite\/[A-Za-z0-9_-]{43}\n/);
  assert.match(inv.out, /承認: 自動・期限: .*・回数: 1/);

  const c = env.client();
  const { userId, res } = await signup(c, authnFactory(), { token: tokenOf(inv.out), email: 'owner@example.com', nickname: '管理人' });
  assert.equal(res.status, 201);
  // 回数を使い切ったので 2 人目は使えない
  assert.equal((await env.client().get(`/api/invites/${tokenOf(inv.out)}`)).status, 404);

  const p = await cli(['user', 'promote', 'Owner@Example.com']);
  assert.equal(p.code, 0, p.err);
  assert.match(p.out, /サーバ管理者に昇格しました: 管理人/);
  assert.match((await cli(['user', 'promote', userId])).out, /すでにサーバ管理者です/);
  const a = await cli(['tenant', 'add-admin', 'demo', 'owner@example.com']);
  assert.equal(a.code, 0, a.err);
  assert.match(a.out, /テナント管理者に指名しました/);
  assert.match((await cli(['tenant', 'add-admin', 'demo', userId])).out, /すでにテナント管理者です/);

  const me = await c.get('/api/me');
  assert.equal(me.body.user.isServerAdmin, true);
  assert.ok(me.body.permissions.sys.includes('sys.settings'));
  assert.ok(me.body.permissions.tenants.demo.includes('tenant.members'));

  const audit = (await env.su.query("SELECT action, actor_kind, actor_label FROM audit_logs WHERE actor_kind = 'cli' ORDER BY id")).rows;
  assert.deepEqual(audit.map((x) => x.action), ['tenant.create', 'invite.create', 'user.promote', 'role.grant']);
  assert.ok(audit.every((x) => x.actor_label === 'admin1'));
});

test('使い方の誤りは終了コード 2・失敗は 1', async () => {
  assert.equal((await cli([])).code, 2);
  assert.equal((await cli(['help'])).code, 0);
  assert.equal((await cli(['nope'])).code, 2);
  assert.equal((await cli(['tenant', 'create', '--slug', 'Bad Slug', '--name', 'x'])).code, 2);
  assert.equal((await cli(['tenant', 'create', '--slug', 'okslug'])).code, 2);
  assert.equal((await cli(['tenant', 'create', '--slug', 'okslug', '--name', 'x', '--unknown'])).code, 2);
  const dup = await cli(['tenant', 'create', '--slug', 'demo', '--name', 'again']);
  assert.equal(dup.code, 1);
  assert.match(dup.err, /すでに使われています/);
  assert.equal((await cli(['tenant', 'suspend', 'missing-tenant'])).code, 1);
  assert.equal((await cli(['user', 'promote', 'not-an-id'])).code, 2);
  assert.equal((await cli(['user', 'promote', 'nobody@example.com'])).code, 1);
  assert.equal((await cli(['invite', 'create', '--tenant', 'demo', '--expires', '200d'])).code, 1); // 最長 180 日
  assert.equal((await cli(['invite', 'create', '--tenant', 'demo', '--expires', '3w'])).code, 2);
  assert.equal((await cli(['invite', 'create', '--tenant', 'demo', '--max-uses', '0'])).code, 2);
  assert.equal((await cli(['invite', 'create', '--tenant', 'demo', '--approval', 'maybe'])).code, 2);
  // 既定は承認制・14 日
  const d = await cli(['invite', 'create', '--tenant', 'demo', '--label', '既定']);
  assert.equal(d.code, 0);
  assert.match(d.out, /承認: 承認制/);
  assert.equal((await env.client().get(`/api/invites/${tokenOf(d.out)}`)).body.approval, 'manual');
});

test('メールアドレスが複数のアカウントに当たったら、一覧を出して止まる（終了コード 3）', async () => {
  const tid = (await env.su.query("SELECT id FROM tenants WHERE slug = 'demo'")).rows[0].id;
  const a = await newUser(env, authnFactory, { tenantId: tid, email: 'same@example.com', nickname: '一人目' });
  const b = await newUser(env, authnFactory, { tenantId: tid, email: 'same@example.com', nickname: '二人目' });
  const r = await cli(['user', 'disable', 'same@example.com']);
  assert.equal(r.code, 3);
  assert.ok(r.err.includes(a.userId) && r.err.includes(b.userId));
  assert.match(r.err, /ID で指定し直して/);
  const list = await cli(['user', 'list', '--email', 'SAME@']);
  assert.equal(list.code, 0);
  assert.match(list.out, /2 件/);
  assert.match(list.out, /demo:active/);
  assert.match(list.out, /確認していません/);
  // LIKE の特殊文字はそのまま文字として探す
  assert.match((await cli(['user', 'list', '--email', '%'])).out, /^.*\n0 件/s);
  assert.match((await cli(['user', 'list', '--tenant', 'demo'])).out, /件/);
});

test('サーバ管理者の解除: 最後の 1 人は不可', async () => {
  const solo = (await env.su.query("SELECT id FROM users WHERE is_server_admin")).rows;
  assert.equal(solo.length, 1);
  const r = await cli(['user', 'demote', solo[0].id]);
  assert.equal(r.code, 1);
  assert.match(r.err, /最後のサーバ管理者/);
  const tid = (await env.su.query("SELECT id FROM tenants WHERE slug = 'demo'")).rows[0].id;
  const second = await newUser(env, authnFactory, { tenantId: tid, email: 'second-admin@example.com', nickname: '二人目の管理者' });
  assert.equal((await cli(['user', 'promote', second.userId])).code, 0);
  assert.equal((await cli(['user', 'demote', second.userId])).code, 0);
  assert.match((await cli(['user', 'demote', second.userId])).out, /サーバ管理者ではありません/);
});

test('停止: セッションを失効し、開いている画面も切れる（別プロセスからの知らせ）。再開でログインできる', async () => {
  const tid = (await env.su.query("SELECT id FROM tenants WHERE slug = 'demo'")).rows[0].id;
  const u = await newUser(env, authnFactory, { tenantId: tid, email: 'stop@example.com', nickname: '停止される人' });
  const socket = await openSocket(u.client);
  const gone = disconnected(socket);
  const r = await cli(['user', 'disable', u.userId]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /セッション 1 件を失効/);
  assert.equal(await gone, true);
  assert.equal((await u.client.get('/api/me')).status, 401);
  assert.equal((await login(u.client, u.authn)).status, 403);
  assert.match((await cli(['user', 'disable', u.userId])).out, /すでに停止しています/);
  assert.equal((await cli(['user', 'enable', u.userId])).code, 0);
  assert.equal((await login(u.client, u.authn)).status, 200);
  // 有効なサーバ管理者が 1 人だけなら、その人は停止できない
  const admin = (await env.su.query('SELECT id FROM users WHERE is_server_admin')).rows[0].id;
  assert.equal((await cli(['user', 'disable', admin])).code, 1);
});

test('セッションの失効・回復リンク', async () => {
  const tid = (await env.su.query("SELECT id FROM tenants WHERE slug = 'demo'")).rows[0].id;
  const u = await newUser(env, authnFactory, { tenantId: tid, email: 'rev@example.com', nickname: '失効' });
  const socket = await openSocket(u.client);
  const gone = disconnected(socket);
  const r = await cli(['session', 'revoke', 'rev@example.com']);
  assert.equal(r.code, 0, r.err);
  assert.equal(await gone, true);
  assert.equal((await u.client.get('/api/me')).status, 401);

  const first = await cli(['user', 'recovery-link', u.userId]);
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /^https:\/\/lt\.example\.test\/recover\/[A-Za-z0-9_-]{43}\n対象: 失効/);
  assert.match(first.err, /本人であることを確かめて/);
  const second = await cli(['user', 'recovery-link', u.userId]);
  assert.equal((await env.client().post('/api/auth/recovery/options', { token: tokenOf(first.out) })).status, 404);
  const o = await env.client().post('/api/auth/recovery/options', { token: tokenOf(second.out) });
  assert.equal(o.status, 200);
  assert.equal(o.body.account.nickname, '失効');
});

test('テナント管理者の指名: 参加禁止の人は --force が要る', async () => {
  const tid = (await env.su.query("SELECT id FROM tenants WHERE slug = 'demo'")).rows[0].id;
  const u = await newUser(env, authnFactory, { tenantId: tid, email: 'banned@example.com', nickname: '禁止' });
  await env.su.query("UPDATE tenant_memberships SET status = 'banned' WHERE user_id = $1", [u.userId]);
  const r = await cli(['tenant', 'add-admin', 'demo', u.userId]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--force/);
  const f = await cli(['tenant', 'add-admin', 'demo', u.userId, '--force']);
  assert.equal(f.code, 0, f.err);
  assert.match(f.out, /有効なメンバーとして加えました/);
  const m = (await env.su.query('SELECT status FROM tenant_memberships WHERE user_id = $1', [u.userId])).rows[0];
  assert.equal(m.status, 'active');
  // メンバーでない人は有効なメンバーとして加える
  const t2 = await cli(['tenant', 'create', '--slug', 'second', '--name', 'Second']);
  assert.equal(t2.code, 0);
  assert.equal((await cli(['tenant', 'add-admin', 'second', u.userId])).code, 0);
  const actions = (await env.su.query("SELECT action, details FROM audit_logs WHERE target_id = $1 AND actor_kind = 'cli' ORDER BY id", [u.userId])).rows;
  assert.deepEqual(actions.map((x) => x.action), ['member.add', 'role.grant', 'member.add', 'role.grant']);
  assert.equal(actions[0].details.previousStatus, 'banned');
  assert.equal(actions[2].details.previousStatus, null);
});

test('テナントの停止・再開・削除（開いている画面も切れる）', async () => {
  const c = await cli(['tenant', 'create', '--slug', 'tmp-tenant', '--name', '一時']);
  assert.equal(c.code, 0);
  const tid = (await env.su.query("SELECT id FROM tenants WHERE slug = 'tmp-tenant'")).rows[0].id;
  const ev = await seedEvent(env, tid, { slug: 'tmp-ev' });
  // ホームの中継サーバを持つ NanoKVM・IoT 番号を持つ発表者モニターも消える
  await env.su.query('INSERT INTO tenant_iot_numbers (tenant_id, iot_number) VALUES ($1, 77)', [tid]);
  await env.su.query(
    `INSERT INTO devices (tenant_id, code, kind, io_class, name, media_server_id) VALUES ($1, 'tmp-kvm', 'nanokvm', 'input', 'KVM', $2)`,
    [tid, env.mediaServerId],
  );
  await env.su.query(
    `INSERT INTO devices (tenant_id, code, kind, io_class, name, iot_number) VALUES ($1, 'tmp-lcd', 'lcd', 'output', 'LCD', 77)`, [tid],
  );
  const u = await newUser(env, authnFactory, { tenantId: tid, email: 'tmp@example.com', nickname: '一時の人' });
  const socket = await openSocket(u.client);
  const gone = disconnected(socket);
  assert.equal((await cli(['tenant', 'suspend', 'tmp-tenant'])).code, 0);
  assert.equal(await gone, true);
  const list = await cli(['tenant', 'list']);
  assert.match(list.out, /tmp-tenant\s+一時\s+停止中/);
  assert.match((await cli(['tenant', 'suspend', 'tmp-tenant'])).out, /すでに停止しています/);
  assert.equal((await cli(['tenant', 'resume', 'tmp-tenant'])).code, 0);

  const s2 = await openSocket(u.client);
  const gone2 = disconnected(s2);
  const noConfirm = await cli(['tenant', 'delete', 'tmp-tenant']);
  assert.equal(noConfirm.code, 2);
  assert.match(noConfirm.err, /--confirm tmp-tenant/);
  assert.equal((await cli(['tenant', 'delete', 'tmp-tenant', '--confirm', 'other'])).code, 2);
  { const del = await cli(['tenant', 'delete', 'tmp-tenant', '--confirm', 'tmp-tenant']); assert.equal(del.code, 0, del.err); }
  assert.equal(await gone2, true);
  for (const [table, col] of [['tenants', 'id'], ['events', 'tenant_id'], ['tenant_memberships', 'tenant_id'], ['devices', 'tenant_id'],
    ['tenant_media_servers', 'tenant_id'], ['tenant_iot_numbers', 'tenant_id']]) {
    assert.equal((await env.su.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${col} = $1`, [tid])).rows[0].n, 0, table);
  }
  assert.equal((await env.su.query('SELECT count(*)::int AS n FROM programs WHERE id = $1', [ev.programId])).rows[0].n, 0);
  // アカウントは残る
  assert.equal((await env.su.query('SELECT count(*)::int AS n FROM users WHERE id = $1', [u.userId])).rows[0].n, 1);
  const audit = (await env.su.query("SELECT tenant_id, details FROM audit_logs WHERE action = 'tenant.delete'")).rows;
  assert.deepEqual(audit, [{ tenant_id: null, details: { slug: 'tmp-tenant', name: '一時' } }]);
});

/** 偽の LiveKit（RoomService の ListRooms だけ）。署名（HS256・iss＝API Key）を確かめる。 */
async function fakeLiveKit(apiKey, secret) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const auth = String(req.headers.authorization || '').replace(/^Bearer /, '');
    const [h, p, sig] = auth.split('.');
    const good = sig && crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url') === sig;
    const claims = good ? JSON.parse(Buffer.from(p, 'base64url').toString()) : null;
    seen.push({ path: req.url, good, iss: claims?.iss, roomList: claims?.video?.roomList });
    if (!good || claims.iss !== apiKey) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'unauthenticated', msg: 'invalid token' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ rooms: [{ name: 'lt-a' }, { name: 'lt-b' }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((r) => server.close(r)) };
}

test('中継サーバ: 登録（秘密は表示・平文保存しない）・一覧・疎通確認・テナントへの許可と既定', async () => {
  const secret = 'S3cr3t-livekit-api-secret-0123456789';
  const lk = await fakeLiveKit('key-lk1', secret);
  try {
    const add = await cli(['media-server', 'add', '--name', 'LK1', '--url', 'wss://webrtc.example.test', '--api-url', lk.url, '--api-key', 'key-lk1'],
      { readSecret: async () => secret });
    assert.equal(add.code, 0, add.err);
    assert.match(add.out, /登録しました: LK1/);
    const row = (await env.su.query("SELECT api_secret_enc, api_url FROM media_servers WHERE name = 'LK1'")).rows[0];
    assert.ok(!row.api_secret_enc.includes(Buffer.from(secret)));
    assert.equal(row.api_url, lk.url);
    const dup = await cli(['media-server', 'add', '--name', 'LK1', '--url', 'wss://x.example.test', '--api-key', 'key-x'], { readSecret: async () => secret });
    assert.equal(dup.code, 1);
    const short = await cli(['media-server', 'add', '--name', 'VM9', '--url', 'wss://x.example.test', '--api-key', 'key-9'], { readSecret: async () => 'short' });
    assert.equal(short.code, 1);
    assert.match(short.err, /apiSecret/);

    const t = await cli(['media-server', 'test', 'LK1']);
    assert.equal(t.code, 0, t.err);
    assert.match(t.out, /つながりました: LK1.*部屋 2 件/);
    assert.deepEqual(lk.seen.at(-1), { path: '/twirp/livekit.RoomService/ListRooms', good: true, iss: 'key-lk1', roomList: true });

    // 2 台目（API の URL は接続 URL から読み替え）。つながらなければ終了コード 1
    const add2 = await cli(['media-server', 'add', '--name', 'LK2', '--url', 'wss://127.0.0.1:1', '--api-key', 'key-lk2'], { readSecret: async () => secret });
    assert.equal(add2.code, 0, add2.err);
    assert.equal((await env.su.query("SELECT api_url FROM media_servers WHERE name = 'LK2'")).rows[0].api_url, 'https://127.0.0.1:1');
    const bad = await cli(['media-server', 'test', 'LK2']);
    assert.equal(bad.code, 1);
    assert.match(bad.err, /つながりません: LK2/);

    assert.equal((await cli(['media-server', 'allow', 'LK1', '--tenant', 'demo', '--default'])).code, 0);
    assert.equal((await cli(['media-server', 'allow', 'LK2', '--tenant', 'demo'])).code, 0);
    let tms = (await env.su.query("SELECT m.name, tm.is_default FROM tenant_media_servers tm JOIN media_servers m ON m.id = tm.media_server_id JOIN tenants t ON t.id = tm.tenant_id WHERE t.slug = 'demo' ORDER BY m.name")).rows;
    assert.deepEqual(tms, [{ name: 'LK1', is_default: true }, { name: 'LK2', is_default: false }]);
    // 既定を変えると、テナントの既定に従っているトラックの演目も一緒に移る（07 §4）
    const idOf = async (sql, params) => (await env.su.query(sql, params)).rows[0].id;
    const demo = await idOf("SELECT id FROM tenants WHERE slug = 'demo'");
    const lk1 = await idOf("SELECT id FROM media_servers WHERE name = 'LK1'");
    const evId = await idOf("INSERT INTO events (tenant_id, slug, title) VALUES ($1, 'cli-move', '既定に従う大会') RETURNING id", [demo]);
    const trId = await idOf("INSERT INTO tracks (tenant_id, event_id, slug, name) VALUES ($1, $2, 'main', 'メイン') RETURNING id", [demo, evId]);
    const prId = await idOf("INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id) VALUES ($1, $2, $3, '演目', $4) RETURNING id", [demo, evId, trId, lk1]);
    const def = await cli(['media-server', 'allow', 'LK2', '--tenant', 'demo', '--default']);
    assert.equal(def.code, 0);
    assert.match(def.out, /演目 1 件を LK2 へ移しました/);
    assert.equal((await env.su.query('SELECT m.name FROM programs p JOIN media_servers m ON m.id = p.media_server_id WHERE p.id = $1', [prId])).rows[0].name, 'LK2');
    await env.su.query('DELETE FROM events WHERE id = $1', [evId]);
    tms =(await env.su.query("SELECT m.name, tm.is_default FROM tenant_media_servers tm JOIN media_servers m ON m.id = tm.media_server_id JOIN tenants t ON t.id = tm.tenant_id WHERE t.slug = 'demo' ORDER BY m.name")).rows;
    assert.deepEqual(tms, [{ name: 'LK1', is_default: false }, { name: 'LK2', is_default: true }]);

    const list = await cli(['media-server', 'list']);
    assert.equal(list.code, 0);
    assert.match(list.out, /LK1 .*key-lk1\s+使用中\s+demo\s/);
    assert.match(list.out, /LK2 .*demo\*/);
    assert.ok(!list.out.includes(secret));
    // 縮小変換のサービスキー（表示は 1 回）。動いている Web のプロセスの台帳にも NOTIFY（media_servers.changed）で届く
    const pk = await cli(['media-server', 'preview-key', 'LK1']);
    assert.equal(pk.code, 0, pk.err);
    const key = pk.out.split('\n')[1].trim();
    assert.match(key, /^[A-Za-z0-9_-]{43}$/);
    const hash = (await env.su.query("SELECT preview_key_hash FROM media_servers WHERE name = 'LK1'")).rows[0].preview_key_hash;
    assert.deepEqual(hash, crypto.createHash('sha256').update(key).digest());
    let jobs = 0;
    for (let i = 0; i < 40 && jobs !== 200; i += 1) {
      jobs = (await env.client().post('/api/livekit/preview-jobs', {}, { csrf: false, headers: { authorization: `Bearer ${key}` } })).status;
      if (jobs !== 200) await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(jobs, 200, '発行したキーで変換のジョブを聞ける');
    assert.equal((await cli(['media-server', 'preview-key', 'nope'])).code, 1);
    assert.equal((await cli(['media-server', 'test', 'nope'])).code, 1);
    assert.equal((await cli(['media-server', 'add', '--name', 'x'])).code, 2);
  } finally {
    await lk.close();
  }
});

test('期限切れの掃除: 試し（変更なし）→ 本番。保持期間の境目の前後', async () => {
  const tid = (await env.su.query("SELECT id FROM tenants WHERE slug = 'demo'")).rows[0].id;
  const uid = (await env.su.query("SELECT id FROM users WHERE email = 'owner@example.com'")).rows[0].id;
  const q = (text, params) => env.su.query(text, params);
  const hash = () => crypto.randomBytes(32);
  // セッション: 期限切れ 8 日（消す）・6 日（残す）
  await q("INSERT INTO sessions (token_hash, user_id, auth_method, expires_at) VALUES ($1, $2, 'passkey', now() - interval '8 days')", [hash(), uid]);
  await q("INSERT INTO sessions (token_hash, user_id, auth_method, expires_at) VALUES ($1, $2, 'passkey', now() - interval '6 days')", [hash(), uid]);
  await q("INSERT INTO auth_flows (kind, payload, expires_at) VALUES ('passkey_login', '{}', now() - interval '1 minute')");
  await q("INSERT INTO recovery_tokens (user_id, token_hash, issued_via, expires_at, used_at) VALUES ($1, $2, 'cli', now() - interval '40 days', now() - interval '31 days')", [uid, hash()]);
  // 所属: 申請中 91 日 → 却下、却下 91 日 → 削除
  const pend = await newUser(env, authnFactory, { tenantId: tid, email: 'old-pending@example.com', nickname: '古い申請', approvalMode: 'manual' });
  await q("UPDATE tenant_memberships SET requested_at = now() - interval '91 days' WHERE user_id = $1", [pend.userId]);
  const rej = await newUser(env, authnFactory, { tenantId: tid, email: 'old-rejected@example.com', nickname: '古い却下', approvalMode: 'manual' });
  await q("UPDATE tenant_memberships SET status = 'rejected', decided_at = now() - interval '91 days' WHERE user_id = $1", [rej.userId]);
  // 監査ログ: 2 年前（消す）・100 日前（IP を消す）
  await q("INSERT INTO audit_logs (at, actor_kind, action, ip) VALUES (now() - interval '2 years', 'system', 'test.old', '192.0.2.1')");
  await q("INSERT INTO audit_logs (at, actor_kind, action, ip) VALUES (now() - interval '100 days', 'system', 'test.mid', '192.0.2.2')");
  await q("INSERT INTO notifications (user_id, kind, read_at) VALUES ($1, 'recovery_used', now() - interval '91 days')", [uid]);

  const before = (await q('SELECT count(*)::int AS n FROM sessions')).rows[0].n;
  const dry = await cli(['purge', '--dry-run']);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /^（試し・変更なし）memberships_expired=1 sessions=1 auth_flows=\d+ recovery_tokens=1 device_sessions=0 memberships_rejected=1 /);
  assert.equal((await q('SELECT count(*)::int AS n FROM sessions')).rows[0].n, before);

  const real = await cli(['purge'], { sudoUser: 'root' });
  assert.equal(real.code, 0, real.err);
  assert.match(real.out, /memberships_expired=1 sessions=1 .*audit_logs=1 audit_logs_ip=1 notifications=1 push_subscriptions=0/);
  assert.equal((await q('SELECT count(*)::int AS n FROM sessions')).rows[0].n, before - 1);
  assert.equal((await q("SELECT count(*)::int AS n FROM auth_flows WHERE expires_at < now()")).rows[0].n, 0);
  assert.equal((await q('SELECT status FROM tenant_memberships WHERE user_id = $1', [pend.userId])).rows[0].status, 'rejected');
  assert.equal((await q('SELECT count(*)::int AS n FROM tenant_memberships WHERE user_id = $1', [rej.userId])).rows[0].n, 0);
  assert.equal((await q("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'test.old'")).rows[0].n, 0);
  assert.equal((await q("SELECT ip FROM audit_logs WHERE action = 'test.mid'")).rows[0].ip, null);
  const recorded = (await q("SELECT action, actor_kind, actor_label FROM audit_logs WHERE action IN ('member.auto_reject', 'system.purge') ORDER BY id")).rows;
  assert.deepEqual(recorded, [
    { action: 'member.auto_reject', actor_kind: 'system', actor_label: 'purge' },
    { action: 'system.purge', actor_kind: 'system', actor_label: 'purge' },
  ]);
});

test('監査ログを見る: テナント・操作で絞り込み', async () => {
  const all = await cli(['audit', 'tail', '--limit', '500']);
  assert.equal(all.code, 0);
  assert.match(all.out, /^日時\s+テナント\s+実行者\s+操作/);
  const t = await cli(['audit', 'tail', '--tenant', 'demo', '--action', 'role.']);
  const lines = t.out.split('\n').slice(1);
  assert.ok(lines.length >= 1);
  assert.ok(lines.every((l) => /demo\s+cli:admin1\s+role\.grant/.test(l)), t.out);
  assert.equal((await cli(['audit', 'tail', '--tenant', 'nope-tenant'])).code, 1);
});

test('入口（子プロセス）: 引数なしは終了コード 2、DB に接続して一覧', () => {
  const entry = path.join(__dirname, '..', '..', 'src', 'cli.js');
  const none = spawnSync(process.execPath, [entry], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(none.status, 2);
  assert.match(none.stderr, /使い方: sudo ltcs/);
  const list = spawnSync(process.execPath, [entry, 'tenant', 'list'], {
    encoding: 'utf8', env: { PATH: process.env.PATH, DATABASE_SYSTEM_URL: env.db.systemUrl },
  });
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /demo\s+Demo\s+有効/);
});
