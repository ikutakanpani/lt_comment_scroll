'use strict';

// 画面: 一括プレビュー（multiview.html・js/multiview*.js）とプレビュー（preview.html・js/preview.js）。
// 実物の画面の JS を jsdom で動かし、本物のサーバ（トークン・Socket）につなぐ。LiveKit の接続だけ偽物
// （偽の部屋に「映像のトラックが届いた」を起こして、タイルへの取り付けを確かめる）。
// 仕様: doc/v2/07_media_servers.md §9、06 §2.6、v1 の multiview_spec.md（t-multiview の移植）

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask } = require('../helpers/socket');
const { openPage, until } = require('../helpers/ui');
const { verify, addMediaServer, postWebhook, published } = require('../helpers/media');

const authnFactory = () => new SoftAuthenticator();
const SECRET2 = 'vm2-livekit-api-secret-abcdefghijklmn';
const sockets = [];
let env;
let tA;
let ev;
let p2;
let vm2;
let kvm;
let admin;
let member;

const one = async (text, params) => (await env.su.query(text, params)).rows[0];
const sha = (s) => crypto.createHash('sha256').update(s).digest();

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  await env.su.query('UPDATE media_servers SET preview_key_hash = $2 WHERE id = $1', [env.mediaServerId, sha('k1-preview-key-0123456789')]);
  vm2 = await addMediaServer(env, { name: 'VM2', wsUrl: 'wss://vm2.example.test', apiKey: 'key-vm2', secret: SECRET2, tenantId: tA, previewKey: 'k2-preview-key-0123456789' });
  kvm = (await one(
    "INSERT INTO devices (tenant_id, code, kind, io_class, name, media_server_id) VALUES ($1, 'kvm-1', 'nanokvm', 'input', 'KVM 一号', $2) RETURNING id",
    [tA, vm2],
  )).id;
  await env.su.query('INSERT INTO device_event_bindings (device_id, event_id, tenant_id) VALUES ($1, $2, $3)', [kvm, ev.eventId, tA]);
  await env.su.query("UPDATE programs SET title = '一番目', sort_order = 1 WHERE id = $1", [ev.programId]);
  p2 = (await one(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, sort_order) VALUES ($1, $2, $3, '二番目', $4, 2) RETURNING id",
    [tA, ev.eventId, ev.trackId, env.mediaServerId],
  )).id;
  await env.media.reload();
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

const tileOf = (page, programId) => page.$(`.mv-tile[data-program-id="${programId}"]`);
const fakeTrack = () => ({ kind: 'video', attached: [], attach(v) { this.attached.push(v); }, detach() {} });

test('一括プレビュー: 演目順のタイルと NanoKVM、中継サーバごとの部屋へつなぎ、トラック名で映像を取り付ける。オンエア・メモ・ソースの切替に追従', async () => {
  // 一番目の発表者が配信中（VM1）、NanoKVM も配信中（VM2）
  await postWebhook(env, published(`lt-${ev.programId}`, `lt-present-${ev.programId}`, 'TR_1'));
  await postWebhook(env, published('lt-dev-kvm-1', 'lt-dev-kvm-1', 'TR_k'), { apiKey: 'key-vm2', secret: SECRET2 });
  const op = await socketOf(env, admin.client, sockets);
  await ask(op, 'event:join', { eventId: ev.eventId });
  const page = await openPage(env, admin.client, '/t/demo/lt1/tr/main/multiview', { html: 'multiview.html', script: 'multiview.js' });
  try {
    await until(() => page.$$('.mv-tile[data-program-id]').length === 2, { msg: '演目のタイル' });
    assert.deepEqual(page.$$('.mv-tile[data-program-id] .mv-title').map((n) => n.textContent), ['一番目', '二番目']);
    assert.equal(page.$$('.mv-tile[data-device-source="dev-kvm-1"]').length, 1, 'NanoKVM のタイル');
    assert.equal(page.$$('.mv-tile.mv-overlay').length, 1, 'オーバーレイのタイル');
    assert.equal(page.text('#mv-name'), 'LT 大会');
    // 変換キーのある 2 台の中継サーバへ（どちらもトラックのプレビュー用の部屋）
    await until(() => globalThis.__livekit.connects.length === 2, { msg: '2 台へ接続' });
    const conns = globalThis.__livekit.connects;
    const byUrl = Object.fromEntries(conns.map((c) => [c.url, c]));
    assert.equal(verify(byUrl['wss://webrtc.example.test'].token).video.room, `lt-pv-${ev.trackId}`);
    assert.equal(verify(byUrl['wss://vm2.example.test'].token, SECRET2).video.room, `lt-pv-${ev.trackId}`);
    assert.ok(env.media.demand.active().includes(ev.trackId), '需要（変換が動く）');
    // 変換の映像が届く（トラック名＝ソースの識別子）
    const t1 = fakeTrack();
    byUrl['wss://webrtc.example.test'].room.emit('trackSubscribed', t1, { trackName: ev.programId });
    await until(() => tileOf(page, ev.programId).classList.contains('has-video'), { msg: '映像の取り付け' });
    assert.equal(t1.attached[0], tileOf(page, ev.programId).querySelector('video'));
    const tk = fakeTrack();
    byUrl['wss://vm2.example.test'].room.emit('trackSubscribed', tk, { trackName: 'dev-kvm-1' });
    await until(() => page.$('.mv-tile[data-device-source="dev-kvm-1"]').classList.contains('has-video'), { msg: 'NanoKVM の映像' });
    await until(() => page.text('#mv-status') === '配信中のソース 2 件（映像 2 件）', { msg: '状況' });
    // オンエア（赤枠）・運用メモ
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
    await until(() => tileOf(page, ev.programId).classList.contains('active'), { msg: '投影中の赤枠' });
    await ask(op, 'program:set-memo', { programId: p2, memo: '照明を落とす' });
    await until(() => tileOf(page, p2).querySelector('.mv-memo').textContent === '照明を落とす', { msg: '運用メモ' });
    // 二番目の入力ソースを NanoKVM へ → タイルは NanoKVM の映像を映す（同じトラックを共有）
    await ask(op, 'program:set-source', { programId: p2, kind: 'device', deviceId: kvm });
    await until(() => tileOf(page, p2).querySelector('video').getAttribute('data-source-id') === 'dev-kvm-1', { msg: 'ソースの切替' });
    assert.equal(tileOf(page, p2).querySelector('.mv-source').textContent, 'NanoKVM: KVM 一号');
    await until(() => tileOf(page, p2).classList.contains('has-video'), { msg: '共有の映像' });
    assert.match(page.$('.mv-tile[data-device-source="dev-kvm-1"] .mv-uses').textContent, /二番目 が選択中/);
    // 映像が止まる
    byUrl['wss://webrtc.example.test'].room.emit('trackUnsubscribed', t1, { trackName: ev.programId });
    await until(() => !tileOf(page, ev.programId).classList.contains('has-video'), { msg: '映像が止まる' });
    await ask(op, 'program:set-source', { programId: p2, kind: 'screen' });
  } finally {
    page.close();
  }
});

test('一括プレビュー: 進行の権限が無ければその旨を出す（つながない）', async () => {
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main/multiview', { html: 'multiview.html', script: 'multiview.js' });
  try {
    await until(() => page.text('#mv-status') === '一括プレビューを見る権限がありません。', { msg: '権限なし' });
    assert.equal(globalThis.__livekit.connects.length, 0);
  } finally {
    page.close();
  }
});

test('プレビュー: 演目は実効ソースの部屋、NanoKVM はホームの中継サーバ（トラックの大会に括り付けたもの）', async () => {
  let page = await openPage(env, admin.client, `/t/demo/lt1/tr/main/preview?programId=${ev.programId}&label=${encodeURIComponent('一番目')}`, { html: 'preview.html', script: 'preview.js' });
  try {
    await until(() => globalThis.__livekit.connects.length === 1, { msg: '演目のプレビュー' });
    const c = globalThis.__livekit.connects[0];
    assert.deepEqual([c.url, verify(c.token).video.room], ['wss://webrtc.example.test', `lt-${ev.programId}`]);
    assert.equal(page.text('#pv-title'), '一番目');
  } finally {
    page.close();
  }
  page = await openPage(env, admin.client, `/t/demo/lt1/tr/main/preview?deviceId=${kvm}&label=KVM`, { html: 'preview.html', script: 'preview.js' });
  try {
    await until(() => globalThis.__livekit.connects.length === 1, { msg: 'NanoKVM のプレビュー' });
    const c = globalThis.__livekit.connects[0];
    assert.deepEqual([c.url, verify(c.token, SECRET2).video.room], ['wss://vm2.example.test', 'lt-dev-kvm-1']);
  } finally {
    page.close();
  }
  page = await openPage(env, member.client, `/t/demo/lt1/tr/main/preview?programId=${ev.programId}`, { html: 'preview.html', script: 'preview.js' });
  try {
    await until(() => page.text('#pv-wait') === 'プレビューを見る権限がありません。', { msg: '権限なし' });
  } finally {
    page.close();
  }
});
