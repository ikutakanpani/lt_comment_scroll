'use strict';

// サーバ合成（16）の画面側の、2026-12-06 の点検で直した点。
//   端末合成 → サーバ合成へ移る途中は、完成映像が表に出るまで今の絵と PIP を残す（届かなくても待機の画面にしない）。
//   入り直しで「サーバ合成でない」と言われても、完成映像が流れている間は少し待って確かめる（LT の起動し直し）。
//   入る途中に届いた入り切りの知らせは、入室の応答より優先する。サーバ管理の行の fps・エラー・「合成プログラムが複数」。
//   カメラ入力で自分で選んだ画質は、入り直しても戻さない。

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { openPage, until, holdAcks } = require('../helpers/ui');
const { socketOf, ask } = require('../helpers/socket');
const { verify, postWebhook, published, unpublished, addMediaServer } = require('../helpers/media');

const authnFactory = () => new SoftAuthenticator();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sockets = [];
const KEY = 'compose-key-0123456789abcdef-0123456789';
const E = '/api/t/demo/e/lt1';
const T4 = { apiKey: 'key-t4' };
let env;
let tA;
let ev;
let p2; // 2 つ目の演目（T4）
let admin;
let member;
let sysadmin;
let op;
let t4;
let holding = null; // 合成プログラムの代わりの問い合わせ（応答ありの状態を保つ）
let sid = 0;

const fakeTrack = (name) => ({ kind: 'video', attach(el) { el.dataset.src = name; }, detach() {} });
const connects = () => globalThis.__livekit.connects;
const roomOf = (c) => verify(c.token).video.room;
const connected = () => connects().map(roomOf);
const lastTo = (room) => connects().filter((c) => roomOf(c) === room).at(-1);
const outRoom = () => `lt-out-${ev.trackId}`;
const camRoom = () => `lt-cam-${ev.trackId}`;
const composeId = () => `lt-compose-${ev.trackId}`;
const shownSrc = (page, sel = '.live-frame') => {
  const v = page.$(`${sel}:not(.hidden)`);
  return v ? v.dataset.src : null;
};
const pipShown = (page) => !!page.$('.campip-wrap:not(.hidden)');

async function jobs(body = {}) {
  const res = await fetch(`${env.base}/api/livekit/compose-jobs`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify(body),
  });
  return res.json();
}
// 合成プログラムが応答している状態にする（問い合わせを続ける。extra は毎回の要求に載せるもの）／応答しない状態にする
function compositorUp(extra = () => ({})) {
  if (holding) return;
  const loop = { on: true };
  holding = loop;
  (async () => {
    let since = null;
    while (loop.on) {
      try { since = (await jobs({ since, waitMs: 200, ...extra() })).version; } catch (e) { await sleep(50); }
    }
  })();
}
function compositorDown() {
  if (holding) holding.on = false;
  holding = null;
}
// 完成映像が出た／止まった（Webhook）。出したものは、試験の終わりに止める
let live = null;
async function outputOn() {
  live = `TR_${++sid}`;
  assert.equal(await postWebhook(env, published(outRoom(), composeId(), live), T4), 200);
}
async function outputOff() {
  if (!live) return;
  const id = live;
  live = null;
  assert.equal(await postWebhook(env, unpublished(outRoom(), composeId(), id), T4), 200);
}
// 端末合成で表示している状態（演目の映像＋演者 PIP）まで進める
async function deviceComposed(page, programId = ev.programId) {
  await until(() => connected().includes(`lt-${programId}`) && connected().includes(camRoom()), { msg: '端末合成の接続' });
  lastTo(`lt-${programId}`).room.emit('trackSubscribed', fakeTrack('program'));
  lastTo(camRoom()).room.emit('trackSubscribed', fakeTrack('camera'), { setVideoDimensions() {} });
  await until(() => shownSrc(page) === 'program' && pipShown(page), { msg: '端末合成の表示（演目＋演者 PIP）' });
}
// 完成映像を表示している状態まで進める
async function stageShown(page) {
  await until(() => connected().includes(outRoom()), { msg: '完成映像の接続' });
  lastTo(outRoom()).room.emit('trackSubscribed', fakeTrack('stage'));
  await until(() => shownSrc(page) === 'stage', { msg: '完成映像の表示' });
}
// ページの Socket を切る（回線断。画面はつなぎ直して入り直す）
const dropSocket = (page) => page.sockets[0].io.engine.close();

test.before(async () => {
  env = await startTestApp({ socket: true, mediaOpts: { compose: { aliveMs: 600, recheckMs: 100 } } });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
  sysadmin = await newUser(env, authnFactory, { tenantId: tA, email: 'sys@example.com', nickname: 'サーバ管理者' });
  await env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [sysadmin.userId]);
  // 2 台目（T4）は合成サーバ。トラックと演目（2 つ）を T4 に載せ、演者 PIP を出す
  t4 = await addMediaServer(env, { name: 'T4', wsUrl: 'wss://t4.example.test', apiKey: T4.apiKey, tenantId: tA });
  await env.su.query('UPDATE media_servers SET compose_key_hash = $2 WHERE id = $1', [t4, crypto.createHash('sha256').update(KEY).digest()]);
  await env.media.reload();
  assert.equal((await admin.client.patch(`${E}/tracks/${ev.trackId}`, { defaultMediaServerId: t4, cameraPip: true, cameraCut: true })).status, 200);
  assert.equal((await admin.client.patch(`${E}/programs/${ev.programId}`, { mediaServerId: t4 })).status, 200);
  p2 = (await admin.client.post(`${E}/programs`, { trackId: ev.trackId, title: '二番手' })).body.program.id;
  op = await socketOf(env, admin.client, sockets);
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  await ask(op, 'program:set-camera-pip', { programId: ev.programId, visible: true });
  await ask(op, 'program:set-camera-pip', { programId: p2, visible: true });
});
test.after(async () => {
  compositorDown();
  for (const s of sockets) s.close();
  await env?.stop();
});
test.afterEach(async () => {
  await sleep(100);
  await outputOff();
  compositorDown();
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  await sleep(700); // 合成プログラムの代わりの問い合わせが途切れるまで（応答なしになるまで 0.6 秒）
});

test('会場モニター: サーバ合成へ移る途中は、完成映像が表に出るまで今の絵と演者 PIP を残す。届かなくても待機の画面にしない。待つ間に演目が替わったら、下の絵も替える', async () => {
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main/live', { html: 'live.html', script: 'live.js' });
  try {
    await deviceComposed(page);
    compositorUp();
    await outputOn();
    await until(() => connected().includes(outRoom()), { msg: '完成映像の接続' });
    // 完成映像はまだ届いていない: 表は演目の映像のまま、演者 PIP も端末で出したまま
    assert.equal(shownSrc(page), 'program');
    assert.ok(pipShown(page), '完成映像が表に出るまで、演者 PIP を消さない');
    // 1.5 秒（ふつうの切替で待つ時間）を過ぎても届かない: 今の絵のまま待つ（待機の画面にしない）
    await sleep(1900);
    assert.equal(shownSrc(page), 'program');
    assert.ok(page.$('#l-wait.hidden'), '待機の案内を出さない');
    assert.ok(pipShown(page));
    // 待っている間に演目が替わった: 下の絵（端末合成）も、その演目の映像へ替える。完成映像は待ち直す
    let n = connects().length;
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: p2 });
    await until(() => connects().slice(n).map(roomOf).includes(`lt-${p2}`), { msg: '下の絵を次の演目へ' });
    lastTo(`lt-${p2}`).room.emit('trackSubscribed', fakeTrack('program-b'));
    await until(() => shownSrc(page) === 'program-b', { msg: '次の演目の映像' });
    await until(() => roomOf(connects().at(-1)) === outRoom() && connects().length >= n + 2, { msg: '完成映像を待ち直す' });
    assert.ok(pipShown(page));
    // 完成映像が届いた: 入れ替えて、演者 PIP は端末では重ねない
    lastTo(outRoom()).room.emit('trackSubscribed', fakeTrack('stage'));
    await until(() => shownSrc(page) === 'stage', { msg: '完成映像へ入れ替え' });
    await until(() => !pipShown(page), { msg: '演者 PIP は端末で重ねない' });
    // 表に出た後は、演目が替わってもつなぎ直さない
    n = connects().length;
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
    await sleep(300);
    assert.equal(connects().length, n);
    assert.equal(shownSrc(page), 'stage');
  } finally {
    page.close();
  }
});

test('トラックの視聴ページ: 会場モニターと同じく、完成映像が表に出るまで今の絵と演者 PIP を残す', async () => {
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main', { html: 'watch.html', script: 'watch.js' });
  try {
    await deviceComposed(page);
    compositorUp();
    await outputOn();
    await until(() => connected().includes(outRoom()), { msg: '完成映像の接続' });
    await sleep(1900);
    assert.equal(shownSrc(page), 'program');
    assert.ok(pipShown(page), '完成映像が表に出るまで、演者 PIP を消さない');
    lastTo(outRoom()).room.emit('trackSubscribed', fakeTrack('stage'));
    await until(() => shownSrc(page) === 'stage', { msg: '完成映像へ入れ替え' });
    await until(() => !pipShown(page), { msg: '演者 PIP は端末で重ねない' });
  } finally {
    page.close();
  }
});

test('会場モニター: 入り直しで「サーバ合成でない」と言われても、完成映像が流れている間はすぐ外さない。少し後に確かめて、サーバ合成ならそのまま、違えば端末合成へ戻る', async () => {
  compositorUp();
  await outputOn();
  await until(() => env.media.compose.isActive(ev.trackId), { msg: 'サーバ合成' });
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main/live', { html: 'live.html', script: 'live.js' });
  try {
    await stageShown(page);
    // (1) 切れている間にサーバ合成でなくなった（LT の起動し直しの直後と同じ答え）が、すぐ戻る
    let n = connects().length;
    dropSocket(page);
    await outputOff();
    await until(() => !env.media.compose.isActive(ev.trackId), { msg: 'サーバ合成でない' });
    await until(() => page.sockets[0].connected, { msg: 'つなぎ直し' });
    await sleep(500); // 入り直した（応答は active: false）
    assert.equal(connects().length, n, 'すぐには端末合成へ戻さない');
    assert.equal(shownSrc(page), 'stage');
    await outputOn(); // 確かめる前にサーバ合成へ戻った
    await sleep(3500);
    assert.equal(connects().length, n, '完成映像のまま（一往復しない）');
    assert.equal(shownSrc(page), 'stage');
    assert.ok(!pipShown(page));
    // (2) 戻らない: 3 秒後に確かめて（完成映像の視聴は 409）、端末合成へ戻る
    n = connects().length;
    dropSocket(page);
    await outputOff();
    await until(() => page.sockets[0].connected, { msg: 'つなぎ直し' });
    await sleep(1500);
    assert.equal(connects().length, n, '確かめるまでは完成映像のまま');
    await until(() => connects().slice(n).map(roomOf).includes(`lt-${ev.programId}`), { ms: 4000, msg: '端末合成へ戻る' });
    assert.ok(!connects().slice(n).map(roomOf).includes(outRoom()));
  } finally {
    page.close();
  }
});

test('会場モニター: 入っている途中に届いたサーバ合成の知らせ（track:compose）は、入室の応答（古い状態）より優先する', async () => {
  compositorUp();
  await sleep(200);
  const h = holdAcks('track:join'); // サーバは状態を読み終えた（サーバ合成でない）が、画面へはまだ届かない状態を作る
  h.on = true;
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main/live', { html: 'live.html', script: 'live.js', setup: h.setup });
  try {
    await until(() => h.held.length >= 1, { msg: '入室の応答を止める' });
    await outputOn();
    await until(() => env.media.compose.isActive(ev.trackId), { msg: 'サーバ合成' });
    await sleep(200); // 知らせ track:compose {active: true} が先に届く
    h.release();
    await until(() => connected().includes(outRoom()), { msg: '完成映像の接続' });
    await sleep(300);
    assert.deepEqual(connected(), [outRoom()], '古い応答で端末合成へ戻さない');
  } finally {
    page.close();
  }
});

test('カメラ入力: 自分で選んだ画質は、入り直しても合成トラックの既定（1080p だけ）へ戻さない', async () => {
  const page = await openPage(env, admin.client, '/t/demo/lt1/tr/main/camera', { html: 'camera.html', script: 'camera.js' });
  try {
    const sel = await until(() => page.$('#cam-quality'), { msg: '画質の選択' });
    await until(() => sel.value === '1080', { msg: '既定が 1080p だけ' });
    sel.value = 'dual';
    sel.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    dropSocket(page);
    await until(() => !page.sockets[0].connected, { msg: '切断' });
    await until(() => page.sockets[0].connected, { msg: 'つなぎ直し' });
    await sleep(500);
    assert.equal(sel.value, 'dual');
  } finally {
    page.close();
  }
});

test('サーバ管理: 合成プログラムの報告（fps・最後のエラー）と、同じキーで複数動いているときの印を、中継サーバの行に短く出す', async () => {
  // 報告つきで聞き続ける。もう 1 つ、同じキーで聞き続ける（2 つ目の合成プログラム）
  const stats = () => ({ stats: [{ trackId: ev.trackId, fps: 29.6, lastError: '符号化を起動し直しました' }] });
  compositorUp(stats);
  const second = { on: true };
  (async () => { let since = null; while (second.on) { try { since = (await jobs({ since, waitMs: 150 })).version; } catch (e) { await sleep(50); } } })();
  let page = null;
  try {
    await until(() => env.media.compose.serverStatus(t4).multiple, { msg: '複数の合成プログラム' });
    page = await openPage(env, sysadmin.client, '/sys', { html: 'sys.html', script: 'sys.js' });
    await until(() => page.$(`[data-media-server="${t4}"]`), { msg: 'T4 のカード' });
    const text = page.$(`[data-media-server="${t4}"]`).textContent;
    assert.ok(text.includes('サーバ合成 応答あり（合成中 0／仕事 1・30 fps）・合成プログラムが複数・エラー: 符号化を起動し直しました'), text.slice(0, 400));
  } finally {
    second.on = false;
    if (page) page.close();
  }
});
