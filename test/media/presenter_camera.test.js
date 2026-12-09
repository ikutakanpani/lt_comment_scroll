'use strict';

// 演者映像（演者 PIP・カメラ割込み）のサーバ側。仕様: doc/v2/14_presenter_camera.md、05 §4.8
//   トラックの設定（使う・使わない）・入力（ブラウザのカメラ／NanoKVM。用途を分ける）・演者 PIP（演目ごとの表示・位置・切り抜き）・
//   カメラ割込み（手動だけ）・Stream Deck の行 2 の役割・トークン（送出・視聴・プレビュー）・配信中の知らせ・一括プレビュー。

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask, waitFor } = require('../helpers/socket');
const { claimsOf, postWebhook, published, unpublished } = require('../helpers/media');

const authnFactory = () => new SoftAuthenticator();
const sha = (s) => crypto.createHash('sha256').update(s).digest();
const sockets = [];
let env;
let tA;
let ev;
let admin;
let member;
let presenter;
let kiosk;
let op; // 運営の Socket
let viewer; // メンバーの Socket（トラックの画面）
let kvmCam; // 演者映像にする NanoKVM
let kvmSrc; // 演目の入力ソースにする NanoKVM
let program2;
const err = (r) => r.body && r.body.error && r.body.error.code;
const code = (r) => (r && r.error ? r.error.code : 'ok');
const E = '/api/t/demo/e/lt1';
const A = '/api/t/demo/admin/devices';
const camRoom = () => `lt-cam-${ev.trackId}`;
const patchTrack = (body, client = admin.client) => client.patch(`${E}/tracks/${ev.trackId}`, body);
const joinTrack = async (socket) => (await ask(socket, 'track:join', { trackId: ev.trackId })).track;
const one = async (sql, params) => (await env.su.query(sql, params)).rows[0];

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
  presenter = await newUser(env, authnFactory, { tenantId: tA, email: 'p@example.com', nickname: '発表者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role, event_id, program_id) VALUES ($1, $2, 'presenter', $3, $4)",
    [tA, presenter.userId, ev.eventId, ev.programId]);
  program2 = (await one(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, sort_order) VALUES ($1, $2, $3, '二番手', $4, 2) RETURNING id",
    [tA, ev.eventId, ev.trackId, env.mediaServerId],
  )).id;
  // NanoKVM を 2 台（大会に括り付け）と、キオスク（トラックに割り当て）
  const create = async (body) => (await admin.client.post(A, body)).body.device;
  kvmCam = await create({ kind: 'nanokvm', name: 'カメラ用' });
  kvmSrc = await create({ kind: 'nanokvm', name: '演目用' });
  for (const d of [kvmCam, kvmSrc]) assert.equal((await admin.client.put(`${A}/${d.id}/events/${ev.eventId}`)).status, 201);
  const k = await create({ kind: 'kiosk', name: '会場モニター' });
  const key = (await admin.client.post(`${A}/${k.id}/key`)).body.key;
  assert.equal((await admin.client.put(`${A}/${k.id}/assignment`, { eventId: ev.eventId, trackId: ev.trackId })).status, 200);
  kiosk = env.client();
  assert.equal((await kiosk.post('/api/kiosk/resolve', { key }, { csrf: false })).status, 200);
  op = await socketOf(env, admin.client, sockets);
  viewer = await socketOf(env, member.client, sockets);
  await joinTrack(op);
  await joinTrack(viewer);
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

test('使わないトラック（既定）: 今までどおり。演者映像の操作・トークンはどれも断る', async () => {
  const t = await joinTrack(viewer);
  assert.deepEqual([t.camera.enabled, t.camera.pipEnabled, t.camera.cutEnabled, t.camera.cut, t.camera.live, t.camera.deckRow2],
    [false, false, false, false, false, 'source']);
  assert.deepEqual(t.camera.source, { kind: 'browser', deviceId: null });
  const tid = ev.trackId;
  assert.equal(code(await ask(op, 'track:camera-source', { trackId: tid, kind: 'browser' })), 'CONFLICT');
  assert.equal(code(await ask(op, 'track:camera-pip-geometry', { trackId: tid, x: 1 })), 'CONFLICT');
  assert.equal(code(await ask(op, 'track:camera-crop', { trackId: tid, w: 50 })), 'CONFLICT');
  assert.equal(code(await ask(op, 'track:set-camera-cut', { trackId: tid, on: true })), 'CONFLICT');
  assert.equal(code(await ask(op, 'track:deck-row2', { trackId: tid, role: 'camera_pip' })), 'CONFLICT');
  assert.equal(code(await ask(op, 'program:set-camera-pip', { programId: ev.programId, visible: true })), 'CONFLICT');
  assert.equal(err(await admin.client.post('/api/livekit/camera-token', { trackId: tid })), 'CONFLICT');
  assert.equal(err(await admin.client.post('/api/livekit/view-token', { trackId: tid, kind: 'camera' })), 'NOT_FOUND');
  assert.equal(err(await admin.client.post('/api/livekit/preview-token', { trackId: tid, kind: 'camera' })), 'NOT_FOUND');
  // 大会の中身: 演目に cameraPipVisible（false）。管理用にはトラックの設定
  const d = await member.client.get(E);
  assert.equal(d.body.programs[0].cameraPipVisible, false);
  assert.equal(d.body.tracks[0].cameraPip, undefined);
  const m = await admin.client.get(`${E}/manage`);
  assert.deepEqual([m.body.tracks[0].cameraPip, m.body.tracks[0].cameraCut, m.body.tracks[0].cameraDeviceId], [false, false, null]);
});

test('トラックの設定: 演者 PIP とカメラ割込みを別々に使う・使わない（大会管理者）。変えたらトラックの画面へ camera:update', async () => {
  assert.equal(err(await patchTrack({ cameraPip: 'yes' })), 'VALIDATION_ERROR');
  assert.equal(err(await patchTrack({ cameraCut: null })), 'VALIDATION_ERROR');
  assert.equal((await patchTrack({ cameraPip: true }, member.client)).status, 403);
  const got = waitFor(viewer, 'camera:update', { filter: (c) => c.trackId === ev.trackId });
  const r = await patchTrack({ cameraPip: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.track.cameraPip, r.body.track.cameraCut], [true, false]);
  const c = await got;
  assert.deepEqual([c.enabled, c.pipEnabled, c.cutEnabled], [true, true, false]);
  assert.deepEqual(c.pip, { x: 5, y: 70, w: 25 });
  assert.deepEqual(c.crop, { x: 0, y: 0, w: 100, h: 100 });
  // 割込みは「使わない」のまま: 割込みだけ断る
  assert.equal(code(await ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: true })), 'CONFLICT');
  assert.equal((await patchTrack({ cameraCut: true })).body.track.cameraCut, true);
  // ほかの項目だけの変更では、設定は変わらない
  assert.deepEqual((await patchTrack({ name: 'メイン' })).body.track.cameraPip, true);
});

test('送出のトークン: 会場コントロールを開ける人だけ。部屋は lt-cam-<トラック>・送るだけ', async () => {
  const r = await admin.client.post('/api/livekit/camera-token', { trackId: ev.trackId });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.room, camRoom());
  assert.equal(r.body.url, 'wss://webrtc.example.test');
  const cl = claimsOf(r.body.token);
  assert.equal(cl.sub, camRoom());
  assert.deepEqual([cl.video.room, cl.video.canPublish, cl.video.canSubscribe, cl.video.canPublishData], [camRoom(), true, false, false]);
  assert.equal((await member.client.post('/api/livekit/camera-token', { trackId: ev.trackId })).status, 403);
  assert.equal((await presenter.client.post('/api/livekit/camera-token', { trackId: ev.trackId })).status, 403);
  assert.equal((await kiosk.post('/api/livekit/camera-token', { trackId: ev.trackId })).status, 403);
});

test('視聴・プレビューのトークン: 視聴は大会を見られる人（映像の公開が OFF なら運営と機器だけ）。プレビューは運営だけ', async () => {
  const view = (client) => client.post('/api/livekit/view-token', { trackId: ev.trackId, kind: 'camera' });
  const v = await view(member.client);
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.deepEqual([v.body.room, v.body.sourceId, v.body.sourceKind], [camRoom(), `cam-${ev.trackId}`, 'browser']);
  const cl = claimsOf(v.body.token);
  assert.deepEqual([cl.video.room, cl.video.canPublish, cl.video.canSubscribe], [camRoom(), false, true]);
  assert.equal((await view(kiosk)).status, 200);
  // 演目を指定した形・知らない kind は誤り
  assert.equal(err(await member.client.post('/api/livekit/view-token', { programId: ev.programId, kind: 'camera' })), 'VALIDATION_ERROR');
  assert.equal(err(await member.client.post('/api/livekit/view-token', { trackId: ev.trackId, kind: 'screen' })), 'VALIDATION_ERROR');
  // 一般参加者への映像の公開が OFF: メンバーは断られる（運営・キオスクは見られる）
  assert.equal((await patchTrack({ viewerVideo: false })).status, 200);
  assert.equal(err(await view(member.client)), 'VIDEO_CLOSED');
  assert.equal((await view(admin.client)).status, 200);
  assert.equal((await view(kiosk)).status, 200);
  assert.equal((await patchTrack({ viewerVideo: null })).status, 200);
  // プレビュー
  const p = await admin.client.post('/api/livekit/preview-token', { trackId: ev.trackId, kind: 'camera' });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.room, camRoom());
  assert.equal((await member.client.post('/api/livekit/preview-token', { trackId: ev.trackId, kind: 'camera' })).status, 403);
  assert.equal(err(await admin.client.post('/api/livekit/preview-token', { trackId: ev.trackId, kind: 'camera', deviceId: kvmCam.id })), 'VALIDATION_ERROR');
});

test('入力の選択と用途の分け方: 演者映像に選んだ NanoKVM は演目の入力ソースにできない（その逆も）', async () => {
  const tid = ev.trackId;
  assert.equal(code(await ask(viewer, 'track:camera-source', { trackId: tid, kind: 'device', deviceId: kvmCam.id })), 'FORBIDDEN');
  assert.equal(code(await ask(op, 'track:camera-source', { trackId: tid, kind: 'tape' })), 'VALIDATION_ERROR');
  assert.equal(code(await ask(op, 'track:camera-source', { trackId: tid, kind: 'device', deviceId: 'x' })), 'VALIDATION_ERROR');
  // 演目の入力ソースに使われている NanoKVM は選べない
  assert.equal(code(await ask(op, 'program:set-source', { programId: program2, kind: 'device', deviceId: kvmSrc.id })), 'ok');
  const used = await ask(op, 'track:camera-source', { trackId: tid, kind: 'device', deviceId: kvmSrc.id });
  assert.equal(code(used), 'CONFLICT');
  assert.match(used.error.message, /演目の入力ソース/);
  // 選ぶ → トラックの画面へ知らせ・視聴の行き先は NanoKVM の部屋
  const got = waitFor(viewer, 'camera:update', { filter: (c) => c.source.kind === 'device' });
  const r = await ask(op, 'track:camera-source', { trackId: tid, kind: 'device', deviceId: kvmCam.id });
  assert.equal(code(r), 'ok', JSON.stringify(r));
  assert.deepEqual(r.camera.source, { kind: 'device', deviceId: kvmCam.id });
  assert.deepEqual((await got).source, { kind: 'device', deviceId: kvmCam.id });
  const v = await member.client.post('/api/livekit/view-token', { trackId: tid, kind: 'camera' });
  assert.deepEqual([v.body.room, v.body.sourceId, v.body.sourceKind], [`lt-dev-${kvmCam.code}`, `dev-${kvmCam.code}`, 'device']);
  // ブラウザからは送れない（入力が NanoKVM）
  assert.equal(err(await admin.client.post('/api/livekit/camera-token', { trackId: tid })), 'CONFLICT');
  // 演目の入力ソースにはできない
  const src = await ask(op, 'program:set-source', { programId: ev.programId, kind: 'device', deviceId: kvmCam.id });
  assert.equal(code(src), 'CONFLICT');
  assert.match(src.error.message, /演者映像/);
  // デバイスの一覧に、演者映像にしているトラック
  const list = (await admin.client.get(`${E}/devices`)).body.devices;
  assert.equal(list.find((d) => d.id === kvmCam.id).cameraTrackId, tid);
  assert.equal(list.find((d) => d.id === kvmSrc.id).cameraTrackId, null);
  const st = (await admin.client.post('/api/livekit/devices-status', { eventId: ev.eventId })).body.devices;
  assert.equal(st.find((d) => d.id === kvmCam.id).cameraTrackId, tid);
  // NanoKVM の配信の状態が、演者映像の配信中になる（トラックの画面へ camera:live）
  const live = waitFor(viewer, 'camera:live', { filter: (c) => c.trackId === tid && c.live });
  assert.equal(await postWebhook(env, published(`lt-dev-${kvmCam.code}`, `lt-dev-${kvmCam.code}`, 'TR_k1')), 200);
  assert.ok(await live, 'NanoKVM が配信を始めたら camera:live');
  assert.equal((await joinTrack(viewer)).camera.live, true);
  assert.equal(await postWebhook(env, unpublished(`lt-dev-${kvmCam.code}`, `lt-dev-${kvmCam.code}`, 'TR_k1')), 200);
  // 括り付けを外すと、ブラウザのカメラに戻る（画面へ知らせる）
  const back = waitFor(viewer, 'camera:update', { filter: (c) => c.source.kind === 'browser' });
  assert.equal((await admin.client.delete(`${A}/${kvmCam.id}/events/${ev.eventId}`)).status, 200);
  assert.ok(await back, '括り付けを外したら camera:update');
  assert.deepEqual((await joinTrack(viewer)).camera.source, { kind: 'browser', deviceId: null });
  assert.equal((await admin.client.put(`${A}/${kvmCam.id}/events/${ev.eventId}`)).status, 201);
});

test('演者 PIP: 表示は演目ごと・位置と幅と切り抜きはトラックごと（範囲に収める）', async () => {
  const tid = ev.trackId;
  const vis = waitFor(viewer, 'camera:pip-visible', { filter: (p) => p.programId === ev.programId });
  const r = await ask(op, 'program:set-camera-pip', { programId: ev.programId, visible: true });
  assert.deepEqual([code(r), r.visible], ['ok', true]);
  assert.deepEqual(await vis, { programId: ev.programId, trackId: tid, visible: true });
  assert.equal(code(await ask(viewer, 'program:set-camera-pip', { programId: ev.programId, visible: false })), 'FORBIDDEN');
  const d = await member.client.get(E);
  assert.deepEqual(d.body.programs.map((p) => p.cameraPipVisible), [true, false]);
  // 位置と幅
  const g = await ask(op, 'track:camera-pip-geometry', { trackId: tid, x: 60, y: -5, w: 300 });
  assert.deepEqual(g.camera.pip, { x: 60, y: 0, w: 100 });
  const g2 = await ask(op, 'track:camera-pip-geometry', { trackId: tid, w: 30, x: 'abc' });
  assert.deepEqual(g2.camera.pip, { x: 60, y: 0, w: 30 }, '数でない項目は今の値');
  // 切り抜き: 幅・高さは 5 以上、元の映像の中に収める
  const c = await ask(op, 'track:camera-crop', { trackId: tid, x: 80, y: 10, w: 50, h: 1 });
  assert.deepEqual(c.camera.crop, { x: 50, y: 10, w: 50, h: 5 });
  const upd = waitFor(viewer, 'camera:update', { filter: (x) => x.crop.w === 40 });
  await ask(op, 'track:camera-crop', { trackId: tid, x: 30, y: 20, w: 40, h: 60 });
  assert.deepEqual((await upd).crop, { x: 30, y: 20, w: 40, h: 60 });
  // Stream Deck の行 2 の役割
  assert.equal(code(await ask(op, 'track:deck-row2', { trackId: tid, role: 'pip' })), 'VALIDATION_ERROR');
  assert.equal((await ask(op, 'track:deck-row2', { trackId: tid, role: 'camera_pip' })).camera.deckRow2, 'camera_pip');
  // 演者 PIP を「使わない」にすると、行 2 は入力ソースの扱いに戻る（保存した値は残る）
  assert.equal((await patchTrack({ cameraPip: false })).status, 200);
  assert.equal((await joinTrack(viewer)).camera.deckRow2, 'source');
  assert.equal(code(await ask(op, 'program:set-camera-pip', { programId: program2, visible: true })), 'CONFLICT');
  assert.equal((await patchTrack({ cameraPip: true })).status, 200);
  assert.equal((await joinTrack(viewer)).camera.deckRow2, 'camera_pip');
});

test('続けて届いた位置の指示は、届いた順に書く（後の指示が残る。Stream Deck のダイヤルを続けて回したとき・PIP を引きずったとき）', async () => {
  // 10 §10.29 で見つかった競合: 受け口は並行に動くので、順に処理しないと、後の指示が先に書かれて前の指示が上書きする
  const tid = ev.trackId;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const dial = await socketOf(env, admin.client, sockets); // 操作の流量の制限はソケットごと。ほかの試験の分を使わないように、専用のソケットで
  const lost = { camera: [], overlay: [] };
  for (let i = 0; i < 12; i += 1) {
    const w = i < 11 ? 40 + i : 30; // 最後は、後の試験が見る値（30）へ戻す
    // 応答を待たずに 2 通（どちらも成功する）。残るのは後の指示
    const rs = await Promise.all([
      ask(dial, 'track:camera-pip-geometry', { trackId: tid, x: 60, y: 0, w: 90 }),
      ask(dial, 'track:camera-pip-geometry', { trackId: tid, x: 60, y: 0, w }),
      ask(dial, 'track:overlay-geometry', { trackId: tid, x: 10, y: 10, w: 90, h: 20 }),
      ask(dial, 'track:overlay-geometry', { trackId: tid, x: 10, y: 10, w, h: 20 }),
    ]);
    assert.deepEqual(rs.map(code), ['ok', 'ok', 'ok', 'ok']);
    const row = await one('SELECT camera_pip_w, overlay_w FROM tracks WHERE id = $1', [tid]);
    if (row.camera_pip_w !== w) lost.camera.push(i);
    if (row.overlay_w !== w) lost.overlay.push(i);
    await sleep(120); // 操作の流量の制限（毎秒 20）にかからない間隔
  }
  assert.deepEqual(lost, { camera: [], overlay: [] }, '後の指示が残らなかった回');
  // 前の指示が失敗しても、次の指示は処理する
  const rs = await Promise.all([
    ask(dial, 'track:deck-row2', { trackId: tid, role: 'pip' }),
    ask(dial, 'track:camera-pip-geometry', { trackId: tid, x: 60, y: 0, w: 30 }),
  ]);
  assert.deepEqual(rs.map(code), ['VALIDATION_ERROR', 'ok']);
});

test('カメラ割込み: 手動だけ。演目を切り替えても・待機に戻しても続く。「使わない」にすると解除される', async () => {
  const tid = ev.trackId;
  const on = waitFor(viewer, 'camera:update', { filter: (c) => c.cut === true });
  const r = await ask(op, 'track:set-camera-cut', { trackId: tid, on: true });
  assert.equal(r.camera.cut, true);
  assert.ok(await on);
  assert.equal(code(await ask(viewer, 'track:set-camera-cut', { trackId: tid, on: false })), 'FORBIDDEN');
  // 演目の切替・待機でも続く
  assert.equal(code(await ask(op, 'track:set-on-air', { trackId: tid, programId: ev.programId })), 'ok');
  assert.equal((await joinTrack(viewer)).camera.cut, true);
  assert.equal(code(await ask(op, 'track:set-on-air', { trackId: tid, programId: program2 })), 'ok');
  assert.equal(code(await ask(op, 'track:set-on-air', { trackId: tid, programId: null })), 'ok');
  assert.equal((await joinTrack(viewer)).camera.cut, true);
  // 手動で解除
  assert.equal((await ask(op, 'track:set-camera-cut', { trackId: tid, on: false })).camera.cut, false);
  // 「使わない」にすると、割込み中でも解除される
  await ask(op, 'track:set-camera-cut', { trackId: tid, on: true });
  const off = waitFor(viewer, 'camera:update', { filter: (c) => c.cutEnabled === false });
  assert.equal((await patchTrack({ cameraCut: false })).status, 200);
  assert.equal((await off).cut, false);
  assert.equal((await one('SELECT camera_cut FROM tracks WHERE id = $1', [tid])).camera_cut, false);
  assert.equal((await patchTrack({ cameraCut: true })).status, 200);
  assert.equal((await joinTrack(viewer)).camera.cut, false, '使うに戻しても、割込みは解除のまま');
});

test('配信中の判定: ブラウザのカメラの部屋（lt-cam-）の映像で camera:live。演目の「配信中」には数えない', async () => {
  const tid = ev.trackId;
  const live = waitFor(viewer, 'camera:live', { filter: (c) => c.trackId === tid && c.live });
  assert.equal(await postWebhook(env, published(camRoom(), camRoom(), 'TR_c1')), 200);
  assert.deepEqual(await live, { trackId: tid, live: true, stopped: false });
  assert.equal((await joinTrack(viewer)).camera.live, true);
  const d = await member.client.get(E);
  assert.deepEqual(d.body.programs.map((p) => p.live), [false, false]);
  const stop = waitFor(viewer, 'camera:live', { filter: (c) => c.trackId === tid && !c.live });
  assert.equal(await postWebhook(env, unpublished(camRoom(), camRoom(), 'TR_c1')), 200);
  assert.deepEqual(await stop, { trackId: tid, live: false, stopped: false });
});

test('カメラ入力で「停止」を押した印（14 §7.1）: 切る前に知らせると camera:live に stopped。次に送り始めたら消える。会場コントロールを開ける人だけ', async () => {
  const tid = ev.trackId;
  const on = waitFor(viewer, 'camera:live', { filter: (c) => c.trackId === tid && c.live && !c.stopped });
  assert.equal(await postWebhook(env, published(camRoom(), camRoom(), 'TR_s1')), 200);
  await on;
  // 権限: 送出のトークンと同じ（会場コントロールを開ける人だけ）
  assert.equal((await member.client.post('/api/livekit/camera-stopped', { trackId: tid })).status, 403);
  assert.equal((await presenter.client.post('/api/livekit/camera-stopped', { trackId: tid })).status, 403);
  assert.equal(env.media.live.cameraStatus(tid).stopped, false);
  // 「停止」: まだ映像は流れている（切る前）。印だけ付いて知らせが届く
  const marked = waitFor(viewer, 'camera:live', { filter: (c) => c.trackId === tid && c.stopped });
  assert.deepEqual((await admin.client.post('/api/livekit/camera-stopped', { trackId: tid })).body, { ok: true });
  assert.deepEqual(await marked, { trackId: tid, live: true, stopped: true });
  assert.equal((await joinTrack(viewer)).camera.stopped, true, '入り直した画面にも（track:join の camera）');
  // 切れた: 印は残ったまま（画面は最後の絵を残さない）
  const off = waitFor(viewer, 'camera:live', { filter: (c) => c.trackId === tid && !c.live });
  assert.equal(await postWebhook(env, unpublished(camRoom(), camRoom(), 'TR_s1')), 200);
  assert.deepEqual(await off, { trackId: tid, live: false, stopped: true });
  // 次に送り始めた: 印を消す
  const again = waitFor(viewer, 'camera:live', { filter: (c) => c.trackId === tid && c.live });
  assert.equal(await postWebhook(env, published(camRoom(), camRoom(), 'TR_s2')), 200);
  assert.deepEqual(await again, { trackId: tid, live: true, stopped: false });
  assert.equal(env.media.live.cameraStatus(tid).stopped, false);
  const end = waitFor(viewer, 'camera:live', { filter: (c) => c.trackId === tid && !c.live });
  await postWebhook(env, unpublished(camRoom(), camRoom(), 'TR_s2'));
  await end;
});

test('一括プレビュー: 演者映像のタイルと変換のジョブ。演者映像に選んだ NanoKVM は NanoKVM のタイルに並べない', async () => {
  const tid = ev.trackId;
  await env.su.query('UPDATE media_servers SET preview_key_hash = $2 WHERE id = $1', [env.mediaServerId, sha('preview-key-of-vm1-0123456789')]);
  await env.media.reload();
  const mv = async () => (await admin.client.post('/api/livekit/multiview-token', { trackId: tid })).body;
  let m = await mv();
  assert.deepEqual(m.camera, { sourceId: `cam-${tid}`, sourceKind: 'browser', label: 'カメラ', live: false, preview: true, cut: false });
  assert.deepEqual(m.devices.map((d) => d.name).sort(), ['カメラ用', '演目用']);
  // 配信中のカメラは、変換のジョブのソースに入る
  const jobs = async () => (await env.client().post('/api/livekit/preview-jobs', {}, { csrf: false, headers: { authorization: 'Bearer preview-key-of-vm1-0123456789' } })).body.jobs;
  assert.deepEqual((await jobs())[0].sources, []);
  assert.equal(await postWebhook(env, published(camRoom(), camRoom(), 'TR_c2')), 200);
  const j = (await jobs())[0];
  assert.deepEqual(j.sources.map((s) => [s.id, s.room]), [[`cam-${tid}`, camRoom()]]);
  const cl = claimsOf(j.sources[0].token);
  assert.deepEqual([cl.video.room, cl.video.canSubscribe, cl.video.hidden], [camRoom(), true, true]);
  assert.equal((await mv()).camera.live, true);
  assert.equal(await postWebhook(env, unpublished(camRoom(), camRoom(), 'TR_c2')), 200);
  // NanoKVM を演者映像に: タイルは演者映像だけ（NanoKVM のタイルから外れる）。割込み中の印も
  assert.equal(code(await ask(op, 'track:camera-source', { trackId: tid, kind: 'device', deviceId: kvmCam.id })), 'ok');
  await ask(op, 'track:set-camera-cut', { trackId: tid, on: true });
  m = await mv();
  assert.deepEqual([m.camera.sourceId, m.camera.sourceKind, m.camera.label, m.camera.cut], [`dev-${kvmCam.code}`, 'device', 'カメラ用', true]);
  assert.deepEqual(m.devices.map((d) => d.name), ['演目用']);
  await ask(op, 'track:set-camera-cut', { trackId: tid, on: false });
});

test('どちらも「使わない」に戻すと、入力に選んでいた NanoKVM を放す（演目の入力ソースに選べる）。位置・切り抜きは残る', async () => {
  const tid = ev.trackId;
  assert.equal((await joinTrack(viewer)).camera.source.kind, 'device');
  assert.equal((await patchTrack({ cameraPip: false })).status, 200);
  assert.equal((await joinTrack(viewer)).camera.source.kind, 'device', '片方だけなら入力はそのまま');
  const off = waitFor(viewer, 'camera:update', { filter: (c) => c.enabled === false });
  assert.equal((await patchTrack({ cameraCut: false })).status, 200);
  assert.deepEqual((await off).source, { kind: 'browser', deviceId: null });
  assert.equal(code(await ask(op, 'program:set-source', { programId: ev.programId, kind: 'device', deviceId: kvmCam.id })), 'ok');
  const row = await one('SELECT camera_pip_w, camera_crop_w, camera_device_id FROM tracks WHERE id = $1', [tid]);
  assert.deepEqual([row.camera_pip_w, row.camera_crop_w, row.camera_device_id], [30, 40, null]);
  assert.equal((await admin.client.post('/api/livekit/multiview-token', { trackId: tid })).body.camera, null);
});

test('DB の守り: 用途の重なりは、操作を通さなくてもトリガが断る。1 台を 2 つのトラックの演者映像にもできない', async () => {
  const q = (sql, params) => env.su.query(sql, params);
  // いま kvmCam は演目 1 の入力ソース（前の試験）。トラックの演者映像にはできない
  await assert.rejects(q("UPDATE tracks SET camera_source_kind = 'device', camera_device_id = $2 WHERE id = $1", [ev.trackId, kvmCam.id]),
    (e) => e.code === '23514' && e.constraint === 'camera_device_in_use');
  await q("UPDATE programs SET source_kind = 'screen', source_device_id = NULL WHERE id = $1", [ev.programId]);
  await q("UPDATE tracks SET camera_pip_enabled = true, camera_source_kind = 'device', camera_device_id = $2 WHERE id = $1", [ev.trackId, kvmCam.id]);
  await assert.rejects(q("UPDATE programs SET source_kind = 'device', source_device_id = $2 WHERE id = $1", [ev.programId, kvmCam.id]),
    (e) => e.code === '23514' && e.constraint === 'source_device_is_camera');
  const tr2 = (await one("INSERT INTO tracks (tenant_id, event_id, slug, name) VALUES ($1, $2, 'b', 'B') RETURNING id", [tA, ev.eventId])).id;
  await assert.rejects(q("UPDATE tracks SET camera_source_kind = 'device', camera_device_id = $2 WHERE id = $1", [tr2, kvmCam.id]),
    (e) => e.code === '23505');
  // 入力が device なのにデバイスが無い・割込みを使わないのに割込み中、は入らない
  await assert.rejects(q("UPDATE tracks SET camera_source_kind = 'device', camera_device_id = NULL WHERE id = $1", [tr2]), (e) => e.code === '23514');
  await assert.rejects(q('UPDATE tracks SET camera_cut = true WHERE id = $1', [tr2]), (e) => e.code === '23514');
  // デバイスを消すと、ブラウザのカメラに戻る
  assert.equal((await admin.client.delete(`${A}/${kvmCam.id}`)).status, 200);
  const row = await one('SELECT camera_source_kind, camera_device_id FROM tracks WHERE id = $1', [ev.trackId]);
  assert.deepEqual([row.camera_source_kind, row.camera_device_id], ['browser', null]);
});
