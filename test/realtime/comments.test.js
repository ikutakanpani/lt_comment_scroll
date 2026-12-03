'use strict';

// コメント・リアクション・再表示・NG 語・モデレーション・投影（実 DB・実 HTTP・実 Socket）。
// 仕様: doc/v2/06_api_realtime.md §2.5・§4、04_roles_permissions.md §4.3・§4.5、01_requirements.md §4.14

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser, auditActions } = require('../helpers/flows');
const { openSocket, socketOf, ask, waitFor, collect, sleep, GID } = require('../helpers/socket');
const { createGuestLink } = require('../../src/auth/guests');
const { normalizeBody, applyNgWords } = require('../../src/domain/comments');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];

let env;
let tA;
let ev; //    公開中の大会（演目 ev.programId は受付中）
let closedProgramId;
let admin; // テナント管理者
let m1; //    聴講者
let m2; //    聴講者
let guest; // ゲストのクライアント
let outsider; // 別テナントの聴講者
let evB;

test.before(async () => {
  env = await startTestApp({ socket: true, realtimeOpts: { reflow: { windowMs: 300 } } });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1' });
  closedProgramId = (await env.su.query(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, status) VALUES ($1, $2, $3, '終わった演目', $4, 'closed') RETURNING id",
    [tA, ev.eventId, ev.trackId, env.mediaServerId],
  )).rows[0].id;
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  m1 = await newUser(env, authnFactory, { tenantId: tA, email: 'm1@example.com', nickname: 'メンバー1' });
  m2 = await newUser(env, authnFactory, { tenantId: tA, email: 'm2@example.com', nickname: 'メンバー2' });
  const { token } = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.eventId });
  guest = env.client();
  const j = await guest.post(`/api/guest-links/${token}/join`, { nickname: 'ゲストさん', acceptTerms: true });
  assert.equal(j.status, 201, JSON.stringify(j.body));
  assert.ok(guest.cookie(GID));
  const tB = await seedTenant(env, 'other', 'Other');
  evB = await seedEvent(env, tB, { slug: 'lt-b' });
  outsider = await newUser(env, authnFactory, { tenantId: tB, email: 'out@example.com', nickname: '外の人' });
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});
// 自分のコメントの編集・削除と入室の間引き（主体ごと。2026-12-01）は、試験ごとに数え直す
// （同じ人で試験を続けて回すので、前の試験の分が残ると当たる。投稿の分は、使う試験が自分で数え直している）
test.beforeEach(() => {
  env.realtime.ctx.editBuckets.reset();
  env.realtime.ctx.joinBuckets.reset();
});

const open = (client) => socketOf(env, client, sockets);
const join = async (socket, programId = ev.programId) => {
  const r = await ask(socket, 'program:join', { programId });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};

test('本文の正規化と NG 語（純粋な関数）', () => {
  const zwj = String.fromCodePoint(0x1f468, 0x200d, 0x1f469); // 絵文字の結合（ZWJ）は残す
  const rlo = String.fromCharCode(0x202e);
  const bell = String.fromCharCode(7);
  assert.equal(normalizeBody(`  a${bell}b${rlo}c\r\nd\te ${zwj} `), `abc\nd\te ${zwj}`);
  assert.equal(normalizeBody('  '), '');
  assert.equal(normalizeBody(42), '');
  assert.equal([...normalizeBody('あ'.repeat(600))].length, 500);
  assert.deepEqual(applyNgWords('BadWord と bad', ['bad', 'badword'], 'mask'), { ok: true, body: '●●●●●●● と ●●●', matched: true });
  assert.deepEqual(applyNgWords('ふつう', ['bad'], 'block'), { ok: true, body: 'ふつう', matched: false });
  assert.deepEqual(applyNgWords('a.b*c', ['.b*'], 'block'), { ok: false });
});

test('program:join: 演目・投影・直近のコメント・自分の鍵。見られない演目は NOT_FOUND', async () => {
  const s = await open(m1.client);
  const r = await join(s);
  assert.equal(r.program.id, ev.programId);
  assert.equal(r.program.status, 'open');
  assert.equal(r.program.sourceKind, 'screen');
  assert.equal(r.program.live, false);
  assert.equal(r.program.controlMemo, undefined); // 運用メモは載せない
  assert.deepEqual(r.projection, { kind: 'none' });
  assert.ok(Array.isArray(r.comments));
  assert.match(r.me.author, /^[A-Za-z0-9_-]{16}$/);
  assert.equal(r.me.canPost, true);
  // 受付終了の演目は入れるが投稿はできない
  const c = await ask(s, 'program:join', { programId: closedProgramId });
  assert.equal(c.ok, true);
  assert.equal(c.me.canPost, false);
  // 別テナント・形の違う ID・下書きの大会
  assert.equal((await ask(s, 'program:join', { programId: evB.programId })).error.code, 'NOT_FOUND');
  assert.equal((await ask(s, 'program:join', { programId: 'x' })).error.code, 'NOT_FOUND');
  const draft = await seedEvent(env, tA, { slug: 'draft1', status: 'draft' });
  assert.equal((await ask(s, 'program:join', { programId: draft.programId })).error.code, 'NOT_FOUND');
  // 別テナントの人
  const o = await open(outsider.client);
  assert.equal((await ask(o, 'program:join', { programId: ev.programId })).error.code, 'NOT_FOUND');
});

test('comment:create: 名前と投稿者はセッションから。ID は配らず、本人の鍵だけが一致する', async () => {
  const a = await open(m1.client);
  const b = await open(m2.client);
  const ja = await join(a);
  const jb = await join(b);
  assert.notEqual(ja.me.author, jb.me.author);
  const seen = waitFor(b, 'comment:new');
  const r = await ask(a, 'comment:create', { programId: ev.programId, body: ' こんにちは ', displayName: '偽名', authorId: 'x' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.comment.displayName, 'メンバー1');
  assert.equal(r.comment.body, 'こんにちは');
  assert.equal(r.comment.author, ja.me.author);
  const got = await seen;
  assert.equal(got.id, r.comment.id);
  assert.equal(got.author, ja.me.author);
  assert.ok(!JSON.stringify(got).includes(m1.userId), '利用者の ID を配らない');
  // 空・形の違う本文
  assert.equal((await ask(a, 'comment:create', { programId: ev.programId, body: '   ' })).error.code, 'VALIDATION_ERROR');
  assert.equal((await ask(a, 'comment:create', { programId: ev.programId, body: 5 })).error.code, 'VALIDATION_ERROR');
  // 履歴に入る（ゲストも見られる）
  const g = await open(guest);
  const jg = await join(g);
  assert.ok(jg.comments.some((c) => c.id === r.comment.id));
  assert.equal(jg.me.canPost, true);
});

test('投稿の間引き（5 件まで続けて、以後 1 秒に 1 件）と、ゲストの投稿', async () => {
  env.realtime.ctx.postBuckets.reset();
  const s = await open(m2.client);
  await join(s);
  const codes = [];
  for (let i = 0; i < 6; i += 1) {
    const r = await ask(s, 'comment:create', { programId: ev.programId, body: `連投 ${i}` });
    codes.push(r.ok ? 'ok' : r.error.code);
  }
  assert.deepEqual(codes, ['ok', 'ok', 'ok', 'ok', 'ok', 'RATE_LIMITED']);
  const g = await open(guest);
  await join(g);
  const r = await ask(g, 'comment:create', { programId: ev.programId, body: 'ゲストです' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.comment.displayName, 'ゲストさん');
  const row = (await env.su.query('SELECT author_user_id, author_guest_id FROM comments WHERE id = $1', [r.comment.id])).rows[0];
  assert.equal(row.author_user_id, null);
  assert.ok(row.author_guest_id);
});

test('NG 語: テナント共通＋大会。伏字（既定）と拒否（大会の設定）', async () => {
  await env.su.query("INSERT INTO ng_words (tenant_id, event_id, word) VALUES ($1, NULL, 'ばか'), ($1, $2, 'アホ')", [tA, ev.eventId]);
  env.realtime.ctx.postBuckets.reset();
  const s = await open(m1.client);
  await join(s);
  const r = await ask(s, 'comment:create', { programId: ev.programId, body: 'ばかとアホ' });
  assert.equal(r.comment.body, '●●と●●');
  await env.su.query(`UPDATE events SET settings = '{"ngWordMode":"block"}' WHERE id = $1`, [ev.eventId]);
  try {
    const b = await ask(s, 'comment:create', { programId: ev.programId, body: 'アホです' });
    assert.equal(b.error.code, 'NG_WORD');
    // 編集でも同じ
    const ok = await ask(s, 'comment:create', { programId: ev.programId, body: 'ふつう' });
    assert.equal((await ask(s, 'comment:edit', { commentId: ok.comment.id, body: 'ばか' })).error.code, 'NG_WORD');
  } finally {
    await env.su.query("UPDATE events SET settings = '{}' WHERE id = $1", [ev.eventId]);
    await env.su.query('DELETE FROM ng_words WHERE tenant_id = $1', [tA]);
  }
});

test('受付終了の演目: 投稿は PROGRAM_CLOSED、リアクション・本人の編集削除はできる。大会の終了ではどれもできない', async () => {
  env.realtime.ctx.postBuckets.reset();
  const s = await open(m1.client);
  await join(s);
  const posted = await ask(s, 'comment:create', { programId: ev.programId, body: '閉じる前' });
  await env.su.query("UPDATE programs SET status = 'closed' WHERE id = $1", [ev.programId]);
  try {
    assert.equal((await ask(s, 'comment:create', { programId: ev.programId, body: '閉じた後' })).error.code, 'PROGRAM_CLOSED');
    const r = await ask(s, 'reaction:toggle', { commentId: posted.comment.id, type: 'like' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal((await ask(s, 'comment:edit', { commentId: posted.comment.id, body: '直した' })).ok, true);
  } finally {
    await env.su.query("UPDATE programs SET status = 'open' WHERE id = $1", [ev.programId]);
  }
  await env.su.query("UPDATE events SET status = 'archived' WHERE id = $1", [ev.eventId]);
  try {
    assert.equal((await ask(s, 'comment:create', { programId: ev.programId, body: 'x' })).error.code, 'FORBIDDEN');
    assert.equal((await ask(s, 'reaction:toggle', { commentId: posted.comment.id, type: 'like' })).error.code, 'FORBIDDEN');
    assert.equal((await ask(s, 'comment:edit', { commentId: posted.comment.id, body: 'y' })).error.code, 'FORBIDDEN');
    assert.equal((await ask(s, 'program:join', { programId: ev.programId })).ok, true); // 閲覧はできる
  } finally {
    await env.su.query("UPDATE events SET status = 'published' WHERE id = $1", [ev.eventId]);
  }
});

test('本人の編集・削除: 本人だけ（別の人は FORBIDDEN）。ゲストも自分のものは消せる', async () => {
  env.realtime.ctx.postBuckets.reset();
  const a = await open(m1.client);
  const b = await open(m2.client);
  await join(a);
  await join(b);
  const r = await ask(a, 'comment:create', { programId: ev.programId, body: '元の文' });
  const upd = waitFor(b, 'comment:update', { filter: (c) => c.id === r.comment.id });
  const e = await ask(a, 'comment:edit', { commentId: r.comment.id, body: '直した文' });
  assert.equal(e.comment.body, '直した文');
  assert.equal(e.comment.edited, true);
  assert.equal((await upd).body, '直した文');
  assert.equal((await ask(b, 'comment:edit', { commentId: r.comment.id, body: '乗っ取り' })).error.code, 'FORBIDDEN');
  assert.equal((await ask(b, 'comment:delete', { commentId: r.comment.id })).error.code, 'FORBIDDEN');
  const gone = waitFor(b, 'comment:remove', { filter: (x) => x.commentId === r.comment.id });
  assert.equal((await ask(a, 'comment:delete', { commentId: r.comment.id })).ok, true);
  assert.deepEqual(await gone, { commentId: r.comment.id, programId: ev.programId });
  assert.equal((await ask(a, 'comment:delete', { commentId: r.comment.id })).error.code, 'NOT_FOUND');

  const g = await open(guest);
  await join(g);
  const gc = await ask(g, 'comment:create', { programId: ev.programId, body: 'ゲストの文' });
  assert.equal((await ask(a, 'comment:delete', { commentId: gc.comment.id })).error.code, 'FORBIDDEN');
  assert.equal((await ask(g, 'comment:delete', { commentId: gc.comment.id })).ok, true);
});

test('リアクション: 付け外し・件数の配信・自分のリアクション・付けたときだけ再表示（同じ人の付け直しは流さない）', async () => {
  env.realtime.ctx.postBuckets.reset();
  const a = await open(m1.client);
  const b = await open(m2.client);
  await join(a);
  await join(b);
  const c = (await ask(a, 'comment:create', { programId: ev.programId, body: 'いいねして' })).comment;
  const reflows = collect(a, 'comment:reflow');
  const counts = waitFor(a, 'comment:reactions', { filter: (x) => x.commentId === c.id });
  const r1 = await ask(b, 'reaction:toggle', { commentId: c.id, type: 'praise' });
  assert.deepEqual([r1.added, r1.type, r1.reactions], [true, 'praise', { praise: 1 }]);
  assert.deepEqual(await counts, { commentId: c.id, programId: ev.programId, reactions: { praise: 1 } });
  await sleep(100);
  assert.equal(reflows.got.length, 1);
  assert.equal(reflows.got[0].cause, 'reaction');
  assert.deepEqual(reflows.got[0].types, ['praise']);
  assert.equal(reflows.got[0].comment.id, c.id);
  // 取り消し → 付け直し: 件数は変わるが、同じ人の同じ種類は流さない
  assert.equal((await ask(b, 'reaction:toggle', { commentId: c.id, type: 'praise' })).added, false);
  assert.equal((await ask(b, 'reaction:toggle', { commentId: c.id, type: 'praise' })).added, true);
  await sleep(500); // 集約の窓（試験では 300ms）を越える
  assert.equal(reflows.stop().length, 1);
  // 知らない種類は like
  assert.equal((await ask(b, 'reaction:toggle', { commentId: c.id, type: 'evil' })).type, 'like');
  // 入り直すと自分のリアクションが返る
  const again = await join(b);
  assert.deepEqual(again.myReactions[c.id], ['like', 'praise']);
  const mine = await b.emitWithAck('program:join', { programId: ev.programId });
  assert.ok(mine.ok);
  // 他テナントの人は付けられない
  const o = await open(outsider.client);
  assert.equal((await ask(o, 'reaction:toggle', { commentId: c.id, type: 'like' })).error.code, 'NOT_FOUND');
});

test('モデレーション（REST）: 非表示・再表示・削除。モデレーター画面だけが非表示を受け取る。記録が残る', async () => {
  env.realtime.ctx.postBuckets.reset();
  const viewer = await open(m2.client);
  await join(viewer);
  const mod = await open(admin.client);
  assert.equal((await ask(mod, 'moderation:join', { eventId: ev.eventId })).ok, true);
  const nonMod = await open(m1.client);
  assert.equal((await ask(nonMod, 'moderation:join', { eventId: ev.eventId })).error.code, 'FORBIDDEN');
  await join(nonMod);
  const modNew = waitFor(mod, 'comment:new');
  const c = (await ask(nonMod, 'comment:create', { programId: ev.programId, body: '消されるかも' })).comment;
  assert.equal((await modNew).id, c.id);

  const base = `/api/t/demo/e/lt1`;
  // 権限: 聴講者は非表示を含む一覧・非表示を使えない
  assert.equal((await m1.client.get(`${base}/programs/${ev.programId}/comments?all=1`)).status, 403);
  assert.equal((await m1.client.post(`${base}/comments/${c.id}/hide`)).status, 403);
  assert.equal((await outsider.client.post(`${base}/comments/${c.id}/hide`)).status, 404);

  const removed = waitFor(viewer, 'comment:remove', { filter: (x) => x.commentId === c.id });
  const modUpd = waitFor(mod, 'comment:update', { filter: (x) => x.id === c.id });
  const h = await admin.client.post(`${base}/comments/${c.id}/hide`);
  assert.equal(h.status, 200, JSON.stringify(h.body));
  assert.equal(h.body.comment.status, 'hidden');
  assert.ok(await removed);
  assert.equal((await modUpd).status, 'hidden');
  // 一覧: 聴講者には出ない、モデレーターには出る
  const pub = await m1.client.get(`${base}/programs/${ev.programId}/comments`);
  assert.equal(pub.status, 200);
  assert.ok(!pub.body.comments.some((x) => x.id === c.id));
  assert.ok(pub.body.me.author);
  const all = await admin.client.get(`${base}/programs/${ev.programId}/comments?all=1`);
  assert.equal(all.body.comments.find((x) => x.id === c.id).status, 'hidden');
  // 非表示のものには、リアクション・本人の編集ができない（削除はできる）
  assert.equal((await ask(viewer, 'reaction:toggle', { commentId: c.id, type: 'like' })).error.code, 'NOT_FOUND');
  assert.equal((await ask(nonMod, 'comment:edit', { commentId: c.id, body: 'x' })).error.code, 'COMMENT_HIDDEN');
  // 再表示
  const back = waitFor(viewer, 'comment:update', { filter: (x) => x.id === c.id });
  assert.equal((await admin.client.post(`${base}/comments/${c.id}/unhide`)).body.comment.status, 'visible');
  assert.equal((await back).status, 'visible');
  // 削除
  const del = waitFor(viewer, 'comment:remove', { filter: (x) => x.commentId === c.id });
  assert.equal((await admin.client.delete(`${base}/comments/${c.id}`)).status, 200);
  assert.ok(await del);
  assert.equal((await admin.client.delete(`${base}/comments/${c.id}`)).status, 404);
  const acts = (await auditActions(env, { actorId: admin.userId })).map((x) => x.action);
  assert.deepEqual(acts.filter((x) => x.startsWith('comment.')), ['comment.hide', 'comment.unhide', 'comment.delete']);
  // 別の大会のパスからは見えない
  const evOther = await seedEvent(env, tA, { slug: 'lt2' });
  const c2 = (await ask(nonMod, 'comment:create', { programId: ev.programId, body: 'もう 1 件' })).comment;
  assert.equal((await admin.client.post(`/api/t/demo/e/${evOther.slug}/comments/${c2.id}/hide`)).status, 404);
});

test('投影: 固定表示・一覧・解除（REST と会場コントロール）。非表示にすると投影から外れる。もう一度流す', async () => {
  env.realtime.ctx.postBuckets.reset();
  const viewer = await open(m2.client);
  await join(viewer);
  const author = await open(m1.client);
  await join(author);
  const c1 = (await ask(author, 'comment:create', { programId: ev.programId, body: '一番' })).comment;
  const c2 = (await ask(author, 'comment:create', { programId: ev.programId, body: '二番' })).comment;
  const base = `/api/t/demo/e/lt1`;
  assert.equal((await m1.client.post(`${base}/programs/${ev.programId}/projection`, { kind: 'pin', commentId: c1.id })).status, 403);

  const up = waitFor(viewer, 'projection:update');
  const pin = await admin.client.post(`${base}/programs/${ev.programId}/projection`, { kind: 'pin', commentId: c1.id });
  assert.equal(pin.status, 200, JSON.stringify(pin.body));
  assert.equal(pin.body.projection.kind, 'pin');
  assert.equal(pin.body.projection.comment.id, c1.id);
  assert.equal((await up).projection.comment.id, c1.id);
  // 入り直すと今の投影が返る
  assert.equal((await join(viewer)).projection.comment.id, c1.id);
  // 一覧（会場コントロールから。重複・別の演目の ID は落とす）
  const ctl = await open(admin.client);
  const list = await ask(ctl, 'control:projection', {
    programId: ev.programId, kind: 'list', title: '  ランキング\n', commentIds: [c2.id, c1.id, c2.id, evB.programId],
  });
  assert.equal(list.ok, true, JSON.stringify(list));
  assert.equal(list.projection.title, 'ランキング');
  assert.deepEqual(list.projection.items.map((x) => x.id), [c2.id, c1.id]);
  assert.equal((await ask(ctl, 'control:projection', { programId: ev.programId, kind: 'list', commentIds: [] })).error.code, 'VALIDATION_ERROR');
  assert.equal((await ask(ctl, 'control:projection', { programId: ev.programId, kind: 'odd' })).error.code, 'VALIDATION_ERROR');
  assert.equal((await ask(author, 'control:projection', { programId: ev.programId, kind: 'none' })).error.code, 'FORBIDDEN');
  // 非表示にすると一覧から外れる
  const shrink = waitFor(viewer, 'projection:update', { filter: (x) => x.projection.kind === 'list' && x.projection.items.length === 1 });
  await admin.client.post(`${base}/comments/${c2.id}/hide`);
  assert.deepEqual((await shrink).projection.items.map((x) => x.id), [c1.id]);
  // 本人が削除すると一覧が空になり解除
  const none = waitFor(viewer, 'projection:update', { filter: (x) => x.projection.kind === 'none' });
  await ask(author, 'comment:delete', { commentId: c1.id });
  assert.ok(await none);
  assert.equal((await env.su.query('SELECT projection FROM programs WHERE id = $1', [ev.programId])).rows[0].projection, null);
  // もう一度流す（REST と会場コントロール。非表示は流せない）
  const c3 = (await ask(author, 'comment:create', { programId: ev.programId, body: '流して' })).comment;
  const flow = waitFor(viewer, 'comment:reflow', { filter: (x) => x.cause === 'moderator' });
  assert.equal((await admin.client.post(`${base}/comments/${c3.id}/flow`)).status, 200);
  const f = await flow;
  assert.deepEqual([f.comment.id, f.types], [c3.id, []]);
  const flow2 = waitFor(viewer, 'comment:reflow', { filter: (x) => x.cause === 'moderator' });
  assert.equal((await ask(ctl, 'control:flow', { commentId: c3.id })).ok, true);
  assert.ok(await flow2);
  assert.equal((await m1.client.post(`${base}/comments/${c3.id}/flow`)).status, 403);
  await admin.client.post(`${base}/comments/${c2.id}/unhide`);
  await admin.client.post(`${base}/comments/${c3.id}/hide`);
  assert.equal((await admin.client.post(`${base}/comments/${c3.id}/flow`)).status, 409);
});

test('control:top-comments: リアクションの多い表示中のコメント', async () => {
  env.realtime.ctx.postBuckets.reset();
  env.realtime.ctx.reactionBuckets.reset();
  const p2 = (await env.su.query(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id) VALUES ($1, $2, $3, 'ランキング', $4) RETURNING id",
    [tA, ev.eventId, ev.trackId, env.mediaServerId],
  )).rows[0].id;
  const a = await open(m1.client);
  const b = await open(m2.client);
  const g = await open(guest);
  const x = (await ask(a, 'comment:create', { programId: p2, body: 'x' })).comment;
  const y = (await ask(a, 'comment:create', { programId: p2, body: 'y' })).comment;
  await ask(a, 'comment:create', { programId: p2, body: 'z' });
  for (const s of [b, g]) await ask(s, 'reaction:toggle', { commentId: y.id, type: 'like' });
  await ask(b, 'reaction:toggle', { commentId: y.id, type: 'smile' });
  await ask(g, 'reaction:toggle', { commentId: x.id, type: 'like' });
  const ctl = await open(admin.client);
  const r = await ask(ctl, 'control:top-comments', { programId: p2, n: 5 });
  assert.deepEqual(r.comments, [{ id: y.id, total: 3 }, { id: x.id, total: 1 }]);
  assert.equal((await ask(a, 'control:top-comments', { programId: p2 })).error.code, 'FORBIDDEN');
});
