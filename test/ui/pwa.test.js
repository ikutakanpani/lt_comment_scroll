'use strict';

// 画面: PWA の画面側（js/pwa.js）。Service Worker の登録・新しい版の案内・インストールの案内。
// ブラウザが無いので、navigator.serviceWorker と beforeinstallprompt は偽物。仕様: doc/v2/09_portal_pwa.md §4.4・§4.5・§7.3

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, newUser } = require('../helpers/flows');
const { openPage, until, click } = require('../helpers/ui');

const authnFactory = () => new SoftAuthenticator();
let env;
let member;

test.before(async () => {
  env = await startTestApp({ socket: true });
  const tA = await seedTenant(env, 'demo', 'Demo');
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
});
test.after(async () => {
  await env?.stop();
});

const btnIn = (node, text) => node && [...node.querySelectorAll('button')].find((b) => b.textContent === text);

/** 偽の navigator.serviceWorker（register を記録し、controllerchange を起こせる） */
function fakeServiceWorker(w, { controller = null } = {}) {
  const sw = new w.EventTarget();
  const reg = { updates: 0, update: async () => { reg.updates += 1; } };
  sw.controller = controller;
  sw.registered = [];
  sw.reg = reg;
  sw.register = async (url, opts) => { sw.registered.push([url, opts]); return reg; };
  Object.defineProperty(w.navigator, 'serviceWorker', { configurable: true, value: sw });
  return sw;
}

function userAgent(w, ua, touch = 0) {
  Object.defineProperty(w.navigator, 'userAgent', { configurable: true, value: ua });
  Object.defineProperty(w.navigator, 'maxTouchPoints', { configurable: true, value: touch });
}

const PORTAL = { html: 'portal.html', script: 'portal.js' };

test('新しい版の案内: 初めての登録では出さず、入れ替わったら「更新」（押すと読み直す）。見えるようになったら版を確かめる', async () => {
  let sw;
  const page = await openPage(env, member.client, '/portal', { ...PORTAL, setup: (w) => { sw = fakeServiceWorker(w); } });
  try {
    await until(() => sw.registered.length === 1, { msg: '登録' });
    assert.deepEqual(sw.registered[0], ['/sw.js', { scope: '/' }]);
    sw.dispatchEvent(new page.window.Event('controllerchange')); // 初めての制御（clients.claim）
    assert.equal(page.$('#pwa-update'), null);
    sw.dispatchEvent(new page.window.Event('controllerchange')); // 新しい版
    const bar = await until(() => page.$('#pwa-update'), { msg: '更新の案内' });
    assert.equal(bar.querySelector('span').textContent, '新しい版があります。');
    sw.dispatchEvent(new page.window.Event('controllerchange'));
    assert.equal(page.$$('#pwa-update').length, 1, '重ねて出さない');
    click(page, btnIn(bar, '更新'));
    assert.deepEqual(page.navigations, [page.window.location.href]);
    // 画面が見えるようになったら版を確かめる
    await until(() => sw.registered.length === 1, { msg: '登録の完了' });
    page.document.dispatchEvent(new page.window.Event('visibilitychange'));
    await until(() => sw.reg.updates >= 1, { msg: '版の確認' });
  } finally {
    page.close();
  }
});

test('インストールの案内: 対応ブラウザは「アプリとして追加」（押すとブラウザの案内）、iOS・macOS の Safari は手順、閉じたら出さない、ホーム画面から開いたら出さない', async () => {
  // Chrome・Edge: beforeinstallprompt を受けたらボタン
  let page = await openPage(env, member.client, '/portal', { ...PORTAL, setup: (w) => fakeServiceWorker(w) });
  try {
    await until(() => page.$$('#p-tenants .room-card').length === 1, { msg: 'ポータル' });
    assert.ok(page.$('#p-install').classList.contains('hidden'), '受けるまでは出さない');
    const ev = new page.window.Event('beforeinstallprompt', { cancelable: true });
    let prompted = 0;
    ev.prompt = () => { prompted += 1; };
    ev.userChoice = Promise.resolve({ outcome: 'accepted' });
    page.window.dispatchEvent(ev);
    assert.ok(ev.defaultPrevented, 'ブラウザの既定の案内は止める');
    const b = await until(() => btnIn(page.$('#p-install'), 'アプリとして追加'), { msg: 'ボタン' });
    click(page, b);
    await until(() => prompted === 1, { msg: 'ブラウザの案内' });
    await until(() => page.$('#p-install').classList.contains('hidden'), { msg: '押した後は消す' });
  } finally {
    page.close();
  }
  // iPhone: 手順。閉じたら（覚えて）出さない
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
  page = await openPage(env, member.client, '/portal', { ...PORTAL, setup: (w) => { fakeServiceWorker(w); userAgent(w, iphone, 5); } });
  try {
    await until(() => !page.$('#p-install').classList.contains('hidden'), { msg: 'iOS の手順' });
    assert.match(page.text('#p-install'), /共有ボタン.*ホーム画面に追加/);
    click(page, btnIn(page.$('#p-install'), '閉じる'));
    assert.ok(page.$('#p-install').classList.contains('hidden'));
    assert.equal(page.window.localStorage.getItem('ltcs_install_dismissed'), '1');
  } finally {
    page.close();
  }
  // macOS の Safari 17 以降: Dock に追加の手順（閉じた記録の無い新しいページで）
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';
  page = await openPage(env, member.client, '/portal', { ...PORTAL, setup: (w) => { fakeServiceWorker(w); userAgent(w, mac, 0); w.localStorage.clear(); } });
  try {
    await until(() => /Dock に追加/.test(page.text('#p-install')), { msg: 'macOS の手順' });
  } finally {
    page.close();
  }
  // ホーム画面から開いた（standalone）: 出さない。Mac の Chrome（案内を受けていない）も出さない
  const chromeMac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  for (const [ua, standalone] of [[iphone, true], [chromeMac, false]]) {
    page = await openPage(env, member.client, '/portal', {
      ...PORTAL,
      setup: (w) => {
        fakeServiceWorker(w);
        userAgent(w, ua, ua === iphone ? 5 : 0);
        w.localStorage.clear();
        if (standalone) Object.defineProperty(w.navigator, 'standalone', { configurable: true, value: true });
      },
    });
    try {
      await until(() => page.$$('#p-tenants .room-card').length === 1, { msg: 'ポータル' });
      assert.ok(page.$('#p-install').classList.contains('hidden'), ua);
    } finally {
      page.close();
    }
  }
});
