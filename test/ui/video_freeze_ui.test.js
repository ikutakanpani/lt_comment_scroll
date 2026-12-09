'use strict';

// 画面: 映像が途切れたとき（異常）は、最後の絵を残す（2026-12-07。仕様: doc/v2/09_portal_pwa.md §7.17）。
//   会場モニター・視聴ページは、内容（オンエアの演目・入力ソース・カメラ割込み）が変わっていないのに映像が届かなくなったら、
//   待機の表示にせず、最後に映っていた絵（控えの canvas）を出し続け、裏でつなぎ直す。映像が戻ったら、控えを消す。
//   運営が内容を替えた・発表者が自分で「配信停止」を押した、では残さない（今までどおりの待機の表示）。
//   運営の道具の画面（プレビューなど）は、今までどおり。
//   実物の画面の JS を jsdom で動かす（LiveKit は偽物。映像の要素に「絵がある」ことは、偽のトラックが付ける）。

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { openPage, until } = require('../helpers/ui');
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
let p2; // 2 つ目の演目（メインのトラック）
let sub; // 合成トラック（T4）と、その演目
let admin;
let member;
let op;
let t4;
let holding = null;
let sid = 0;

// 絵のある映像（偽のトラック）: 付けた要素に、絵の大きさと「再生できる」を持たせる（控えは、絵のある映像からだけ写す）
const frames = (name) => ({
  kind: 'video',
  attach(el) {
    el.dataset.src = name;
    for (const [k, v] of [['videoWidth', 1920], ['videoHeight', 1080], ['readyState', 4]]) Object.defineProperty(el, k, { value: v, configurable: true });
  },
  detach() {},
});
const gone = { kind: 'video' }; // 外れた映像（trackUnsubscribed に渡す）
const connects = () => globalThis.__livekit.connects;
const roomOf = (c) => verify(c.token).video.room;
const lastTo = (room) => connects().filter((c) => roomOf(c) === room).at(-1);
const shownSrc = (page) => { const v = page.$('video.live-frame:not(.hidden)'); return v ? v.dataset.src : null; };
const still = (page) => page.$('canvas.live-still');
const stillSrc = (page) => (still(page) && !still(page).classList.contains('hidden') ? still(page).__src : null); // 出している止めた絵（無ければ null）
const waitText = (page, id = '#l-wait') => (page.$(id).classList.contains('hidden') ? null : page.$(id).textContent); // 待機の表示（無ければ null）
const roomP = (id) => `lt-${id}`;

const stopNotice = (programId) => admin.client.post('/api/livekit/publish-stopped', { programId });
// 次の配信が始まった（印が消える）／止まった（LT の配信中の判定。Webhook）
const liveSid = new Map();
async function liveOff(programId) {
  const id = liveSid.get(programId);
  if (!id) return;
  liveSid.delete(programId);
  await postWebhook(env, unpublished(roomP(programId), `lt-present-${programId}`, id));
}
async function liveOn(programId) {
  await liveOff(programId);
  const id = `TR_${++sid}`;
  liveSid.set(programId, id);
  await postWebhook(env, published(roomP(programId), `lt-present-${programId}`, id));
}
async function clearMark(programId) {
  await liveOn(programId);
  await liveOff(programId);
}
const onAir = (programId, trackId = ev.trackId) => ask(op, 'track:set-on-air', { trackId, programId });

// 演目の映像を映している状態まで進める（from: これより後の接続を待つ。つなぎ直しのとき）
async function playing(page, programId, name, from = 0) {
  await until(() => connects().slice(from).some((c) => roomOf(c) === roomP(programId)), { msg: '演目の部屋へ接続' });
  lastTo(roomP(programId)).room.emit('trackSubscribed', frames(name));
  await until(() => shownSrc(page) === name, { msg: `映像（${name}）` });
}

test.before(async () => {
  env = await startTestApp({ socket: true, mediaOpts: { compose: { aliveMs: 600, recheckMs: 100 } } });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
  p2 = (await admin.client.post(`${E}/programs`, { trackId: ev.trackId, title: '二番手' })).body.program.id;
  // 合成サーバ（T4）と、そこに載せたトラック・演目
  t4 = await addMediaServer(env, { name: 'T4', wsUrl: 'wss://t4.example.test', apiKey: T4.apiKey, tenantId: tA });
  await env.su.query('UPDATE media_servers SET compose_key_hash = $2 WHERE id = $1', [t4, crypto.createHash('sha256').update(KEY).digest()]);
  await env.media.reload();
  const tr = (await admin.client.post(`${E}/tracks`, { name: 'サブ', slug: 'sub' })).body.track;
  assert.equal((await admin.client.patch(`${E}/tracks/${tr.id}`, { defaultMediaServerId: t4 })).status, 200);
  sub = { trackId: tr.id, programId: (await admin.client.post(`${E}/programs`, { trackId: tr.id, title: '合成の演目' })).body.program.id };
  // メインのトラックは、カメラ割込みを使う
  assert.equal((await admin.client.patch(`${E}/tracks/${ev.trackId}`, { cameraCut: true })).status, 200);
  op = await socketOf(env, admin.client, sockets);
  await onAir(ev.programId);
  await onAir(sub.programId, sub.trackId);
});
test.after(async () => {
  if (holding) holding.on = false;
  for (const s of sockets) s.close();
  await env?.stop();
});
test.afterEach(async () => {
  await onAir(ev.programId);
  await clearMark(ev.programId);
});

test('会場モニター: 内容が変わらないまま映像が外れた・中継サーバと切れた → 待機の表示にせず、最後の絵を残す。裏で取り直しを続け、映像が戻ったら控えを消す', async () => {
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main/live', { html: 'live.html', script: 'live.js' });
  try {
    // 開いたばかり（まだ 1 枚も映していない）: 今までどおりの待機の表示
    await until(() => !!lastTo(roomP(ev.programId)), { msg: '接続' });
    await until(() => waitText(page) === '配信開始をお待ちください', { ms: 3000, msg: '待機の表示' });
    assert.equal(stillSrc(page), null);
    await playing(page, ev.programId, 'p1');
    assert.equal(waitText(page), null);
    // 控えは 1 秒ごとに写す
    await until(() => (still(page).__draws || 0) >= 1 && still(page).__src === 'p1', { ms: 2500, msg: '控え（1 秒ごと）' });
    assert.ok(still(page).classList.contains('hidden'), '映像が流れている間は、控えは出さない');
    assert.deepEqual([still(page).width, still(page).height], [1920, 1080]);
    assert.ok(still(page).classList.contains('live-frame'), '映像と同じ枠・同じ収め方');
    // (1) 映像が外れた（発表者の送出が途切れた）: 止めた絵を出す。待機の表示は出さない
    lastTo(roomP(ev.programId)).room.emit('trackUnsubscribed', gone);
    assert.equal(stillSrc(page), 'p1');
    assert.equal(waitText(page), null);
    await sleep(300);
    assert.equal(waitText(page), null);
    // 同じ部屋に映像が戻った: 控えを消す
    lastTo(roomP(ev.programId)).room.emit('trackSubscribed', frames('p1b'));
    assert.equal(stillSrc(page), null);
    assert.equal(shownSrc(page), 'p1b');
    assert.equal(waitText(page), null);
    // (2) 中継サーバと切れた。視聴のトークンも取れない（会場の回線断では、LT にも届かない）
    const n = connects().length;
    const realFetch = globalThis.fetch;
    let tokenFails = 1;
    globalThis.fetch = (input, init) => {
      if (tokenFails > 0 && String(input).includes('/api/livekit/view-token')) { tokenFails -= 1; return Promise.reject(new TypeError('network')); }
      return realFetch(input, init);
    };
    lastTo(roomP(ev.programId)).room.emit('disconnected');
    assert.equal(stillSrc(page), 'p1b', '途切れた瞬間の絵');
    assert.equal(shownSrc(page), null);
    assert.equal(waitText(page), null);
    // 1 回目の取り直し（2 秒後）: トークンを取れない → 案内を出さずに続ける
    await sleep(2600);
    assert.equal(tokenFails, 0);
    assert.equal(connects().length, n, 'トークンを取れなかった');
    assert.deepEqual([stillSrc(page), waitText(page)], ['p1b', null]);
    // 2 回目（さらに 4 秒後）: つながる。つながっても、映像が届くまでは止めた絵のまま。届いたら入れ替えて、控えを消す
    await until(() => connects().length === n + 1, { ms: 5000, msg: '2 回目の取り直し（つながる）' });
    await sleep(1900); // ふつうの切替で待つ時間（1.5 秒）を過ぎても、待機の表示にしない
    assert.deepEqual([stillSrc(page), waitText(page), shownSrc(page)], ['p1b', null, null]);
    connects().at(-1).room.emit('trackSubscribed', frames('p1c'));
    await until(() => shownSrc(page) === 'p1c', { msg: '映像が戻る' });
    assert.deepEqual([stillSrc(page), waitText(page)], [null, null]);
  } finally {
    page.close();
  }
});

test('会場モニター: 運営が内容を替えた（オンエアの演目・待機）ときは、今までどおり（新しい映像が届かなければ待機の表示。止めた絵も残さない）', async () => {
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main/live', { html: 'live.html', script: 'live.js' });
  try {
    await playing(page, ev.programId, 'p1');
    // 映っている間に演目を替えた。次の演目は配信していない → 待機の表示
    await onAir(p2);
    await until(() => !!lastTo(roomP(p2)), { msg: '次の演目の部屋へ' });
    await until(() => waitText(page) === '配信開始をお待ちください', { ms: 3000, msg: '待機の表示' });
    assert.equal(stillSrc(page), null);
    // 戻して映す → 途切れて止めた絵 → その間に演目を替えた: 止めた絵は残さない
    let n = connects().length;
    await onAir(ev.programId);
    await playing(page, ev.programId, 'p1', n);
    lastTo(roomP(ev.programId)).room.emit('disconnected');
    assert.equal(stillSrc(page), 'p1');
    n = connects().length;
    await onAir(p2);
    await until(() => waitText(page) === '配信開始をお待ちください' && stillSrc(page) === null, { ms: 3000, msg: '演目を替えたら待機の表示' });
    // 次の演目の映像が届けば、ふつうに映る。途切れたら、こんどはその絵を残す
    await until(() => connects().slice(n).some((c) => roomOf(c) === roomP(p2)), { msg: '次の演目の部屋' });
    lastTo(roomP(p2)).room.emit('trackSubscribed', frames('p2'));
    await until(() => shownSrc(page) === 'p2' && waitText(page) === null, { msg: '次の演目の映像' });
    lastTo(roomP(p2)).room.emit('trackUnsubscribed', gone);
    assert.equal(stillSrc(page), 'p2');
    // 待機に戻した（オンエアなし）: 止めた絵を消して「演目の開始をお待ちください」
    await onAir(null);
    await until(() => waitText(page) === '演目の開始をお待ちください' && stillSrc(page) === null, { msg: '待機' });
  } finally {
    page.close();
  }
});

test('会場モニター: 発表者が自分で「配信停止」を押したときは、今までどおり待機の表示（知らせが先でも、映像が外れるのが先でも）', async () => {
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main/live', { html: 'live.html', script: 'live.js' });
  try {
    await playing(page, ev.programId, 'p1');
    // (1) 知らせが先（「配信停止」。発表ページは、切る前に知らせる）→ その後に映像が外れる
    assert.equal((await stopNotice(ev.programId)).status, 200);
    await sleep(300);
    assert.deepEqual([shownSrc(page), waitText(page)], ['p1', null], 'まだ映像が流れている間は、何もしない');
    lastTo(roomP(ev.programId)).room.emit('trackUnsubscribed', gone);
    assert.equal(stillSrc(page), null, '残さない');
    assert.equal(waitText(page), '配信開始をお待ちください');
    // 次の配信が始まれば、ふつうに映る（印は消える）
    await liveOn(ev.programId);
    await sleep(200);
    lastTo(roomP(ev.programId)).room.emit('trackSubscribed', frames('p1b'));
    await until(() => shownSrc(page) === 'p1b' && waitText(page) === null, { msg: '次の配信' });
    // (2) 映像が外れるのが先（ブラウザの「共有を停止」）→ 止めた絵 → 知らせが届いたら消して待機の表示
    lastTo(roomP(ev.programId)).room.emit('trackUnsubscribed', gone);
    assert.deepEqual([stillSrc(page), waitText(page)], ['p1b', null]);
    assert.equal((await stopNotice(ev.programId)).status, 200);
    await until(() => stillSrc(page) === null && waitText(page) === '配信開始をお待ちください', { msg: '知らせで止めた絵を消す' });
  } finally {
    page.close();
  }
});

test('会場モニター: カメラ割込み中の演者映像が途切れたら、その絵を残す（下の演目の映像へは替えない。発表者の「配信停止」も関係ない）。割込みを解除したら、今までどおりの入れ替え', async () => {
  const cam = `lt-cam-${ev.trackId}`;
  const cut = (on) => ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on });
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main/live', { html: 'live.html', script: 'live.js' });
  try {
    await playing(page, ev.programId, 'p1');
    assert.ok(!(await cut(true)).error);
    await until(() => !!lastTo(cam), { msg: '演者映像の部屋へ接続' });
    lastTo(cam).room.emit('trackSubscribed', frames('cam'));
    await until(() => shownSrc(page) === 'cam', { msg: '割込み（演者映像）' });
    // 演者映像の部屋と切れた: 止めた絵。取り直しは演者映像だけ（演目の映像へは替えない）
    const n = connects().length;
    lastTo(cam).room.emit('disconnected');
    assert.deepEqual([stillSrc(page), waitText(page)], ['cam', null]);
    await until(() => connects().length > n, { ms: 4000, msg: '取り直し' });
    await sleep(300);
    assert.deepEqual(connects().slice(n).map(roomOf), [cam]);
    // 発表者が画面共有を止めても、割込みの絵には関係ない
    assert.equal((await stopNotice(ev.programId)).status, 200);
    await sleep(300);
    assert.deepEqual([stillSrc(page), waitText(page)], ['cam', null]);
    lastTo(cam).room.emit('trackSubscribed', frames('cam2'));
    await until(() => shownSrc(page) === 'cam2' && stillSrc(page) === null, { msg: '演者映像が戻る' });
    // また途切れた → 割込みを解除した（内容が替わった）: 演目の映像へ入れ替える（止めた絵は残さない）
    await clearMark(ev.programId);
    lastTo(cam).room.emit('trackUnsubscribed', gone);
    assert.equal(stillSrc(page), 'cam2');
    const m = connects().length;
    assert.ok(!(await cut(false)).error);
    await playing(page, ev.programId, 'p1b', m);
    assert.deepEqual([stillSrc(page), waitText(page)], [null, null]);
  } finally {
    await cut(false);
    page.close();
  }
});

test('会場モニター: カメラ割込み中にカメラ入力で「停止」を押した（14 §7.1）ときは、演者映像の最後の絵を残さず、演目の映像に戻す（割込みは入ったまま）', async () => {
  const cam = `lt-cam-${ev.trackId}`;
  const cut = (on) => ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on });
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main/live', { html: 'live.html', script: 'live.js' });
  try {
    await playing(page, ev.programId, 'p1');
    assert.ok(!(await cut(true)).error);
    await until(() => !!lastTo(cam), { msg: '演者映像の部屋へ接続' });
    await postWebhook(env, published(cam, cam, 'TR_cs1'));
    lastTo(cam).room.emit('trackSubscribed', frames('cam'));
    await until(() => shownSrc(page) === 'cam', { msg: '割込み（演者映像）' });
    // 「停止」: ウィンドウが切る前に知らせる → 中継サーバから外れる（映像が外れる・配信中でなくなる）
    assert.equal((await admin.client.post('/api/livekit/camera-stopped', { trackId: ev.trackId })).status, 200);
    await sleep(200);
    const n = connects().length;
    lastTo(cam).room.emit('trackUnsubscribed', gone);
    await postWebhook(env, unpublished(cam, cam, 'TR_cs1'));
    assert.equal(stillSrc(page), null, '演者映像の最後の絵は残さない');
    await playing(page, ev.programId, 'p1b', n);
    assert.deepEqual([stillSrc(page), waitText(page)], [null, null]);
    // また送り始めた（印は消える）: 演者映像へ
    await postWebhook(env, published(cam, cam, 'TR_cs2'));
    await until(() => connects().slice(n).some((c) => roomOf(c) === cam), { msg: '演者映像の部屋へつなぎ直す' });
    lastTo(cam).room.emit('trackSubscribed', frames('cam2'));
    await until(() => shownSrc(page) === 'cam2', { ms: 6000, msg: '演者映像が戻る' });
  } finally {
    page.close();
    await postWebhook(env, unpublished(cam, cam, 'TR_cs2'));
    await cut(false);
  }
});

test('会場モニター: サーバ合成の完成映像が止まって端末合成へ戻るときも、演目の映像が届くまで最後の絵を残す', async () => {
  // 合成プログラムが応答していて、完成映像が出ている
  const loop = { on: true };
  holding = loop;
  (async () => {
    let since = null;
    while (loop.on) {
      try {
        const res = await fetch(`${env.base}/api/livekit/compose-jobs`, {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify({ since, waitMs: 200 }),
        });
        since = (await res.json()).version;
      } catch (e) { await sleep(50); }
    }
  })();
  const out = `lt-out-${sub.trackId}`;
  const who = `lt-compose-${sub.trackId}`;
  assert.equal(await postWebhook(env, published(out, who, 'TR_out'), T4), 200);
  await until(() => env.media.compose.isActive(sub.trackId), { msg: 'サーバ合成' });
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/sub/live', { html: 'live.html', script: 'live.js' });
  try {
    await until(() => !!lastTo(out), { msg: '完成映像の部屋へ接続' });
    lastTo(out).room.emit('trackSubscribed', frames('stage'));
    await until(() => shownSrc(page) === 'stage', { msg: '完成映像' });
    // 完成映像が止まった（合成プログラム・符号化の異常）: 止めた絵を出し、LT の知らせで端末合成へ戻る
    lastTo(out).room.emit('trackUnsubscribed', gone);
    assert.deepEqual([stillSrc(page), waitText(page)], ['stage', null]);
    assert.equal(await postWebhook(env, unpublished(out, who, 'TR_out'), T4), 200);
    await until(() => !!lastTo(roomP(sub.programId)), { msg: '端末合成へ戻る（演目の部屋へ接続）' });
    await sleep(1900); // 演目の映像が届くまで（ふつうの切替で待つ 1.5 秒を過ぎても）、止めた絵のまま
    assert.deepEqual([stillSrc(page), waitText(page)], ['stage', null]);
    lastTo(roomP(sub.programId)).room.emit('trackSubscribed', frames('program'));
    await until(() => shownSrc(page) === 'program', { msg: '演目の映像（端末合成）' });
    assert.deepEqual([stillSrc(page), waitText(page)], [null, null]);
  } finally {
    page.close();
    loop.on = false;
    holding = null;
  }
});

test('トラックの視聴ページ: 会場モニターと同じ（途切れたら最後の絵を残す・発表者が止めたら待機の表示・演目を替えたら今までどおり）', async () => {
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main', { html: 'watch.html', script: 'watch.js' });
  const wait = () => waitText(page, '#w-wait');
  try {
    await playing(page, ev.programId, 'p1');
    assert.equal(wait(), null);
    // 中継サーバと切れた: 止めた絵。1 回目の取り直し（2 秒後）はつなげない（中継サーバが止まっている）→ そのまま続ける
    const n = connects().length;
    globalThis.__livekit.failConnect = true;
    lastTo(roomP(ev.programId)).room.emit('disconnected');
    assert.deepEqual([stillSrc(page), wait()], ['p1', null]);
    await until(() => connects().length === n + 1 && connects().at(-1).failed, { ms: 4000, msg: '1 回目の取り直し（つなげない）' });
    await sleep(200);
    assert.deepEqual([stillSrc(page), wait()], ['p1', null]);
    // 2 回目（さらに 4 秒後）: つながる。つながっても、映像が届くまではそのまま
    globalThis.__livekit.failConnect = false;
    await until(() => connects().length === n + 2 && !connects().at(-1).failed, { ms: 6000, msg: '2 回目の取り直し（つながる）' });
    await sleep(1900);
    assert.deepEqual([stillSrc(page), wait()], ['p1', null]);
    connects().at(-1).room.emit('trackSubscribed', frames('p1b'));
    await until(() => shownSrc(page) === 'p1b' && stillSrc(page) === null, { msg: '映像が戻る' });
    // 映像が外れた → 止めた絵 → 発表者が止めたと分かった → 待機の表示
    lastTo(roomP(ev.programId)).room.emit('trackUnsubscribed', gone);
    assert.deepEqual([stillSrc(page), wait()], ['p1b', null]);
    assert.equal((await stopNotice(ev.programId)).status, 200);
    await until(() => stillSrc(page) === null && wait() === '配信開始をお待ちください', { msg: '知らせで止めた絵を消す' });
    // 次の配信 → 途切れて止めた絵 → 運営が演目を替えた: 今までどおり
    await liveOn(ev.programId);
    await sleep(200);
    lastTo(roomP(ev.programId)).room.emit('trackSubscribed', frames('p1c'));
    await until(() => shownSrc(page) === 'p1c', { msg: '次の配信' });
    lastTo(roomP(ev.programId)).room.emit('trackUnsubscribed', gone);
    assert.equal(stillSrc(page), 'p1c');
    await onAir(p2);
    await until(() => stillSrc(page) === null && wait() === '配信開始をお待ちください', { ms: 3000, msg: '演目を替えたら待機の表示' });
  } finally {
    page.close();
  }
});

test('トラックの視聴ページ: カメラ割込み中にカメラ入力で「停止」を押したら、会場モニターと同じく演目の映像に戻す（14 §7.1）', async () => {
  const cam = `lt-cam-${ev.trackId}`;
  const cut = (on) => ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on });
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main', { html: 'watch.html', script: 'watch.js' });
  try {
    await playing(page, ev.programId, 'p1');
    assert.ok(!(await cut(true)).error);
    await until(() => !!lastTo(cam), { msg: '演者映像の部屋へ接続' });
    await postWebhook(env, published(cam, cam, 'TR_cw1'));
    lastTo(cam).room.emit('trackSubscribed', frames('cam'));
    await until(() => shownSrc(page) === 'cam', { msg: '割込み（演者映像）' });
    assert.equal((await admin.client.post('/api/livekit/camera-stopped', { trackId: ev.trackId })).status, 200);
    await sleep(200);
    const n = connects().length;
    lastTo(cam).room.emit('trackUnsubscribed', gone);
    await postWebhook(env, unpublished(cam, cam, 'TR_cw1'));
    assert.equal(stillSrc(page), null, '演者映像の最後の絵は残さない');
    await playing(page, ev.programId, 'p1b', n);
    assert.deepEqual([stillSrc(page), waitText(page, '#w-wait')], [null, null]);
  } finally {
    page.close();
    await postWebhook(env, published(cam, cam, 'TR_cw2')); // 印を消す（後の試験のため）
    await postWebhook(env, unpublished(cam, cam, 'TR_cw2'));
    await cut(false);
  }
});

test('運営の道具の画面（プレビュー）は、今までどおり（控えを作らない。映像が外れたら、すぐ待機の表示）', async () => {
  const page = await openPage(env, admin.client, `/t/demo/lt1/tr/main/preview?programId=${ev.programId}`, { html: 'preview.html', script: 'preview.js' });
  try {
    await until(() => !!lastTo(roomP(ev.programId)), { msg: '接続' });
    lastTo(roomP(ev.programId)).room.emit('trackSubscribed', frames('p1'));
    await until(() => shownSrc(page) === 'p1', { msg: '映像' });
    assert.equal(still(page), null, '控えの canvas は無い');
    const hidden = page.$$('.live-wait').every((n) => n.classList.contains('hidden'));
    assert.ok(hidden);
    lastTo(roomP(ev.programId)).room.emit('trackUnsubscribed', gone);
    assert.ok(page.$$('.live-wait').some((n) => !n.classList.contains('hidden')), '待機の表示');
  } finally {
    page.close();
  }
});
