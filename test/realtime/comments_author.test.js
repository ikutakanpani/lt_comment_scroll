'use strict';

// 投稿者の鍵（author）は大会ごと（実 DB・実 HTTP・実 Socket）。
// 仕様: doc/v2/06_api_realtime.md §2.10（投稿者の鍵）・§4.3（program:join の me.author）
//   2026-12-01 の点検: 鍵が HMAC('comment_author', 'u:<利用者の ID>') で、どのテナントのどの大会でも同じ値だった。
//   両方を見られる人が、名前を変えた後の投稿や別のテナントでの投稿を、同じ人のものだと突き合わせられた。
//   鍵は大会の中だけで同じにする（同じ大会の中では、演目をまたいで同じ。本人の画面の「自分のコメント」の判定が、
//   入室の応答・コメントの一覧・モデレーションの一覧・新着・編集・再表示・リアクション・「流す」のすべてで合う）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask, waitFor, GID } = require('../helpers/socket');
const { createGuestLink } = require('../../src/auth/guests');
const comments = require('../../src/domain/comments');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];
const KEY = /^[A-Za-z0-9_-]{16}$/;

let env;
let tA;
let tB;
let ev1; //   テナント A の大会 1（演目 ev1.programId と ev1p2）
let ev1p2;
let ev2; //   テナント A の大会 2
let evB; //   テナント B の大会
let admin; // テナント A の管理者
let u; //     テナント A・B の両方に所属する聴講者
let other; // テナント A の別の聴講者

test.before(async () => {
  env = await startTestApp({ socket: true, realtimeOpts: { reflow: { windowMs: 200 } } });
  tA = await seedTenant(env, 'demo', 'Demo');
  tB = await seedTenant(env, 'other', 'Other');
  ev1 = await seedEvent(env, tA, { slug: 'lt1' });
  ev2 = await seedEvent(env, tA, { slug: 'lt2' });
  evB = await seedEvent(env, tB, { slug: 'lt-b' });
  ev1p2 = (await env.su.query(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id) VALUES ($1, $2, $3, '2 つ目の演目', $4) RETURNING id",
    [tA, ev1.eventId, ev1.trackId, env.mediaServerId],
  )).rows[0].id;
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  u = await newUser(env, authnFactory, { tenantId: tA, email: 'u@example.com', nickname: '両方の人' });
  await env.su.query("INSERT INTO tenant_memberships (tenant_id, user_id, status) VALUES ($1, $2, 'active')", [tB, u.userId]);
  other = await newUser(env, authnFactory, { tenantId: tA, email: 'o@example.com', nickname: '別の人' });
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});
test.beforeEach(() => {
  env.realtime.ctx.postBuckets.reset();
  env.realtime.ctx.editBuckets.reset();
  env.realtime.ctx.joinBuckets.reset();
  env.realtime.ctx.reactionBuckets.reset();
});

const open = (client) => socketOf(env, client, sockets);
const join = async (socket, programId) => {
  const r = await ask(socket, 'program:join', { programId });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
const post = async (socket, programId, body) => {
  const r = await ask(socket, 'comment:create', { programId, body });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.comment;
};

test('同じ利用者の鍵は、大会ごとに違う値になる（同じテナントの別の大会・別のテナントの大会）', async () => {
  const s = await open(u.client);
  const j1 = await join(s, ev1.programId);
  const j2 = await join(s, ev2.programId);
  const jB = await join(s, evB.programId);
  for (const j of [j1, j2, jB]) assert.match(j.me.author, KEY);
  assert.notEqual(j1.me.author, j2.me.author, '同じテナントの別の大会で同じ鍵');
  assert.notEqual(j1.me.author, jB.me.author, '別のテナントの大会で同じ鍵');
  assert.notEqual(j2.me.author, jB.me.author);

  // 配るコメントの鍵も、その大会の鍵（ほかの大会の鍵とは合わない）
  const c1 = await post(s, ev1.programId, '大会 1 で');
  const c2 = await post(s, ev2.programId, '大会 2 で');
  const cB = await post(s, evB.programId, '別のテナントで');
  assert.equal(c1.author, j1.me.author);
  assert.equal(c2.author, j2.me.author);
  assert.equal(cB.author, jB.me.author);
  assert.equal(new Set([c1.author, c2.author, cB.author]).size, 3);

  // コメントの一覧（REST）の me.author と各コメントの鍵も、大会ごとに同じ値で返る
  const l1 = await u.client.get(`/api/t/demo/e/lt1/programs/${ev1.programId}/comments`);
  const l2 = await u.client.get(`/api/t/demo/e/lt2/programs/${ev2.programId}/comments`);
  const lB = await u.client.get(`/api/t/other/e/lt-b/programs/${evB.programId}/comments`);
  for (const l of [l1, l2, lB]) assert.equal(l.status, 200, JSON.stringify(l.body));
  assert.equal(l1.body.me.author, j1.me.author);
  assert.equal(l2.body.me.author, j2.me.author);
  assert.equal(lB.body.me.author, jB.me.author);
  assert.equal(l1.body.comments.find((c) => c.id === c1.id).author, j1.me.author);
  assert.equal(l2.body.comments.find((c) => c.id === c2.id).author, j2.me.author);
  assert.equal(lB.body.comments.find((c) => c.id === cB.id).author, jB.me.author);
  // 利用者の ID は、どの形でも配らない
  assert.ok(!JSON.stringify([j1, j2, jB, l1.body, l2.body, lB.body]).includes(u.userId), '利用者の ID を配らない');
});

test('同じ大会の中では、演目をまたいで同じ鍵。新着・編集・一覧・モデレーション・再表示・「流す」のどれも本人の鍵と合う', async () => {
  const s = await open(u.client);
  const ja = await join(s, ev1.programId);
  const jb = await join(s, ev1p2);
  assert.equal(ja.me.author, jb.me.author, '同じ大会の別の演目で鍵が変わった');
  const mine = ja.me.author;

  // 別の人の鍵は別の値。別の人の画面に届くコメントの鍵は、投稿した人の鍵
  const o = await open(other.client);
  const jo = await join(o, ev1p2);
  assert.notEqual(jo.me.author, mine);
  const mod = await open(admin.client);
  assert.equal((await ask(mod, 'moderation:join', { eventId: ev1.eventId })).ok, true);

  // 新着（演目のルーム・モデレーター画面）
  const seenNew = waitFor(o, 'comment:new');
  const modNew = waitFor(mod, 'comment:new');
  const c = await post(s, ev1p2, '2 つ目の演目で');
  assert.equal(c.author, mine);
  assert.equal((await seenNew).author, mine);
  assert.equal((await modNew).author, mine);

  // 入り直し（直近のコメント）・コメントの一覧・モデレーションの一覧
  assert.equal((await join(s, ev1p2)).comments.find((x) => x.id === c.id).author, mine);
  const base = '/api/t/demo/e/lt1';
  const pub = await u.client.get(`${base}/programs/${ev1p2}/comments`);
  assert.equal(pub.body.me.author, mine);
  assert.equal(pub.body.comments.find((x) => x.id === c.id).author, mine);
  const all = await admin.client.get(`${base}/programs/${ev1p2}/comments?all=1`);
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.equal(all.body.comments.find((x) => x.id === c.id).author, mine);

  // 本人の編集
  const upd = waitFor(o, 'comment:update', { filter: (x) => x.id === c.id });
  const e = await ask(s, 'comment:edit', { commentId: c.id, body: '直した' });
  assert.equal(e.ok, true, JSON.stringify(e));
  assert.equal(e.comment.author, mine);
  assert.equal((await upd).author, mine);

  // リアクションでの再表示
  const reflow = waitFor(s, 'comment:reflow', { filter: (x) => x.cause === 'reaction' && x.comment.id === c.id });
  assert.equal((await ask(o, 'reaction:toggle', { commentId: c.id, type: 'like' })).ok, true);
  assert.equal((await reflow).comment.author, mine);

  // 「流す」（REST と会場コントロール）
  const flow = waitFor(s, 'comment:reflow', { filter: (x) => x.cause === 'moderator' });
  assert.equal((await admin.client.post(`${base}/comments/${c.id}/flow`)).status, 200);
  assert.equal((await flow).comment.author, mine);
  const flow2 = waitFor(s, 'comment:reflow', { filter: (x) => x.cause === 'moderator' });
  assert.equal((await ask(mod, 'control:flow', { commentId: c.id })).ok, true);
  assert.equal((await flow2).comment.author, mine);

  // 非表示・再表示（モデレーター画面への comment:update・演目のルームへの再表示）
  const hidden = waitFor(mod, 'comment:update', { filter: (x) => x.id === c.id && x.status === 'hidden' });
  const h = await admin.client.post(`${base}/comments/${c.id}/hide`);
  assert.equal(h.body.comment.author, mine);
  assert.equal((await hidden).author, mine);
  const back = waitFor(s, 'comment:update', { filter: (x) => x.id === c.id && x.status === 'visible' });
  assert.equal((await admin.client.post(`${base}/comments/${c.id}/unhide`)).body.comment.author, mine);
  assert.equal((await back).author, mine);

  // 本人は削除できる（判定はサーバが投稿者の ID で行う。鍵は画面の見分けだけに使う）
  assert.equal((await ask(o, 'comment:delete', { commentId: c.id })).error.code, 'FORBIDDEN');
  assert.equal((await ask(s, 'comment:delete', { commentId: c.id })).ok, true);
});

test('ゲストの鍵は入室の応答と投稿で合い、利用者の鍵と重ならない', async () => {
  const { token } = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev1.eventId });
  const guest = env.client();
  const j = await guest.post(`/api/guest-links/${token}/join`, { nickname: 'ゲストさん', acceptTerms: true });
  assert.equal(j.status, 201, JSON.stringify(j.body));
  assert.ok(guest.cookie(GID));
  const g = await open(guest);
  const jg = await join(g, ev1.programId);
  assert.match(jg.me.author, KEY);
  const s = await open(u.client);
  assert.notEqual((await join(s, ev1.programId)).me.author, jg.me.author);
  const c = await post(g, ev1.programId, 'ゲストです');
  assert.equal(c.author, jg.me.author);
  assert.equal((await ask(g, 'comment:delete', { commentId: c.id })).ok, true);
});

test('鍵を作る関数: 大会の ID が入力に入る。v1 から移したコメントは別の値、退会した人のコメントは null のまま', () => {
  const authorKey = comments.authorKeyFor(env.deps.cipher);
  const userId = '11111111-1111-4111-8111-111111111111';
  const k1 = authorKey(ev1.eventId, `u:${userId}`);
  assert.match(k1, KEY);
  assert.equal(authorKey(ev1.eventId, `u:${userId}`), k1);
  assert.notEqual(authorKey(ev2.eventId, `u:${userId}`), k1);
  // 大会の ID を渡し忘れた呼び出しは、黙って別の鍵を作らずに落とす（画面の「自分のコメント」が合わなくなるため）
  assert.throws(() => authorKey(`u:${userId}`), /大会/);
  assert.throws(() => authorKey(null, `u:${userId}`), /大会/);

  const row = {
    id: 'c', program_id: 'p', event_id: ev1.eventId, display_name: '名前', body: '本文', status: 'visible', edited: false,
    created_at: new Date(0), updated_at: new Date(0), author_user_id: null, author_guest_id: null, legacy_author: null,
  };
  // 利用者のコメントは、行の大会の ID で作った鍵
  assert.equal(comments.publicComment({ ...row, author_user_id: userId }, {}, authorKey).author, k1);
  assert.notEqual(comments.publicComment({ ...row, author_user_id: userId, event_id: ev2.eventId }, {}, authorKey).author, k1);
  // v1 から移したコメント: 鍵はあるが、利用者の鍵とは別の値（誰の me.author とも合わない）
  const legacy = comments.publicComment({ ...row, legacy_author: userId }, {}, authorKey).author;
  assert.match(legacy, KEY);
  assert.notEqual(legacy, k1);
  // 退会した人のコメント（投稿者が空）は null。鍵を作る関数を渡さないとき（投影の中のコメント）も null
  assert.equal(comments.publicComment(row, {}, authorKey).author, null);
  assert.equal(comments.publicComment({ ...row, author_user_id: userId }).author, null);
});
