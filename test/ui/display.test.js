'use strict';

// 画面: コメント表示（public/display.html・js/display.js）。実物の画面の JS を jsdom で動かす。
// 仕様: doc/v2/02_architecture.md §5・§6、06 §4、01 §4.9（ステージはトラックごと）

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask } = require('../helpers/socket');
const { openPage, until } = require('../helpers/ui');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];
let env;
let ev;
let p2;
let admin;
let member;

test.before(async () => {
  env = await startTestApp({ socket: true });
  const tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  p2 = (await env.su.query(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, sort_order) VALUES ($1, $2, $3, '二番目の演目', $4, 2) RETURNING id",
    [tA, ev.eventId, ev.trackId, env.mediaServerId],
  )).rows[0].id;
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const reactText = (page, id) => {
  const n = page.$(`.d-msg[data-id="${id}"] .d-react`);
  return n ? n.textContent : null;
};

test('トラックのコメント表示: オンエアに追従し、コメント・非表示・投影・参加 QR を映す', async () => {
  const op = await socketOf(env, admin.client, sockets);
  const poster = await socketOf(env, member.client, sockets);
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main/display', { html: 'display.html', script: 'display.js' });
  try {
    await until(() => page.text('#d-title') === '演目の開始をお待ちください', { msg: '待機の表示' });
    // 先に 1 件投稿しておく（履歴として出る）
    await ask(poster, 'program:join', { programId: ev.programId });
    const first = await ask(poster, 'comment:create', { programId: ev.programId, body: '最初のコメント' });
    assert.equal(first.ok, true, JSON.stringify(first));
    // オンエアに出すと、その演目に切り替わり履歴が出る
    assert.equal((await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId })).ok, true);
    await until(() => page.text('#d-title') === '演目', { msg: 'オンエアの演目の題名' });
    await until(() => page.$$('.d-msg').length === 1, { msg: '履歴' });
    assert.equal(page.text('.d-msg .d-body'), '最初のコメント');
    assert.equal(page.text('.d-msg .d-name'), 'メンバー：');
    assert.equal(page.text('#d-status'), '受付中');
    // 新しいコメント
    const c2 = await ask(poster, 'comment:create', { programId: ev.programId, body: '二つ目' });
    await until(() => page.$$('.d-msg').length === 2, { msg: '新しいコメント' });
    // リアクションの件数
    await ask(op, 'reaction:toggle', { commentId: c2.comment.id, type: 'like' });
    await until(() => reactText(page, c2.comment.id) === '👍1', { msg: 'リアクションの件数' });
    // 非表示で消え、再表示で時刻の順の位置に戻る
    assert.equal((await admin.client.post(`/api/t/demo/e/lt1/comments/${first.comment.id}/hide`)).status, 200);
    await until(() => page.$$('.d-msg').length === 1, { msg: '非表示' });
    assert.equal((await admin.client.post(`/api/t/demo/e/lt1/comments/${first.comment.id}/unhide`)).status, 200);
    await until(() => page.$$('.d-msg').length === 2, { msg: '再表示' });
    assert.equal(page.$$('.d-msg')[0].dataset.id, first.comment.id);
    // 投影（固定表示）
    const pin = await admin.client.post(`/api/t/demo/e/lt1/programs/${ev.programId}/projection`, { kind: 'pin', commentId: c2.comment.id });
    assert.equal(pin.status, 200);
    await until(() => page.$('.proj-layer:not(.hidden) .proj-pin'), { msg: '固定表示' });
    assert.equal(page.text('.proj-pin .proj-body'), '二つ目');
    // 参加 QR（トラックごと）
    assert.equal(page.$('canvas.display-qr'), null);
    assert.equal((await ask(op, 'track:set-qr', { trackId: ev.trackId, visible: true })).ok, true);
    await until(() => page.$('canvas.display-qr:not(.hidden)'), { msg: '参加 QR' });
    assert.ok(page.$('#d-stage').classList.contains('has-qr'));
    await ask(op, 'track:set-qr', { trackId: ev.trackId, visible: false });
    await until(() => page.$('canvas.display-qr.hidden'), { msg: '参加 QR を隠す' });
    // 別の演目に切り替えると、表示が入れ替わる（前の演目のコメント・投影は消える）
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: p2 });
    await until(() => page.text('#d-title') === '二番目の演目', { msg: '演目の切替' });
    await until(() => page.$$('.d-msg').length === 0 && page.$('.proj-layer.hidden'), { msg: '前の演目の表示を消す' });
    // 前の演目へのコメントは出ない
    await ask(poster, 'comment:create', { programId: ev.programId, body: '前の演目へ' });
    await sleep(200);
    assert.equal(page.$$('.d-msg').length, 0);
    // 待機へ
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: null });
    await until(() => page.text('#d-title') === '演目の開始をお待ちください', { msg: '待機へ戻る' });
  } finally {
    page.close();
  }
});

test('演目を指定したコメント表示: オンエアに関係なくその演目を映す。演目の削除で知らせる', async () => {
  const op = await socketOf(env, admin.client, sockets);
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  const page = await openPage(env, member.client, `/t/demo/lt1/p/${p2}/display`, { html: 'display.html', script: 'display.js' });
  try {
    await until(() => page.text('#d-title') === '二番目の演目', { msg: '指定した演目' });
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: p2 });
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
    await sleep(200);
    assert.equal(page.text('#d-title'), '二番目の演目');
    // 受付の終了は見出しに出る
    assert.equal((await admin.client.patch(`/api/t/demo/e/lt1/programs/${p2}`, { status: 'closed' })).status, 200);
    await until(() => page.text('#d-status') === '終了', { msg: '受付の終了' });
    assert.equal((await admin.client.delete(`/api/t/demo/e/lt1/programs/${p2}`)).status, 200);
    await until(() => page.text('#d-title') === 'この演目は削除されました', { msg: '削除の知らせ' });
  } finally {
    page.close();
  }
});

test('見られない大会・トラックは、その旨を出す', async () => {
  const outsiderTenant = await seedTenant(env, 'other', 'Other');
  const outsider = await newUser(env, authnFactory, { tenantId: outsiderTenant, email: 'o@example.com', nickname: '外の人' });
  const page = await openPage(env, outsider.client, '/t/demo/lt1/tr/main/display', { html: 'display.html', script: 'display.js' });
  try {
    await until(() => page.text('#d-title') === '大会が見つかりません', { msg: '見つからない' });
  } finally {
    page.close();
  }
  const page2 = await openPage(env, member.client, '/t/demo/lt1/tr/nope/display', { html: 'display.html', script: 'display.js' });
  try {
    await until(() => page2.text('#d-title') === 'トラックが見つかりません', { msg: 'トラックが無い' });
  } finally {
    page2.close();
  }
});
