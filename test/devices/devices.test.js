'use strict';

// デバイス: 台帳・キー・入力の括り付け・出力の割当・キオスク（解決とデバイスのセッション）・オーバーレイの受け取り。
// 仕様: doc/v2/08_devices.md §2〜§9、06 §2.4・§2.5・§2.7、04 §4（device の主体）

const http = require('node:http');
const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser, auditActions } = require('../helpers/flows');
const { openSocket, socketOf, ask, waitFor, sleep } = require('../helpers/socket');
const { fakeLiveKit, addMediaServer } = require('../helpers/media');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];
const DID = '__Host-ltcs_did';
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(8)]);
let env;
let lk;
let tA;
let ev;
let sub;
let p2;
let vm2;
let admin;
let eventAdmin;
let member;
let otherAdmin;

const one = async (text, params) => (await env.su.query(text, params)).rows[0];
const err = (r) => r.body && r.body.error && r.body.error.code;
const A = '/api/t/demo/admin/devices';

test.before(async () => {
  env = await startTestApp({ socket: true, pages: true });
  lk = await fakeLiveKit();
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  await env.su.query('UPDATE media_servers SET api_url = $2 WHERE id = $1', [env.mediaServerId, lk.url]);
  vm2 = await addMediaServer(env, { name: 'VM2', wsUrl: 'wss://vm2.example.test', apiKey: 'key-vm2', tenantId: tA });
  sub = (await one("INSERT INTO tracks (tenant_id, event_id, slug, name, sort_order) VALUES ($1, $2, 'sub', 'サブ', 2) RETURNING id", [tA, ev.eventId])).id;
  p2 = (await one("INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id) VALUES ($1, $2, $3, 'サブの演目', $4) RETURNING id",
    [tA, ev.eventId, sub, env.mediaServerId])).id;
  await env.su.query('INSERT INTO tenant_iot_numbers (tenant_id, iot_number) VALUES ($1, 7)', [tA]);
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  eventAdmin = await newUser(env, authnFactory, { tenantId: tA, email: 'ea@example.com', nickname: '大会管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role, event_id) VALUES ($1, $2, 'event_admin', $3)", [tA, eventAdmin.userId, ev.eventId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
  const tB = await seedTenant(env, 'other', 'Other');
  otherAdmin = await newUser(env, authnFactory, { tenantId: tB, email: 'o@example.com', nickname: '他' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tB, otherAdmin.userId]);
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
  await lk?.close();
});

const create = async (body) => {
  const r = await admin.client.post(A, body);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.device;
};
const issueKey = async (id) => {
  const r = await admin.client.post(`${A}/${id}/key`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};

test('台帳: 登録（code は自動・NanoKVM のホームはテナントの既定）・一覧・変更・キーの発行（1 回だけ・前のキーは無効）。テナント管理者だけ', async () => {
  const kvm = await create({ kind: 'nanokvm', name: 'KVM 一号' });
  assert.match(kvm.code, /^d-[a-z0-9]{8}$/);
  assert.deepEqual([kvm.ioClass, kvm.mediaServerId, kvm.hasKey, kvm.status], ['input', env.mediaServerId, false, 'active']);
  const kiosk = await create({ kind: 'kiosk', name: 'A 会場', dmScale: 1.5 });
  assert.equal(kiosk.dmScale, 1.5);
  const lcd = await create({ kind: 'lcd', name: '手元', iotNumber: 7 });
  assert.equal(lcd.iotNumber, 7);
  // 入力の誤り・ほかのテナントの番号・同じ番号
  assert.equal((await admin.client.post(A, { kind: 'printer', name: 'x' })).status, 400);
  assert.equal((await admin.client.post(A, { kind: 'lcd', name: 'x', iotNumber: 8 })).status, 409);
  assert.equal((await admin.client.post(A, { kind: 'lcd', name: 'x', iotNumber: 7 })).status, 409);
  // 権限: 大会管理者・メンバーは 403、ほかのテナントからは見えない
  assert.equal((await eventAdmin.client.get(A)).status, 403);
  assert.equal((await member.client.post(A, { kind: 'overlay', name: 'x' })).status, 403);
  assert.equal((await otherAdmin.client.patch(`/api/t/other/admin/devices/${kvm.id}`, { name: 'y' })).status, 404);
  const list = (await admin.client.get(A)).body.devices;
  assert.deepEqual(list.map((d) => d.name).sort(), ['A 会場', 'KVM 一号', '手元']);
  assert.equal(list.find((d) => d.id === kvm.id).live, false);
  // キー: 発行 → NanoKVM のトークンが取れる。再発行で前のキーは無効
  const k1 = (await issueKey(kvm.id)).key;
  assert.match(k1, /^[A-Za-z0-9_-]{32}$/);
  const tok = (key) => env.client().post('/api/livekit/device-token', {}, { csrf: false, headers: { 'x-device-key': key } });
  assert.equal((await tok(k1)).status, 200);
  const k2 = (await issueKey(kvm.id)).key;
  assert.equal((await tok(k1)).status, 403);
  assert.equal((await tok(k2)).status, 200);
  assert.ok(!JSON.stringify(await auditActions(env)).includes(k2), '記録にキーを残さない');
  assert.match((await issueKey(kiosk.id)).kioskUrl, /^https:\/\/lt\.example\.test\/kiosk#k=[A-Za-z0-9_-]{32}$/);
  assert.equal((await admin.client.post(`${A}/${lcd.id}/key`)).status, 400, '発表者モニターにキーは無い');
  // 無効にするとキーは効かない
  assert.equal((await admin.client.patch(`${A}/${kvm.id}`, { status: 'disabled' })).status, 200);
  assert.equal((await tok(k2)).status, 403);
  assert.equal((await admin.client.patch(`${A}/${kvm.id}`, { status: 'active', name: 'KVM 1' })).body.device.name, 'KVM 1');
  const acts = (await auditActions(env)).map((a) => a.action).filter((a) => a.startsWith('device.'));
  assert.deepEqual([...new Set(acts)].sort(), ['device.create', 'device.key', 'device.update']);
});

test('入力の括り付け: 括り付けた大会で入力ソース・PIP の送出元に使える。外すと画面共有・「なし」に戻り、画面へ知らせる', async () => {
  const kvm = await create({ kind: 'nanokvm', name: 'KVM B' });
  const ov = await create({ kind: 'overlay', name: 'PIP' });
  const op = await socketOf(env, admin.client, sockets);
  await ask(op, 'event:join', { eventId: ev.eventId });
  const changed = waitFor(op, 'event:changed');
  assert.equal((await admin.client.put(`${A}/${kvm.id}/events/${ev.eventId}`)).status, 201);
  assert.ok(await changed, 'event:changed');
  assert.equal((await admin.client.put(`${A}/${kvm.id}/events/${ev.eventId}`)).status, 200, '2 回目は何もしない');
  assert.equal((await admin.client.put(`${A}/${ov.id}/events/${ev.eventId}`)).status, 201);
  const kiosk = await create({ kind: 'kiosk', name: 'K' });
  assert.equal((await admin.client.put(`${A}/${kiosk.id}/events/${ev.eventId}`)).status, 400, '出力は括り付けられない');
  assert.equal((await ask(op, 'program:set-source', { programId: ev.programId, kind: 'device', deviceId: kvm.id })).ok, true);
  assert.equal((await ask(op, 'track:overlay-device', { trackId: ev.trackId, deviceId: ov.id })).ok, true);
  const list = (await eventAdmin.client.get('/api/t/demo/e/lt1/devices')).body.devices;
  assert.ok(list.some((d) => d.id === kvm.id && d.ioClass === 'input'));
  // 外す
  assert.deepEqual((await admin.client.delete(`${A}/${kvm.id}/events/${ev.eventId}`)).body, { removed: true });
  assert.equal((await admin.client.delete(`${A}/${ov.id}/events/${ev.eventId}`)).status, 200);
  const p = await one('SELECT source_kind, source_device_id FROM programs WHERE id = $1', [ev.programId]);
  assert.deepEqual([p.source_kind, p.source_device_id], ['screen', null]);
  assert.equal((await one('SELECT overlay_device_id FROM tracks WHERE id = $1', [ev.trackId])).overlay_device_id, null);
  // 削除
  assert.equal((await admin.client.delete(`${A}/${kvm.id}`)).status, 200);
  assert.equal((await one('SELECT count(*)::int AS n FROM devices WHERE id = $1', [kvm.id])).n, 0);
});

test('NanoKVM のホームの付け替え: 前の中継サーバの部屋から外す（NanoKVM は次のトークンで新しいサーバへ）', async () => {
  const kvm = await create({ kind: 'nanokvm', name: 'KVM C' });
  const key = (await issueKey(kvm.id)).key;
  const before = lk.state.removed.length;
  assert.equal((await admin.client.patch(`${A}/${kvm.id}`, { mediaServerId: vm2 })).status, 200);
  for (let i = 0; i < 40 && lk.state.removed.length === before; i += 1) await sleep(25);
  assert.deepEqual(lk.state.removed.at(-1), [`lt-dev-${kvm.code}`, `lt-dev-${kvm.code}`]);
  const t = await env.client().post('/api/livekit/device-token', {}, { csrf: false, headers: { 'x-device-key': key } });
  assert.equal(t.body.url, 'wss://vm2.example.test');
  assert.equal((await admin.client.patch(`${A}/${kvm.id}`, { mediaServerId: '00000000-0000-4000-8000-000000000000' })).status, 409);
});

test('キオスク: 割当（トラック追従 → 大会の中で演目固定・コメント表示）を解決し、デバイスのセッションで割り当てたものだけ見る', async () => {
  const kiosk = await create({ kind: 'kiosk', name: '控室', dmScale: 1.2 });
  const key = (await issueKey(kiosk.id)).key;
  const k = env.client();
  const resolve = () => k.post('/api/kiosk/resolve', { key }, { csrf: false });
  // 未割り当て（セッションは渡す）
  const r0 = await resolve();
  assert.deepEqual(r0.body, { assigned: false, deviceId: kiosk.code, label: '控室' });
  assert.ok(k.cookie(DID), 'デバイスのセッション');
  assert.equal((await env.client().post('/api/kiosk/resolve', { key: 'x'.repeat(32) }, { csrf: false })).status, 403);
  // 割当（トラックを省くと最初のトラック。トラック追従・会場モニター）
  const a = await admin.client.put(`${A}/${kiosk.id}/assignment`, { eventId: ev.eventId });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.deepEqual([a.body.assignment.trackSlug, a.body.assignment.mode, a.body.assignment.displayMode], ['main', 'follow_track', 'live']);
  const sid = k.cookie(DID);
  const r1 = await resolve();
  assert.deepEqual(r1.body, {
    assigned: true, deviceId: kiosk.code, label: '控室', slug: 'lt1', eventTitle: 'LT 大会', trackName: 'メイン', programTitle: null,
    target: 'track', mode: 'live', view: '/t/demo/lt1/tr/main/live', dmScale: 1.2,
  });
  assert.equal(k.cookie(DID), sid, '有効なセッションは使い回す');
  // デバイスのセッション: 割り当てたトラックのページ・API は見えて、ほかのトラック・管理・投稿はできない
  assert.equal((await k.get('/t/demo/lt1/tr/main/live')).status, 200);
  assert.equal((await k.get('/t/demo/lt1/tr/sub/live')).status, 404);
  assert.equal((await k.get('/t/demo/lt1/moderation')).status, 404);
  assert.equal((await k.get('/api/t/demo/e/lt1')).status, 200);
  assert.equal((await k.post('/api/livekit/view-token', { programId: ev.programId })).status, 200);
  assert.equal((await k.post('/api/livekit/view-token', { programId: p2 })).status, 404);
  assert.equal((await k.get('/api/t/demo/admin/devices')).status, 404, 'テナント単位のものは見えない');
  const s = await openSocket(env, { [DID]: k.cookie(DID) }, { list: sockets });
  assert.equal((await ask(s, 'event:join', { eventId: ev.eventId })).ok, true);
  assert.equal((await ask(s, 'track:join', { trackId: ev.trackId })).ok, true);
  assert.equal((await ask(s, 'track:join', { trackId: sub })).error.code, 'NOT_FOUND');
  assert.equal((await ask(s, 'program:join', { programId: ev.programId })).me.canPost, false);
  assert.equal((await ask(s, 'comment:create', { programId: ev.programId, body: 'x' })).error.code, 'FORBIDDEN');
  // 大会の中で割当先を変える（大会管理者）→ 画面へ device:assignment、接続は切り直し
  const pushed = waitFor(s, 'device:assignment');
  const ended = waitFor(s, 'session:ended');
  const u = await eventAdmin.client.patch(`/api/t/demo/e/lt1/outputs/${kiosk.id}`, { programId: p2, displayMode: 'display' });
  assert.equal(u.status, 200, JSON.stringify(u.body));
  const got = await pushed;
  assert.deepEqual([got.deviceId, got.assignment.programId, got.assignment.trackSlug], [kiosk.code, p2, 'sub']);
  assert.equal((await ended).reason, 'device_changed');
  const r2 = await resolve();
  assert.deepEqual([r2.body.target, r2.body.mode, r2.body.view, r2.body.programTitle], ['program', 'display', `/t/demo/lt1/p/${p2}/display`, 'サブの演目']);
  assert.equal((await k.get(`/t/demo/lt1/p/${p2}/display`)).status, 200);
  assert.equal((await k.get('/t/demo/lt1/tr/main/live')).status, 404, '前のトラックはもう見えない');
  assert.equal((await member.client.patch(`/api/t/demo/e/lt1/outputs/${kiosk.id}`, { displayMode: 'live' })).status, 403);
  // 文字サイズ倍率の変更は Socket で即時
  const s2 = await openSocket(env, { [DID]: k.cookie(DID) }, { list: sockets });
  const dm = waitFor(s2, 'device:dm-scale');
  await admin.client.patch(`${A}/${kiosk.id}`, { dmScale: 2 });
  assert.deepEqual(await dm, { deviceId: kiosk.code, scale: 2 });
  // 固定した演目をほかのトラックへ移す（大会管理者）→ 割当は演目に付いていき、画面へ知らせて接続を切り直す
  const moved = waitFor(s2, 'device:assignment');
  const movedEnd = waitFor(s2, 'session:ended');
  const mv = await eventAdmin.client.patch(`/api/t/demo/e/lt1/programs/${p2}`, { trackId: ev.trackId });
  assert.equal(mv.status, 200, JSON.stringify(mv.body));
  const ma = await moved;
  assert.deepEqual([ma.deviceId, ma.assignment.programId, ma.assignment.trackSlug], [kiosk.code, p2, 'main']);
  assert.equal((await movedEnd).reason, 'device_changed');
  const s3 = await openSocket(env, { [DID]: k.cookie(DID) }, { list: sockets });
  assert.equal((await ask(s3, 'track:join', { trackId: ev.trackId })).ok, true, '移した先のトラックに入れる');
  // キーの再発行でセッションは失効（Socket も切れる）
  const ended2 = waitFor(s3, 'session:ended');
  await issueKey(kiosk.id);
  assert.ok(await ended2);
  assert.equal((await k.get(`/t/demo/lt1/p/${p2}/display`)).status, 302, 'セッションが失効してログインへ');
  // 割当の解除 → 未割り当て
  assert.deepEqual((await admin.client.delete(`${A}/${kiosk.id}/assignment`)).body, { removed: true });
  const acts = (await auditActions(env)).map((x) => x.action);
  for (const act of ['device.assign', 'device.output', 'device.unassign']) assert.ok(acts.includes(act), act);
});

test('オーバーレイの受け取り: キーで受け、使っているトラックへ出す（位置の指定は位置固定でないトラックだけ）。CORS・?slug= は v1 と同じ', async () => {
  const ov = await create({ kind: 'overlay', name: '送出' });
  const key = (await issueKey(ov.id)).key;
  await admin.client.put(`${A}/${ov.id}/events/${ev.eventId}`);
  const op = await socketOf(env, admin.client, sockets);
  await ask(op, 'event:join', { eventId: ev.eventId });
  await ask(op, 'track:overlay-device', { trackId: ev.trackId, deviceId: ov.id });
  await ask(op, 'track:overlay-device', { trackId: sub, deviceId: ov.id });
  await ask(op, 'track:overlay-lock', { trackId: sub, locked: true });
  await ask(op, 'track:overlay-lock', { trackId: ev.trackId, locked: false });
  await ask(op, 'track:join', { trackId: ev.trackId });
  const push = (body, { query = '', headers = {} } = {}) => fetch(`${env.base}/api/overlay/push${query}`, {
    method: 'POST', headers: { 'content-type': 'image/webp', 'x-device-key': key, ...headers }, body,
  });
  const update = waitFor(op, 'overlay:update', { filter: (x) => x.trackId === ev.trackId && x.hasImage });
  const r = await push(WEBP, { query: '?x=10&y=20&w=30&h=40&slug=whatever', headers: { origin: 'https://obs.example.test' } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  const body = await r.json();
  assert.deepEqual([body.ok, body.tracks], [true, 2]);
  // v1 の形の overlay も付ける。送出先が 2 つなので、位置・大きさ・位置固定は付けない（トラックごとは GET /api/overlay/state）
  assert.deepEqual(body.overlay, { hasImage: true, version: body.version, imageUrl: `/api/overlay/image.webp?v=${body.version}` });
  const ov1 = await update;
  assert.deepEqual([ov1.deviceId, ov1.x, ov1.y, ov1.w, ov1.h], [ov.id, 10, 20, 30, 40]);
  const locked = await one('SELECT overlay_x FROM tracks WHERE id = $1', [sub]);
  assert.equal(locked.overlay_x, 70, '位置固定のトラックは動かさない');
  assert.ok(env.deps.overlayImages.get(ov.id));
  // WebP でない・キー違い・ほかの種類のキー
  assert.equal((await push(Buffer.from('not an image'))).status, 400);
  assert.equal((await fetch(`${env.base}/api/overlay/push`, { method: 'POST', headers: { 'x-device-key': 'x'.repeat(32) }, body: WEBP })).status, 403);
  // 事前確認（プリフライト）
  const pre = await fetch(`${env.base}/api/overlay/push`, { method: 'OPTIONS', headers: { origin: 'https://obs.example.test', 'access-control-request-method': 'POST' } });
  assert.equal(pre.status, 204);
  assert.match(pre.headers.get('access-control-allow-headers'), /X-Device-Key/);
  // どのトラックにも使われていなくても受け付ける
  await ask(op, 'track:overlay-device', { trackId: ev.trackId, deviceId: null });
  await ask(op, 'track:overlay-device', { trackId: sub, deviceId: null });
  const idle = await push(WEBP);
  assert.deepEqual([(await idle.json()).tracks], [0]);
  assert.ok((await one('SELECT last_seen_at FROM devices WHERE id = $1', [ov.id])).last_seen_at);
});

test('オーバーレイの確かめ（2026-12-01 に v1 から戻した）: 送信の応答の overlay（v1 の形）・GET /api/overlay/state・image.webp（送信と同じキーと CORS。自分の画像だけ）', async () => {
  const ov = await create({ kind: 'overlay', name: '送出 2' });
  const key = (await issueKey(ov.id)).key;
  await admin.client.put(`${A}/${ov.id}/events/${ev.eventId}`);
  const op = await socketOf(env, admin.client, sockets);
  await ask(op, 'event:join', { eventId: ev.eventId });
  const get = (path, headers = {}) => fetch(`${env.base}/api/overlay/${path}`, { headers: { 'x-device-key': key, ...headers } });
  const push = (body, query = '') => fetch(`${env.base}/api/overlay/push${query}`, {
    method: 'POST', headers: { 'content-type': 'image/webp', 'x-device-key': key }, body,
  });
  // まだ送っていない: 画像なし（image.webp は 404）・どのトラックにも使われていない
  const st0 = await get('state');
  assert.equal(st0.status, 200);
  assert.equal(st0.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await st0.json(), {
    ok: true, hasImage: false, version: 0, imageUrl: null, tracks: [], overlay: { hasImage: false, version: 0, imageUrl: null },
  });
  assert.equal((await get('image.webp')).status, 404);

  // 送出先が 1 つ（位置固定を外す）: 送信の応答の overlay は v1 と同じ形（そのトラックの位置・大きさ・位置固定と、画像の URL）
  await ask(op, 'track:overlay-device', { trackId: ev.trackId, deviceId: ov.id });
  await ask(op, 'track:overlay-lock', { trackId: ev.trackId, locked: false });
  const mine = Buffer.concat([WEBP, Buffer.from('mine')]); // 前の試験の送出の画像（WEBP）と見分ける
  const r = await push(mine, '?x=5&y=6&w=7&h=8');
  assert.equal(r.status, 200);
  const body = await r.json();
  const overlay = {
    hasImage: true, version: body.version, x: 5, y: 6, w: 7, h: 8, lockGeometry: false, imageUrl: `/api/overlay/image.webp?v=${body.version}`,
  };
  assert.deepEqual(body, { ok: true, version: body.version, tracks: 1, overlay });

  // state: 送出先のトラックごとの位置・大きさ・位置固定（同じ形の overlay も）。CORS は送信と同じ
  const st = await get('state', { origin: 'https://obs.example.test' });
  assert.equal(st.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual(await st.json(), {
    ok: true, hasImage: true, version: body.version, imageUrl: overlay.imageUrl,
    tracks: [{ trackId: ev.trackId, x: 5, y: 6, w: 7, h: 8, lockGeometry: false }], overlay,
  });
  // image.webp: このデバイスの画像（ほかの送出の画像ではない）。同じ版の再取得は 304
  const img = await get('image.webp', { origin: 'https://obs.example.test' });
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/webp');
  assert.equal(img.headers.get('access-control-allow-origin'), '*');
  assert.match(img.headers.get('cache-control'), /private/);
  assert.ok(Buffer.from(await img.arrayBuffer()).equals(mine));
  assert.equal(img.headers.get('etag'), `"ov-${body.version}"`);
  // （fetch は条件付きの要求に Cache-Control: no-cache を足して 304 にさせないので、http で直に聞く）
  const status304 = await new Promise((resolve, reject) => {
    http.get(`${env.base}/api/overlay/image.webp`, { headers: { 'x-device-key': key, 'if-none-match': `"ov-${body.version}"` } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    }).on('error', reject);
  });
  assert.equal(status304, 304);
  // 事前確認（ブラウザから X-Device-Key を付けて読む）
  for (const p of ['state', 'image.webp']) {
    const pre = await fetch(`${env.base}/api/overlay/${p}`, {
      method: 'OPTIONS', headers: { origin: 'https://obs.example.test', 'access-control-request-method': 'GET', 'access-control-request-headers': 'x-device-key' },
    });
    assert.equal(pre.status, 204, p);
    assert.match(pre.headers.get('access-control-allow-methods'), /GET/, p);
    assert.match(pre.headers.get('access-control-allow-headers'), /X-Device-Key/, p);
  }

  // 送出先が 2 つ: 位置・大きさはトラックごと（state の tracks）。送信の応答の overlay には付けない
  await ask(op, 'track:overlay-device', { trackId: sub, deviceId: ov.id });
  const two = await (await push(mine)).json();
  assert.deepEqual([two.tracks, Object.keys(two.overlay)], [2, ['hasImage', 'version', 'imageUrl']]);
  const st2 = await (await get('state')).json();
  assert.deepEqual(st2.tracks.map((t) => t.trackId).sort(), [ev.trackId, sub].sort());
  assert.deepEqual(Object.keys(st2.overlay), ['hasImage', 'version', 'imageUrl']);

  // キーが無い・違う・ほかの種類のキーは 403
  const kioskKey = (await issueKey((await create({ kind: 'kiosk', name: '確かめ用' })).id)).key;
  for (const headers of [{}, { 'x-device-key': 'x'.repeat(32) }, { 'x-device-key': kioskKey }]) {
    for (const p of ['state', 'image.webp']) {
      assert.equal((await fetch(`${env.base}/api/overlay/${p}`, { headers })).status, 403, `${p} ${Object.keys(headers).length ? '違うキー' : 'キーなし'}`);
    }
  }
  // 会場コントロールのクリア → 画像なし（次の送信で戻る）
  await ask(op, 'overlay:clear', { trackId: ev.trackId });
  assert.equal((await (await get('state')).json()).hasImage, false);
  assert.equal((await get('image.webp')).status, 404);
  // 停止したデバイスのキーは使えない
  assert.equal((await admin.client.patch(`${A}/${ov.id}`, { status: 'disabled' })).status, 200);
  assert.equal((await get('state')).status, 403);
  // 片付け（ほかの試験に響かないように）
  await ask(op, 'track:overlay-device', { trackId: ev.trackId, deviceId: null });
  await ask(op, 'track:overlay-device', { trackId: sub, deviceId: null });
});
