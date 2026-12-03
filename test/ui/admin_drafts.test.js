'use strict';

// 管理画面の操作の見張り（2026-11-30 の点検で見つかった不具合の再発の見張り）:
//   - 作成のボタンを続けて押すと同じものが 2 つできた（要求の間はボタンを止める。admin-kit の runner）
//   - ほかの保存（NG 語の追加・会場 QR の保存）の後の読み直しで、書きかけの欄がサーバの値に戻った（data-draft で保つ）
//   - 期限の入力の誤りが「now から…」の英語まじり・欄の名前なしで出た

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

test.before(async () => {
  env = await startTestApp({ socket: true, pages: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
});
test.after(async () => { await env?.stop(); });

// 人の入力と同じく input・change を起こして値を入れる
const set = (page, node, value) => {
  node.value = value;
  node.dispatchEvent(new page.window.Event('input', { bubbles: true }));
  node.dispatchEvent(new page.window.Event('change', { bubbles: true }));
};
const count = async (sql, p) => (await env.su.query(sql, p)).rows[0].n;

test('テナント管理: 大会の作成を続けて 2 回押しても 1 つだけできる', async () => {
  const page = await openPage(env, admin.client, '/t/demo/admin', { html: 'tenant-admin.html', script: 'tenant-admin.js' });
  try {
    await until(() => page.$('[data-event="lt1"]'), { msg: '一覧' });
    set(page, page.$('#ta-ev-title'), '二重');
    click(page, page.$('#ta-ev-create'));
    click(page, page.$('#ta-ev-create'));
    await until(async () => (await count("SELECT count(*)::int AS n FROM events WHERE title = '二重'")) >= 1, { msg: '作成' });
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(await count("SELECT count(*)::int AS n FROM events WHERE title = '二重'"), 1);
    assert.equal(page.$('#ta-ev-create').disabled, false, '終わったら押せる');
  } finally {
    page.close();
  }
});

test('テナント管理: 期限の誤りは欄の名前つきの日本語で出る', async () => {
  const page = await openPage(env, admin.client, '/t/demo/admin#invites', { html: 'tenant-admin.html', script: 'tenant-admin.js' });
  try {
    await until(() => page.$('[data-event="lt1"]'), { msg: '一覧' });
    set(page, page.$('#ta-inv-days'), '200');
    click(page, page.$('#ta-inv-create'));
    await until(() => !page.$('#ta-msg').classList.contains('hidden'), { msg: '知らせ' });
    assert.equal(page.text('#ta-msg'), '有効期限: 今から 180 日以内の日時にしてください');
  } finally {
    page.close();
  }
});

test('テナント管理の設定: 書きかけの注意書きは NG 語を足しても消えない', async () => {
  const page = await openPage(env, admin.client, '/t/demo/admin#settings', { html: 'tenant-admin.html', script: 'tenant-admin.js' });
  try {
    await until(() => !page.$('#ta-set-save').disabled, { msg: '設定の読み込み' });
    // 「サーバの既定の注意書きを使う」を外してから書く（付いている間は注意書きの欄を書けない）
    const def = page.$('#ta-set-notice-default');
    def.checked = false;
    def.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    assert.equal(page.$('#ta-set-notice').disabled, false);
    set(page, page.$('#ta-set-notice'), '書きかけの注意書き');
    set(page, page.$('#ta-set-ng'), 'block');
    set(page, page.$('#ta-ng-word'), 'だめ');
    click(page, page.$('#ta-ng-add'));
    await until(() => page.$('#ta-ng .tag') && page.$('#ta-ng .tag').textContent.includes('だめ'), { msg: 'NG 語' });
    assert.equal(page.$('#ta-set-notice').value, '書きかけの注意書き');
    assert.equal(page.$('#ta-set-notice-default').checked, false);
    assert.equal(page.$('#ta-set-notice').disabled, false);
    assert.equal(page.$('#ta-set-ng').value, 'block');
    assert.ok(!page.$('#ta-set-form .save-bar').classList.contains('hidden'), '書きかけがあるので保存の帯は出たまま');
    // 保存すると書きかけは忘れ、以後はサーバの値を出す
    click(page, page.$('#ta-set-save'));
    await until(() => /設定を保存しました/.test(page.text('#ta-msg')), { msg: '保存' });
    const r = await admin.client.get('/api/t/demo/admin/settings');
    assert.equal(r.body.settings.posterNotice, '書きかけの注意書き');
    assert.ok(page.$('#ta-set-form .save-bar').classList.contains('hidden'), '保存したら帯を消す');
  } finally {
    page.close();
  }
});

test('テナント管理の設定: 「元に戻す」で書きかけを捨てて読み込んだ値に戻す', async () => {
  const page = await openPage(env, admin.client, '/t/demo/admin#settings', { html: 'tenant-admin.html', script: 'tenant-admin.js' });
  try {
    await until(() => !page.$('#ta-set-save').disabled, { msg: '設定の読み込み' });
    const before = page.$('#ta-set-video').value;
    set(page, page.$('#ta-set-video'), before === 'on' ? 'off' : 'on');
    const bar = page.$('#ta-set-form .save-bar');
    assert.ok(!bar.classList.contains('hidden'));
    click(page, [...bar.querySelectorAll('button')].find((b) => b.textContent === '元に戻す'));
    assert.equal(page.$('#ta-set-video').value, before);
    assert.ok(bar.classList.contains('hidden'));
  } finally {
    page.close();
  }
});

test('大会の管理: 大会の情報の書きかけは、ほかの保存（NG 語）の読み直しで消えない。会場 QR も同じ帯でまとめて保存する', async () => {
  const link = await admin.client.post('/api/t/demo/admin/guest-links', { eventId: ev.eventId, label: 'QR', expiresInDays: 5 });
  assert.equal(link.status, 201, JSON.stringify(link.body));
  const page = await openPage(env, admin.client, '/t/demo/lt1/manage', { html: 'event-manage.html', script: 'event-manage.js' });
  try {
    await until(() => !page.$('#em-ev-save').disabled, { msg: '読み込み' });
    set(page, page.$('#em-ev-title'), '書きかけの大会名');
    set(page, page.$('#em-ev-desc'), '書きかけの説明');
    // ほかの保存（大会の NG 語を足す）→ 読み直し
    set(page, page.$('#em-ng-word'), '読み直しの合図');
    click(page, page.$('#em-ng-add'));
    await until(() => page.$('#em-ng .tag')?.textContent.includes('読み直しの合図'), { msg: 'NG 語' });
    assert.equal(page.$('#em-ev-title').value, '書きかけの大会名');
    assert.equal(page.$('#em-ev-desc').value, '書きかけの説明');
    assert.ok(!page.$('#em-info-form .save-bar').classList.contains('hidden'), '書きかけがあるので保存の帯は出たまま');
    // 会場 QR も選んで、帯の「保存」でまとめて保存する
    set(page, page.$('#em-qr'), link.body.guestLink.id);
    click(page, page.$('#em-ev-save'));
    await until(() => /大会の情報と会場の参加 QR のリンクを保存しました/.test(page.text('#em-msg') || ''), { msg: `保存（${page.text('#em-msg')}）` });
    const row = (await env.su.query('SELECT title, description, qr_guest_link_id FROM events WHERE id = $1', [ev.eventId])).rows[0];
    assert.deepEqual([row.title, row.description, row.qr_guest_link_id], ['書きかけの大会名', '書きかけの説明', link.body.guestLink.id]);
    assert.ok(page.$('#em-info-form .save-bar').classList.contains('hidden'), '保存したら帯を消す');
    // 会場 QR の変更も監査ログに残る
    const a = await env.su.query("SELECT details FROM audit_logs WHERE action = 'event.update' AND details->'keys' ? 'qrGuestLinkId'");
    assert.equal(a.rowCount, 1);
  } finally {
    page.close();
  }
});
