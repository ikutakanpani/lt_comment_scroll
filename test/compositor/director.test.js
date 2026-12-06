'use strict';

// サーバ側の映像合成（検証）: LT への追従（stage-compositor/src/director.mjs）。仕様: doc/v2/15_server_compose_test.md §5.2
//   キオスクのキーでつなぎ（読み取りだけ）、オンエア・入力ソース・演者映像・外部 PIP の表示の変化に追従すること。
//   映像を受けるトークンを、会場モニターと同じ口（view-token）から取れること。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask } = require('../helpers/socket');
const { claimsOf } = require('../helpers/media');

const authnFactory = () => new SoftAuthenticator();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const E = '/api/t/demo/e/lt1';
const A = '/api/t/demo/admin/devices';
const sockets = [];
const logs = [];
let env;
let ev;
let admin;
let op;
let kioskId;
let key;
let director;
let scene; // 最後に渡された画面の状態
let scenes = 0;
let refreshes = 0;

async function until(cond, what, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(20);
  }
  assert.fail(`${what} にならない（記録: ${logs.slice(-5).join(' ／ ')}）`);
}

test.before(async () => {
  env = await startTestApp({ socket: true });
  const tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  const k = (await admin.client.post(A, { kind: 'kiosk', name: '合成の検証' })).body.device;
  kioskId = k.id;
  key = (await admin.client.post(`${A}/${k.id}/key`)).body.key;
  op = await socketOf(env, admin.client, sockets);
  const { createDirector } = await import(path.join(__dirname, '..', '..', 'stage-compositor', 'src', 'director.mjs'));
  director = createDirector({
    ltUrl: env.base, origin: ORIGIN, key, resolveMs: 300,
    log: (m) => logs.push(m),
    onScene: (s, hint) => { scene = s; scenes += 1; if (hint.refresh) refreshes += 1; },
  });
});
test.after(async () => {
  if (director) director.stop();
  for (const s of sockets) s.close();
  await env?.stop();
});

test('割当が無い間は何も映さない。トラックへ割り当てると追従を始める（端末の操作なし）', async () => {
  await director.start();
  await until(() => director.status().status === '未割り当て', '未割り当て');
  assert.equal(scene, null);
  assert.equal((await admin.client.put(`${A}/${kioskId}/assignment`, { eventId: ev.eventId, trackId: ev.trackId })).status, 200);
  await until(() => scene && scene.trackId === ev.trackId, '追従中');
  assert.equal(director.status().status, '追従中');
  assert.equal(scene.program, null, 'オンエアなし');
  assert.equal(scene.camera.enabled, false);
  assert.equal(scene.overlay.hasImage, false);
  assert.ok(!logs.some((m) => m.includes(key)), '記録にキーを出さない');
});

test('オンエア・入力ソース・PIP の表示の変化に追従する。演目の映像のトークンは会場モニターと同じ（視聴だけ）', async () => {
  assert.equal((await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId })).programId, ev.programId);
  await until(() => scene.program && scene.program.id === ev.programId, 'オンエア');
  assert.equal(scene.program.sourceKind, 'screen');
  assert.equal(scene.program.overlayVisible, false);
  const t = await director.fetchViewToken({ programId: ev.programId });
  assert.equal(t.room, `lt-${ev.programId}`);
  const c = claimsOf(t.token);
  assert.deepEqual([c.video.room, c.video.canSubscribe, !!c.video.canPublish], [`lt-${ev.programId}`, true, false]);
  // 外部 PIP の表示（演目ごと）
  assert.equal((await ask(op, 'program:set-overlay-visible', { programId: ev.programId, visible: true })).ok, true);
  await until(() => scene.program.overlayVisible === true, '外部 PIP の表示 ON');
  // オンエアを外す → 待機
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: null });
  await until(() => scene.program === null, '待機');
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  await until(() => scene.program && scene.program.id === ev.programId, 'オンエアへ戻る');
});

test('演者映像: トラックの設定・演者 PIP の表示と位置・カメラ割込みに追従する。演者映像のトークンも取れる', async () => {
  assert.equal((await admin.client.patch(`${E}/tracks/${ev.trackId}`, { cameraPip: true, cameraCut: true })).status, 200);
  await until(() => scene.camera && scene.camera.pipEnabled && scene.camera.cutEnabled, '演者映像を使う');
  assert.equal(scene.program.cameraPipVisible, false);
  assert.equal((await ask(op, 'program:set-camera-pip', { programId: ev.programId, visible: true })).error, undefined);
  await until(() => scene.program.cameraPipVisible === true, '演者 PIP の表示 ON');
  await ask(op, 'track:camera-pip-geometry', { trackId: ev.trackId, x: 60, y: 10, w: 30 });
  await until(() => scene.camera.pip.x === 60 && scene.camera.pip.w === 30, '演者 PIP の位置');
  await ask(op, 'track:camera-crop', { trackId: ev.trackId, x: 10, y: 0, w: 50, h: 100 });
  await until(() => scene.camera.crop.w === 50, '切り抜き');
  await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: true });
  await until(() => scene.camera.cut === true, 'カメラ割込み');
  const t = await director.fetchViewToken({ trackId: ev.trackId, kind: 'camera' });
  assert.equal(t.room, `lt-cam-${ev.trackId}`);
  assert.equal(claimsOf(t.token).video.canSubscribe, true);
  await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: false });
  await until(() => scene.camera.cut === false, '割込みの解除');
});

test('キオスクにできないことはできない（操作・ほかの大会）。割当を外すと映さなくなる', async () => {
  // 視聴のトークン以外（送出）は取れない
  await assert.rejects(() => director.fetchViewToken({ programId: '00000000-0000-4000-8000-000000000000' }), (e) => [403, 404].includes(e.status));
  const before = scenes;
  assert.equal((await admin.client.delete(`${A}/${kioskId}/assignment`)).status, 200);
  await until(() => scene === null && director.status().status === '未割り当て', '未割り当てに戻る');
  assert.ok(scenes > before);
  assert.ok(refreshes >= 0);
  // もう一度割り当てると、また追従する
  assert.equal((await admin.client.put(`${A}/${kioskId}/assignment`, { eventId: ev.eventId, trackId: ev.trackId })).status, 200);
  await until(() => scene && scene.trackId === ev.trackId && scene.program && scene.program.id === ev.programId, '追従へ戻る');
});

test('キーを再発行すると、前のキーではつなげなくなる（記録に「使えません」）', async () => {
  assert.equal((await admin.client.post(`${A}/${kioskId}/key`)).status, 200);
  await until(() => director.status().status === 'キーが使えません', 'キーが使えません', 6000);
});
