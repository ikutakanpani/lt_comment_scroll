'use strict';

// 画面: 発表ページが「発表者が自分で止めた」ことを LT へ知らせる（2026-12-07。仕様: doc/v2/09_portal_pwa.md §7.17）。
//   「配信停止」・ブラウザの「共有を停止」では、切る前に知らせる（会場の画面は、今までどおり待機の表示にする）。
//   中継サーバから切られた・別の端末が配信を始めた、では知らせない（異常＝会場の画面は最後の絵を残す）。
//   実物の画面の JS を jsdom で動かす（LiveKit・画面共有は偽物）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { openPage, until, click } = require('../helpers/ui');
const { postWebhook, published, unpublished } = require('../helpers/media');

const authnFactory = () => new SoftAuthenticator();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let env;
let ev;
let admin;
let sid = 0;

const stoppedOf = () => env.media.live.statusOf(ev.programId).stopped;
const publishes = () => globalThis.__livekit.publishes || [];
const room = () => globalThis.__livekit.connects.at(-1).room;

/** 画面共有（getDisplayMedia）の偽物。ブラウザの「共有を停止」（ended）を、試験から起こせる */
function fakeBrowser(share) {
  return (w) => {
    const track = { kind: 'video', contentHint: '', stop() {}, addEventListener(name, fn) { if (name === 'ended') share.ended = fn; } };
    Object.defineProperty(w.navigator, 'mediaDevices', {
      configurable: true,
      value: { getDisplayMedia: async () => ({ getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track] }) },
    });
    // jsdom の video は MediaStream を受け取れない（プレビュー）
    Object.defineProperty(w.HTMLMediaElement.prototype, 'srcObject', { configurable: true, get() { return this.__src || null; }, set(v) { this.__src = v; } });
  };
}
async function startSharing(share) {
  const page = await openPage(env, admin.client, `/t/demo/lt1/p/${ev.programId}/present`, { html: 'present.html', script: 'present.js', setup: fakeBrowser(share) });
  await until(() => !page.$('#p-start').classList.contains('hidden') && page.$('#p-title').textContent.includes('発表'), { msg: '読み込み' });
  click(page, page.$('#p-start'));
  await until(() => publishes().length === 1 && page.$('#p-live').textContent === '● LIVE', { msg: '配信中' });
  return page;
}
// 印を消す（次の配信が始まって、止まった）
async function clearMark() {
  const id = `TR_${++sid}`;
  await postWebhook(env, published(`lt-${ev.programId}`, `lt-present-${ev.programId}`, id));
  await postWebhook(env, unpublished(`lt-${ev.programId}`, `lt-present-${ev.programId}`, id));
  assert.equal(stoppedOf(), false);
}

test.before(async () => {
  env = await startTestApp({ socket: true });
  const tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
});
test.after(async () => {
  await env?.stop();
});

test('「配信停止」を押す: 切る前に LT へ知らせてから止める', async () => {
  const page = await startSharing({});
  try {
    const before = globalThis.__livekit.disconnects;
    click(page, page.$('#p-stop'));
    await until(() => stoppedOf() === true, { msg: '知らせ（発表者が止めた）' });
    await until(() => page.$('#p-live').textContent === '停止中' && page.$('#p-stat').textContent === '配信を停止しました', { msg: '停止' });
    assert.equal(globalThis.__livekit.disconnects, before + 1, '中継サーバから切る');
  } finally {
    page.close();
    await clearMark();
  }
});

test('ブラウザの「共有を停止」: 同じく知らせてから止める。LT に届かなくても、1 秒ほどで止める', async () => {
  const share = {};
  let page = await startSharing(share);
  try {
    share.ended();
    await until(() => stoppedOf() === true, { msg: '知らせ（発表者が止めた）' });
    await until(() => page.$('#p-live').textContent === '停止中', { msg: '停止' });
  } finally {
    page.close();
    await clearMark();
  }
  // LT が応答しない: 待つのは 1 秒まで
  page = await startSharing(share);
  try {
    const orig = globalThis.fetch;
    globalThis.fetch = (input, init) => (String(input).includes('/api/livekit/publish-stopped') ? new Promise(() => {}) : orig(input, init));
    const t0 = Date.now();
    click(page, page.$('#p-stop'));
    click(page, page.$('#p-stop')); // 続けて押しても、止めるのは 1 回
    await sleep(300);
    assert.equal(page.$('#p-live').textContent, '● LIVE', '知らせを待っている');
    await until(() => page.$('#p-live').textContent === '停止中', { msg: '停止（知らせが届かなくても）' });
    assert.ok(Date.now() - t0 >= 900 && Date.now() - t0 < 2500, `${Date.now() - t0} ms`);
    assert.equal(stoppedOf(), false);
  } finally {
    page.close();
  }
});

test('中継サーバから切られた・別の端末が配信を始めた: 知らせない（会場の画面は、最後の絵を残す）', async () => {
  for (const [reason, note] of [[undefined, '中継サーバから切断されました'], [2, '別の端末が配信を開始したため停止しました']]) {
    const page = await startSharing({});
    try {
      room().emit('disconnected', reason);
      await until(() => page.$('#p-stat').textContent === note, { msg: note });
      await sleep(300);
      assert.equal(stoppedOf(), false, note);
    } finally {
      page.close();
    }
  }
});
