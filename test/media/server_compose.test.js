'use strict';

// サーバ合成（会場の映像をサーバで重ねて、完成した映像を送る）のサーバ側。仕様: doc/v2/16_server_compose.md
//   合成キー・合成トラック（設定なしで自動）・仕事（合成プログラムへ渡す中身とトークン・応答を待たせる問い合わせ）・
//   サーバ合成の入り切り（条件がそろったら完成映像を案内し、欠けたら端末合成に戻す）・禁止する設定・外部 PIP の画像。

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser, MEDIA_SECRET, auditActions } = require('../helpers/flows');
const { socketOf, ask, waitFor } = require('../helpers/socket');
const { claimsOf, postWebhook, published, unpublished, addMediaServer } = require('../helpers/media');

const authnFactory = () => new SoftAuthenticator();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sockets = [];
const KEY = 'compose-key-0123456789abcdef-0123456789';
const E = '/api/t/demo/e/lt1';
const A = '/api/t/demo/admin/devices';
let env;
let tA;
let ev;
let admin;
let member;
let sysadmin;
let t4; // 合成サーバ（2 台目）の ID
let op;
let viewer;
const err = (r) => r.body && r.body.error && r.body.error.code;
const code = (r) => (r && r.error ? r.error.code : 'ok');
const outRoom = () => `lt-out-${ev.trackId}`;
const composeId = () => `lt-compose-${ev.trackId}`;
const T4 = { apiKey: 'key-t4' };

async function jobs(body = {}, key = KEY) {
  const res = await fetch(`${env.base}/api/livekit/compose-jobs`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const joinTrack = async (socket) => (await ask(socket, 'track:join', { trackId: ev.trackId })).track;
const setTrackServer = (id) => admin.client.patch(`${E}/tracks/${ev.trackId}`, { defaultMediaServerId: id });

test.before(async () => {
  env = await startTestApp({ socket: true, mediaOpts: { compose: { aliveMs: 400, recheckMs: 100 } } });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
  sysadmin = await newUser(env, authnFactory, { tenantId: tA, email: 'sys@example.com', nickname: 'サーバ管理者' });
  await env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [sysadmin.userId]);
  // 2 台目（T4）。テナントに許可するが、まだ合成キーは無い
  t4 = await addMediaServer(env, { name: 'T4', wsUrl: 'wss://t4.example.test', apiKey: T4.apiKey, tenantId: tA });
  op = await socketOf(env, admin.client, sockets);
  viewer = await socketOf(env, member.client, sockets);
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

test('合成キーが無い間: どのトラックも端末合成。合成プログラムの問い合わせは断る', async () => {
  assert.equal((await setTrackServer(t4)).status, 200);
  const t = await joinTrack(viewer);
  assert.deepEqual(t.compose, { server: false, active: false });
  assert.equal((await jobs()).status, 403);
  assert.equal((await jobs({}, 'short')).status, 403);
  assert.equal(err(await member.client.post('/api/livekit/view-token', { trackId: ev.trackId, kind: 'stage' })), 'CONFLICT');
  assert.equal(err(await member.client.post('/api/livekit/view-token', { trackId: ev.trackId, kind: 'other' })), 'VALIDATION_ERROR');
});

test('合成キーの発行と削除はサーバ管理者だけ。キーは 1 回だけ表示し、DB には SHA-256 だけ', async () => {
  assert.equal((await admin.client.post(`/api/sys/media-servers/${t4}/compose-key`)).status, 403);
  const r = await sysadmin.client.post(`/api/sys/media-servers/${t4}/compose-key`);
  assert.equal(r.status, 200);
  assert.ok(r.body.composeKey.length >= 32);
  const row = (await env.su.query('SELECT compose_key_hash FROM media_servers WHERE id = $1', [t4])).rows[0];
  assert.deepEqual(row.compose_key_hash, crypto.createHash('sha256').update(r.body.composeKey).digest());
  assert.equal((await jobs({}, r.body.composeKey)).status, 200);
  const list = (await sysadmin.client.get('/api/sys/media-servers')).body.mediaServers.find((s) => s.id === t4);
  assert.equal(list.has_compose_key, true);
  assert.ok(!JSON.stringify(list).includes(r.body.composeKey));
  // 消すと、合成サーバでなくなる
  assert.equal((await sysadmin.client.delete(`/api/sys/media-servers/${t4}/compose-key`)).status, 200);
  assert.equal((await jobs({}, r.body.composeKey)).status, 403);
  const actions = (await auditActions(env)).map((a) => a.action);
  assert.ok(actions.includes('media_server.compose_key'));
  assert.ok(actions.includes('media_server.compose_key_removed'));
  // 以後の試験のキー（決まった値）を入れる
  await env.su.query('UPDATE media_servers SET compose_key_hash = $2 WHERE id = $1', [t4, crypto.createHash('sha256').update(KEY).digest()]);
  await env.media.reload();
});

test('合成トラック（設定なしで自動）: トラックの中継サーバが合成サーバなら合成トラック。演目が別のサーバに残っていれば、理由を出して端末合成', async () => {
  const t = await joinTrack(op);
  assert.equal(t.compose.server, true);
  assert.equal(t.compose.active, false);
  assert.equal(t.compose.reason, 'オンエア中の演目がありません');
  assert.equal((await joinTrack(viewer)).compose.reason, undefined, '理由は運営にだけ');
  // 大会の管理: 合成トラックで、演目が VM1 に残っている
  const m = (await admin.client.get(`${E}/manage`)).body.tracks[0].compose;
  assert.equal(m.server, true);
  assert.equal(m.serverName, 'T4');
  assert.deepEqual(m.blockers, ['演目「演目」が別の中継サーバ']);
  // オンエアにしても、仕事にはならない（別のサーバの映像は重ねない）
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  const r = await jobs();
  assert.deepEqual(r.body.jobs, []);
  assert.equal((await ask(op, 'track:compose-status', { trackId: ev.trackId })).compose.reason, '演目「演目」が別の中継サーバに載っています');
  assert.equal(code(await ask(viewer, 'track:compose-status', { trackId: ev.trackId })), 'FORBIDDEN');
});

test('仕事: 演目を合成サーバへ載せると、合成プログラムへ仕事が渡る（画面の状態・受信だけのトークン・送信だけのトークン）', async () => {
  assert.equal((await admin.client.patch(`${E}/programs/${ev.programId}`, { mediaServerId: t4 })).status, 200);
  assert.deepEqual((await admin.client.get(`${E}/manage`)).body.tracks[0].compose.blockers, []);
  const r = await jobs();
  assert.equal(r.status, 200);
  assert.equal(r.body.jobs.length, 1);
  const j = r.body.jobs[0];
  assert.equal(j.trackId, ev.trackId);
  assert.equal(j.label, 'LT 大会 ／ メイン');
  assert.deepEqual([j.output.url, j.output.room], ['wss://t4.example.test', outRoom()]);
  const out = claimsOf(j.output.token);
  assert.equal(out.iss, T4.apiKey);
  assert.equal(out.sub, composeId());
  assert.deepEqual([out.video.room, out.video.canPublish, !!out.video.canSubscribe], [outRoom(), true, false]);
  assert.deepEqual([j.inputs.program.url, j.inputs.program.room], ['wss://t4.example.test', `lt-${ev.programId}`]);
  const inp = claimsOf(j.inputs.program.token);
  assert.deepEqual([inp.video.room, !!inp.video.canPublish, inp.video.canSubscribe, inp.video.hidden], [`lt-${ev.programId}`, false, true, true]);
  assert.equal(j.inputs.camera, null);
  assert.deepEqual(j.scene, {
    trackId: ev.trackId,
    program: { id: ev.programId, title: '演目', sourceKind: 'screen', sourceDeviceId: null, overlayVisible: false, cameraPipVisible: false, stopped: false },
    camera: null,
    overlay: null,
  });
  // 中身が同じなら版は変わらない（トークンは毎回作り直すが、版には入れない）
  assert.equal((await jobs()).body.version, r.body.version);
});

test('応答を待たせる問い合わせ: 版が同じ間は待ち、画面の状態が変わったらすぐ返す（演者映像の設定・演者 PIP・カメラ割込み）', async () => {
  const v0 = (await jobs()).body.version;
  const t0 = Date.now();
  const idle = await jobs({ since: v0, waitMs: 300 });
  assert.ok(Date.now() - t0 >= 250, '変化が無ければ waitMs まで待つ');
  assert.equal(idle.body.version, v0);
  // 待っている間に、演者映像を使う設定にする → すぐ返る
  const waiting = jobs({ since: v0, waitMs: 5000 });
  await sleep(50);
  const t1 = Date.now();
  assert.equal((await admin.client.patch(`${E}/tracks/${ev.trackId}`, { cameraPip: true, cameraCut: true })).status, 200);
  const r = await waiting;
  assert.ok(Date.now() - t1 < 2000, '変化があればすぐ返す');
  assert.ok(r.body.version > v0);
  const j = r.body.jobs[0];
  assert.deepEqual([j.inputs.camera.url, j.inputs.camera.room], ['wss://t4.example.test', `lt-cam-${ev.trackId}`]);
  assert.deepEqual(j.scene.camera, {
    pipEnabled: true, cutEnabled: true, cut: false, source: { kind: 'browser', deviceId: null },
    pip: { x: 5, y: 70, w: 25 }, crop: { x: 0, y: 0, w: 100, h: 100 },
  });
  // 演者 PIP の表示・位置・カメラ割込み
  const next = async (fn) => {
    const v = (await jobs()).body.version;
    const w = jobs({ since: v, waitMs: 5000 });
    await sleep(30);
    await fn();
    const x = await w;
    assert.ok(x.body.version > v);
    return x.body.jobs[0];
  };
  assert.equal((await next(() => ask(op, 'program:set-camera-pip', { programId: ev.programId, visible: true }))).scene.program.cameraPipVisible, true);
  assert.deepEqual((await next(() => ask(op, 'track:camera-pip-geometry', { trackId: ev.trackId, x: 60, y: 10, w: 30 }))).scene.camera.pip, { x: 60, y: 10, w: 30 });
  assert.equal((await next(() => ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: true }))).scene.camera.cut, true);
  assert.equal((await next(() => ask(op, 'track:set-camera-cut', { trackId: ev.trackId, on: false }))).scene.camera.cut, false);
});

test('サーバ合成の入り切り: 合成プログラムが応答していて完成映像が出たら、トラックの画面へ知らせ、完成映像を案内する。止まったら端末合成に戻す', async () => {
  await joinTrack(viewer);
  await joinTrack(op);
  // 合成プログラムは応答している（問い合わせ中）が、完成映像はまだ → 端末合成のまま
  let hold = jobs({ since: (await jobs()).body.version, waitMs: 3000 });
  assert.equal((await ask(op, 'track:compose-status', { trackId: ev.trackId })).compose.reason, '完成映像を待っています');
  assert.equal(err(await member.client.post('/api/livekit/view-token', { trackId: ev.trackId, kind: 'stage' })), 'CONFLICT');
  // 完成映像が出た（合成サーバの Webhook）
  const on = waitFor(viewer, 'track:compose', { filter: (x) => x.trackId === ev.trackId });
  assert.equal(await postWebhook(env, published(outRoom(), composeId(), 'TR_out'), T4), 200);
  assert.deepEqual(await on, { trackId: ev.trackId, active: true });
  assert.deepEqual((await joinTrack(viewer)).compose, { server: true, active: true });
  const v = await member.client.post('/api/livekit/view-token', { trackId: ev.trackId, kind: 'stage' });
  assert.equal(v.status, 200);
  assert.deepEqual([v.body.url, v.body.room, v.body.composed], ['wss://t4.example.test', outRoom(), true]);
  const c = claimsOf(v.body.token);
  assert.deepEqual([c.video.room, c.video.canSubscribe, !!c.video.canPublish], [outRoom(), true, false]);
  // 完成映像の部屋は、配信中の数に数えない
  assert.equal(env.media.liveState.liveCount(t4), 0);
  // 完成映像が止まった → 端末合成へ
  const off = waitFor(viewer, 'track:compose', { filter: (x) => x.active === false });
  await postWebhook(env, unpublished(outRoom(), composeId(), 'TR_out'), T4);
  assert.deepEqual(await off, { trackId: ev.trackId, active: false });
  // もう一度出して、こんどは合成プログラムが応答しなくなる（問い合わせが途切れて 0.4 秒）→ 端末合成へ
  const on2 = waitFor(viewer, 'track:compose', { filter: (x) => x.active === true });
  await postWebhook(env, published(outRoom(), composeId(), 'TR_out2'), T4);
  assert.ok(await on2);
  const off2 = waitFor(viewer, 'track:compose', { ms: 4000, filter: (x) => x.active === false });
  await hold; // 待っていた問い合わせが返り、以後は問い合わせない
  assert.deepEqual(await off2, { trackId: ev.trackId, active: false });
  assert.equal((await ask(op, 'track:compose-status', { trackId: ev.trackId })).compose.reason, '合成プログラムが応答していません');
  // 戻ってきたら、またサーバ合成へ
  const on3 = waitFor(viewer, 'track:compose', { filter: (x) => x.active === true });
  hold = jobs({ since: (await jobs()).body.version, waitMs: 1500 });
  assert.ok(await on3);
  // オンエアを外すと仕事が無くなり、端末合成（待機）へ
  const off3 = waitFor(viewer, 'track:compose', { filter: (x) => x.active === false });
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: null });
  assert.ok(await off3);
  assert.deepEqual((await hold).body.jobs, []);
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  await postWebhook(env, unpublished(outRoom(), composeId(), 'TR_out2'), T4);
});

test('禁止する設定（合成トラック）: 演目を別の中継サーバへ・ホームが別のサーバの NanoKVM を入力ソース／演者映像に・使われている NanoKVM のホームの変更', async () => {
  // 演目の中継サーバを VM1 へ戻す → 断る
  const r = await admin.client.patch(`${E}/programs/${ev.programId}`, { mediaServerId: env.mediaServerId });
  assert.equal(r.status, 409);
  assert.match(r.body.error.message, /サーバ合成のトラックの演目は、トラックの中継サーバ（T4）に載せます/);
  assert.equal((await env.su.query('SELECT media_server_id FROM programs WHERE id = $1', [ev.programId])).rows[0].media_server_id, t4, '断ったら変わっていない');
  // NanoKVM 2 台（ホームが VM1 と T4）。大会に括り付ける
  const create = async (body) => (await admin.client.post(A, body)).body.device;
  const kvmVm1 = await create({ kind: 'nanokvm', name: 'VM1 の KVM', mediaServerId: env.mediaServerId });
  const kvmT4 = await create({ kind: 'nanokvm', name: 'T4 の KVM', mediaServerId: t4 });
  for (const d of [kvmVm1, kvmT4]) assert.equal((await admin.client.put(`${A}/${d.id}/events/${ev.eventId}`)).status, 201);
  // 入力ソース
  const s1 = await ask(op, 'program:set-source', { programId: ev.programId, kind: 'device', deviceId: kvmVm1.id });
  assert.equal(code(s1), 'CONFLICT');
  assert.match(s1.error.message, /ホームは別の中継サーバです.*ホームを T4 に変えてください/);
  assert.equal(code(await ask(op, 'program:set-source', { programId: ev.programId, kind: 'device', deviceId: kvmT4.id })), 'ok');
  // 使われている NanoKVM のホームは、別のサーバへ変えられない
  const h = await admin.client.patch(`${A}/${kvmT4.id}`, { mediaServerId: env.mediaServerId });
  assert.equal(h.status, 409);
  assert.match(h.body.error.message, /サーバ合成のトラック（メイン）で使われています/);
  assert.equal(code(await ask(op, 'program:set-source', { programId: ev.programId, kind: 'screen' })), 'ok');
  assert.equal((await admin.client.patch(`${A}/${kvmT4.id}`, { mediaServerId: env.mediaServerId })).status, 200, '外した後は変えられる');
  assert.equal((await admin.client.patch(`${A}/${kvmT4.id}`, { mediaServerId: t4 })).status, 200);
  // 演者映像の入力
  assert.equal(code(await ask(op, 'track:camera-source', { trackId: ev.trackId, kind: 'device', deviceId: kvmVm1.id })), 'CONFLICT');
  const cs = await ask(op, 'track:camera-source', { trackId: ev.trackId, kind: 'device', deviceId: kvmT4.id });
  assert.equal(code(cs), 'ok', cs.error && cs.error.message);
  const j = (await jobs()).body.jobs[0];
  assert.equal(j.inputs.camera.room, `lt-dev-${kvmT4.code}`);
  assert.equal((await admin.client.patch(`${A}/${kvmT4.id}`, { mediaServerId: env.mediaServerId })).status, 409);
  assert.equal(code(await ask(op, 'track:camera-source', { trackId: ev.trackId, kind: 'browser' })), 'ok');
  // 合成トラックでないトラックでは、今までどおり選べる
  assert.equal((await setTrackServer(env.mediaServerId)).status, 200);
  assert.equal(code(await ask(op, 'program:set-source', { programId: ev.programId, kind: 'device', deviceId: kvmVm1.id })), 'ok');
  assert.equal(code(await ask(op, 'program:set-source', { programId: ev.programId, kind: 'screen' })), 'ok');
  assert.equal((await joinTrack(op)).compose.server, false);
  assert.deepEqual((await jobs()).body.jobs, [], '合成トラックでなくなったら、仕事も無くなる');
  assert.equal((await setTrackServer(t4)).status, 200);
});

test('外部 PIP の画像: 合成プログラムは、仕事のトラックの画像だけを合成キーで取れる', async () => {
  const get = async (trackId, key = KEY) => {
    const res = await fetch(`${env.base}/api/livekit/compose-overlay?trackId=${trackId}`, { headers: { authorization: `Bearer ${key}` } });
    return { status: res.status, type: res.headers.get('content-type'), buf: Buffer.from(await res.arrayBuffer()) };
  };
  assert.equal((await get(ev.trackId)).status, 404, '画像が無い');
  assert.equal((await get(ev.trackId, 'x'.repeat(40))).status, 403);
  // オーバーレイ送出のデバイスを登録して、トラックの送出元にし、画像を置く
  const d = (await admin.client.post(A, { kind: 'overlay', name: 'PIP 送出' })).body.device;
  assert.equal((await admin.client.put(`${A}/${d.id}/events/${ev.eventId}`)).status, 201);
  await env.su.query('UPDATE tracks SET overlay_device_id = $2 WHERE id = $1', [ev.trackId, d.id]);
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(16, 7)]);
  env.deps.overlayImages.save(d.id, webp, { tenantId: tA });
  await env.media.compose.refresh();
  const j = (await jobs()).body.jobs[0];
  assert.equal(j.scene.overlay.hasImage, true);
  assert.match(j.scene.overlay.imageUrl, new RegExp(`^/api/livekit/compose-overlay\\?trackId=${ev.trackId}&v=\\d+$`));
  assert.deepEqual([j.scene.overlay.x, j.scene.overlay.w].map((n) => typeof n), ['number', 'number']);
  const img = await get(ev.trackId);
  assert.equal(img.status, 200);
  assert.equal(img.type, 'image/webp');
  assert.deepEqual(img.buf, webp);
  assert.equal((await get(crypto.randomUUID())).status, 404, 'ほかのトラックの分は取れない');
});

test('合成サーバが停止（トークンを出さない状態）なら、問い合わせは 503。合成トラックでもなくなる', async () => {
  await env.su.query("UPDATE media_servers SET status = 'disabled' WHERE id = $1", [t4]);
  await env.media.reload();
  assert.equal((await jobs()).status, 503);
  assert.equal((await joinTrack(op)).compose.server, false);
  await env.su.query("UPDATE media_servers SET status = 'active' WHERE id = $1", [t4]);
  await env.media.reload();
  assert.equal((await jobs()).status, 200);
});

test('トラックの中継サーバを変えるとき、いまある演目もまとめて移せる（配信中の演目は残す）。移せば、設定なしでサーバ合成の仕事になる', async () => {
  // 別のトラックを作る（VM1 のまま）。演目 2 つ（片方は配信中）
  const tr = (await admin.client.post(`${E}/tracks`, { name: 'サブ', slug: 'sub' })).body.track;
  assert.equal((await admin.client.patch(`${E}/tracks/${tr.id}`, { defaultMediaServerId: env.mediaServerId })).status, 200);
  const mk = async (title) => (await admin.client.post(`${E}/programs`, { trackId: tr.id, title })).body.program;
  const a = await mk('一番手');
  const b = await mk('二番手');
  assert.deepEqual([a.mediaServerId, b.mediaServerId], [env.mediaServerId, env.mediaServerId]);
  await postWebhook(env, published(`lt-${b.id}`, `lt-present-${b.id}`, 'TR_b'));
  // 中継サーバだけ変える（movePrograms なし）: 演目は前のサーバのまま → 合成トラックだが、条件を満たしていない
  let r = await admin.client.patch(`${E}/tracks/${tr.id}`, { defaultMediaServerId: t4 });
  assert.equal(r.status, 200);
  assert.equal(r.body.moved, undefined);
  let setup = (await admin.client.get(`${E}/manage`)).body.tracks.find((t) => t.id === tr.id).compose;
  assert.deepEqual(setup.blockers, ['演目「一番手」が別の中継サーバ', '演目「二番手」が別の中継サーバ']);
  // 戻してから、こんどは演目も一緒に移す
  assert.equal((await admin.client.patch(`${E}/tracks/${tr.id}`, { defaultMediaServerId: env.mediaServerId })).status, 200);
  const upd = waitFor(op, 'program:update', { filter: (p) => p.id === a.id });
  await ask(op, 'event:join', { eventId: ev.eventId });
  r = await admin.client.patch(`${E}/tracks/${tr.id}`, { defaultMediaServerId: t4, movePrograms: true });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.moved, r.body.kept], [1, ['二番手']], '配信中の演目は残す');
  assert.equal((await upd).mediaServerId ?? t4, t4);
  const rows = (await env.su.query('SELECT title, media_server_id FROM programs WHERE track_id = $1 ORDER BY sort_order', [tr.id])).rows;
  assert.deepEqual(rows.map((x) => [x.title, x.media_server_id === t4]), [['一番手', true], ['二番手', false]]);
  setup = (await admin.client.get(`${E}/manage`)).body.tracks.find((t) => t.id === tr.id).compose;
  assert.deepEqual(setup.blockers, ['演目「二番手」が別の中継サーバ']);
  assert.ok((await auditActions(env)).some((x) => x.action === 'track.move_programs'));
  // 移した演目をオンエアにすると、設定なしで仕事になる
  await ask(op, 'track:set-on-air', { trackId: tr.id, programId: a.id });
  const j = (await jobs()).body.jobs.find((x) => x.trackId === tr.id);
  assert.ok(j);
  assert.equal(j.inputs.program.room, `lt-${a.id}`);
  // 配信が止まった演目は、あとから移せる
  await postWebhook(env, unpublished(`lt-${b.id}`, `lt-present-${b.id}`, 'TR_b'));
  r = await admin.client.patch(`${E}/tracks/${tr.id}`, { defaultMediaServerId: t4, movePrograms: true });
  assert.deepEqual([r.body.moved, r.body.kept], [1, []]);
  // 一般のメンバーは変えられない
  assert.equal((await member.client.patch(`${E}/tracks/${tr.id}`, { defaultMediaServerId: env.mediaServerId, movePrograms: true })).status, 403);
});
