'use strict';

// 投稿者の ID（大会ごとの短い ID）と、モデレーション画面の投稿者の情報（ID・メールアドレス）。仕様: doc/v2/09_portal_pwa.md §7.14
//   ID は、投稿者の鍵（コメントの author。大会ごとの値）の先頭 4 バイトを 16 進 8 文字にしたもの（画面が作る）。
//   モデレーション画面には常に出す。視聴のコメント一覧に出すかは設定（大会 → テナント → 出さない）。
//   メールアドレスは、テナント管理者には全部、大会管理者・スタッフには一部を伏せて返す。ゲストには無い。

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask, GID } = require('../helpers/socket');
const { openPage, until } = require('../helpers/ui');
const { createGuestLink } = require('../../src/auth/guests');
const { mergeSettings, settingsOf, effectiveCommentAuthorId } = require('../../src/domain/tenants');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];
let env;
let tA;
let ev;
let evB; // 同じテナントの別の大会
let ta; //  テナント管理者
let ea; //  大会 lt1 の大会管理者
let mem; // メンバー
let twin; // メンバーと同じニックネームの別の人
let guest;
const sock = new Map();

/** 画面と同じ作り方（public/js/common.js の authorIdOf） */
const idOf = (author) => Buffer.from(author, 'base64url').subarray(0, 4).toString('hex');
const post = async (who, programId, body) => {
  env.realtime.ctx.postBuckets.reset();
  const r = await ask(sock.get(who), 'comment:create', { programId, body });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.comment;
};
const join = async (who, programId) => {
  env.realtime.ctx.joinBuckets.reset();
  const r = await ask(sock.get(who), 'program:join', { programId });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
const setTenant = async (commentAuthorId) => {
  const r = await ta.client.patch('/api/t/demo/admin/settings', { commentAuthorId });
  assert.equal(r.status, 200, JSON.stringify(r.body));
};
const setEvent = async (commentAuthorId) => {
  const r = await ta.client.patch('/api/t/demo/e/lt1/manage', { settings: { commentAuthorId } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
};

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  evB = await seedEvent(env, tA, { slug: 'lt-b', title: '別の大会' });
  const user = (email, nickname) => newUser(env, authnFactory, { tenantId: tA, email, nickname });
  ta = await user('ta@example.com', 'テナント管理者');
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, ta.userId]);
  ea = await user('ea@example.com', '大会管理者');
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role, event_id) VALUES ($1, $2, 'event_admin', $3)", [tA, ea.userId, ev.eventId]);
  mem = await user('taro@example.com', 'たろう');
  twin = await user('other-taro@example.net', 'たろう');
  await env.su.query('UPDATE users SET email_idp_verified = true WHERE id = $1', [twin.userId]);
  const { token } = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.eventId });
  guest = { client: env.client() };
  assert.equal((await guest.client.post(`/api/guest-links/${token}/join`, { nickname: 'たろう', acceptTerms: true })).status, 201);
  assert.ok(guest.client.cookie(GID));
  for (const u of [ta, ea, mem, twin, guest]) sock.set(u, await socketOf(env, u.client, sockets));
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

test('設定の読み方と確かめ: 決めていなければ出さない。大会は決めていればその値・無ければテナントの値', () => {
  assert.equal(settingsOf({}).commentAuthorId, false);
  assert.equal(settingsOf({ commentAuthorId: true }).commentAuthorId, true);
  assert.equal(settingsOf({ commentAuthorId: 'yes' }).commentAuthorId, false);
  assert.equal(effectiveCommentAuthorId(null, null), false);
  assert.equal(effectiveCommentAuthorId({}, { commentAuthorId: true }), true);
  assert.equal(effectiveCommentAuthorId({ commentAuthorId: false }, { commentAuthorId: true }), false);
  assert.equal(effectiveCommentAuthorId({ commentAuthorId: true }, {}), true);
  const bad = (raw, patch, opts) => assert.throws(() => mergeSettings(raw, patch, opts), (e) => e.status === 400 || e.code === 'VALIDATION');
  assert.deepEqual(mergeSettings({}, { commentAuthorId: true }), { commentAuthorId: true });
  bad({}, { commentAuthorId: null });
  bad({}, { commentAuthorId: 'on' });
  assert.deepEqual(mergeSettings({ commentAuthorId: true }, { commentAuthorId: null }, { scope: 'event' }), {});
  assert.deepEqual(mergeSettings({}, { commentAuthorId: false }, { scope: 'event' }), { commentAuthorId: false });
});

test('ID: 同じ大会の中で、同じ人は同じ ID・別の人（同じニックネームでも）は別の ID。大会をまたぐと変わる', async () => {
  const a1 = await post(mem, ev.programId, 'たろうの 1 件目');
  const a2 = await post(mem, ev.programId, 'たろうの 2 件目');
  const b = await post(twin, ev.programId, '別のたろう');
  const g = await post(guest, ev.programId, 'ゲストのたろう');
  assert.deepEqual([a1.displayName, b.displayName, g.displayName], ['たろう', 'たろう', 'たろう']);
  assert.match(idOf(a1.author), /^[0-9a-f]{8}$/);
  assert.equal(idOf(a1.author), idOf(a2.author));
  assert.equal(new Set([idOf(a1.author), idOf(b.author), idOf(g.author)]).size, 3);
  const other = await post(mem, evB.programId, '別の大会で');
  assert.notEqual(idOf(other.author), idOf(a1.author));
});

test('視聴に出すかは設定: 入室の応答の showAuthorId（大会 → テナント → 出さない）', async () => {
  assert.equal((await join(mem, ev.programId)).showAuthorId, false);
  await setTenant(true);
  assert.equal((await join(mem, ev.programId)).showAuthorId, true);
  assert.equal((await join(guest, ev.programId)).showAuthorId, true);
  await setEvent(false);
  assert.equal((await join(mem, ev.programId)).showAuthorId, false);
  assert.equal((await join(mem, evB.programId)).showAuthorId, true, '別の大会はテナントに従う');
  await setTenant(false);
  await setEvent(true);
  assert.equal((await join(mem, ev.programId)).showAuthorId, true);
  const manage = (await ta.client.get('/api/t/demo/e/lt1/manage')).body;
  assert.equal(manage.event.settings.commentAuthorId, true);
  assert.equal(manage.tenantCommentAuthorId, false);
  assert.equal((await ta.client.patch('/api/t/demo/e/lt1/manage', { settings: { commentAuthorId: 'yes' } })).status, 400);
  await setEvent(null);
  assert.equal((await join(mem, ev.programId)).showAuthorId, false);
});

test('モデレーションの一覧: 投稿者の情報（種類・メール）。テナント管理者には全部、大会管理者には一部を伏せる。ゲストにはメールが無い', async () => {
  const url = `/api/t/demo/e/lt1/programs/${ev.programId}/comments?all=1`;
  const full = await ta.client.get(url);
  assert.equal(full.status, 200);
  const keyOf = (body) => full.body.comments.find((c) => c.body === body).author;
  assert.deepEqual(full.body.authors[keyOf('たろうの 1 件目')], { kind: 'user', email: 'taro@example.com', emailVerified: false, emailMasked: false });
  assert.deepEqual(full.body.authors[keyOf('別のたろう')], { kind: 'user', email: 'other-taro@example.net', emailVerified: true, emailMasked: false });
  assert.deepEqual(full.body.authors[keyOf('ゲストのたろう')], { kind: 'guest', email: null, emailVerified: false, emailMasked: false });
  assert.equal(Object.keys(full.body.authors).length, 3);
  const masked = await ea.client.get(url);
  assert.deepEqual(masked.body.authors[keyOf('たろうの 1 件目')], { kind: 'user', email: 't***@example.com', emailVerified: false, emailMasked: true });
  assert.deepEqual(masked.body.authors[keyOf('別のたろう')], { kind: 'user', email: 'o***@example.net', emailVerified: true, emailMasked: true });
  assert.ok(!JSON.stringify(masked.body).includes('taro@example.com'));
  // 視聴の一覧（all なし）には、投稿者の情報を載せない
  const pub = await mem.client.get(`/api/t/demo/e/lt1/programs/${ev.programId}/comments`);
  assert.equal(pub.status, 200);
  assert.equal(pub.body.authors, undefined);
  assert.ok(!JSON.stringify(pub.body).includes('@example'));
  // 入室の応答・新着にもメールアドレスは載らない
  assert.ok(!JSON.stringify(await join(mem, ev.programId)).includes('@example'));
});

test('コメント 1 件の投稿者（新着の分を画面が引く）: 権限のある人だけ。退会した人・テナントを抜けた人はメールなし', async () => {
  const c = await post(twin, ev.programId, '新着のコメント');
  const url = (id) => `/api/t/demo/e/lt1/comments/${id}/author`;
  const r = await ta.client.get(url(c.id));
  assert.deepEqual(r.body, { author: { key: c.author, kind: 'user', email: 'other-taro@example.net', emailVerified: true, emailMasked: false } });
  assert.equal((await ea.client.get(url(c.id))).body.author.email, 'o***@example.net');
  assert.equal((await mem.client.get(url(c.id))).status, 403);
  assert.equal((await guest.client.get(url(c.id))).status, 403);
  const g = await post(guest, ev.programId, 'ゲストの新着');
  assert.deepEqual((await ta.client.get(url(g.id))).body.author, { key: g.author, kind: 'guest', email: null, emailVerified: false, emailMasked: false });
  // テナントを抜けた人: コメントは残るが、メールは返さない（所属が無い人の行は読めない）
  const gone = await newUser(env, authnFactory, { tenantId: tA, email: 'gone@example.com', nickname: '抜ける人' });
  sock.set(gone, await socketOf(env, gone.client, sockets));
  const gc = await post(gone, ev.programId, '抜ける前のコメント');
  await env.su.query('DELETE FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2', [tA, gone.userId]);
  assert.deepEqual((await ta.client.get(url(gc.id))).body.author, { key: gc.author, kind: 'user', email: null, emailVerified: false, emailMasked: false });
  // 退会した人（投稿者の ID が空）: 情報なし
  await env.su.query('UPDATE comments SET author_user_id = NULL WHERE id = $1', [gc.id]);
  assert.deepEqual((await ta.client.get(url(gc.id))).body, { author: null });
});

// ---------- 画面 ----------
test('画面（視聴）: 設定が「出す」のときだけ、名前の横に ID が出る。同じニックネームでも ID で見分けられる', async () => {
  await ask(sock.get(ta), 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  const open = () => openPage(env, mem.client, '/t/demo/lt1/tr/main', { html: 'watch.html', script: 'watch.js' });
  const itemOf = (page, body) => page.$$('#w-feed .msg').find((n) => n.querySelector('.bubble').textContent === body);
  let page = await open();
  try {
    await until(() => itemOf(page, 'たろうの 1 件目'), { msg: 'コメント' });
    assert.equal(page.$$('#w-feed .c-aid').length, 0, '既定は出さない');
  } finally {
    page.close();
  }
  await setTenant(true);
  page = await open();
  try {
    await until(() => itemOf(page, 'たろうの 1 件目') && itemOf(page, 'たろうの 1 件目').querySelector('.meta .c-aid'), { msg: 'ID' });
    const aid = (body) => itemOf(page, body).querySelector('.meta .c-aid').textContent;
    assert.match(aid('たろうの 1 件目'), /^ID:[0-9a-f]{8}$/);
    assert.equal(aid('たろうの 1 件目'), aid('たろうの 2 件目'));
    assert.notEqual(aid('たろうの 1 件目'), aid('別のたろう'));
    assert.notEqual(aid('たろうの 1 件目'), aid('ゲストのたろう'));
    // 名前はそのまま（ID は名前の要素の外）
    assert.equal(itemOf(page, '別のたろう').querySelector('.meta .name').textContent, 'たろう');
    // 新しく届いたコメントにも出る
    const c = await post(twin, ev.programId, 'いま届いたコメント');
    await until(() => itemOf(page, 'いま届いたコメント'), { msg: '届いたコメント' });
    assert.equal(aid('いま届いたコメント'), `ID:${idOf(c.author)}`);
  } finally {
    page.close();
  }
  await setTenant(false);
});

test('画面（モデレーション）: 設定によらず ID を出し、メールアドレスも出す（大会管理者には伏せた形）。新着の投稿者も引く。ID・メールで絞り込める', async () => {
  const rowOf = (page, body) => page.$$('#mod-list .mod-row').find((n) => n.querySelector('.mod-body').textContent === body);
  const page = await openPage(env, ta.client, '/t/demo/lt1/moderation', { html: 'moderation.html', script: 'moderation.js' });
  try {
    await until(() => rowOf(page, 'たろうの 1 件目'), { msg: '一覧' });
    const head = (body) => rowOf(page, body).querySelector('.mod-head');
    assert.match(head('たろうの 1 件目').querySelector('.c-aid').textContent, /^ID:[0-9a-f]{8}$/);
    assert.equal(head('たろうの 1 件目').querySelector('.mod-email').textContent, 'taro@example.com');
    assert.equal(head('たろうの 1 件目').querySelector('.mod-email-ok'), null);
    assert.equal(head('別のたろう').querySelector('.mod-email').textContent, 'other-taro@example.net');
    assert.ok(head('別のたろう').querySelector('.mod-email-ok'), '確認済みの印');
    assert.equal(head('ゲストのたろう').querySelector('.mod-email').textContent, 'ゲスト');
    // 新着: 知らない投稿者は 1 件引いて出す
    const fresh = await newUser(env, authnFactory, { tenantId: tA, email: 'fresh@example.com', nickname: '初めての人' });
    sock.set(fresh, await socketOf(env, fresh.client, sockets));
    await post(fresh, ev.programId, '初めてのコメント');
    await until(() => rowOf(page, '初めてのコメント') && head('初めてのコメント').querySelector('.mod-email'), { msg: '新着の投稿者' });
    assert.equal(head('初めてのコメント').querySelector('.mod-email').textContent, 'fresh@example.com');
    // 絞り込み: メールアドレス・ID
    const q = page.$('#f-q');
    const search = (text) => { q.value = text; q.dispatchEvent(new page.window.Event('input', { bubbles: true })); };
    search('other-taro@');
    await until(() => page.$$('#mod-list .mod-row').length > 0 && page.$$('#mod-list .mod-row').every((n) => n.querySelector('.mod-email').textContent === 'other-taro@example.net'), { msg: 'メールで絞り込み' });
    const id = head('別のたろう').querySelector('.c-aid').textContent.slice(3);
    search(id);
    await until(() => page.$$('#mod-list .mod-row').length > 0 && page.$$('#mod-list .mod-row').every((n) => n.querySelector('.c-aid').textContent === `ID:${id}`), { msg: 'ID で絞り込み' });
  } finally {
    page.close();
  }
  const masked = await openPage(env, ea.client, '/t/demo/lt1/moderation', { html: 'moderation.html', script: 'moderation.js' });
  try {
    await until(() => rowOf(masked, 'たろうの 1 件目'), { msg: '一覧（大会管理者）' });
    assert.equal(rowOf(masked, 'たろうの 1 件目').querySelector('.mod-email').textContent, 't***@example.com');
    assert.match(rowOf(masked, 'たろうの 1 件目').querySelector('.c-aid').textContent, /^ID:[0-9a-f]{8}$/);
  } finally {
    masked.close();
  }
});

test('画面（テナント管理・大会の管理）: 「投稿者の ID」の欄で設定する。大会は「テナントに従う（いまは…）」を選べる', async () => {
  await setTenant(true);
  let page = await openPage(env, ta.client, '/t/demo/admin#settings', { html: 'tenant-admin.html', script: 'tenant-admin.js' });
  try {
    await until(() => page.$('#ta-set-author-id').value === 'on', { msg: 'テナントの設定' });
  } finally {
    page.close();
  }
  page = await openPage(env, ta.client, '/t/demo/lt1/manage', { html: 'event-manage.html', script: 'event-manage.js' });
  try {
    await until(() => page.$('#em-ev-author-id option'), { msg: '大会の設定' });
    assert.deepEqual(page.$$('#em-ev-author-id option').map((o) => o.textContent), ['テナントに従う（いまは出す）', '出す', '出さない']);
    assert.equal(page.$('#em-ev-author-id').value, '');
  } finally {
    page.close();
  }
  await setTenant(false);
});
