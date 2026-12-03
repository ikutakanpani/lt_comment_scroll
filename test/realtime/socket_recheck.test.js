'use strict';

// 開いている Socket の照合（定期）と、1 つの主体が同時に開ける接続の数の上限。2026-12-01 の点検。
// 仕様: doc/v2/03_accounts_auth.md §10・§13、06_api_realtime.md §4.1
//   切断の知らせ（bus）が届かなかった・そもそも知らせの無い変化（セッションの期限・デバイスのセッションの 24 時間）も、
//   開いている接続を一定の間隔で DB と照合して切る。ここでは DB を直接書き換えて（知らせを出さずに）確かめる。

const test = require('node:test');
const assert = require('node:assert/strict');
const { io: connect } = require('socket.io-client');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { createGuestLink } = require('../../src/auth/guests');
const { createDeviceKeys } = require('../../src/auth/deviceKeys');

const authnFactory = () => new SoftAuthenticator();
const SID = '__Host-ltcs_sid';
const GID = '__Host-ltcs_gid';
const DID = '__Host-ltcs_did';
const MAX = 4; // この試験での、主体ごとの接続の数の上限

let env;
let tA;
let ev;
let seq = 0;
const sockets = [];

test.before(async () => {
  // 照合は 300 ミリ秒ごと（本番の既定は 60 秒）
  env = await startTestApp({ socket: true, socketAuthOpts: { recheckMs: 300, maxPerPrincipal: MAX } });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'ev-r' });
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});
test.beforeEach(() => env.deps.limiter.reset());

/** 接続する。切られた理由（session:ended）と切断は、取りこぼさないよう最初から待ち受ける。 */
function open(cookies) {
  const cookie = Object.entries(cookies).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');
  const socket = connect(env.base, { transports: ['websocket'], extraHeaders: { cookie, origin: ORIGIN }, reconnection: false, forceNew: true });
  sockets.push(socket);
  const state = { socket, error: null, reason: null };
  socket.on('session:ended', (p) => { state.reason = p && p.reason; });
  return new Promise((resolve) => {
    socket.once('connect', () => resolve(state));
    socket.once('connect_error', (e) => resolve({ ...state, error: e.message }));
  });
}

/** 切られるのを待って、理由（session:ended の reason）を返す。ms 以内に切られなければ null。 */
async function endedReason(state, ms = 3000) {
  const until = Date.now() + ms;
  while (state.socket.connected && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  return state.socket.connected ? null : state.reason;
}

const user = (nickname) => {
  seq += 1;
  return newUser(env, authnFactory, { tenantId: tA, email: `r${seq}@example.com`, nickname });
};

async function guest(nickname, tenantId = tA, eventId = ev.eventId) {
  const { token } = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId, eventId });
  const client = env.client();
  const r = await client.post(`/api/guest-links/${token}/join`, { nickname, acceptTerms: true });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return client;
}

/** キオスクのデバイスと、そのセッション（Cookie の値）。 */
async function kiosk(name, tenantId = tA) {
  seq += 1;
  const id = (await env.su.query(
    "INSERT INTO devices (tenant_id, code, kind, io_class, name) VALUES ($1, $2, 'kiosk', 'output', $3) RETURNING id",
    [tenantId, `k-recheck-${seq}`, name],
  )).rows[0].id;
  const { token } = await createDeviceKeys(env.deps.pools).createSession({ deviceId: id, tenantId });
  return { id, token };
}

test('期限の切れたセッションの接続は、照合で切れる（利用者・デバイス・ゲスト）', async () => {
  const u = await user('期限');
  const k = await kiosk('期限のキオスク');
  const g = await guest('期限のゲスト');
  const keep = await user('残る人');
  const su = await open({ [SID]: u.client.cookie(SID) });
  const sk = await open({ [DID]: k.token });
  const sg = await open({ [GID]: g.cookie(GID) });
  const sKeep = await open({ [SID]: keep.client.cookie(SID) });
  assert.deepEqual([su.error, sk.error, sg.error, sKeep.error], [null, null, null, null]);

  // HTTP は期限で 401 になる。Socket は接続した時の主体のまま残っていた（利用者: 無操作 30 日・最長 90 日。デバイス: 24 時間）
  await env.su.query("UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = $1", [u.userId]);
  assert.equal(await endedReason(su), 'session_expired');
  await env.su.query("UPDATE device_sessions SET expires_at = now() - interval '1 second' WHERE device_id = $1", [k.id]);
  assert.equal(await endedReason(sk), 'device_session_expired');
  // ゲストの期限は接続のときにタイマーを掛けているが、後から短くされた期限も照合で効く
  await env.su.query("UPDATE guests SET expires_at = now() - interval '1 second' WHERE nickname = '期限のゲスト'");
  assert.equal(await endedReason(sg), 'guest_expired');

  assert.ok(sKeep.socket.connected, '変わりのない接続は切らない');
  for (const cookies of [{ [SID]: u.client.cookie(SID) }, { [DID]: k.token }, { [GID]: g.cookie(GID) }]) {
    assert.equal((await open(cookies)).error, 'UNAUTHENTICATED');
  }
});

test('知らせの届かなかった失効・停止・所属やロールの変更も、照合で切れる', async () => {
  const revoked = await user('失効');
  const disabled = await user('停止');
  const promoted = await user('ロール');
  const banned = await user('所属');
  const keep = await user('残る人 2');
  const g = await guest('失効のゲスト');
  const k = await kiosk('無効のキオスク');
  const s = {};
  for (const [name, u] of Object.entries({ revoked, disabled, promoted, banned, keep })) s[name] = await open({ [SID]: u.client.cookie(SID) });
  s.guest = await open({ [GID]: g.cookie(GID) });
  s.kiosk = await open({ [DID]: k.token });
  for (const x of Object.values(s)) assert.equal(x.error, null);

  // どれも DB を直接書き換える（bus の知らせは出ない。CLI からの知らせ（LISTEN/NOTIFY）を取りこぼしたときと同じ）
  await env.su.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1', [revoked.userId]);
  await env.su.query("UPDATE users SET status = 'disabled' WHERE id = $1", [disabled.userId]);
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, promoted.userId]);
  await env.su.query("UPDATE tenant_memberships SET status = 'banned' WHERE user_id = $1", [banned.userId]);
  await env.su.query("UPDATE guests SET revoked_at = now() WHERE nickname = '失効のゲスト'");
  await env.su.query("UPDATE devices SET status = 'disabled' WHERE id = $1", [k.id]);

  assert.equal(await endedReason(s.revoked), 'session_revoked');
  assert.equal(await endedReason(s.disabled), 'user_disabled');
  assert.equal(await endedReason(s.promoted), 'roles_changed');
  assert.equal(await endedReason(s.banned), 'membership_changed');
  assert.equal(await endedReason(s.guest), 'guest_revoked');
  assert.equal(await endedReason(s.kiosk), 'device_changed');
  assert.ok(s.keep.socket.connected, '変わりのない接続は切らない');
  // 権限だけが変わった人は、つなぎ直すと新しい権限で読み直す（知らせで切られたときと同じ）
  const again = await open({ [SID]: promoted.client.cookie(SID) });
  assert.equal(again.error, null);
  const roles = env.io.sockets.sockets.get(again.socket.id).data.principals[0].roles;
  assert.deepEqual(roles.map((r) => r.role), ['tenant_admin']);
  await env.socketAuth.recheck();
  assert.ok(again.socket.connected, '読み直した後は切らない');
});

test('テナントの停止（知らせなし）: メンバー・ゲスト・デバイスの接続が照合で切れ、メンバーはつなぎ直せる', async () => {
  const tS = await seedTenant(env, 'stopped', 'Stopped');
  const evS = await seedEvent(env, tS, { slug: 'ev-stop' });
  seq += 1;
  const m = await newUser(env, authnFactory, { tenantId: tS, email: `r${seq}@example.com`, nickname: '停止のメンバー' });
  const g = await guest('停止のゲスト', tS, evS.eventId);
  const k = await kiosk('停止のキオスク', tS);
  const sm = await open({ [SID]: m.client.cookie(SID) });
  const sg = await open({ [GID]: g.cookie(GID) });
  const sk = await open({ [DID]: k.token });
  assert.deepEqual([sm.error, sg.error, sk.error], [null, null, null]);
  await env.su.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [tS]);
  assert.equal(await endedReason(sm), 'tenant_suspended');
  assert.equal(await endedReason(sg), 'tenant_suspended');
  assert.equal(await endedReason(sk), 'tenant_suspended');
  // メンバーはログインのままなので、つなぎ直せる（操作はテナントの状態で断られる）。停止のままでも切られ続けない
  const again = await open({ [SID]: m.client.cookie(SID) });
  assert.equal(again.error, null);
  await env.socketAuth.recheck();
  await env.socketAuth.recheck();
  assert.ok(again.socket.connected);
  assert.equal((await open({ [GID]: g.cookie(GID) })).error, 'UNAUTHENTICATED');
});

test('照合の DB の問い合わせは、接続の数によらず主体の種類ごとに 1 回', async () => {
  for (const s of sockets.splice(0)) s.close();
  for (let i = 0; i < 100 && env.io.sockets.sockets.size > 0; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(env.io.sockets.sockets.size, 0);
  const users = [await user('数 1'), await user('数 2'), await user('数 3')];
  const g = await guest('数のゲスト');
  const k = await kiosk('数のキオスク');
  const opened = [];
  for (const u of users) for (let i = 0; i < 3; i += 1) opened.push(await open({ [SID]: u.client.cookie(SID) }));
  opened.push(await open({ [GID]: g.cookie(GID) }), await open({ [GID]: g.cookie(GID) }), await open({ [DID]: k.token }));
  for (const x of opened) assert.equal(x.error, null);
  assert.deepEqual(await env.socketAuth.recheck(), { checked: 12, kicked: 0, queries: 3 });
  for (const x of opened) assert.ok(x.socket.connected);
});

test('1 つの主体が同時に開ける接続の数には上限がある（ほかの人の接続は妨げない）', async () => {
  const u = await user('多い人');
  const other = await user('ふつうの人');
  const mine = [];
  for (let i = 0; i < MAX; i += 1) mine.push(await open({ [SID]: u.client.cookie(SID) }));
  assert.deepEqual(mine.map((x) => x.error), Array(MAX).fill(null));
  assert.equal((await open({ [SID]: u.client.cookie(SID) })).error, 'TOO_MANY_CONNECTIONS');
  assert.equal((await open({ [SID]: other.client.cookie(SID) })).error, null);
  // 1 つ閉じれば、また開ける
  const closedId = mine[0].socket.id;
  mine[0].socket.close();
  for (let i = 0; i < 100 && env.io.sockets.sockets.has(closedId); i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal((await open({ [SID]: u.client.cookie(SID) })).error, null);

  // 同時に開いても（認証の途中の接続は数えられないので、つながった後にも確かめる）上限を超えて残らない
  const g = await guest('多いゲスト');
  const burst = await Promise.all(Array.from({ length: MAX + 4 }, () => open({ [GID]: g.cookie(GID) })));
  const alive = () => burst.filter((x) => x.socket.connected).length;
  for (let i = 0; i < 100 && alive() > MAX; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(alive(), MAX);
  // 切った接続は、ルームの台帳にも残らない
  await new Promise((r) => setTimeout(r, 50));
  const link = env.io.sockets.sockets.get(burst.find((x) => x.socket.connected).socket.id).data.guest.guestLinkId;
  assert.equal(env.io.sockets.adapter.rooms.get(`guestlink:${link}`).size, MAX);
  assert.equal(env.io.sockets.adapter.sids.size, env.io.sockets.sockets.size);
  for (const x of burst.filter((y) => !y.socket.connected)) {
    assert.ok(x.error === 'TOO_MANY_CONNECTIONS' || x.reason === 'too_many_connections', JSON.stringify([x.error, x.reason]));
  }
});

test('照合の途中で後ろの問い合わせが失敗しても、それまでに見つけた接続は切る（テナントの停止を取りこぼさない）', async () => {
  const tF = await seedTenant(env, 'half', 'Half');
  const evF = await seedEvent(env, tF, { slug: 'ev-half' });
  seq += 1;
  const m = await newUser(env, authnFactory, { tenantId: tF, email: `r${seq}@example.com`, nickname: '途中の失敗のメンバー' });
  const g = await guest('途中の失敗のゲスト', tF, evF.eventId);
  const sm = await open({ [SID]: m.client.cookie(SID) });
  const sg = await open({ [GID]: g.cookie(GID) });
  assert.deepEqual([sm.error, sg.error], [null, null]);
  await env.socketAuth.recheck();
  // ゲストの分の問い合わせ（利用者の分の後ろ）だけを失敗させてから、知らせを出さずにテナントを止める
  const pool = env.deps.pools.system;
  let failures = 0;
  pool.query = function failingQuery(text, params) {
    if (typeof text === 'string' && text.includes('FROM guests g JOIN tenants t')) {
      failures += 1;
      return Promise.reject(new Error('ゲストの照合の失敗（試験）'));
    }
    return Object.getPrototypeOf(pool).query.call(pool, text, params);
  };
  try {
    await env.su.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [tF]);
    // 利用者の分は見つかっているので、その回のうちに切る（切らずに抜けると、変わり目を見る控えが進んで次の回では見つからない）
    assert.equal(await endedReason(sm), 'tenant_suspended');
    assert.ok(failures >= 1);
    assert.ok(sg.socket.connected, 'ゲストの分は確かめられていないので、まだ切られていない');
  } finally {
    delete pool.query;
  }
  // 問い合わせが戻れば、ゲストの接続も次の照合で切れる
  assert.equal(await endedReason(sg), 'tenant_suspended');
});
