'use strict';

// 画面: 演者映像（演者 PIP・カメラ割込み）の、会場モニター（live.js）とトラック視聴（watch.js）での出方。
// 実物の画面の JS を jsdom で動かす（LiveKit の接続は偽物。つないだ部屋は視聴のトークンから読む）。
// 仕様: doc/v2/14_presenter_camera.md §6・§7

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask } = require('../helpers/socket');
const { openPage, until } = require('../helpers/ui');
const { verify } = require('../helpers/media');

const authnFactory = () => new SoftAuthenticator();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sockets = [];
let env;
let tA;
let ev;
let p2;
let admin;
let member;
let op;

/** 偽の映像（どの video に付いたかを、video の data-src に残す） */
const fakeTrack = (name) => ({ kind: 'video', attach(el) { el.dataset.src = name; }, detach() {} });
const connects = () => globalThis.__livekit.connects;
const roomOf = (c) => verify(c.token).video.room;
const connected = () => connects().map(roomOf);
const lastTo = (room) => connects().filter((c) => roomOf(c) === room).at(-1);
const camRoom = () => `lt-cam-${ev.trackId}`;
const shownSrc = (page, sel = '.live-frame') => {
  const v = page.$(`${sel}:not(.hidden)`);
  return v ? v.dataset.src : null;
};
const E = '/api/t/demo/e/lt1';
const patchTrack = (body) => admin.client.patch(`${E}/tracks/${ev.trackId}`, body);
const reset = async () => {
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: null });
  await patchTrack({ cameraPip: true, cameraCut: true });
  await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: false });
  await ask(op, 'program:set-camera-pip', { programId: ev.programId, visible: false });
  await ask(op, 'program:set-camera-pip', { programId: p2, visible: false });
  await ask(op, 'track:camera-pip-geometry', { trackId: ev.trackId, x: 5, y: 70, w: 25 });
  await ask(op, 'track:camera-crop', { trackId: ev.trackId, x: 0, y: 0, w: 100, h: 100 });
};

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  p2 = (await env.su.query(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, sort_order) VALUES ($1, $2, $3, '二番目', $4, 2) RETURNING id",
    [tA, ev.eventId, ev.trackId, env.mediaServerId],
  )).rows[0].id;
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
  op = await socketOf(env, admin.client, sockets);
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

test('演者 PIP の枠の計算: 高さは切り抜きの縦横比から決まり（ゆがめない）、枠からはみ出す分は内側へ寄せる', async () => {
  const path = require('node:path');
  const { pathToFileURL } = require('node:url');
  const { pipRect, cropLayout } = await import(pathToFileURL(path.join(__dirname, '..', '..', 'public', 'js', 'camera-view.js')).href);
  const near = (a, b) => assert.ok(Math.abs(a - b) < 0.01, `${a} ≒ ${b}`);
  const full = { x: 0, y: 0, w: 100, h: 100 };
  // 1920×1080 の枠・16:9 の映像・幅 25%: 480×270。左下（5%, 70%）
  let r = pipRect({ x: 5, y: 70, w: 25 }, full, 1920, 1080, 1280, 720);
  [[r.left, 96], [r.top, 756], [r.width, 480], [r.height, 270]].forEach(([a, b]) => near(a, b));
  // 4:3 のカメラ: 同じ幅なら高さが増える（ゆがめない）
  near(pipRect({ x: 5, y: 10, w: 25 }, full, 1920, 1080, 640, 480).height, 360);
  // 切り抜き（横 50%・縦 100% ＝ 縦長）: 幅 480 → 高さ 540。中の映像は 2 倍に広げて、切り抜きの左上へずらす
  r = pipRect({ x: 5, y: 10, w: 25 }, { x: 25, y: 0, w: 50, h: 100 }, 1920, 1080, 1280, 720);
  near(r.height, 540);
  assert.deepEqual(r.video, { width: '200%', height: '100%', left: '-50%', top: '0%' });
  // はみ出す位置は内側へ寄せる（右下の隅に収める）
  r = pipRect({ x: 90, y: 90, w: 25 }, full, 1920, 1080, 1280, 720);
  [[r.left, 1920 - 480], [r.top, 1080 - 270]].forEach(([a, b]) => near(a, b));
  // 映像の大きさが分からない間は 16:9 として扱う
  near(cropLayout(full, 480, 0, 0).boxH, 270);
});

test('会場モニター: 使わないトラックでは演者映像へつながない。演者 PIP は、演目の表示が ON で映像が届いたときだけ出る（位置・切り抜き）', async () => {
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main/live', { html: 'live.html', script: 'live.js' });
  try {
    await until(() => connected().includes(`lt-${ev.programId}`), { msg: '演目の映像の接続' });
    await sleep(150);
    assert.deepEqual(connected(), [`lt-${ev.programId}`], '演者映像にはつながない（今までどおり）');
    assert.ok(page.$('.campip-wrap.hidden'));
    // トラックで「使う」にしただけでは、まだつながない（演目の表示が OFF）
    await reset();
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
    await sleep(150);
    assert.ok(!connected().includes(camRoom()));
    // 演目の演者 PIP を ON → 演者映像の部屋へつなぐ。映像が届くまでは何も出さない
    await ask(op, 'program:set-camera-pip', { programId: ev.programId, visible: true });
    await until(() => connected().includes(camRoom()), { msg: '演者映像の接続' });
    assert.ok(page.$('.campip-wrap.hidden'), '映像が届くまでは出さない（枠だけが出ることはない）');
    // 受ける映像は小さい層（表示の大きさ任せにしない。2 層で送られていれば 480p の層が届く。求める大きさは、その層に収まる 640×360）
    const asked = [];
    lastTo(camRoom()).room.emit('trackSubscribed', fakeTrack('camera'), { setVideoDimensions: (d) => asked.push(d) });
    assert.deepEqual(asked, [{ width: 640, height: 360 }]);
    await until(() => page.$('.campip-wrap:not(.hidden)'), { msg: '演者 PIP の表示' });
    assert.equal(page.$('.campip-video').dataset.src, 'camera');
    // 外部 PIP より下に重なる（先に置く）
    const order = [...page.$('#l-stage').children].map((n) => n.className.split(' ')[0]);
    assert.ok(order.indexOf('campip-wrap') < order.indexOf('overlay-wrap'), `重ねる順: ${order.join(' ')}`);
    // 位置と切り抜き（表示する側で切り抜く: 中の video を広げてずらす）
    await ask(op, 'track:camera-pip-geometry', { trackId: ev.trackId, x: 60, y: 10, w: 30 });
    await ask(op, 'track:camera-crop', { trackId: ev.trackId, x: 25, y: 20, w: 50, h: 40 });
    await until(() => page.$('.campip-video').style.width === '200%', { msg: '切り抜き' });
    const v = page.$('.campip-video').style;
    assert.deepEqual([v.width, v.height, v.left, v.top], ['200%', '250%', '-50%', '-50%']);
    // 表示が OFF の演目へ切り替えると消え、演者映像の接続も切る
    const before = globalThis.__livekit.disconnects;
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: p2 });
    await until(() => page.$('.campip-wrap.hidden') && globalThis.__livekit.disconnects > before, { msg: 'PIP が OFF の演目では出さない' });
    // 戻すと、つなぎ直す
    const n = connects().filter((c) => roomOf(c) === camRoom()).length;
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
    await until(() => connects().filter((c) => roomOf(c) === camRoom()).length === n + 1, { msg: '演者映像のつなぎ直し' });
    // トラックで「使わない」にすると消える
    lastTo(camRoom()).room.emit('trackSubscribed', fakeTrack('camera'), {});
    await until(() => page.$('.campip-wrap:not(.hidden)'), { msg: 'もう一度表示' });
    await patchTrack({ cameraPip: false });
    await until(() => page.$('.campip-wrap.hidden'), { msg: '使わないにしたら消える' });
  } finally {
    page.close();
  }
});

test('会場モニター: カメラ割込みは、カメラの映像が届いてから入れ替える（届くまで今の映像のまま）。演目を切り替えても続き、解除で今の演目に戻る', async () => {
  await reset();
  await ask(op, 'program:set-camera-pip', { programId: ev.programId, visible: true });
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main/live', { html: 'live.html', script: 'live.js' });
  try {
    await until(() => lastTo(`lt-${ev.programId}`) && lastTo(camRoom()), { msg: '演目の映像と演者 PIP の接続' });
    lastTo(`lt-${ev.programId}`).room.emit('trackSubscribed', fakeTrack('p1'), {});
    lastTo(camRoom()).room.emit('trackSubscribed', fakeTrack('pip'), {});
    await until(() => shownSrc(page) === 'p1' && page.$('.campip-wrap:not(.hidden)'), { msg: '演目の映像と演者 PIP' });
    // 割込み ON: 演者 PIP は消え（同じ映像が二重になる）、ステージ用に演者映像へつなぐ。届くまでは演目の映像のまま
    const n = connects().filter((c) => roomOf(c) === camRoom()).length;
    await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: true });
    await until(() => connects().filter((c) => roomOf(c) === camRoom()).length === n + 1 && page.$('.campip-wrap.hidden'), { msg: '割込みの接続' });
    await sleep(1800); // 演目の切替なら、映像が無くても 1.5 秒で待機の表示に入れ替わる。割込みは入れ替えない
    assert.equal(shownSrc(page), 'p1', 'カメラの映像が届くまでは今の映像のまま');
    assert.ok(page.$('#l-wait').classList.contains('hidden'), '黒い画面・待機の幕にしない');
    // カメラの映像が届いたら入れ替える
    lastTo(camRoom()).room.emit('trackSubscribed', fakeTrack('cut'), {});
    await until(() => shownSrc(page) === 'cut', { msg: '演者映像へ入れ替え' });
    // 割込み中に演目を切り替えても、映像は演者映像のまま（つなぎ直さない）。コメントの宛先は新しい演目
    const total = connects().length;
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: p2 });
    const poster = await socketOf(env, member.client, sockets);
    await ask(poster, 'program:join', { programId: p2 });
    await ask(poster, 'comment:create', { programId: p2, body: '転換中' });
    await until(() => page.$$('#l-dm .dm-item').some((x) => x.textContent === '転換中'), { msg: '新しい演目のコメントが流れる' });
    assert.equal(connects().length, total, '割込み中は演目の映像を取り直さない');
    assert.equal(shownSrc(page), 'cut');
    // カメラの映像が切れたら、その旨を出す（演目の映像には戻さない）
    lastTo(camRoom()).room.emit('trackUnsubscribed', fakeTrack('cut'), {});
    await until(() => page.text('#l-wait') === 'カメラの映像を待っています' && !page.$('#l-wait').classList.contains('hidden'), { msg: 'カメラ待ち' });
    lastTo(camRoom()).room.emit('trackSubscribed', fakeTrack('cut2'), {});
    await until(() => page.$('#l-wait').classList.contains('hidden'), { msg: 'カメラが戻る' });
    // 解除: 今の演目（二番目）の映像へ
    await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: false });
    await until(() => lastTo(`lt-${p2}`), { msg: '解除で今の演目へ' });
    lastTo(`lt-${p2}`).room.emit('trackSubscribed', fakeTrack('p2'), {});
    await until(() => shownSrc(page) === 'p2', { msg: '二番目の演目の映像' });
  } finally {
    page.close();
  }
});

test('会場モニター: 割込みを、カメラの映像が届く前に解除したら、後から映像が届いても入れ替わらない。待機画面でも割込みを出せる', async () => {
  await reset();
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main/live', { html: 'live.html', script: 'live.js' });
  try {
    await until(() => lastTo(`lt-${ev.programId}`), { msg: '演目の映像の接続' });
    lastTo(`lt-${ev.programId}`).room.emit('trackSubscribed', fakeTrack('p1'), {});
    await until(() => shownSrc(page) === 'p1', { msg: '演目の映像' });
    await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: true });
    await until(() => lastTo(camRoom()), { msg: '割込みの接続' });
    const cam = lastTo(camRoom()).room;
    await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: false });
    await sleep(300);
    cam.emit('trackSubscribed', fakeTrack('late'), {});
    await sleep(300);
    assert.equal(shownSrc(page), 'p1', '解除した後に届いたカメラの映像へは入れ替えない');
    // 待機（演目なし）でも割込みは出せる
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: null });
    await until(() => page.text('#l-wait') === '演目の開始をお待ちください' && !page.$('#l-wait').classList.contains('hidden'), { msg: '待機' });
    const n = connects().filter((c) => roomOf(c) === camRoom()).length;
    await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: true });
    await until(() => connects().filter((c) => roomOf(c) === camRoom()).length === n + 1, { msg: '待機からの割込み' });
    await until(() => page.text('#l-wait') === 'カメラの映像を待っています', { msg: 'カメラ待ちの文言' });
    lastTo(camRoom()).room.emit('trackSubscribed', fakeTrack('standby-cut'), {});
    await until(() => shownSrc(page) === 'standby-cut' && page.$('#l-wait').classList.contains('hidden'), { msg: '待機中の割込み' });
    // 解除すると待機の画面に戻る
    await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: false });
    await until(() => shownSrc(page) === null && page.text('#l-wait') === '演目の開始をお待ちください', { msg: '解除で待機へ' });
  } finally {
    page.close();
  }
});

test('演目固定の会場モニター: 演者 PIP は出るが、カメラ割込みでは入れ替えない（その演目だけを出す画面）', async () => {
  await reset();
  await ask(op, 'program:set-camera-pip', { programId: ev.programId, visible: true });
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  const page = await openPage(env, member.client, `/t/demo/lt1/p/${ev.programId}/live`, { html: 'live.html', script: 'live.js' });
  try {
    await until(() => lastTo(`lt-${ev.programId}`) && lastTo(camRoom()), { msg: '演目の映像と演者 PIP の接続' });
    lastTo(`lt-${ev.programId}`).room.emit('trackSubscribed', fakeTrack('p1'), {});
    lastTo(camRoom()).room.emit('trackSubscribed', fakeTrack('pip'), {});
    await until(() => shownSrc(page) === 'p1' && page.$('.campip-wrap:not(.hidden)'), { msg: '演目の映像と演者 PIP' });
    const total = connects().length;
    await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: true });
    await sleep(400);
    assert.equal(connects().length, total, '割込みのための接続はしない');
    assert.equal(shownSrc(page), 'p1');
    assert.ok(page.$('.campip-wrap:not(.hidden)'), '演者 PIP もそのまま');
  } finally {
    page.close();
  }
});

test('トラック視聴: 会場モニターと同じく演者 PIP とカメラ割込みが出る。映像の公開が OFF の一般参加者は、演者映像にもつながない', async () => {
  await reset();
  await ask(op, 'program:set-camera-pip', { programId: ev.programId, visible: true });
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  let page = await openPage(env, member.client, '/t/demo/lt1/tr/main', { html: 'watch.html', script: 'watch.js' });
  try {
    await until(() => lastTo(`lt-${ev.programId}`) && lastTo(camRoom()), { msg: '演目の映像と演者 PIP の接続' });
    lastTo(`lt-${ev.programId}`).room.emit('trackSubscribed', fakeTrack('p1'), {});
    lastTo(camRoom()).room.emit('trackSubscribed', fakeTrack('pip'), {});
    await until(() => shownSrc(page) === 'p1' && page.$('#w-stage .campip-wrap:not(.hidden)'), { msg: '演目の映像と演者 PIP' });
    const n = connects().filter((c) => roomOf(c) === camRoom()).length;
    await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: true });
    await until(() => connects().filter((c) => roomOf(c) === camRoom()).length === n + 1 && page.$('#w-stage .campip-wrap.hidden'), { msg: '割込みの接続' });
    lastTo(camRoom()).room.emit('trackSubscribed', fakeTrack('cut'), {});
    await until(() => shownSrc(page) === 'cut', { msg: '演者映像へ入れ替え' });
    await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: false });
    await until(() => connects().filter((c) => roomOf(c) === `lt-${ev.programId}`).length === 2, { msg: '解除で演目の映像へ' });
  } finally {
    page.close();
  }
  // 一般参加者への映像の公開を OFF に: メンバーの画面は映像の枠を出さず、演者映像にもつながない
  assert.equal((await patchTrack({ viewerVideo: false })).status, 200);
  await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: true });
  page = await openPage(env, member.client, '/t/demo/lt1/tr/main', { html: 'watch.html', script: 'watch.js' });
  try {
    await until(() => page.$('#w-novideo') && !page.$('#w-novideo').classList.contains('hidden'), { msg: '映像は会場での案内' });
    await sleep(300);
    assert.deepEqual(connected(), [], '演目の映像にも演者映像にもつながない');
  } finally {
    page.close();
    await patchTrack({ viewerVideo: null });
    await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: false });
  }
});
