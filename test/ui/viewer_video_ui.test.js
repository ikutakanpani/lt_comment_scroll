'use strict';

// 一般参加者への映像の公開の画面（トラック視聴・会場モニター）。仕様: doc/v2/07_media_servers.md §17、09 §2.8
//   OFF: 一般参加者のトラック視聴は映像の枠を出さず「映像は会場で」の案内（コメントは使える）。運営は映像＋注記。
//   配信中に OFF にしたら、開いている画面の映像をすぐ止める。ON に戻したら映像が戻る。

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
let tA;
let ev;
let admin;
let member;
const E = '/api/t/demo/e/lt1';
const trackVideo = (v) => admin.client.patch(`${E}/tracks/${ev.trackId}`, { viewerVideo: v });

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
  const op = await socketOf(env, admin.client, sockets);
  assert.equal((await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId })).ok, true);
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

test('トラック視聴（一般参加者）: OFF なら映像の枠を出さず案内。配信中に OFF にするとすぐ止まり、ON で戻る', async () => {
  assert.equal((await trackVideo(false)).status, 200);
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main', { html: 'watch.html', script: 'watch.js' });
  try {
    await until(() => page.text('#w-title') === '演目' && !page.$('#w-send').disabled, { msg: '演目' });
    await until(() => !page.$('#w-novideo').classList.contains('hidden'), { msg: '案内' });
    assert.match(page.text('#w-novideo'), /映像は会場でご覧ください/);
    assert.ok(page.$('#w-stage').classList.contains('hidden'), '映像の枠を出さない');
    assert.ok(page.$('#w-video-toggle').classList.contains('hidden'));
    assert.equal(globalThis.__livekit.connects.length, 0, '中継サーバへつながない');
    // ON に戻す → 枠が出て映像につなぐ
    assert.equal((await trackVideo(null)).status, 200);
    await until(() => !page.$('#w-stage').classList.contains('hidden'), { msg: '映像の枠' });
    assert.ok(page.$('#w-novideo').classList.contains('hidden'));
    await until(() => globalThis.__livekit.connects.length === 1, { msg: '接続' });
    // 配信中に OFF → すぐ止める（切断）
    const before = globalThis.__livekit.disconnects;
    assert.equal((await trackVideo(false)).status, 200);
    await until(() => page.$('#w-stage').classList.contains('hidden'), { msg: '枠を閉じる' });
    await until(() => globalThis.__livekit.disconnects > before, { msg: '映像を止める（中継サーバから切る）' });
    // コメントはそのまま送れる
    assert.equal(page.$('#w-send').disabled, false);
  } finally {
    page.close();
  }
});

test('トラック視聴（運営）: OFF でも映像を出し、一般参加者には非公開であることを添える', async () => {
  assert.equal((await trackVideo(false)).status, 200);
  const page = await openPage(env, admin.client, '/t/demo/lt1/tr/main', { html: 'watch.html', script: 'watch.js' });
  try {
    await until(() => !page.$('#w-stage').classList.contains('hidden'), { msg: '映像の枠' });
    assert.match(page.text('#w-novideo'), /一般参加者には映像を公開していません/);
    await until(() => globalThis.__livekit.connects.length === 1, { msg: '接続' });
  } finally {
    page.close();
  }
});

test('会場モニター（一般参加者が URL を開いた）: OFF なら映像を出さず案内、ON に戻すとつなぐ', async () => {
  assert.equal((await trackVideo(false)).status, 200);
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main/live', { html: 'live.html', script: 'live.js' });
  try {
    await until(() => /会場でご覧ください/.test(page.text('#l-wait')), { msg: '案内' });
    assert.equal(globalThis.__livekit.connects.length, 0);
    assert.equal((await trackVideo(true)).status, 200);
    await until(() => globalThis.__livekit.connects.length === 1, { msg: '接続' });
  } finally {
    page.close();
  }
  assert.equal((await trackVideo(null)).status, 200);
});
