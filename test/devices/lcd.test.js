'use strict';

// 発表者モニター（IoT 液晶）の本体側: 割り当てた液晶ごとの「映す内容」と、描画プロセスへの受け渡し。
// 描画プロセス（src/lcd/worker.js。v1 のまま）は偽物にして、本体が送る内容（init・targets・image）を確かめる。
// 仕様: doc/v2/08_devices.md §4・§10、v1 の presenter_lcd_spec.md

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask } = require('../helpers/socket');
const { postWebhook, published } = require('../helpers/media');
const { until } = require('../helpers/ui');
const { createPresenterLcd } = require('../../src/services/presenterLcd');

const authnFactory = () => new SoftAuthenticator();
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(8)]);
const sockets = [];
let env;
let tA;
let ev;
let p2;
let admin;
let lcd;
let child = null;
const sent = [];
let forks = 0;

const one = async (text, params) => (await env.su.query(text, params)).rows[0];
const A = '/api/t/demo/admin/devices';
const quiet = { info() {}, warn() {}, error() {} };
const cfg = {
  enabled: true, url: 'https://iot.example.test', token: 'x'.repeat(32), fontPath: '/nope.otf', timeoutMs: 1000, backoffScale: 1,
  imageIntervalMs: 0, pollMs: 60000, maxImagePixels: 1000,
};
// 偽の描画プロセス（送られたものを覚え、すぐに「準備ができた」と返す）
function fakeFork() {
  forks += 1;
  child = new EventEmitter();
  child.connected = true;
  child.send = (m) => { sent.push(m); };
  child.disconnect = () => { child.connected = false; };
  setImmediate(() => child.emit('message', { t: 'ready' }));
  return child;
}
const lastTargets = () => [...sent].reverse().find((m) => m.t === 'targets');
const modelOf = () => {
  const t = lastTargets();
  return t && t.list[0] ? t.list[0].model : null;
};

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  p2 = (await one("INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, sort_order) VALUES ($1, $2, $3, '二番目', $4, 2) RETURNING id",
    [tA, ev.eventId, ev.trackId, env.mediaServerId])).id;
  await env.su.query("UPDATE programs SET title = '一番目' WHERE id = $1", [ev.programId]);
  await env.su.query('INSERT INTO tenant_iot_numbers (tenant_id, iot_number) VALUES ($1, 7)', [tA]);
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  lcd = createPresenterLcd({
    query: env.sys, bus: env.deps.bus, live: env.media.live, overlayImages: env.deps.overlayImages, cfg, log: quiet, fork: fakeFork,
  });
  env.app.locals.presenterLcd = lcd;
  lcd.start();
});
test.after(async () => {
  lcd?.stop();
  for (const s of sockets) s.close();
  await env?.stop();
});

test('割り当てた液晶に、待機 → 投影停止 → 投影中（発表者・NanoKVM）・題名・PIP の画像を渡す。演目固定・解除にも追従', async () => {
  // 割り当てるまでは描画プロセスを起動しない
  const dev = (await admin.client.post(A, { kind: 'lcd', name: '手元', iotNumber: 7 })).body.device;
  await lcd.sync();
  assert.equal(forks, 0);
  assert.equal((await admin.client.put(`${A}/${dev.id}/assignment`, { eventId: ev.eventId })).status, 200);
  await until(() => lastTargets(), { msg: '描画プロセスの起動と映す内容' });
  assert.equal(forks, 1);
  const init = sent.find((m) => m.t === 'init');
  assert.deepEqual([init.cfg.url, init.cfg.token], [cfg.url, cfg.token]);
  assert.deepEqual(lastTargets().list, [{ id: dev.id, iot: 7, model: { state: 'wait', title: 'LT 大会', overlayVisible: false, overlay: null } }]);
  // オンエア → 投影停止（配信していない）
  const op = await socketOf(env, admin.client, sockets);
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  await until(() => modelOf().state === 'stop' && modelOf().title === '一番目', { msg: '投影停止' });
  // 発表者が配信を始める → 投影中
  await postWebhook(env, published(`lt-${ev.programId}`, `lt-present-${ev.programId}`, 'TR_1'));
  await until(() => modelOf().state === 'live', { msg: '投影中' });
  // 入力ソースを NanoKVM へ → NanoKVM の配信で判定する
  const kvm = (await one(
    "INSERT INTO devices (tenant_id, code, kind, io_class, name, media_server_id) VALUES ($1, 'kvm-1', 'nanokvm', 'input', 'KVM', $2) RETURNING id",
    [tA, env.mediaServerId],
  )).id;
  await env.su.query('INSERT INTO device_event_bindings (device_id, event_id, tenant_id) VALUES ($1, $2, $3)', [kvm, ev.eventId, tA]);
  await ask(op, 'program:set-source', { programId: ev.programId, kind: 'device', deviceId: kvm });
  await until(() => modelOf().state === 'stop', { msg: 'NanoKVM は配信していない' });
  await postWebhook(env, published('lt-dev-kvm-1', 'lt-dev-kvm-1', 'TR_k'));
  await until(() => modelOf().state === 'live', { msg: 'NanoKVM の配信' });
  // PIP: 送出元の画像を渡し、演目の PIP の表示が ON なら重ねる
  const ov = (await one("INSERT INTO devices (tenant_id, code, kind, io_class, name) VALUES ($1, 'ov-1', 'overlay', 'input', 'PIP') RETURNING id", [tA])).id;
  await env.su.query('INSERT INTO device_event_bindings (device_id, event_id, tenant_id) VALUES ($1, $2, $3)', [ov, ev.eventId, tA]);
  await ask(op, 'track:overlay-device', { trackId: ev.trackId, deviceId: ov });
  const version = env.deps.overlayImages.save(ov, WEBP);
  await ask(op, 'program:set-overlay-visible', { programId: ev.programId, visible: true });
  await until(() => modelOf().overlayVisible && modelOf().overlay && modelOf().overlay.eventId === ov, { msg: 'PIP' });
  const img = [...sent].reverse().find((m) => m.t === 'image');
  assert.deepEqual([img.eventId, img.version, Buffer.compare(img.buf, WEBP)], [ov, version, 0]);
  // 画像を消す → 描画プロセスからも消す
  env.deps.overlayImages.remove(ov);
  await until(() => modelOf().overlay === null, { msg: '画像の削除' });
  assert.deepEqual([...sent].reverse().find((m) => m.t === 'image').version, 0);
  // 大会の中で演目固定へ → オンエアに関わらず二番目
  assert.equal((await admin.client.patch(`/api/t/demo/e/lt1/outputs/${dev.id}`, { programId: p2 })).status, 200);
  await until(() => modelOf().title === '二番目' && modelOf().state === 'stop', { msg: '演目固定' });
  // 管理画面の状態（描画プロセスの報告）
  child.emit('message', { t: 'status', id: dev.id, iot: 7, s: { state: 'ok', size: { w: 320, h: 240 } } });
  const list = (await admin.client.get(A)).body.devices;
  assert.deepEqual(list.find((d) => d.id === dev.id).lcd, { state: 'ok', size: { w: 320, h: 240 } });
  // 割当の解除 → 送る液晶が無くなる
  await admin.client.delete(`${A}/${dev.id}/assignment`);
  await until(() => lastTargets().list.length === 0, { msg: '解除' });
  assert.deepEqual(lcd.statusOf({ id: dev.id, iotNumber: 7 }, false), { state: 'unbound' });
});

test('カメラ割込み中は、帯を「カメラ中」にする（トラック追従と、演目固定でその演目がオンエアの液晶。14 §8.6）', async () => {
  const dev = (await admin.client.get(A)).body.devices.find((d) => d.kind === 'lcd');
  assert.equal((await admin.client.put(`${A}/${dev.id}/assignment`, { eventId: ev.eventId })).status, 200);
  const op = await socketOf(env, admin.client, sockets);
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  await until(() => modelOf() && modelOf().title === '一番目' && modelOf().state !== 'camera', { msg: 'ふだんの帯' });
  const before = modelOf().state;
  // 割込み ON → カメラ中（題名はそのまま）。演目を切り替えても、待機でも続く
  assert.equal((await admin.client.patch(`/api/t/demo/e/lt1/tracks/${ev.trackId}`, { cameraCut: true })).status, 200);
  assert.equal((await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: true })).camera.cut, true);
  await until(() => modelOf().state === 'camera' && modelOf().title === '一番目', { msg: 'カメラ中' });
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: p2 });
  await until(() => modelOf().state === 'camera' && modelOf().title === '二番目', { msg: '演目を切り替えてもカメラ中' });
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: null });
  await until(() => modelOf().state === 'camera' && modelOf().title === 'LT 大会', { msg: '待機でもカメラ中' });
  // 演目固定の液晶: その演目がオンエアでない間は、カメラ中にしない
  assert.equal((await admin.client.patch(`/api/t/demo/e/lt1/outputs/${dev.id}`, { programId: p2 })).status, 200);
  await until(() => modelOf().title === '二番目' && modelOf().state === 'stop', { msg: '演目固定（オンエアでない）' });
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: p2 });
  await until(() => modelOf().state === 'camera', { msg: '演目固定（その演目がオンエア）' });
  // 解除 → 元の帯。「使わない」にしても解除される
  await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: false });
  await until(() => modelOf().state === 'stop', { msg: '解除' });
  await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: true });
  await until(() => modelOf().state === 'camera', { msg: 'もう一度カメラ中' });
  assert.equal((await admin.client.patch(`/api/t/demo/e/lt1/tracks/${ev.trackId}`, { cameraCut: false })).status, 200);
  await until(() => modelOf().state === 'stop', { msg: '使わないにしたら解除' });
  assert.ok(['stop', 'live'].includes(before));
  await admin.client.delete(`${A}/${dev.id}/assignment`);
  await until(() => lastTargets().list.length === 0, { msg: '解除' });
});

test('描画: 「カメラ中」の帯を描ける（ほかの状態と違う絵になる）', () => {
  const render = require('../../src/lcd/render');
  try {
    render.init({ fontPath: require('node:path').join(__dirname, '..', '..', 'assets', 'fonts', 'SourceHanSansJP-Bold.otf') });
  } catch (e) {
    return; // 画像のライブラリ・フォントが無い環境では確かめない（描画プロセスの試験と同じ扱い）
  }
  const size = { w: 320, h: 240 };
  const view = (state) => ({ state, title: '一番目', clock: '12:34:56', image: 'none', visible: false });
  const cam = render.renderScreen(view('camera'), size, null);
  assert.ok(cam.length > 500);
  assert.notEqual(Buffer.compare(cam, render.renderScreen(view('live'), size, null)), 0);
  assert.notEqual(Buffer.compare(cam, render.renderScreen(view('stop'), size, null)), 0);
});

test('IOT_SCREEN_TOKEN が無ければ何もしない（描画プロセスを起動しない）', async () => {
  let n = 0;
  const off = createPresenterLcd({
    query: env.sys, bus: env.deps.bus, live: env.media.live, overlayImages: env.deps.overlayImages,
    cfg: { ...cfg, enabled: false, token: '' }, log: quiet, fork: () => { n += 1; return fakeFork(); },
  });
  off.start();
  await off.sync();
  assert.equal(n, 0);
  assert.deepEqual(off.statusOf({ id: 'x', iotNumber: 7 }, true), { state: 'disabled' });
  off.stop();
});
