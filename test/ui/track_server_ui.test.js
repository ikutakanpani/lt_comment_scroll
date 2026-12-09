'use strict';

// 大会の管理の画面: 中継サーバを選べるのはトラックまで（演目の編集に「中継サーバ」の欄は無い）。
// トラックの中継サーバを変えると演目も一緒に移り、配信中の演目があれば、保存の前に「配信が切れます」と確かめる。
// 仕様: doc/v2/07_media_servers.md §4、doc/v2/09_portal_pwa.md §3.3

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser, MEDIA_SECRET } = require('../helpers/flows');
const { fakeLiveKit, addMediaServer, postWebhook, published, unpublished } = require('../helpers/media');
const { openPage, until, click } = require('../helpers/ui');

const authnFactory = () => new SoftAuthenticator();
const SECRET2 = 'vm2-livekit-api-secret-abcdefghijklmn';
let env;
let lk1;
let tA;
let ev;
let vm2;
let admin;

const one = async (text, params) => (await env.su.query(text, params)).rows[0];
const btnIn = (node, text) => node && [...node.querySelectorAll('button')].find((b) => b.textContent === text);
const set = (page, node, value) => {
  node.value = value;
  node.dispatchEvent(new page.window.Event('input', { bubbles: true }));
  node.dispatchEvent(new page.window.Event('change', { bubbles: true }));
};
const serverOf = async () => (await one('SELECT media_server_id FROM programs WHERE id = $1', [ev.programId])).media_server_id;
const open = (confirm) => openPage(env, admin.client, '/t/demo/lt1/manage', { html: 'event-manage.html', script: 'event-manage.js', confirm });
/** 「トラックと演目」のタブで、メインのトラックの「設定」を開いて、中継サーバのプルダウンを返す */
async function trackServerSelect(page) {
  click(page, page.$('[data-tab="programs"]'));
  await until(() => page.$('[data-track="main"] .tr-head'), { msg: 'トラックの行' });
  click(page, btnIn(page.$('[data-track="main"] .tr-head'), '設定'));
  await until(() => page.$(`[data-draft="track:${ev.trackId}:server"]`), { msg: 'トラックの設定' });
  return page.$(`[data-draft="track:${ev.trackId}:server"]`);
}

test.before(async () => {
  env = await startTestApp({ socket: true });
  lk1 = await fakeLiveKit({ apiKey: 'key-vm1', secret: MEDIA_SECRET });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  await env.su.query('UPDATE media_servers SET api_url = $2 WHERE id = $1', [env.mediaServerId, lk1.url]);
  vm2 = await addMediaServer(env, { name: 'VM2', wsUrl: 'wss://vm2.example.test', apiKey: 'key-vm2', secret: SECRET2, tenantId: tA });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
});
test.after(async () => {
  await env?.stop();
  await lk1?.close();
});

test('大会の管理: 演目の編集に「中継サーバ」の欄は無い。トラックの設定の「中継サーバ」を変えると、演目も一緒に移る', async () => {
  const page = await open(true);
  try {
    await until(() => page.text('#em-title').startsWith('大会の管理'), { msg: '大会の管理' });
    const sel = await trackServerSelect(page);
    // 演目の編集を開く: 題名・トラックの欄はあり、中継サーバの欄は無い
    click(page, btnIn(page.$(`[data-program="${ev.programId}"]`), '編集'));
    await until(() => page.$(`[data-draft="prog:${ev.programId}:title"]`), { msg: '演目の編集' });
    assert.ok(page.$(`[data-draft="prog:${ev.programId}:trackId"]`));
    assert.equal(page.$(`[data-draft="prog:${ev.programId}:mediaServerId"]`), null);
    const labels = page.$$(`[data-program="${ev.programId}"] label`).map((n) => n.textContent);
    assert.ok(!labels.some((t) => t.includes('中継サーバ')), labels.join('／'));
    // トラックの設定: 欄の名前は「中継サーバ」（前は「新しい演目の中継サーバ」）
    assert.equal(sel.getAttribute('aria-label'), 'メイン の中継サーバ');
    assert.ok(!page.document.body.textContent.includes('新しい演目の中継サーバ'));
    assert.equal(await serverOf(), env.mediaServerId);
    set(page, sel, vm2);
    click(page, btnIn(sel.closest('.arow-details') || page.$('[data-track="main"]'), '保存'));
    await until(async () => (await serverOf()) === vm2, { msg: '演目も一緒に移る' });
    await until(() => /トラックの中継サーバを保存しました。\s*演目 1 件も移しました。/.test(page.text('#em-msg')), { msg: '結果の知らせ' });
    assert.ok(!page.text('#em-msg').includes('配信が切れました'));
  } finally {
    page.close();
    await admin.client.patch(`/api/t/demo/e/lt1/tracks/${ev.trackId}`, { defaultMediaServerId: null });
  }
  assert.equal(await serverOf(), env.mediaServerId);
});

test('大会の管理: 配信中の演目があるトラックの中継サーバを変えるときは、先に「配信が切れます」と確かめる。「キャンセル」なら変えない', async () => {
  const pid = ev.programId;
  await postWebhook(env, published(`lt-${pid}`, `lt-present-${pid}`, 'TR_U'));
  lk1.state.removed.length = 0;
  // 「キャンセル」: 何も送らない
  const no = await open(false);
  try {
    await until(() => no.text('#em-title').startsWith('大会の管理'), { msg: '大会の管理' });
    let asked = '';
    globalThis.confirm = (text) => { asked = text; return false; }; // 画面のスクリプトは、大域の confirm を呼ぶ（helpers/ui.js）
    const sel = await trackServerSelect(no);
    await until(() => no.$(`[data-program="${pid}"]`).textContent.includes('配信中'), { msg: '配信中の札' });
    set(no, sel, vm2);
    click(no, btnIn(sel.closest('.arow-details') || no.$('[data-track="main"]'), '保存'));
    await until(() => asked !== '', { msg: '確かめ' });
    assert.match(asked, /配信中の演目（演目）の配信が切れます/);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(await serverOf(), env.mediaServerId, 'キャンセルなら変えない');
    assert.deepEqual(lk1.state.removed, []);
  } finally {
    no.close();
  }
  // 「OK」: 演目も移り、前のサーバから発表者を外す。結果に、配信が切れた演目を出す
  const yes = await open(true);
  try {
    await until(() => yes.text('#em-title').startsWith('大会の管理'), { msg: '大会の管理' });
    const sel = await trackServerSelect(yes);
    await until(() => yes.$(`[data-program="${pid}"]`).textContent.includes('配信中'), { msg: '配信中の札' });
    set(yes, sel, vm2);
    click(yes, btnIn(sel.closest('.arow-details') || yes.$('[data-track="main"]'), '保存'));
    await until(async () => (await serverOf()) === vm2, { msg: '演目も一緒に移る' });
    await until(() => /演目 1 件も移しました。配信中だった 1 件（演目）は配信が切れました/.test(yes.text('#em-msg')), { msg: '結果の知らせ' });
    assert.ok(yes.$('#em-msg').classList.contains('bad'), '配信が切れたときは目立つ色で出す');
    await env.media.moveCutsSettled();
    assert.deepEqual(lk1.state.removed, [[`lt-${pid}`, `lt-present-${pid}`]]);
  } finally {
    yes.close();
    await postWebhook(env, unpublished(`lt-${pid}`, `lt-present-${pid}`, 'TR_U'));
    await admin.client.patch(`/api/t/demo/e/lt1/tracks/${ev.trackId}`, { defaultMediaServerId: null });
  }
});
