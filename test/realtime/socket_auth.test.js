'use strict';

// Socket.IO の接続時の認証（Origin・Cookie）と、失効・所属の変更・ゲストの締め出しでの切断。
// 仕様: doc/v2/03_accounts_auth.md §10・§13、04_roles_permissions.md §5・§7・§8

const test = require('node:test');
const assert = require('node:assert/strict');
const { io: connect } = require('socket.io-client');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, makeInvite, login, newUser } = require('../helpers/flows');
const { createGuestLink, revokeGuestLink } = require('../../src/auth/guests');

const authnFactory = () => new SoftAuthenticator();
const SID = '__Host-ltcs_sid';
const GID = '__Host-ltcs_gid';

let env;
let tA;
let ev;
const sockets = [];

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'ev-s' });
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});
test.beforeEach(() => env.deps.limiter.reset());

/** Cookie と Origin を付けて接続する。@returns {Promise<{socket, error?: string}>} */
function open(cookies = {}, { origin = ORIGIN } = {}) {
  const cookie = Object.entries(cookies).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (origin) headers.origin = origin;
  const socket = connect(env.base, { transports: ['websocket'], extraHeaders: headers, reconnection: false, forceNew: true });
  sockets.push(socket);
  return new Promise((resolve) => {
    socket.once('connect', () => resolve({ socket }));
    socket.once('connect_error', (e) => resolve({ socket, error: e.message }));
  });
}

/** 切断されるのを待つ（ms 以内に切れなければ false）。 */
function disconnected(socket, ms = 2000) {
  if (!socket.connected) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms);
    socket.once('disconnect', (reason) => {
      clearTimeout(t);
      resolve(reason);
    });
  });
}

const serverSocketOf = (client) => env.io.sockets.sockets.get(client.id);

test('接続できないもの: Cookie なし・別のオリジン・壊れた Cookie', async () => {
  assert.equal((await open()).error, 'UNAUTHENTICATED');
  assert.equal((await open({ [SID]: 'x'.repeat(43) })).error, 'UNAUTHENTICATED');
  const u = await newUser(env, authnFactory, { tenantId: tA, email: 's1@example.com', nickname: 'S1' });
  assert.equal((await open({ [SID]: u.client.cookie(SID) }, { origin: 'https://evil.example' })).error, 'FORBIDDEN_ORIGIN');
  assert.equal((await open({ [SID]: u.client.cookie(SID) }, { origin: null })).error, 'FORBIDDEN_ORIGIN');
  const ok = await open({ [SID]: u.client.cookie(SID) });
  assert.equal(ok.error, undefined);
  const data = serverSocketOf(ok.socket).data;
  assert.equal(data.auth.user.id, u.userId);
  assert.equal(data.principals[0].kind, 'user');
  assert.equal(data.principals[0].memberships.get(tA), 'active');
});

test('ログアウト・端末の個別の失効で、そのセッションの接続だけ切れる', async () => {
  const u = await newUser(env, authnFactory, { tenantId: tA, email: 's2@example.com', nickname: 'S2' });
  const other = env.client();
  assert.equal((await login(other, u.authn)).status, 200);
  const a = (await open({ [SID]: u.client.cookie(SID) })).socket;
  const b = (await open({ [SID]: other.cookie(SID) })).socket;
  const b2 = (await open({ [SID]: other.cookie(SID) })).socket; // 同じセッションの 2 つ目のタブ
  assert.ok(a.connected && b.connected && b2.connected);

  const sessions = (await u.client.get('/api/me/sessions')).body.sessions;
  const otherId = sessions.find((s) => !s.current).id;
  const gone = Promise.all([disconnected(b), disconnected(b2)]);
  assert.equal((await u.client.delete(`/api/me/sessions/${otherId}`)).status, 200);
  assert.deepEqual(await gone, ['io server disconnect', 'io server disconnect']);
  assert.ok(a.connected);

  const goneA = disconnected(a);
  const ended = new Promise((resolve) => a.once('session:ended', resolve));
  await u.client.post('/api/auth/logout');
  assert.deepEqual(await ended, { reason: 'session_revoked' });
  assert.equal(await goneA, 'io server disconnect');
  // 失効したセッションでは繋ぎ直せない
  assert.equal((await open({ [SID]: other.cookie(SID) })).error, 'UNAUTHENTICATED');
});

test('所属の変更（脱退）・退会で、その利用者の全接続が切れる', async () => {
  const u = await newUser(env, authnFactory, { tenantId: tA, email: 's3@example.com', nickname: 'S3' });
  const t2 = await seedTenant(env, 'second', 'Second');
  await u.client.post(`/api/invites/${(await makeInvite(env, t2)).token}/accept`);
  const s = (await open({ [SID]: u.client.cookie(SID) })).socket;
  const gone = disconnected(s);
  assert.equal((await u.client.post('/api/me/tenants/second/leave')).status, 200);
  assert.equal(await gone, 'io server disconnect');
  // 繋ぎ直すと新しい所属で読み直す
  const again = (await open({ [SID]: u.client.cookie(SID) })).socket;
  assert.equal(serverSocketOf(again).data.principals[0].memberships.has(t2), false);
  const gone2 = disconnected(again);
  assert.equal((await u.client.delete('/api/me', { confirm: 'S3' })).status, 200);
  assert.equal(await gone2, 'io server disconnect');
  assert.equal(env.socketAuth.counts().users >= 0, true);
});

test('ゲスト: 接続でき、退出・リンクの失効で切れる。入室の判定は自分の大会だけ', async () => {
  const { token, link } = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.eventId });
  const g1 = env.client();
  const g2 = env.client();
  await g1.post(`/api/guest-links/${token}/join`, { nickname: 'G1', acceptTerms: true });
  await g2.post(`/api/guest-links/${token}/join`, { nickname: 'G2', acceptTerms: true });
  const s1 = (await open({ [GID]: g1.cookie(GID) })).socket;
  const s2 = (await open({ [GID]: g2.cookie(GID) })).socket;
  assert.ok(s1.connected && s2.connected);

  const srv = serverSocketOf(s1);
  const resource = { tenant: { id: tA, status: 'active' }, event: { id: ev.eventId, status: 'published' } };
  assert.equal(env.socketAuth.authorizeSocket(srv, 'event.view', resource).ok, true);
  assert.equal(env.socketAuth.authorizeSocket(srv, 'event.manage', resource).status, 403);
  const elsewhere = { tenant: { id: tA, status: 'active' }, event: { id: '00000000-0000-0000-0000-000000000000', status: 'published' } };
  assert.equal(env.socketAuth.authorizeSocket(srv, 'event.view', elsewhere).status, 404);

  const gone1 = disconnected(s1);
  await g1.post('/api/guest/leave');
  assert.equal(await gone1, 'io server disconnect');
  assert.ok(s2.connected);

  // リンクの失効（テナント管理の API は W5。ここでは部品と知らせを直接使う）
  const gone2 = disconnected(s2);
  const res = await revokeGuestLink(env.sys, tA, link.id);
  env.deps.bus.emit('guests.revoked', { guestIds: res.guestIds });
  assert.equal(await gone2, 'io server disconnect');
  assert.equal((await open({ [GID]: g2.cookie(GID) })).error, 'UNAUTHENTICATED');
});

test('ゲスト: 参加の期限（guests.expires_at）が来たら、開いている接続も切れる（04 §4.5）', async () => {
  const { token } = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.eventId });
  const g = env.client();
  await g.post(`/api/guest-links/${token}/join`, { nickname: '期限ゲスト', acceptTerms: true });
  await env.su.query("UPDATE guests SET expires_at = now() + interval '1500 milliseconds' WHERE nickname = '期限ゲスト'");
  const { socket } = await open({ [GID]: g.cookie(GID) });
  assert.ok(socket.connected);
  const ended = new Promise((resolve) => socket.once('session:ended', (p) => resolve(p && p.reason)));
  const gone = disconnected(socket, 5000);
  assert.equal(await ended, 'guest_expired');
  assert.equal(await gone, 'io server disconnect');
  assert.equal((await open({ [GID]: g.cookie(GID) })).error, 'UNAUTHENTICATED');
});

test('認証の途中で切れた接続は、切断の台帳に残らない', async () => {
  const { client } = await newUser(env, authnFactory, { tenantId: tA, email: 'drop@example.com', nickname: '途中' });
  const before = env.socketAuth.counts();
  for (let i = 0; i < 5; i += 1) {
    const s = connect(env.base, {
      transports: ['websocket'], extraHeaders: { cookie: `${SID}=${client.cookie(SID)}`, origin: ORIGIN }, reconnection: false, forceNew: true,
    });
    s.on('connect_error', () => {});
    setTimeout(() => s.close(), i * 2); // 認証（DB の読み取り）の途中で閉じる
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(env.socketAuth.counts(), before);
});

test('認証の途中（主体の読み込み中）に届いた失効も取りこぼさず、つながった直後に切る（2026-12-01 の点検）', async () => {
  const u = await newUser(env, authnFactory, { tenantId: tA, email: 'race@example.com', nickname: '途中の失効' });
  // 接続時の主体の読み込み（所属の問い合わせ）を 1 回だけ止めて、その間に「すべての端末からログアウト」を済ませる。
  // このとき接続はまだ切断の台帳に無いので、知らせ（sessions.revoked）はこの接続に届かない
  const pool = env.deps.pools.system;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let reached;
  const held = new Promise((resolve) => { reached = resolve; });
  let used = false;
  pool.query = function heldQuery(text, params) {
    if (!used && typeof text === 'string' && text.includes('FROM tenant_memberships WHERE user_id = $1')) {
      used = true;
      reached();
      return gate.then(() => Object.getPrototypeOf(pool).query.call(pool, text, params));
    }
    return Object.getPrototypeOf(pool).query.call(pool, text, params);
  };
  // 操作の解決（大会の ID → テナント。別のプール）が呼ばれた回数
  const rt = env.deps.pools.systemRealtime;
  let resolved = 0;
  rt.query = function countedQuery(text, params) {
    if (typeof text === 'string' && text.includes('WHERE e.id = $1')) resolved += 1;
    return Object.getPrototypeOf(rt).query.call(rt, text, params);
  };
  let socket;
  try {
    socket = connect(env.base, {
      transports: ['websocket'], extraHeaders: { cookie: `${SID}=${u.client.cookie(SID)}`, origin: ORIGIN }, reconnection: false, forceNew: true,
    });
    sockets.push(socket);
    const ended = new Promise((resolve) => {
      const t = setTimeout(() => resolve(null), 3000);
      socket.once('session:ended', (p) => {
        clearTimeout(t);
        resolve(p && p.reason);
      });
    });
    // つながった瞬間に操作を送る（照合が済むまで待たされ、切られた接続の操作は行われない）
    let joined;
    const outcome = new Promise((resolve) => {
      socket.once('connect', () => {
        socket.emit('event:join', { eventId: ev.eventId }, (res) => { joined = res; });
        resolve('connect');
      });
      socket.once('connect_error', (e) => resolve(e.message));
    });
    const gone = new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), 3000);
      socket.once('disconnect', (reason) => {
        clearTimeout(t);
        resolve(reason);
      });
    });
    await held;
    assert.equal((await u.client.delete('/api/me/sessions')).status, 200);
    release();
    // 接続そのものは成り立つ（認証は失効の前に読み終えている）。その直後に、理由を付けて切られる
    assert.equal(await outcome, 'connect');
    assert.equal(await ended, 'session_revoked');
    assert.equal(await gone, 'io server disconnect');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(!joined || !joined.ok, `失効した主体のまま操作できた: ${JSON.stringify(joined)}`);
    assert.equal(resolved, 0, '切られた接続の操作は、解決（DB の読み取り）まで進まない');
  } finally {
    release();
    delete pool.query;
    delete rt.query;
  }
  assert.equal((await open({ [SID]: u.client.cookie(SID) })).error, 'UNAUTHENTICATED');
});

test('つながった直後の照合ができなかった接続は切る（recheck_failed）。送った操作は行われず、台帳にも残らない', async () => {
  const u = await newUser(env, authnFactory, { tenantId: tA, email: 'recheck-fail@example.com', nickname: '照合の失敗' });
  const before = env.socketAuth.counts();
  // つながった直後の照合の問い合わせ（利用者の分）を 1 回だけ失敗させる
  const pool = env.deps.pools.system;
  let failed = false;
  pool.query = function failingQuery(text, params) {
    if (!failed && typeof text === 'string' && text.includes('json_agg')) {
      failed = true;
      return Promise.reject(new Error('照合の問い合わせの失敗（試験）'));
    }
    return Object.getPrototypeOf(pool).query.call(pool, text, params);
  };
  // 操作の解決（大会の ID → テナント。別のプール）が呼ばれた回数
  const rt = env.deps.pools.systemRealtime;
  let resolved = 0;
  rt.query = function countedQuery(text, params) {
    if (typeof text === 'string' && text.includes('WHERE e.id = $1')) resolved += 1;
    return Object.getPrototypeOf(rt).query.call(rt, text, params);
  };
  try {
    const socket = connect(env.base, {
      transports: ['websocket'], extraHeaders: { cookie: `${SID}=${u.client.cookie(SID)}`, origin: ORIGIN }, reconnection: false, forceNew: true,
    });
    sockets.push(socket);
    const ended = new Promise((resolve) => {
      const t = setTimeout(() => resolve(null), 3000);
      socket.once('session:ended', (p) => {
        clearTimeout(t);
        resolve(p && p.reason);
      });
    });
    let joined;
    const outcome = new Promise((resolve) => {
      socket.once('connect', () => {
        socket.emit('event:join', { eventId: ev.eventId }, (res) => { joined = res; });
        resolve('connect');
      });
      socket.once('connect_error', (e) => resolve(e.message));
    });
    const gone = new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), 3000);
      socket.once('disconnect', (reason) => {
        clearTimeout(t);
        resolve(reason);
      });
    });
    assert.equal(await outcome, 'connect');
    assert.equal(await ended, 'recheck_failed');
    assert.equal(await gone, 'io server disconnect');
    assert.equal(failed, true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(!joined || !joined.ok, `確かめられなかった接続のまま操作できた: ${JSON.stringify(joined)}`);
    assert.equal(resolved, 0, '切られた接続の操作は、解決（DB の読み取り）まで進まない');
    assert.deepEqual(env.socketAuth.counts(), before);
  } finally {
    delete pool.query;
    delete rt.query;
  }
  // セッションは生きているので、つなぎ直せば使える
  const again = await open({ [SID]: u.client.cookie(SID) });
  assert.equal(again.error, undefined);
  again.socket.close();
});
