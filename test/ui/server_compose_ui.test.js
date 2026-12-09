'use strict';

// サーバ合成（16）の画面側。トラックに追従する画面（会場モニター・トラックの視聴ページ）は、サーバ合成の間、完成映像の部屋だけを受ける。
//   演者 PIP・外部 PIP・カメラ割込みの入れ替えは端末では行わない。条件が欠けたら端末合成へ戻り、そろえばサーバ合成へ移る。
//   会場コントロールの状態の札、大会の管理の札、カメラ入力の既定の画質、サーバ管理の合成キー。

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { openPage, until, click } = require('../helpers/ui');
const { socketOf, ask } = require('../helpers/socket');
const { verify, postWebhook, published, unpublished, addMediaServer, fakeLiveKit } = require('../helpers/media');

const authnFactory = () => new SoftAuthenticator();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sockets = [];
const KEY = 'compose-key-0123456789abcdef-0123456789';
const E = '/api/t/demo/e/lt1';
const T4 = { apiKey: 'key-t4' };
let env;
let tA;
let ev;
let admin;
let member;
let sysadmin;
let op;
let t4;
let lk; // T4 の偽の LiveKit（管理の API）
let holding = null; // 合成プログラムの代わりの問い合わせ（応答ありの状態を保つ）

const fakeTrack = (name) => ({ kind: 'video', attach(el) { el.dataset.src = name; }, detach() {} });
const connects = () => globalThis.__livekit.connects;
const roomOf = (c) => verify(c.token, c.url.includes('t4') ? undefined : undefined).video.room;
const connected = () => connects().map(roomOf);
const lastTo = (room) => connects().filter((c) => roomOf(c) === room).at(-1);
const outRoom = () => `lt-out-${ev.trackId}`;
const camRoom = () => `lt-cam-${ev.trackId}`;
const composeId = () => `lt-compose-${ev.trackId}`;
const shownSrc = (page, sel = '.live-frame') => {
  const v = page.$(`${sel}:not(.hidden)`);
  return v ? v.dataset.src : null;
};

async function jobs(body = {}) {
  const res = await fetch(`${env.base}/api/livekit/compose-jobs`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify(body),
  });
  return res.json();
}
// 合成プログラムが応答している状態にする（問い合わせを続ける）／応答しない状態にする
function compositorUp() {
  if (holding) return;
  const loop = { on: true };
  holding = loop;
  (async () => {
    let since = null;
    while (loop.on) {
      try { since = (await jobs({ since, waitMs: 200 })).version; } catch (e) { await sleep(50); }
    }
  })();
}
function compositorDown() {
  if (holding) holding.on = false;
  holding = null;
}
const outputOn = (sid = 'TR_out') => postWebhook(env, published(outRoom(), composeId(), sid), T4);
const outputOff = (sid = 'TR_out') => postWebhook(env, unpublished(outRoom(), composeId(), sid), T4);

test.before(async () => {
  env = await startTestApp({ socket: true, mediaOpts: { compose: { aliveMs: 600, recheckMs: 100 } } });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
  sysadmin = await newUser(env, authnFactory, { tenantId: tA, email: 'sys@example.com', nickname: 'サーバ管理者' });
  await env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [sysadmin.userId]);
  // 2 台目（T4）は合成サーバ。トラックと演目を T4 に載せ、演者映像（演者 PIP・カメラ割込み）を使う
  // 管理の API は偽の LiveKit へ（合成キーを発行し直すと、前の合成プログラムを部屋から外しに行く）
  lk = await fakeLiveKit({ apiKey: T4.apiKey });
  t4 = await addMediaServer(env, { name: 'T4', wsUrl: 'wss://t4.example.test', apiUrl: lk.url, apiKey: T4.apiKey, tenantId: tA });
  await env.su.query('UPDATE media_servers SET compose_key_hash = $2 WHERE id = $1', [t4, crypto.createHash('sha256').update(KEY).digest()]);
  await env.media.reload();
  assert.equal((await admin.client.patch(`${E}/tracks/${ev.trackId}`, { defaultMediaServerId: t4, cameraPip: true, cameraCut: true })).status, 200); // 演目も一緒に移る（07 §4）
  op = await socketOf(env, admin.client, sockets);
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  await ask(op, 'program:set-camera-pip', { programId: ev.programId, visible: true });
});
test.after(async () => {
  compositorDown();
  for (const s of sockets) s.close();
  await env?.stop();
  await lk?.close();
});

test('会場モニター: 合成プログラムが動いていない間は端末合成（今までどおり）。完成映像が出たら、その部屋だけを受ける（演者 PIP・割込みは端末でしない）。止まったら端末合成へ戻る', async () => {
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main/live', { html: 'live.html', script: 'live.js' });
  try {
    // 端末合成: 演目の映像と、演者 PIP の映像へつなぐ
    await until(() => connected().includes(`lt-${ev.programId}`) && connected().includes(camRoom()), { msg: '端末合成の接続' });
    lastTo(`lt-${ev.programId}`).room.emit('trackSubscribed', fakeTrack('program'));
    lastTo(camRoom()).room.emit('trackSubscribed', fakeTrack('camera'), { setVideoDimensions() {} });
    await until(() => shownSrc(page) === 'program' && page.$('.campip-wrap:not(.hidden)'), { msg: '端末合成の表示（演目＋演者 PIP）' });
    assert.ok(!connected().includes(outRoom()));
    // 合成プログラムが応答し、完成映像が出た → 完成映像の部屋へ（映像が届くまでは今の絵のまま）
    compositorUp();
    assert.equal(await outputOn(), 200);
    await until(() => connected().includes(outRoom()), { msg: '完成映像の接続' });
    assert.equal(lastTo(outRoom()).url, 'wss://t4.example.test');
    assert.equal(shownSrc(page), 'program', '完成映像が届くまでは、今の映像のまま（黒い画面をはさまない）');
    lastTo(outRoom()).room.emit('trackSubscribed', fakeTrack('stage'));
    await until(() => shownSrc(page) === 'stage', { msg: '完成映像へ入れ替え' });
    await until(() => page.$('.campip-wrap.hidden'), { msg: '演者 PIP は端末で重ねない（完成映像に入っている）' });
    assert.ok(page.$('#l-wait.hidden'));
    // カメラ割込み: 端末では入れ替えない（完成映像の部屋のまま。つなぎ直さない）
    const n = connects().length;
    await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: true });
    await sleep(200);
    assert.equal(connects().length, n, '新しくつながない');
    assert.equal(shownSrc(page), 'stage');
    await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: false });
    // 完成映像が止まった → 端末合成へ戻る（演目の映像と演者 PIP を受け直す。届くまでは完成映像のまま）
    await outputOff();
    await until(() => connects().length > n && roomOf(connects().at(-1)) !== outRoom(), { msg: '端末合成へ戻る接続' });
    await until(() => !!lastTo(`lt-${ev.programId}`) && connects().indexOf(lastTo(`lt-${ev.programId}`)) >= n, { msg: '演目の映像を受け直す' });
    lastTo(`lt-${ev.programId}`).room.emit('trackSubscribed', fakeTrack('program2'));
    await until(() => shownSrc(page) === 'program2', { msg: '端末合成の表示へ戻る' });
    await until(() => connects().indexOf(lastTo(camRoom())) >= n, { msg: '演者 PIP を受け直す' });
    lastTo(camRoom()).room.emit('trackSubscribed', fakeTrack('camera2'), { setVideoDimensions() {} });
    await until(() => page.$('.campip-wrap:not(.hidden)'), { msg: '演者 PIP が端末で戻る' });
    // また出たら、サーバ合成へ
    const m = connects().length;
    await outputOn('TR_out2');
    await until(() => connects().slice(m).map(roomOf).includes(outRoom()), { msg: 'もう一度サーバ合成へ' });
  } finally {
    // ページを先に閉じる（開いたまま完成映像を止めると、端末合成へ戻る接続が、次の試験の記録に混ざる）
    page.close();
    await sleep(100);
    await outputOff('TR_out2');
    compositorDown();
  }
});

test('会場モニター: はじめからサーバ合成のとき、完成映像だけを受ける。待機にすると映像を外し、オンエアに戻すと完成映像へ', async () => {
  compositorUp();
  await outputOn('TR_a');
  await until(() => env.media.compose.isActive(ev.trackId), { msg: 'サーバ合成' });
  let page = null;
  try {
    // つないだ部屋の記録は、ページを開くたびに空から始まる
    page = await openPage(env, member.client, '/t/demo/lt1/tr/main/live', { html: 'live.html', script: 'live.js' });
    await until(() => connected().includes(outRoom()), { msg: '完成映像の接続' });
    await sleep(200);
    assert.deepEqual(connected(), [outRoom()], '演目の映像・演者映像にはつながない');
    lastTo(outRoom()).room.emit('trackSubscribed', fakeTrack('stage'));
    await until(() => shownSrc(page) === 'stage', { msg: '完成映像の表示' });
    // 待機（オンエアなし）: 仕事が無くなり、映像を外して案内を出す
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: null });
    await until(() => !page.$('#l-wait.hidden') && page.$('#l-wait').textContent === '演目の開始をお待ちください', { msg: '待機の案内' });
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
    await until(() => env.media.compose.isActive(ev.trackId), { msg: 'サーバ合成へ戻る' });
    await until(() => roomOf(connects().at(-1)) === outRoom() && connects().length >= 2, { msg: '完成映像へつなぎ直す' });
  } finally {
    if (page) page.close();
    await sleep(100);
    await outputOff('TR_a');
    compositorDown();
  }
});

test('トラックの視聴ページ: 会場モニターと同じく、サーバ合成の間は完成映像だけを受ける。演目を指定した画面は端末合成のまま', async () => {
  compositorUp();
  await outputOn('TR_w');
  await until(() => env.media.compose.isActive(ev.trackId), { msg: 'サーバ合成' });
  let page = null;
  try {
    // つないだ部屋の記録は、ページを開くたびに空から始まる
    page = await openPage(env, member.client, '/t/demo/lt1/tr/main', { html: 'watch.html', script: 'watch.js' });
    await until(() => connected().includes(outRoom()), { msg: '完成映像の接続（視聴ページ）' });
    await sleep(200);
    assert.deepEqual(connected(), [outRoom()]);
    page.close();
    // 演目固定の会場モニター: 演目の映像を受ける（完成映像は受けない）
    page = await openPage(env, member.client, `/t/demo/lt1/p/${ev.programId}/live`, { html: 'live.html', script: 'live.js' });
    await until(() => connected().includes(`lt-${ev.programId}`), { msg: '演目の映像の接続（演目固定）' });
    await sleep(200);
    assert.ok(!connected().includes(outRoom()));
  } finally {
    if (page) page.close();
    await sleep(100);
    await outputOff('TR_w');
    compositorDown();
  }
});

test('会場コントロール: 合成トラックでは状態の札を出す（待機＝端末合成で表示中 → 稼働中）。大会の管理: トラックに「サーバ合成: あり」', async () => {
  const page = await openPage(env, admin.client, '/t/demo/lt1/tr/main/control', { html: 'control.html', script: 'control.js' });
  try {
    await until(() => page.$('#c-compose:not(.hidden)'), { msg: 'サーバ合成の札' });
    assert.equal(page.$('#c-compose').textContent, 'サーバ合成：待機（端末合成で表示中）');
    compositorUp();
    await outputOn('TR_c');
    await until(() => page.$('#c-compose').textContent === 'サーバ合成：稼働中', { msg: '稼働中の札' });
    await outputOff('TR_c');
    await until(() => page.$('#c-compose').textContent === 'サーバ合成：待機（端末合成で表示中）', { msg: '待機の札' });
    await until(() => page.$('#c-compose').title === '完成映像を待っています', { msg: '理由（札の説明）' });
  } finally {
    compositorDown();
    page.close();
  }
  const manage = await openPage(env, admin.client, '/t/demo/lt1/manage', { html: 'event-manage.html', script: 'event-manage.js' });
  try {
    await until(() => manage.document.body.textContent.includes('サーバ合成: あり'), { msg: '大会の管理の札' });
    assert.ok(!manage.document.body.textContent.includes('条件を満たしていません'));
  } finally {
    manage.close();
  }
});

test('カメラ入力: 合成トラックでは、送る画質の既定が「1080p だけ」（小さい層は要らない）。前に自分で選んだ画質があれば、それを使う', async () => {
  const page = await openPage(env, admin.client, '/t/demo/lt1/tr/main/camera', { html: 'camera.html', script: 'camera.js' });
  try {
    await until(() => page.$('select') && [...page.document.querySelectorAll('select')].some((s) => s.value === '1080'), { msg: '既定が 1080p だけ' });
  } finally {
    page.close();
  }
  const chosen = await openPage(env, admin.client, '/t/demo/lt1/tr/main/camera', {
    html: 'camera.html', script: 'camera.js', setup: (w) => w.localStorage.setItem('ltcs.camera.quality', 'dual'),
  });
  try {
    await sleep(400);
    assert.ok([...chosen.document.querySelectorAll('select')].some((s) => s.value === 'dual'), '自分で選んだ画質のまま');
  } finally {
    chosen.close();
  }
});

test('カメラ入力: 合成トラックでは、送出コーデックのプルダウンが出る（合成でなければ出さない）', async () => {
  const page = await openPage(env, admin.client, '/t/demo/lt1/tr/main/camera', { html: 'camera.html', script: 'camera.js' });
  try {
    await until(() => page.$('#cam-codec-sel') && page.$('#cam-codec-sel').options.length > 0, { msg: 'プルダウン' });
    assert.ok(!page.$('#cam-codec-wrap').classList.contains('hidden'), '合成トラックなのでプルダウンを出す');
    assert.deepEqual([...page.$('#cam-codec-sel').options].map((o) => o.value),
      ['auto', 'vp9:hw', 'av1:hw', 'h264:hw', 'vp9:sw', 'av1:sw', 'h264:sw']);
  } finally {
    page.close();
  }
});

test('サーバ管理: 中継サーバの行に合成プログラムの状態が出て、合成キーを発行し直せる（表示は 1 回）', async () => {
  // 前の試験の合成プログラムの代わりの問い合わせが途切れてから（応答なしになるまで 0.6 秒）
  await sleep(1500);
  assert.equal(env.media.compose.serverStatus(t4).alive, false, JSON.stringify(env.media.compose.serverStatus(t4)));
  const page = await openPage(env, sysadmin.client, '/sys', { html: 'sys.html', script: 'sys.js' });
  try {
    await until(() => page.$(`[data-media-server="${t4}"]`), { msg: 'T4 のカード' });
    const text = () => page.$(`[data-media-server="${t4}"]`).textContent;
    assert.ok(text().includes('サーバ合成 応答なし（端末合成で表示）'), text().slice(0, 300));
    assert.ok(page.$(`[data-media-server="${env.mediaServerId}"]`).textContent.includes('サーバ合成 なし'), 'VM1 は合成サーバではない');
    const res = await sysadmin.client.get('/api/sys/media-servers');
    const row = res.body.mediaServers.find((s) => s.id === t4);
    assert.deepEqual(row.state.compose, {
      alive: false, jobs: 1, active: 0, multiple: false,
      tracks: [{ trackId: ev.trackId, label: 'LT 大会 ／ メイン', fps: null, lastError: null }],
    });
    // 「…」から合成キーを発行し直す（表示は 1 回）。前のキーは使えなくなる
    click(page, page.$(`[data-media-server="${t4}"]`).querySelector('.more-btn'));
    const item = page.$$('.popmenu button').find((b) => b.textContent === '合成キーを発行し直す');
    assert.ok(item, page.$$('.popmenu button').map((b) => b.textContent).join('・'));
    assert.ok(page.$$('.popmenu button').some((b) => b.textContent === '合成キーを消す'));
    click(page, item);
    const input = await until(() => page.$('#s-secret .secret input'), { msg: '合成キーの表示' });
    assert.ok(input.value.length >= 32);
    const hash = (await env.su.query('SELECT compose_key_hash FROM media_servers WHERE id = $1', [t4])).rows[0].compose_key_hash;
    assert.deepEqual(hash, crypto.createHash('sha256').update(input.value).digest());
    const old = await fetch(`${env.base}/api/livekit/compose-jobs`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: '{}' });
    assert.equal(old.status, 403, '前のキーは使えない');
  } finally {
    page.close();
  }
});
