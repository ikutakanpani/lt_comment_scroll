'use strict';

// トラックの進行（オンエア・入力ソース・PIP・参加 QR）と会場コントロール（運用メモ・並び替え）、大会の変更での判定し直し。
// 仕様: doc/v2/06_api_realtime.md §4、01_requirements.md §4.9、08_devices.md §3・§9、04 §4.3

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask, waitFor, collect, sleep } = require('../helpers/socket');
const { createGuestLink, revokeGuestLink } = require('../../src/auth/guests');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];

let env;
let tA;
let ev;
let track2; //   2 つ目のトラック
let pB; //       メイントラックの 2 つ目の演目
let pT2; //      トラック 2 の演目
let admin;
let m1;
let outsider;
let kvm; //      大会に括り付けた NanoKVM
let kvmLoose; // 括り付けていない NanoKVM
let ov; //       大会に括り付けたオーバーレイ送出

const one = async (text, params) => (await env.su.query(text, params)).rows[0].id;
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(16, 1)]);

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1' });
  pB = await one(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, sort_order) VALUES ($1, $2, $3, '二番目', $4, 1) RETURNING id",
    [tA, ev.eventId, ev.trackId, env.mediaServerId],
  );
  track2 = await one("INSERT INTO tracks (tenant_id, event_id, slug, name, sort_order) VALUES ($1, $2, 'sub', 'サブ', 2) RETURNING id", [tA, ev.eventId]);
  pT2 = await one(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id) VALUES ($1, $2, $3, 'サブの演目', $4) RETURNING id",
    [tA, ev.eventId, track2, env.mediaServerId],
  );
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  m1 = await newUser(env, authnFactory, { tenantId: tA, email: 'm1@example.com', nickname: 'メンバー1' });
  const tB = await seedTenant(env, 'other', 'Other');
  await seedEvent(env, tB, { slug: 'lt-b' });
  outsider = await newUser(env, authnFactory, { tenantId: tB, email: 'out@example.com', nickname: '外の人' });
  kvm = await one(
    "INSERT INTO devices (tenant_id, code, kind, io_class, name, media_server_id) VALUES ($1, 'kvm-1', 'nanokvm', 'input', 'KVM1', $2) RETURNING id",
    [tA, env.mediaServerId],
  );
  kvmLoose = await one(
    "INSERT INTO devices (tenant_id, code, kind, io_class, name, media_server_id) VALUES ($1, 'kvm-2', 'nanokvm', 'input', 'KVM2', $2) RETURNING id",
    [tA, env.mediaServerId],
  );
  ov = await one("INSERT INTO devices (tenant_id, code, kind, io_class, name) VALUES ($1, 'ov-1', 'overlay', 'input', 'OV1') RETURNING id", [tA]);
  for (const d of [kvm, ov]) {
    await env.su.query('INSERT INTO device_event_bindings (device_id, event_id, tenant_id) VALUES ($1, $2, $3)', [d, ev.eventId, tA]);
  }
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

const open = (client) => socketOf(env, client, sockets);

test('event:join・track:join: 見られる人だけ。トラックの状態（オンエア・QR・PIP）が返る', async () => {
  const s = await open(m1.client);
  assert.equal((await ask(s, 'event:join', { eventId: ev.eventId })).ok, true);
  const t = await ask(s, 'track:join', { trackId: ev.trackId });
  assert.equal(t.ok, true, JSON.stringify(t));
  assert.equal(t.track.id, ev.trackId);
  assert.equal(t.track.slug, 'main');
  assert.equal(t.track.onAirProgramId, null);
  assert.deepEqual(t.track.qr, { visible: false, url: null });
  assert.deepEqual(
    { ...t.track.overlay },
    { trackId: ev.trackId, deviceId: null, hasImage: false, version: 0, x: 70, y: 70, w: 25, h: 25, lockGeometry: true, imageUrl: null },
  );
  assert.equal(t.onAir, null);
  const o = await open(outsider.client);
  assert.equal((await ask(o, 'event:join', { eventId: ev.eventId })).error.code, 'NOT_FOUND');
  assert.equal((await ask(o, 'track:join', { trackId: ev.trackId })).error.code, 'NOT_FOUND');
  assert.equal((await ask(s, 'track:join', { trackId: 'nope' })).error.code, 'NOT_FOUND');
});

test('track:set-on-air: 進行の権限だけ。トラックと大会の画面へ知らせる。別のトラックの演目は NOT_FOUND', async () => {
  const viewer = await open(m1.client);
  await ask(viewer, 'event:join', { eventId: ev.eventId });
  await ask(viewer, 'track:join', { trackId: ev.trackId });
  const op = await open(admin.client);
  assert.equal((await ask(viewer, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId })).error.code, 'FORBIDDEN');
  const onAir = collect(viewer, 'track:on-air');
  const r = await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  assert.deepEqual(r, { ok: true, trackId: ev.trackId, programId: ev.programId });
  await sleep(100);
  // event:{id} と track:{id} の両方にいても 1 回だけ届く
  assert.equal(onAir.got.length, 1);
  assert.equal(onAir.got[0].program.id, ev.programId);
  assert.equal(onAir.got[0].program.controlMemo, undefined);
  assert.equal((await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: pT2 })).error.code, 'NOT_FOUND');
  // 入り直すとオンエアが返る
  assert.equal((await ask(viewer, 'track:join', { trackId: ev.trackId })).onAir.id, ev.programId);
  // 待機へ
  assert.equal((await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: null })).programId, null);
  await sleep(50);
  assert.equal(onAir.stop().at(-1).program, null);
  // 大会が終了なら進行できない
  await env.su.query("UPDATE events SET status = 'archived' WHERE id = $1", [ev.eventId]);
  try {
    assert.equal((await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId })).error.code, 'FORBIDDEN');
  } finally {
    await env.su.query("UPDATE events SET status = 'published' WHERE id = $1", [ev.eventId]);
  }
});

test('program:set-source: 括り付けた NanoKVM だけ。オンエア中なら視聴側へオンエアを送り直す。括り付けを外すと画面共有に戻る', async () => {
  const viewer = await open(m1.client);
  await ask(viewer, 'event:join', { eventId: ev.eventId });
  await ask(viewer, 'track:join', { trackId: ev.trackId });
  const op = await open(admin.client);
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  assert.equal((await ask(op, 'program:set-source', { programId: ev.programId, kind: 'device', deviceId: kvmLoose })).error.code, 'NOT_FOUND');
  assert.equal((await ask(op, 'program:set-source', { programId: ev.programId, kind: 'device', deviceId: ov })).error.code, 'VALIDATION_ERROR');
  assert.equal((await ask(op, 'program:set-source', { programId: ev.programId, kind: 'x' })).error.code, 'VALIDATION_ERROR');
  const upd = waitFor(viewer, 'program:update', { filter: (p) => p.id === ev.programId });
  const reAir = waitFor(viewer, 'track:on-air', { filter: (x) => x.program && x.program.sourceKind === 'device' });
  const r = await ask(op, 'program:set-source', { programId: ev.programId, kind: 'device', deviceId: kvm });
  assert.deepEqual(r, { ok: true, programId: ev.programId, sourceKind: 'device', sourceDeviceId: kvm });
  assert.equal((await upd).sourceDeviceId, kvm);
  assert.equal((await reAir).program.sourceDeviceId, kvm);
  // 括り付けを外すと DB のトリガで画面共有へ
  await env.su.query('DELETE FROM device_event_bindings WHERE device_id = $1 AND event_id = $2', [kvm, ev.eventId]);
  const row = (await env.su.query('SELECT source_kind, source_device_id FROM programs WHERE id = $1', [ev.programId])).rows[0];
  assert.deepEqual(row, { source_kind: 'screen', source_device_id: null });
  await env.su.query('INSERT INTO device_event_bindings (device_id, event_id, tenant_id) VALUES ($1, $2, $3)', [kvm, ev.eventId, tA]);
  assert.equal((await ask(op, 'program:set-source', { programId: ev.programId, kind: 'screen' })).sourceKind, 'screen');
  assert.equal((await ask(viewer, 'program:set-source', { programId: ev.programId, kind: 'screen' })).error.code, 'FORBIDDEN');
});

test('PIP: 表示可否・位置（丸め）・位置固定・送出元・画像（メモリ）の配信と取得・クリア', async () => {
  const viewer = await open(m1.client);
  await ask(viewer, 'track:join', { trackId: ev.trackId });
  const op = await open(admin.client);
  const vis = waitFor(viewer, 'overlay:visible');
  assert.deepEqual(await ask(op, 'program:set-overlay-visible', { programId: ev.programId, visible: true }), { ok: true, programId: ev.programId, visible: true });
  assert.deepEqual(await vis, { programId: ev.programId, trackId: ev.trackId, visible: true });

  const geo = waitFor(viewer, 'overlay:update');
  const g = await ask(op, 'track:overlay-geometry', { trackId: ev.trackId, x: -5, y: 'abc', w: 500, h: 10 });
  assert.deepEqual([g.overlay.x, g.overlay.y, g.overlay.w, g.overlay.h], [0, 70, 100, 10]);
  assert.equal((await geo).x, 0);
  assert.equal((await ask(op, 'track:overlay-lock', { trackId: ev.trackId, locked: false })).overlay.lockGeometry, false);

  assert.equal((await ask(op, 'track:overlay-device', { trackId: ev.trackId, deviceId: kvm })).error.code, 'VALIDATION_ERROR');
  const dev = await ask(op, 'track:overlay-device', { trackId: ev.trackId, deviceId: ov });
  assert.equal(dev.overlay.deviceId, ov);
  assert.equal(dev.overlay.hasImage, false);

  // 送出端末からの画像（W8 の受け取りの代わりに直接置く）→ その送出元を使うトラックへ
  const img = waitFor(viewer, 'overlay:update', { filter: (o) => o.hasImage });
  const version = env.deps.overlayImages.save(ov, WEBP);
  const got = await img;
  assert.equal(got.version, version);
  assert.equal(got.imageUrl, `/api/t/demo/e/lt1/tr/main/overlay.webp?v=${version}`);
  const res = await m1.client.get(got.imageUrl);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/webp');
  assert.equal((await outsider.client.get(got.imageUrl)).status, 404);
  assert.equal((await m1.client.get('/api/t/demo/e/lt1/tr/sub/overlay.webp')).status, 404); // サブには送出元が無い

  const cleared = waitFor(viewer, 'overlay:update', { filter: (o) => !o.hasImage });
  assert.equal((await ask(op, 'overlay:clear', { trackId: ev.trackId })).overlay.hasImage, false);
  assert.equal((await cleared).imageUrl, null);
  assert.equal((await m1.client.get(got.imageUrl)).status, 404);
  assert.equal((await ask(viewer, 'overlay:clear', { trackId: ev.trackId })).error.code, 'FORBIDDEN');
  // 括り付けを外すと送出元は「なし」（外部キー）
  await env.su.query('DELETE FROM device_event_bindings WHERE device_id = $1 AND event_id = $2', [ov, ev.eventId]);
  assert.equal((await env.su.query('SELECT overlay_device_id FROM tracks WHERE id = $1', [ev.trackId])).rows[0].overlay_device_id, null);
  await env.su.query('INSERT INTO device_event_bindings (device_id, event_id, tenant_id) VALUES ($1, $2, $3)', [ov, ev.eventId, tA]);
});

test('参加 QR: トラックごと。会場 QR のゲストリンク（使えるものだけ）、無ければ大会ページ', async () => {
  const viewer = await open(m1.client);
  await ask(viewer, 'track:join', { trackId: ev.trackId });
  const op = await open(admin.client);
  const q1 = waitFor(viewer, 'track:qr');
  const r = await ask(op, 'track:set-qr', { trackId: ev.trackId, visible: true });
  assert.deepEqual(r, { ok: true, visible: true, url: `${ORIGIN}/t/demo/lt1` });
  assert.deepEqual(await q1, { trackId: ev.trackId, visible: true, url: `${ORIGIN}/t/demo/lt1` });
  const { link, url } = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.eventId });
  assert.equal((await admin.client.put('/api/t/demo/e/lt1/qr-link', { guestLinkId: link.id })).status, 200);
  assert.equal((await ask(viewer, 'track:join', { trackId: ev.trackId })).track.qr.url, url);
  await revokeGuestLink(env.sys, tA, link.id);
  assert.equal((await ask(viewer, 'track:join', { trackId: ev.trackId })).track.qr.url, `${ORIGIN}/t/demo/lt1`);
  // サブのトラックは別
  assert.deepEqual((await ask(viewer, 'track:join', { trackId: track2 })).track.qr, { visible: false, url: null });
  assert.deepEqual(await ask(op, 'track:set-qr', { trackId: ev.trackId, visible: false }), { ok: true, visible: false, url: null });
});

test('会場コントロール: 運用メモは会場コントロールだけに届く。並び替えは全員へ', async () => {
  const viewer = await open(m1.client);
  await ask(viewer, 'event:join', { eventId: ev.eventId });
  await ask(viewer, 'track:join', { trackId: ev.trackId });
  assert.equal((await ask(viewer, 'control:join', { trackId: ev.trackId })).error.code, 'FORBIDDEN');
  const ctl = await open(admin.client);
  const j = await ask(ctl, 'control:join', { trackId: ev.trackId });
  assert.deepEqual(j, { ok: true, trackId: ev.trackId, memos: {} });
  const leak = collect(viewer, 'program:memo');
  const memo = waitFor(ctl, 'program:memo');
  const m = await ask(ctl, 'program:set-memo', { programId: ev.programId, memo: ' マイク 2 本\n照明あり ' });
  assert.deepEqual(m, { ok: true, programId: ev.programId, memo: 'マイク 2 本 照明あり' });
  assert.deepEqual(await memo, { programId: ev.programId, memo: 'マイク 2 本 照明あり' });
  assert.deepEqual((await ask(ctl, 'control:join', { trackId: ev.trackId })).memos, { [ev.programId]: 'マイク 2 本 照明あり' });
  assert.equal([...(await ask(ctl, 'program:set-memo', { programId: pB, memo: 'あ'.repeat(150) })).memo].length, 100);
  // 運用メモは大会ページの API・オンエアの知らせに出ない
  const page = await m1.client.get('/api/t/demo/e/lt1');
  assert.equal(page.body.programs.find((p) => p.id === ev.programId).controlMemo, undefined);
  await sleep(100);
  assert.equal(leak.stop().length, 0);

  const order = waitFor(viewer, 'programs:order');
  const r = await ask(ctl, 'programs:reorder', { trackId: ev.trackId, orderIds: [pB, ev.programId] });
  assert.deepEqual(r.order, [pB, ev.programId]);
  assert.deepEqual(await order, { trackId: ev.trackId, order: [pB, ev.programId] });
  const after = await m1.client.get('/api/t/demo/e/lt1');
  assert.deepEqual(after.body.programs.filter((p) => p.trackId === ev.trackId).map((p) => p.id), [pB, ev.programId]);
  assert.equal((await ask(ctl, 'programs:reorder', { trackId: ev.trackId, orderIds: [pB] })).error.code, 'VALIDATION_ERROR');
  assert.equal((await ask(ctl, 'programs:reorder', { trackId: ev.trackId, orderIds: [pB, pT2] })).error.code, 'VALIDATION_ERROR');
  assert.equal((await ask(viewer, 'programs:reorder', { trackId: ev.trackId, orderIds: [ev.programId, pB] })).error.code, 'FORBIDDEN');
});

test('大会の変更: 下書きに戻すと聴講者はルームから出され（room:left）、管理者は残る。削除で event:removed', async () => {
  const ev2 = await seedEvent(env, tA, { slug: 'lt-x' });
  const member = await open(m1.client);
  const adm = await open(admin.client);
  for (const s of [member, adm]) {
    assert.equal((await ask(s, 'event:join', { eventId: ev2.eventId })).ok, true);
    assert.equal((await ask(s, 'track:join', { trackId: ev2.trackId })).ok, true);
    assert.equal((await ask(s, 'program:join', { programId: ev2.programId })).ok, true);
  }
  const left = collect(member, 'room:left');
  const changed = waitFor(member, 'event:changed');
  const admLeft = collect(adm, 'room:left');
  const p = await admin.client.patch(`/api/t/demo/admin/events/${ev2.eventId}`, { status: 'draft' });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.deepEqual(await changed, { eventId: ev2.eventId });
  await sleep(200);
  assert.deepEqual(left.stop().map((x) => x.kind).sort(), ['event', 'program', 'track']);
  assert.equal(admLeft.stop().length, 0);
  // 出された後は届かない（管理者には届く）
  const leak = collect(member, 'track:on-air');
  const seen = waitFor(adm, 'track:on-air');
  await ask(adm, 'track:set-on-air', { trackId: ev2.trackId, programId: ev2.programId });
  assert.ok(await seen);
  await sleep(100);
  assert.equal(leak.stop().length, 0);
  // 削除
  const removed = waitFor(adm, 'event:removed');
  assert.equal((await admin.client.delete(`/api/t/demo/admin/events/${ev2.eventId}`)).status, 200);
  assert.deepEqual(await removed, { eventId: ev2.eventId });
});

test('演目の変更・削除（大会管理の API）は画面へ program:update・program:removed で届く', async () => {
  const viewer = await open(m1.client);
  await ask(viewer, 'event:join', { eventId: ev.eventId });
  await ask(viewer, 'program:join', { programId: pB });
  const upd = waitFor(viewer, 'program:update', { filter: (p) => p.id === pB && p.status === 'closed' });
  assert.equal((await admin.client.patch(`/api/t/demo/e/lt1/programs/${pB}`, { status: 'closed' })).status, 200);
  assert.ok(await upd);
  const removed = collect(viewer, 'program:removed');
  assert.equal((await admin.client.delete(`/api/t/demo/e/lt1/programs/${pB}`)).status, 200);
  await sleep(100);
  assert.deepEqual(removed.stop(), [{ programId: pB }]); // event と program の両方にいても 1 回
});

test('大会のデバイスの一覧（括り付けた入力デバイス）: 進行できる人だけ', async () => {
  const r = await admin.client.get('/api/t/demo/e/lt1/devices');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.devices.map((d) => [d.code, d.kind]), [['kvm-1', 'nanokvm'], ['ov-1', 'overlay']]);
  assert.equal(r.body.devices[0].status, 'active');
  assert.equal((await m1.client.get('/api/t/demo/e/lt1/devices')).status, 403);
  assert.equal((await outsider.client.get('/api/t/demo/e/lt1/devices')).status, 404);
});
