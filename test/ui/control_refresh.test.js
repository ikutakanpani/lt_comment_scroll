'use strict';

// 画面: 会場コントロール（public/js/control.js）の一覧の読み直しと、Socket の知らせの順序（doc/v2/09_portal_pwa.md §7.12）。
//   control.test.js と分けてある: 同じプロセスで前に開いた画面の処理の続きが、次の画面に触れることがあり
//   （jsdom の試験の道具の性質。実際のブラウザでは画面ごとに実行環境が別）、応答を止めて順序を確かめるこの試験が
//   不安定になったため。このファイルは、画面を 1 つしか開かない。

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf } = require('../helpers/socket');
const { openPage, until, click, holdFetch } = require('../helpers/ui');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];
let env;
let tA;
let ev;
let admin;

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  await env.su.query("UPDATE programs SET title = '一番目', sort_order = 1 WHERE id = $1", [ev.programId]);
  await env.su.query(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, sort_order) VALUES ($1, $2, $3, '二番目', $4, 2)",
    [tA, ev.eventId, ev.trackId, env.mediaServerId],
  );
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

const rows = (page) => page.$$('#c-rooms tr');

test('会場コントロール: 一覧を読み直している間に届いた変更（ほかの端末の並び替え）は、遅れて返った一覧で元に戻さない', async () => {
  const h = holdFetch('/api/t/demo/e/lt1'); // 大会の中身。サーバは読み終えたが、画面へはまだ届かない状態を作る
  const page = await openPage(env, admin.client, '/t/demo/lt1/tr/main/control', { html: 'control.html', script: 'control.js', setup: h.setup });
  const other = await socketOf(env, admin.client, sockets); // 別の会場コントロール
  const titles = () => rows(page).map((tr) => tr.querySelector('td:nth-child(2) div').textContent.replace('▶ ', ''));
  const ids = async () => (await env.su.query('SELECT id FROM programs WHERE track_id = $1 ORDER BY sort_order', [ev.trackId])).rows.map((r) => r.id);
  try {
    await until(() => rows(page).length === 2, { msg: '演目の一覧' });
    await other.emitWithAck('event:join', { eventId: ev.eventId });
    await other.emitWithAck('control:join', { trackId: ev.trackId });
    const before = titles();
    const order = await ids();
    assert.deepEqual(before, ['一番目', '二番目']);
    // 「一覧を更新」→ 読み直しの応答（古い並び）を止める
    h.on = true;
    click(page, page.$('#c-refresh'));
    await until(() => h.held.length === 1, { msg: '読み直し' });
    // その間に、別の端末が並びを入れ替える（知らせはすぐ届く）
    const swapped = [order[1], order[0]];
    assert.ok(!(await other.emitWithAck('programs:reorder', { trackId: ev.trackId, orderIds: swapped })).error);
    await until(() => titles().join() === [before[1], before[0]].join(), { msg: '知らせで並びが替わる' });
    // 止めていた応答（古い並び）が届く。新しい並びを古い並びで上書きしない（取り直す）
    h.release();
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(titles(), [before[1], before[0]], '遅れて返った一覧で並びを戻さない');
    assert.deepEqual(await ids(), swapped);

    // 読み直しを 2 回続けて始めたとき、先に始めた方の応答が後から届いても、それで上書きしない
    h.on = true;
    click(page, page.$('#c-refresh'));
    await until(() => h.held.length === 1, { msg: '1 回目の読み直し' });
    assert.ok(!(await other.emitWithAck('programs:reorder', { trackId: ev.trackId, orderIds: order })).error);
    await until(() => titles().join() === before.join(), { msg: '並びを戻す知らせ' });
    click(page, page.$('#c-refresh'));
    await until(() => h.held.length === 2, { msg: '2 回目の読み直し' });
    const [first, second] = h.held.splice(0);
    h.on = false;
    second(); // 新しい方が先に届く
    await new Promise((r) => setTimeout(r, 150));
    first(); // 古い方（入れ替えた並び）が後から届く
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(titles(), before, '古い応答で上書きしない');
  } finally {
    h.release();
    page.close();
  }
});
