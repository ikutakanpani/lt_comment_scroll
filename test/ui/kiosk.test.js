'use strict';

// 画面: キオスクのラッパー（public/kiosk.html・js/kiosk.js）。https://{host}/kiosk#k=<キー>（v1 と同じ URL）。
// 実物の画面の JS を jsdom で動かし、本物のサーバで割当を解決する（iframe の中身は読み込まない）。
// 仕様: doc/v2/08_devices.md §7

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { openPage, until } = require('../helpers/ui');

const authnFactory = () => new SoftAuthenticator();
let env;
let ev;
let admin;
let kiosk;
let key;
const A = '/api/t/demo/admin/devices';

test.before(async () => {
  env = await startTestApp({ socket: true });
  const tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  kiosk = (await admin.client.post(A, { kind: 'kiosk', name: '受付', dmScale: 1.5 })).body.device;
  key = (await admin.client.post(`${A}/${kiosk.id}/key`)).body.key;
});
test.after(async () => {
  await env?.stop();
});

test('キオスク: 未割り当ての案内 → 割り当てると表示の画面を開き、割当の変更の知らせですぐ貼り替える。キーは URL から消す', async () => {
  const page = await openPage(env, null, `/kiosk#k=${key}`, { html: 'kiosk.html', script: 'kiosk.js' });
  try {
    await until(() => /未割り当て/.test(page.text('#k-msg')), { msg: '未割り当て' });
    assert.match(page.text('#k-msg'), new RegExp(kiosk.code));
    assert.equal(page.window.location.hash, '', 'キーは URL から消す');
    assert.equal(page.window.localStorage.getItem('ltcs_kiosk_key'), key);
    // 割り当てる → 知らせ（表示の画面からの postMessage の代わりに直接起こす）ですぐ解決し直す
    await admin.client.put(`${A}/${kiosk.id}/assignment`, { eventId: ev.eventId });
    page.window.dispatchEvent(new page.window.MessageEvent('message', { data: { type: 'ltcs:kiosk-resolve' }, origin: ORIGIN }));
    await until(() => page.$('#k-frame').getAttribute('src'), { msg: '表示の画面' });
    assert.equal(page.$('#k-frame').getAttribute('src'), `/t/demo/lt1/tr/main/live?dev=${kiosk.code}&dm=1.5`);
    assert.ok(page.$('#k-msg').classList.contains('hidden'));
    // コメント表示へ変える
    await admin.client.patch(`/api/t/demo/e/lt1/outputs/${kiosk.id}`, { displayMode: 'display' });
    page.window.dispatchEvent(new page.window.MessageEvent('message', { data: { type: 'ltcs:kiosk-resolve' }, origin: ORIGIN }));
    await until(() => /\/display\?/.test(page.$('#k-frame').getAttribute('src')), { msg: 'コメント表示' });
    // 別のオリジンからの知らせは無視する
    await admin.client.delete(`${A}/${kiosk.id}/assignment`);
    page.window.dispatchEvent(new page.window.MessageEvent('message', { data: { type: 'ltcs:kiosk-resolve' }, origin: 'https://evil.example' }));
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(page.$('#k-msg').classList.contains('hidden'), '別のオリジンでは解決し直さない');
    // キーを再発行 → 前のキーは使えない旨
    await admin.client.post(`${A}/${kiosk.id}/key`);
    page.window.dispatchEvent(new page.window.MessageEvent('message', { data: { type: 'ltcs:kiosk-resolve' }, origin: ORIGIN }));
    await until(() => /キーは使えません/.test(page.text('#k-msg')), { msg: '使えないキー' });
  } finally {
    page.close();
  }
});

test('キオスク: キーが無ければ起動の案内', async () => {
  const page = await openPage(env, null, '/kiosk', { html: 'kiosk.html', script: 'kiosk.js' });
  try {
    await until(() => /デバイスキーが設定されていません/.test(page.text('#k-msg')), { msg: 'キーが無いときの案内' });
  } finally {
    page.close();
  }
});
