'use strict';

// 画面: 発表者による自分の演目の題名・説明の編集（発表ページ）と、その設定（テナント管理・大会の管理の大会の情報と演目）。
// 仕様: doc/v2/04_roles_permissions.md §4.6、09 §2.10・§2.12

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { openPage, until, click } = require('../helpers/ui');

const authnFactory = () => new SoftAuthenticator();
let env;
let tA;
let ev;
let admin;
let presenter;

const one = async (text, params) => (await env.su.query(text, params)).rows[0];
const btnIn = (node, text) => node && [...node.querySelectorAll('button')].find((b) => b.textContent === text);
const set = (page, node, value) => {
  node.value = value;
  node.dispatchEvent(new page.window.Event('input', { bubbles: true }));
  node.dispatchEvent(new page.window.Event('change', { bubbles: true }));
};
const submit = (page, form) => form.dispatchEvent(new page.window.Event('submit', { bubbles: true, cancelable: true }));
const presentUrl = () => `/t/demo/lt1/p/${ev.programId}/present`;

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  await env.su.query("UPDATE programs SET title = '最初の題名', description = '最初の説明' WHERE id = $1", [ev.programId]);
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  presenter = await newUser(env, authnFactory, { tenantId: tA, email: 'p@example.com', nickname: '発表者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role, event_id, program_id) VALUES ($1, $2, 'presenter', $3, $4)",
    [tA, presenter.userId, ev.eventId, ev.programId]);
});
test.after(async () => {
  await env?.stop();
});

test('発表ページ: できない設定では「題名・説明を編集」を出さない。できる設定なら、開いて保存すると題名が変わる', async () => {
  let page = await openPage(env, presenter.client, presentUrl(), { html: 'present.html', script: 'present.js' });
  try {
    await until(() => page.text('#p-title') === '最初の題名（発表）', { msg: '題名' });
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(page.$('#p-edit').classList.contains('hidden'), '既定（テナント: できない）では出さない');
  } finally {
    page.close();
  }
  assert.equal((await admin.client.patch('/api/t/demo/admin/settings', { presenterEdit: true })).status, 200);
  page = await openPage(env, presenter.client, presentUrl(), { html: 'present.html', script: 'present.js' });
  try {
    await until(() => !page.$('#p-edit').classList.contains('hidden'), { msg: '編集のボタン' });
    assert.ok(page.$('#p-edit-form').classList.contains('hidden'), '押すまで欄は閉じている');
    click(page, page.$('#p-edit-open'));
    assert.ok(!page.$('#p-edit-form').classList.contains('hidden'));
    assert.equal(page.$('#p-edit-title').value, '最初の題名');
    assert.equal(page.$('#p-edit-desc').value, '最初の説明');
    // 題名を空にすると送らない
    page.$('#p-edit-title').value = '  ';
    submit(page, page.$('#p-edit-form'));
    assert.match(page.text('#p-edit-msg'), /題名を入れてください/);
    page.$('#p-edit-title').value = '発表者が変えた題名';
    page.$('#p-edit-desc').value = '発表者が変えた説明';
    submit(page, page.$('#p-edit-form'));
    await until(() => page.text('#p-title') === '発表者が変えた題名（発表）', { msg: '上の題名' });
    await until(() => /保存しました/.test(page.text('#p-edit-msg')), { msg: '保存の知らせ' });
    assert.ok(page.$('#p-edit-form').classList.contains('hidden'), '保存したら閉じる');
    const row = await one('SELECT title, description FROM programs WHERE id = $1', [ev.programId]);
    assert.deepEqual([row.title, row.description], ['発表者が変えた題名', '発表者が変えた説明']);
    // ほかの画面（大会の管理）で題名が変わったら、上の題名も変わる
    assert.equal((await admin.client.patch(`/api/t/demo/e/lt1/programs/${ev.programId}`, { title: '管理者が変えた題名' })).status, 200);
    await until(() => page.text('#p-title') === '管理者が変えた題名（発表）', { msg: 'ほかの画面の変更' });
    // 開いている間に「できない」に変わった: 保存で断られ、欄を閉じて理由を出す
    assert.equal((await admin.client.patch('/api/t/demo/admin/settings', { presenterEdit: false })).status, 200);
    click(page, page.$('#p-edit-open'));
    assert.equal(page.$('#p-edit-title').value, '管理者が変えた題名');
    submit(page, page.$('#p-edit-form'));
    await until(() => /編集できない設定です/.test(page.text('#p-edit-msg')), { msg: '断られた理由' });
    assert.ok(page.$('#p-edit-form').classList.contains('hidden'));
    assert.ok(page.$('#p-edit-open').classList.contains('hidden'));
  } finally {
    page.close();
  }
  // 大会管理者（発表者ではない）が発表ページを開いても、編集は出さない（大会の管理で変える）
  assert.equal((await admin.client.patch('/api/t/demo/admin/settings', { presenterEdit: true })).status, 200);
  page = await openPage(env, admin.client, presentUrl(), { html: 'present.html', script: 'present.js' });
  try {
    await until(() => /（発表）$/.test(page.text('#p-title')), { msg: '題名' });
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(page.$('#p-edit').classList.contains('hidden'));
  } finally {
    page.close();
  }
});

test('設定の画面: テナント管理の「設定」・大会の管理の「大会の情報」・演目の「編集」で、できる・できない・上位に従うを選んで保存する', async () => {
  await admin.client.patch('/api/t/demo/admin/settings', { presenterEdit: false });
  let page = await openPage(env, admin.client, '/t/demo/admin#settings', { html: 'tenant-admin.html', script: 'tenant-admin.js' });
  try {
    await until(() => !page.$('#ta-set-save').disabled, { msg: '設定の読み込み' });
    assert.equal(page.$('#ta-set-presenter-edit').value, 'off', 'テナントの既定はできない');
    set(page, page.$('#ta-set-presenter-edit'), 'on');
    click(page, page.$('#ta-set-save'));
    await until(async () => (await one('SELECT settings FROM tenants WHERE id = $1', [tA])).settings.presenterEdit === true, { msg: 'テナントの保存' });
  } finally {
    page.close();
  }
  page = await openPage(env, admin.client, '/t/demo/lt1/manage', { html: 'event-manage.html', script: 'event-manage.js' });
  try {
    await until(() => !page.$('#em-ev-save').disabled, { msg: '読み込み' });
    const sel = page.$('#em-ev-presenter-edit');
    assert.equal(sel.value, '', '大会の既定はテナントに従う');
    assert.equal(sel.options[0].textContent, 'テナントに従う（いまはできる）');
    set(page, sel, 'off');
    click(page, page.$('#em-ev-save'));
    await until(async () => (await one('SELECT settings FROM events WHERE id = $1', [ev.eventId])).settings.presenterEdit === false, { msg: '大会の保存' });
    // 画面は保存の後に読み直して行を描き直す（知らせはその後）。描き直す前の行を掴まないよう、知らせまで待つ
    await until(() => page.text('#em-msg').includes('大会の情報を保存しました。'), { msg: '保存して読み直した' });
    // 演目の「編集」の欄: 大会に従う（いまはできない）→ できる
    const row = await until(() => page.$(`[data-program="${ev.programId}"]`), { msg: '演目の行' });
    click(page, btnIn(row, '編集 ▾') || [...row.querySelectorAll('button')].find((b) => b.textContent.startsWith('編集')));
    const field = await until(() => [...row.querySelectorAll('label.field')].find((l) => /発表者による題名・説明の編集/.test(l.textContent)), { msg: '演目の設定の欄' });
    const ps = field.querySelector('select');
    assert.equal(ps.value, '');
    await until(() => ps.options[0].textContent === '大会に従う（いまはできない）', { msg: `選択肢（${ps.options[0].textContent}）` });
    set(page, ps, 'on');
    click(page, btnIn(row, '保存'));
    await until(async () => (await one('SELECT presenter_edit FROM programs WHERE id = $1', [ev.programId])).presenter_edit === true, { msg: '演目の保存' });
  } finally {
    page.close();
  }
  // 実効の値: 演目の「できる」が大会の「できない」に勝つ
  assert.equal((await presenter.client.get(`/api/t/demo/e/lt1/programs/${ev.programId}/own`)).body.editable, true);
});
