'use strict';

// 画面: 発表ページ（present.html・js/present.js）とオーバーレイ編集（overlay-edit.html・js/overlay-edit.js）。
// プレビューのトークンは本物の API（POST /api/livekit/preview-token。LiveKit の接続だけ偽物）。
// 仕様: doc/v2/06_api_realtime.md §2.6・§4.3、04 §4.4（配信は発表者・大会管理者）

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask } = require('../helpers/socket');
const { openPage, until, click } = require('../helpers/ui');
const { verify } = require('../helpers/media');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];
let env;
let tA;
let ev;
let admin;
let member;
let ov;

const one = async (text, params) => (await env.su.query(text, params)).rows[0];

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
  ov = (await one("INSERT INTO devices (tenant_id, code, kind, io_class, name) VALUES ($1, 'ov-1', 'overlay', 'input', 'OV') RETURNING id", [tA])).id;
  await env.su.query('INSERT INTO device_event_bindings (device_id, event_id, tenant_id) VALUES ($1, $2, $3)', [ov, ev.eventId, tA]);
  await env.su.query('UPDATE tracks SET overlay_device_id = $2 WHERE id = $1', [ev.trackId, ov]);
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

test('発表ページ: 演目の題名・コメントのプレビュー。画面共有できない環境ではその旨を出す（配信キーは要らない）', async () => {
  // 演目の中継サーバに互換モードの受け口があるときだけ、互換モードの切替を出す（07 §10）
  await env.su.query("UPDATE media_servers SET fallback_url = 'wss://webrtc.example.test/fb/ingest' WHERE id = $1", [env.mediaServerId]);
  await env.media.reload();
  const page = await openPage(env, admin.client, `/t/demo/lt1/p/${ev.programId}/present`, { html: 'present.html', script: 'present.js' });
  try {
    await until(() => page.text('#p-title') === '演目（発表）', { msg: '題名' });
    assert.equal(page.$('#p-key'), null, '配信キーの欄は無い');
    // 戻る道（スマホではタブを隠すので、ホーム画面のアプリでも戻れるように）: 「あなたの発表」へ
    assert.equal(page.$('#p-back').getAttribute('href'), '/t/demo#h-mine-box');
    assert.equal(page.text('#p-back'), '← 発表の一覧');
    await until(() => !page.$('#p-fallback-wrap').classList.contains('hidden'), { msg: '互換モードの切替' });
    const poster = await socketOf(env, member.client, sockets);
    await ask(poster, 'program:join', { programId: ev.programId });
    await new Promise((r) => setTimeout(r, 100));
    await ask(poster, 'comment:create', { programId: ev.programId, body: '発表へのコメント' });
    await until(() => page.$$('#p-dm .dm-item').some((n) => n.textContent === '発表へのコメント'), { msg: 'コメントのプレビュー' });
    // 画面共有（getDisplayMedia）が無い環境では、対応していない旨を出す（トークンは取りに行かない）
    click(page, page.$('#p-start'));
    await until(() => page.alerts.length === 1, { msg: '案内' });
    assert.match(page.alerts[0], /画面共有に対応していません/);
  } finally {
    page.close();
    await env.su.query('UPDATE media_servers SET fallback_url = NULL WHERE id = $1', [env.mediaServerId]);
    await env.media.reload();
  }
});

test('発表ページ（iPhone）: バックグラウンドの延命（無音の再生）は「画面共有を開始」のタップの中で始め、始められなければ止める', async () => {
  const plays = [];
  globalThis.MediaStream = function MediaStream() {}; // jsdom・Node に無い（延命の空の映像に使う）
  const page = await openPage(env, admin.client, `/t/demo/lt1/p/${ev.programId}/present`, {
    html: 'present.html', script: 'present.js',
    setup: (w) => {
      Object.defineProperty(w.navigator, 'userAgent', { get: () => 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1' });
      w.HTMLMediaElement.prototype.play = function play() { plays.push(this.tagName); return Promise.resolve(); };
    },
  });
  try {
    await until(() => page.text('#p-title') === '演目（発表）', { msg: '題名' });
    click(page, page.$('#p-start'));
    // タップの処理の中（await の前）で再生を始めている
    assert.deepEqual(plays, ['AUDIO', 'VIDEO']);
    assert.equal(page.$$('audio').length, 1);
    // この環境では画面共有ができない → 配信は始まらない → 延命も止める
    await until(() => page.alerts.length === 1, { msg: '画面共有に対応していない' });
    await until(() => page.$$('audio').length === 0, { msg: '延命を止める' });
  } finally {
    page.close();
    delete globalThis.MediaStream;
  }
});

test('発表ページ（iPhone）: ホーム画面のアプリでは Safari での配信を案内し、URL を写せる。Safari では出さない', async () => {
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
  const copied = [];
  const iphone = (standalone) => (w) => {
    Object.defineProperty(w.navigator, 'userAgent', { get: () => IPHONE });
    Object.defineProperty(w.navigator, 'standalone', { get: () => standalone });
    Object.defineProperty(w.navigator, 'clipboard', { get: () => ({ writeText: async (t) => { copied.push(t); } }) });
  };
  let page = await openPage(env, admin.client, `/t/demo/lt1/p/${ev.programId}/present`, { html: 'present.html', script: 'present.js', setup: iphone(true) });
  try {
    await until(() => page.text('#p-title') === '演目（発表）', { msg: '題名' });
    assert.ok(!page.$('#p-ios-note').classList.contains('hidden'), 'ホーム画面のアプリでは案内を出す');
    assert.match(page.text('#p-ios-note'), /Safari で開いてください/);
    click(page, page.$('#p-ios-copy'));
    await until(() => copied.length === 1, { msg: 'URL を写す' });
    assert.equal(copied[0], page.window.location.href);
    await until(() => /コピーしました/.test(page.text('#p-ios-copy')), { msg: '写した知らせ' });
  } finally {
    page.close();
  }
  page = await openPage(env, admin.client, `/t/demo/lt1/p/${ev.programId}/present`, { html: 'present.html', script: 'present.js', setup: iphone(false) });
  try {
    await until(() => page.text('#p-title') === '演目（発表）', { msg: '題名' });
    assert.ok(page.$('#p-ios-note').classList.contains('hidden'), 'Safari では出さない');
  } finally {
    page.close();
  }
});

test('発表ページ: 中継サーバが使えない・権限が無いときは、開いた時点でその旨を出す（互換モードの切替は出さない）', async () => {
  await env.su.query("UPDATE media_servers SET status = 'disabled' WHERE id = $1", [env.mediaServerId]);
  await env.media.reload();
  let page = await openPage(env, admin.client, `/t/demo/lt1/p/${ev.programId}/present`, { html: 'present.html', script: 'present.js' });
  try {
    await until(() => /中継サーバが使えません/.test(page.text('#p-stat')), { msg: '中継サーバが使えない' });
    assert.ok(page.$('#p-fallback-wrap').classList.contains('hidden'));
  } finally {
    page.close();
    await env.su.query("UPDATE media_servers SET status = 'active' WHERE id = $1", [env.mediaServerId]);
    await env.media.reload();
  }
  page = await openPage(env, member.client, `/t/demo/lt1/p/${ev.programId}/present`, { html: 'present.html', script: 'present.js' });
  try {
    await until(() => page.text('#p-stat') === 'この演目を配信する権限がありません。', { msg: '権限なし' });
  } finally {
    page.close();
  }
});

test('オーバーレイ編集: オンエアの演目の映像の上で、PIP の位置・位置固定・クリアを操作する', async () => {
  const op = await socketOf(env, admin.client, sockets);
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  const version = env.deps.overlayImages.save(ov, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(8)]));
  const page = await openPage(env, admin.client, '/t/demo/lt1/tr/main/overlay-edit', { html: 'overlay-edit.html', script: 'overlay-edit.js' });
  try {
    await until(() => page.text('#oe-title') === 'LT 大会 — オーバーレイ配置', { msg: '見出し' });
    await until(() => globalThis.__livekit.connects.length === 1, { msg: 'オンエアの映像' });
    // 1 ソースのプレビューのトークン（受信だけ・短い期限）で、オンエアの演目の部屋へ
    const c = globalThis.__livekit.connects[0];
    const claims = verify(c.token);
    assert.equal(c.url, 'wss://webrtc.example.test');
    assert.equal(claims.video.room, `lt-${ev.programId}`);
    assert.deepEqual([claims.video.canSubscribe, claims.video.canPublish], [true, false]);
    assert.equal(claims.exp - claims.nbf, 1800);
    await until(() => page.text('#oe-status') === '画像：あり（送出済み）', { msg: '画像の状態' });
    assert.match(page.$('#oe-pimg').getAttribute('src'), new RegExp(`overlay\\.webp\\?v=${version}$`));
    // 位置（数で入れて「位置を適用」）
    for (const [id, v] of [['oe-x', '10'], ['oe-y', '20'], ['oe-w', '30'], ['oe-h', '40']]) page.$(`#${id}`).value = v;
    click(page, page.$('#oe-apply'));
    await until(async () => {
      const t = await one('SELECT overlay_x, overlay_y, overlay_w, overlay_h FROM tracks WHERE id = $1', [ev.trackId]);
      return t.overlay_x === 10 && t.overlay_y === 20 && t.overlay_w === 30 && t.overlay_h === 40;
    }, { msg: '位置の保存' });
    // 位置固定を外す
    const lock = page.$('#oe-lock');
    lock.checked = false;
    lock.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    await until(async () => (await one('SELECT overlay_lock_geometry FROM tracks WHERE id = $1', [ev.trackId])).overlay_lock_geometry === false, { msg: '位置固定' });
    // クリア
    click(page, page.$('#oe-clear'));
    await until(() => page.text('#oe-status') === '画像：なし（未送出）', { msg: 'クリア' });
    assert.equal(env.deps.overlayImages.get(ov), null);
  } finally {
    page.close();
  }
});
