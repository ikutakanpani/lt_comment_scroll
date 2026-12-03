'use strict';

// 画面: 参加者の画面で v1 から抜けていたもの（2026-12-01 の点検）。仕様: doc/v2/09_portal_pwa.md §2.7〜§2.9、06 §4.3
//   Enter で送信・受付終了でもリアクション・待機中も直前の演目へ送れる・演目の説明・投影を映像の上に・
//   大会ページのオンエアの追従と演目名のリンク・ゲストのテーマの切り替え。

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask } = require('../helpers/socket');
const { openPage, until, click, holdAcks, holdFetch } = require('../helpers/ui');
const { createGuestLink } = require('../../src/auth/guests');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];
let env;
let tA;
let ev;
let p2;
let admin;
let member;

const one = async (text, params) => (await env.su.query(text, params)).rows[0];
const items = (page) => page.$$('#w-feed .msg');
const itemOf = (page, body) => items(page).find((n) => n.querySelector('.bubble').textContent === body);
const newProgram = async (title, extra = '') => (await one(
  `INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, sort_order${extra ? ', status' : ''})
   VALUES ($1, $2, $3, $4, $5, 9${extra ? ", 'closed'" : ''}) RETURNING id`,
  [tA, ev.eventId, ev.trackId, title, env.mediaServerId],
)).id;

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  await env.su.query("UPDATE programs SET title = '一番目', description = '一番目の説明です。\n2 行目もあります。' WHERE id = $1", [ev.programId]);
  p2 = await newProgram('二番目');
  await env.su.query("INSERT INTO tracks (tenant_id, event_id, slug, name, sort_order) VALUES ($1, $2, 'sub', 'サブ', 2)", [tA, ev.eventId]);
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

test('投稿欄: Enter で送信・Shift+Enter では送らない（v1 と同じ）。演目の説明を題名の下に出す（押すと開く）', async () => {
  const page = await openPage(env, member.client, `/t/demo/lt1/p/${ev.programId}`, { html: 'watch.html', script: 'watch.js' });
  try {
    await until(() => page.text('#w-title') === '一番目' && !page.$('#w-input').disabled, { msg: '演目' });
    // 投稿欄に操作の説明（Enter で送信・Shift+Enter で改行）は書かない（2026-12-01 利用者の判断。動きは v1 と同じ）
    assert.equal(page.$('#w-input').getAttribute('placeholder'), 'コメントを書く');
    assert.ok(!page.$('#w-desc').classList.contains('hidden'));
    assert.equal(page.text('#w-desc'), '一番目の説明です。\n2 行目もあります。');
    click(page, page.$('#w-desc'));
    assert.ok(page.$('#w-desc').classList.contains('open'), '押すと全部を出す');
    const key = (shiftKey) => {
      const e = new page.window.KeyboardEvent('keydown', { key: 'Enter', shiftKey, bubbles: true, cancelable: true });
      page.$('#w-input').dispatchEvent(e);
      return e;
    };
    page.$('#w-input').value = '改行したい';
    assert.equal(key(true).defaultPrevented, false, 'Shift+Enter は改行（送らない）');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(itemOf(page, '改行したい'), undefined);
    page.$('#w-input').value = 'Enter で送る';
    assert.equal(key(false).defaultPrevented, true);
    await until(() => itemOf(page, 'Enter で送る'), { msg: 'Enter で送信' });
    assert.equal(page.$('#w-input').value, '');
  } finally {
    page.close();
  }
});

test('受付終了の演目: 投稿は止めるが、リアクションと自分のコメントの編集・削除はできる（06 §4.3。v1 と同じ）', async () => {
  const p3 = await newProgram('三番目');
  const ms = await socketOf(env, member.client, sockets);
  await ask(ms, 'program:join', { programId: p3 });
  assert.ok((await ask(ms, 'comment:create', { programId: p3, body: '終わる前の声' })).comment);
  await env.su.query("UPDATE programs SET status = 'closed' WHERE id = $1", [p3]);
  const page = await openPage(env, member.client, `/t/demo/lt1/p/${p3}`, { html: 'watch.html', script: 'watch.js' });
  try {
    await until(() => itemOf(page, '終わる前の声'), { msg: 'コメント' });
    assert.equal(page.$('#w-input').disabled, true, '投稿は止める');
    assert.equal(page.$('#w-clap').disabled, true);
    assert.match(page.text('#w-closed'), /受付は終了しました（リアクションはできます）/);
    const chip = () => itemOf(page, '終わる前の声').querySelector('.react-chip[data-type="praise"]');
    assert.equal(chip().disabled, false, 'リアクションは押せる');
    assert.ok(itemOf(page, '終わる前の声').querySelector('.more-btn'), '自分のコメントの「…」（編集・削除）も出す');
    click(page, chip());
    assert.ok(chip().classList.contains('on'), '押した瞬間に付く');
    await until(async () => (await one('SELECT count(*)::int AS n FROM reactions r JOIN comments c ON c.id = r.comment_id WHERE c.program_id = $1', [p3])).n === 1, { msg: 'サーバでも付いた' });
  } finally {
    page.close();
  }
});

test('トラック視聴の待機: 直前の演目へコメント・拍手を送れる（v1 と同じ）。次の演目がオンエアになれば切り替わる', async () => {
  const op = await socketOf(env, admin.client, sockets);
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main', { html: 'watch.html', script: 'watch.js' });
  try {
    await until(() => page.text('#w-title') === '一番目', { msg: 'オンエア' });
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: null });
    await until(() => page.text('#w-title') === '待機中', { msg: '待機' });
    await until(() => /直前の演目「一番目」にコメント・拍手を送れます/.test(page.text('#w-closed')), { msg: '待機の案内' });
    await until(() => !page.$('#w-input').disabled && !page.$('#w-clap').disabled, { msg: '送れる' });
    page.$('#w-input').value = '待機中の拍手';
    click(page, page.$('#w-send'));
    await until(() => itemOf(page, '待機中の拍手'), { msg: '待機中に送った' });
    assert.equal((await one("SELECT program_id FROM comments WHERE body = '待機中の拍手'")).program_id, ev.programId, '直前の演目へ');
    // ほかの人の新しいコメントも届く（直前の演目のルームに入り直している）
    const other = await socketOf(env, admin.client, sockets);
    await ask(other, 'program:join', { programId: ev.programId });
    await ask(other, 'comment:create', { programId: ev.programId, body: '待機中の別の声' });
    await until(() => itemOf(page, '待機中の別の声'), { msg: '待機中も新着が届く' });
    // 次の演目へ
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: p2 });
    await until(() => page.text('#w-title') === '二番目' && items(page).length === 0, { msg: '次の演目' });
    assert.ok(page.$('#w-closed').classList.contains('hidden'));
  } finally {
    page.close();
  }
});

test('入り直しの応答が遅れて届いても、待つ間に送った・届いたコメントは消さず、消されたものは戻さない（待機・演目の切替。lt の上の試験で見つけた）', async () => {
  const op = await socketOf(env, admin.client, sockets);
  const other = await socketOf(env, admin.client, sockets);
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  await ask(other, 'program:join', { programId: ev.programId });
  await ask(other, 'comment:create', { programId: ev.programId, body: '消される声' });
  const kept = (await ask(other, 'comment:create', { programId: ev.programId, body: '残る声' })).comment;
  const h = holdAcks('program:join'); // サーバは一覧を読み終えたが、画面へはまだ届かない状態を作る
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main', { html: 'watch.html', script: 'watch.js', setup: h.setup });
  try {
    await until(() => page.text('#w-title') === '一番目' && itemOf(page, '消される声'), { msg: 'オンエア' });
    // 待機へ: 直前の演目へ入り直す応答（一覧は「消される声」を含み、この後の投稿を含まない）を止める
    h.on = true;
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: null });
    await until(() => h.held.length === 1, { msg: '入り直しの応答（サーバは一覧を読み終えた）' });
    await until(() => page.text('#w-title') === '待機中' && !page.$('#w-input').disabled, { msg: '待機で送れる' });
    page.$('#w-input').value = '応答待ちの間の拍手';
    click(page, page.$('#w-send'));
    await until(() => itemOf(page, '応答待ちの間の拍手'), { msg: '送った' });
    await ask(other, 'comment:create', { programId: ev.programId, body: '応答待ちの間の別の声' });
    await until(() => itemOf(page, '応答待ちの間の別の声'), { msg: '届いた' });
    const gone = (await one("SELECT id FROM comments WHERE body = '消される声'")).id;
    assert.ok((await ask(other, 'comment:delete', { commentId: gone })).commentId);
    await until(() => !itemOf(page, '消される声'), { msg: '消された' });
    // 一覧にあるコメントへのリアクション（数は一覧より新しい）
    assert.ok(!(await ask(other, 'reaction:toggle', { commentId: kept.id, type: 'praise' })).error);
    const praise = () => itemOf(page, '残る声').querySelector('.react-chip[data-type="praise"]').textContent;
    await until(() => /1$/.test(praise()), { msg: 'リアクションの数' });
    h.release();
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(itemOf(page, '応答待ちの間の拍手'), '自分の投稿は、遅れて届いた一覧で消えない');
    assert.ok(itemOf(page, '応答待ちの間の別の声'), 'ほかの人の新着も消えない');
    assert.equal(itemOf(page, '消される声'), undefined, '待つ間に消されたものは戻さない');
    assert.match(praise(), /1$/, 'リアクションの数を一覧の古い数に戻さない');
    assert.match(page.text('#w-closed'), /直前の演目「一番目」にコメント・拍手を送れます/);

    // 演目の切替でも同じ: 次の演目の応答を待つ間に届いたコメントを消さない
    h.on = true;
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: p2 });
    await until(() => h.held.length === 1, { msg: '次の演目の応答（サーバは一覧を読み終えた）' });
    await ask(other, 'program:join', { programId: p2 });
    await ask(other, 'comment:create', { programId: p2, body: '次の演目の最初の声' });
    await until(() => itemOf(page, '次の演目の最初の声'), { msg: '次の演目の新着' });
    h.release();
    await until(() => page.text('#w-title') === '二番目', { msg: '次の演目' });
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(itemOf(page, '次の演目の最初の声'), '遅れて届いた一覧で消えない');
    assert.equal(itemOf(page, '応答待ちの間の拍手'), undefined, '前の演目のコメントは残さない');
  } finally {
    h.release();
    page.close();
  }
});

test('トラック視聴: 投影（固定表示）を映像の上に出す（会場モニターと同じ）', async () => {
  const op = await socketOf(env, admin.client, sockets);
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  const ms = await socketOf(env, member.client, sockets);
  await ask(ms, 'program:join', { programId: ev.programId });
  const c = (await ask(ms, 'comment:create', { programId: ev.programId, body: '投影されるコメント' })).comment;
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main', { html: 'watch.html', script: 'watch.js' });
  try {
    await until(() => page.text('#w-title') === '一番目', { msg: 'オンエア' });
    const r = await admin.client.post(`/api/t/demo/e/lt1/programs/${ev.programId}/projection`, { kind: 'pin', commentId: c.id });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await until(() => /投影されるコメント/.test(page.text('#w-stage .proj-layer') || ''), { msg: '投影' });
    assert.ok(!page.$('#w-stage .proj-layer').classList.contains('hidden'));
    await admin.client.post(`/api/t/demo/e/lt1/programs/${ev.programId}/projection`, { kind: 'none' });
  } finally {
    page.close();
  }
});

test('大会ページ: オンエアの演目名は演目ページへのリンク・説明を 1 行。2 トラックなら知らせ、1 トラックなら自動で演目ページへ', async () => {
  const op = await socketOf(env, admin.client, sockets);
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  let page = await openPage(env, member.client, '/t/demo/lt1', { html: 'event.html', script: 'event.js' });
  try {
    await until(() => page.$('[data-track="main"] a.tc-onair'), { msg: 'オンエアの演目名' });
    assert.equal(page.$('[data-track="main"] a.tc-onair').getAttribute('href'), `/t/demo/lt1/p/${ev.programId}`);
    assert.equal(page.text('[data-track="main"] .lr-desc'), '一番目の説明です。 2 行目もあります。');
    // トラックが 2 つ: 移さずに知らせる
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: p2 });
    await until(() => !page.$('#e-onair').classList.contains('hidden'), { msg: '知らせ' });
    assert.match(page.text('#e-onair'), /メイン: 「二番目」がオンエアになりました/);
    assert.equal(page.$('#e-onair a').getAttribute('href'), `/t/demo/lt1/p/${p2}`);
    assert.deepEqual(page.navigations, []);
  } finally {
    page.close();
  }
  // トラックが 1 つの大会: 自動切替（既定 ON）なら、その演目ページへ移る（v1 と同じ）
  const ev2 = await seedEvent(env, tA, { slug: 'lt2', title: '1 トラックの大会' });
  page = await openPage(env, member.client, '/t/demo/lt2', { html: 'event.html', script: 'event.js' });
  try {
    await until(() => page.$$('#e-tracks .room-card').length === 1, { msg: 'トラック' });
    await new Promise((r) => setTimeout(r, 200));
    await ask(op, 'track:set-on-air', { trackId: ev2.trackId, programId: ev2.programId });
    await until(() => page.navigations.length === 1, { msg: '演目ページへ' });
    assert.equal(page.navigations[0], `/t/demo/lt2/p/${ev2.programId}`);
  } finally {
    page.close();
  }
});

test('大会ページ: 中身を読み直す間に届いたオンエアの知らせは、遅れて返った中身より優先する（オンエアを古い演目に戻さない）', async () => {
  const op = await socketOf(env, admin.client, sockets);
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  const h = holdFetch('/api/t/demo/e/lt1'); // 大会の中身。サーバは読み終えたが、画面へはまだ届かない状態を作る
  const page = await openPage(env, member.client, '/t/demo/lt1', { html: 'event.html', script: 'event.js', setup: h.setup });
  const onAirHref = () => { const a = page.$('[data-track="main"] a.tc-onair'); return a ? a.getAttribute('href') : null; };
  try {
    await until(() => onAirHref() === `/t/demo/lt1/p/${ev.programId}`, { msg: 'オンエアの演目名' });
    // 大会のルームに入れた（知らせが届く）ことを確かめる
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: p2 });
    await until(() => onAirHref() === `/t/demo/lt1/p/${p2}`, { msg: '知らせが届く' });
    // 大会の変更の知らせで中身を読み直す。その応答（オンエアは二番目）を止めている間に、オンエアが一番目に替わる
    h.on = true;
    assert.equal((await admin.client.patch('/api/t/demo/e/lt1/manage', { title: 'LT 大会' })).status, 200);
    await until(() => h.held.length >= 1, { msg: '中身の読み直し（サーバは読み終えた）' });
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
    await until(() => onAirHref() === `/t/demo/lt1/p/${ev.programId}`, { msg: '知らせで一番目' });
    h.release();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(onAirHref(), `/t/demo/lt1/p/${ev.programId}`, '遅れて返った中身でオンエアを戻さない');
  } finally {
    h.release();
    page.close();
  }
});

test('ゲスト: 大会ページの帯と視聴の画面の上に、テーマの切り替え（共通の枠が出ないため）', async () => {
  const link = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.eventId });
  const g = env.client();
  assert.equal((await g.post(`/api/guest-links/${link.url.split('/').pop()}/join`, { nickname: 'ゲスト', acceptTerms: true })).status, 201);
  let page = await openPage(env, g, '/t/demo/lt1', { html: 'event.html', script: 'event.js' });
  try {
    await until(() => !page.$('#e-guest').classList.contains('hidden'), { msg: 'ゲストの帯' });
    assert.ok(page.$('#e-guest .theme-toggle'));
  } finally {
    page.close();
  }
  page = await openPage(env, g, `/t/demo/lt1/p/${ev.programId}`, { html: 'watch.html', script: 'watch.js' });
  try {
    await until(() => page.$('.topbar .theme-toggle'), { msg: '視聴の画面のテーマ' });
  } finally {
    page.close();
  }
});
