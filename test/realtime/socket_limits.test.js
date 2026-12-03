'use strict';

// Socket の操作の回数の制限（接続ごと・主体ごと）と、ltcs_system のプールの分け方。2026-12-01 の点検。
// 仕様: doc/v2/06_api_realtime.md §4.1、03_accounts_auth.md §13、05_database.md §8
//   ゲスト 1 人が 1 本の Socket から操作を流し続けても、ほかの利用者の HTTP・Socket を止められないことを確かめる。
//   間引きは、試験が時間に左右されないよう、ほとんど戻らない値にしてある（毎秒の回数を 0.001 に）。
//   瞬間の回数（接続ごと 40）と、同時に処理する数（8）は既定のまま。
//   回数を超えて送り続ける接続を切ること（断った回数が 1 秒に 100 回を超えたとき）は、socket_flood.test.js。

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask, GID } = require('../helpers/socket');
const { createGuestLink } = require('../../src/auth/guests');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];
const NO_SUCH = '00000000-0000-4000-8000-000000000000';
const JOIN_BURST = 10; // 同時に処理する数の上限（8）より多くしておく（大量に送る試験で、先に入室の間引きに当たらないように）
const REACTION_BURST = 8;
const POST_BURST = 3;

let env;
let tA;
let ev; //   攻める側が使う大会
let ev2; //  ほかの利用者が見ている大会
let m1;
let m2;
let guest;

test.before(async () => {
  env = await startTestApp({
    socket: true,
    realtimeOpts: {
      postBurst: POST_BURST, postPerSec: 0.001, reactionBurst: REACTION_BURST, reactionPerSec: 0.001, joinBurst: JOIN_BURST, joinPerSec: 0.001,
      socketPerSec: 0.001,
    },
  });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1' });
  ev2 = await seedEvent(env, tA, { slug: 'lt2' });
  m1 = await newUser(env, authnFactory, { tenantId: tA, email: 'm1@example.com', nickname: 'メンバー1' });
  m2 = await newUser(env, authnFactory, { tenantId: tA, email: 'm2@example.com', nickname: 'メンバー2' });
  const { token } = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.eventId });
  guest = env.client();
  const j = await guest.post(`/api/guest-links/${token}/join`, { nickname: 'ゲストさん', acceptTerms: true });
  assert.equal(j.status, 201, JSON.stringify(j.body));
  assert.ok(guest.cookie(GID));
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});
test.beforeEach(() => {
  const { ctx } = env.realtime;
  for (const b of [ctx.postBuckets, ctx.reactionBuckets, ctx.editBuckets, ctx.joinBuckets]) if (b) b.reset();
});

const open = (client) => socketOf(env, client, sockets);
const codeOf = (r) => (r.ok ? 'ok' : r.error.code);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** ms 以内に終われば結果、終わらなければ 'late'。 */
const within = (promise, ms) => Promise.race([promise, sleep(ms).then(() => 'late')]);

/**
 * プールの問い合わせのうち match に合うものを、接続を 1 本つかんだまま sec 秒かかるようにする（遅い DB のまね）。
 * 戻り値を呼ぶと元に戻す。
 */
function slowDown(pool, match, sec) {
  const real = Object.getPrototypeOf(pool).query;
  pool.query = async function slowQuery(text, params) {
    if (typeof text !== 'string' || !match(text, params)) return real.call(pool, text, params);
    const client = await pool.connect();
    try {
      await client.query('SELECT pg_sleep($1)', [sec]);
      return await client.query(text, params);
    } finally {
      client.release();
    }
  };
  return () => { delete pool.query; };
}

test('1 本の Socket から大量に送ると RATE_LIMITED になり、その間もほかの利用者の HTTP・Socket は待たされない', async () => {
  const attacker = await open(guest);
  const victim = await open(m1.client);
  assert.equal((await ask(victim, 'program:join', { programId: ev2.programId })).ok, true);

  // 攻める側の演目の解決（ID → テナント）だけ、1 回 0.5 秒かかるようにする。
  // 解決は ltcs_system の接続を使う。制限が無いと 100 回が全部待ち行列に並び、同じプールを使う認証の照合
  // （HTTP の Cookie・Socket の接続時）と、ほかの人の操作の解決が、その後ろで 10 秒あまり待たされる
  const isAttack = (text, params) => text.includes('FROM programs p JOIN tracks tr') && Array.isArray(params) && params[0] === ev.programId;
  const pools = env.deps.pools;
  const restore = [...new Set([pools.system, pools.systemRealtime].filter(Boolean))].map((pool) => slowDown(pool, isAttack, 0.5));
  try {
    // 断られるのは 92 回（1 秒に 100 回を超えて断られた接続は切る。それは socket_flood.test.js で確かめる）
    const N = 100;
    const flood = [];
    for (let i = 0; i < N; i += 1) flood.push(ask(attacker, 'program:join', { programId: ev.programId, limit: 500 }, 60000));
    await sleep(50); // 全部がサーバに届くのを待つ

    // この間の、ほかの利用者: HTTP（Cookie の照合・主体の読み込み）・新しい Socket の接続・操作（解決を伴う）
    const http = await within(m2.client.get('/api/me'), 2000);
    assert.notEqual(http, 'late', 'HTTP が待たされた');
    assert.equal(http.status, 200);
    const fresh = await within(open(m2.client), 2000);
    assert.notEqual(fresh, 'late', 'Socket の接続が待たされた');
    const op = await within(ask(victim, 'event:join', { eventId: ev2.eventId }), 3000);
    assert.notEqual(op, 'late', 'Socket の操作が待たされた');
    assert.equal(op.ok, true, JSON.stringify(op));
    const op2 = await within(ask(fresh, 'comment:create', { programId: ev2.programId, body: '止まらない' }), 3000);
    assert.notEqual(op2, 'late', 'Socket の投稿が待たされた');
    assert.equal(op2.ok, true, JSON.stringify(op2));

    // 攻める側: 全部に応答が返り、通るのは同時に処理する上限（8）まで。残りは RATE_LIMITED（HTTP と同じ形）
    const results = await Promise.all(flood);
    const codes = results.map(codeOf);
    assert.equal(codes.filter((c) => c === 'ok').length, 8);
    assert.equal(codes.filter((c) => c === 'RATE_LIMITED').length, N - 8);
    const limited = results.find((r) => !r.ok);
    assert.deepEqual(Object.keys(limited.error).sort(), ['code', 'message']);
    assert.equal(typeof limited.error.message, 'string');
  } finally {
    for (const undo of restore) undo();
  }
});

test('接続ごとの間引き: 瞬間 40 回まで。超えた分は RATE_LIMITED で、DB を読まない', async () => {
  const s = await open(m1.client);
  let resolves = 0;
  const pools = env.deps.pools;
  const counted = [...new Set([pools.system, pools.systemRealtime].filter(Boolean))].map((pool) => slowDown(pool, (text) => {
    if (text.includes('FROM events e JOIN tenants t ON t.id = e.tenant_id WHERE e.id = $1')) resolves += 1;
    return false;
  }, 0));
  try {
    // 1 回ずつ応答を待って送る（同時には 1 つ）ので、当たるのは回数の制限だけ
    const codes = [];
    for (let i = 0; i < 60; i += 1) codes.push(codeOf(await ask(s, 'event:join', { eventId: ev.eventId })));
    assert.deepEqual(codes, [...Array(40).fill('ok'), ...Array(20).fill('RATE_LIMITED')]);
    assert.equal(resolves, 40, '断った分は解決の問い合わせをしない');
    // ほかの接続（同じ人の別のタブも）は別に数える
    const other = await open(m1.client);
    assert.equal((await ask(other, 'event:join', { eventId: ev.eventId })).ok, true);
  } finally {
    for (const undo of counted) undo();
  }
});

test('主体ごとの間引きは DB を読む解決より前: 無い ID への投稿・リアクションの連打も RATE_LIMITED になる', async () => {
  const s = await open(guest);
  const reactions = [];
  for (let i = 0; i < REACTION_BURST + 3; i += 1) reactions.push(codeOf(await ask(s, 'reaction:toggle', { commentId: NO_SUCH, type: 'like' })));
  assert.deepEqual(reactions, [...Array(REACTION_BURST).fill('NOT_FOUND'), 'RATE_LIMITED', 'RATE_LIMITED', 'RATE_LIMITED']);
  const posts = [];
  for (let i = 0; i < POST_BURST + 2; i += 1) posts.push(codeOf(await ask(s, 'comment:create', { programId: NO_SUCH, body: 'x' })));
  assert.deepEqual(posts, [...Array(POST_BURST).fill('NOT_FOUND'), 'RATE_LIMITED', 'RATE_LIMITED']);
  // 主体ごとなので、同じゲストの別の接続でも続き。ほかの人は別
  const s2 = await open(guest);
  assert.equal(codeOf(await ask(s2, 'reaction:toggle', { commentId: NO_SUCH, type: 'like' })), 'RATE_LIMITED');
  const other = await open(m1.client);
  assert.equal(codeOf(await ask(other, 'reaction:toggle', { commentId: NO_SUCH, type: 'like' })), 'NOT_FOUND');
});

test('自分のコメントの編集・削除と program:join にも、主体ごとの間引きがある', async () => {
  const s = await open(m1.client);
  assert.equal((await ask(s, 'program:join', { programId: ev.programId })).ok, true);
  const made = [];
  for (let i = 0; i < POST_BURST; i += 1) made.push((await ask(s, 'comment:create', { programId: ev.programId, body: `元 ${i}` })).comment);
  assert.ok(made.every(Boolean));
  // 編集・削除は合わせて数える（値は投稿と同じ。投稿の分とは別に数える）
  const edits = [];
  for (let i = 0; i < POST_BURST - 1; i += 1) edits.push(codeOf(await ask(s, 'comment:edit', { commentId: made[0].id, body: `直し ${i}` })));
  edits.push(codeOf(await ask(s, 'comment:delete', { commentId: made[1].id })));
  edits.push(codeOf(await ask(s, 'comment:edit', { commentId: made[0].id, body: 'もう 1 回' })));
  edits.push(codeOf(await ask(s, 'comment:delete', { commentId: made[2].id })));
  assert.deepEqual(edits, [...Array(POST_BURST).fill('ok'), 'RATE_LIMITED', 'RATE_LIMITED']);

  // program:join（1 回で最大 500 件を読んで返す）。入室の分は 1 回使ってある
  const joins = [];
  for (let i = 0; i < JOIN_BURST + 1; i += 1) joins.push(codeOf(await ask(s, 'program:join', { programId: ev.programId, limit: 500 })));
  assert.deepEqual(joins, [...Array(JOIN_BURST - 1).fill('ok'), 'RATE_LIMITED', 'RATE_LIMITED']);
  const other = await open(m2.client);
  assert.equal((await ask(other, 'program:join', { programId: ev.programId })).ok, true, 'ほかの人は入れる');
  // ほかの入室（大会・トラック）は、接続ごとの間引きだけ
  assert.equal((await ask(s, 'event:join', { eventId: ev.eventId })).ok, true);
});

test('ltcs_system のプールは 2 つ（認証・HTTP 用と、Socket の操作の解決用）で、どちらも待ち行列に時間の上限がある', async () => {
  const { createPools } = require('../../src/db/pool');
  const pools = createPools({ appUrl: env.db.appUrl, systemUrl: env.db.systemUrl, systemMax: 1, realtimeMax: 1, waitMs: 200 });
  try {
    assert.notEqual(pools.system, pools.systemRealtime);
    assert.deepEqual([pools.system.options.max, pools.systemRealtime.options.max], [1, 1]);
    // Socket の操作の解決用を使い切っても、認証・HTTP 用は使える
    const held = await pools.systemRealtime.connect();
    try {
      assert.equal((await pools.system.query('SELECT current_user AS u')).rows[0].u, 'ltcs_system');
      // 空きを待つのは waitMs まで（待ち行列にいつまでも並ばない）
      const t0 = Date.now();
      await assert.rejects(pools.systemRealtime.query('SELECT 1'), /timeout/);
      assert.ok(Date.now() - t0 < 2000);
    } finally {
      held.release();
    }
    assert.equal((await pools.systemRealtime.query('SELECT current_user AS u')).rows[0].u, 'ltcs_system');
  } finally {
    await pools.end();
  }
});
