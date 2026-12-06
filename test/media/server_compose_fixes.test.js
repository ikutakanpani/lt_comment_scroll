'use strict';

// サーバ合成（16）の、2026-12-06 の点検で直した点（サーバ側）。
//   LT の起動の直後の扱い・相手が居なくなった問い合わせ・終わった大会と NanoKVM のホーム・合成プログラムの報告（stats）の確かめ・
//   同じキーで複数動いているときの印・確かめ直しをまとめる・まとめて移すときの目安の警告・合成キーを替えたときに前の合成プログラムを外す。

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask, waitFor } = require('../helpers/socket');
const { claimsOf, postWebhook, published, unpublished, addMediaServer, fakeLiveKit } = require('../helpers/media');

const authnFactory = () => new SoftAuthenticator();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sockets = [];
const KEY = 'compose-key-0123456789abcdef-0123456789';
const E = '/api/t/demo/e/lt1';
const A = '/api/t/demo/admin/devices';
const T4 = { apiKey: 'key-t4' };
const BOOT_GRACE_MS = 1500;
let env;
let lk; // T4 の偽の LiveKit（管理の API）
let tA;
let ev;
let admin;
let member;
let sysadmin;
let t4;
let op;
let viewer;
const outRoom = () => `lt-out-${ev.trackId}`;
const composeId = () => `lt-compose-${ev.trackId}`;

async function jobs(body = {}, { key = KEY, signal } = {}) {
  const res = await fetch(`${env.base}/api/livekit/compose-jobs`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body), signal,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function until(fn, { ms = 3000, msg = '条件' } = {}) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`${msg}が満たされません`);
    await sleep(20);
  }
}
const sysRow = async () => (await sysadmin.client.get('/api/sys/media-servers')).body.mediaServers.find((s) => s.id === t4);

test.before(async () => {
  env = await startTestApp({ socket: true, mediaOpts: { compose: { aliveMs: 400, recheckMs: 100, bootGraceMs: BOOT_GRACE_MS } } });
  lk = await fakeLiveKit({ apiKey: T4.apiKey });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
  sysadmin = await newUser(env, authnFactory, { tenantId: tA, email: 'sys@example.com', nickname: 'サーバ管理者' });
  await env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [sysadmin.userId]);
  // 2 台目（T4）は合成サーバ。トラックと演目を T4 に載せ、演者 PIP を使う（演者映像の部屋も仕事に入る）
  t4 = await addMediaServer(env, { name: 'T4', wsUrl: 'wss://t4.example.test', apiUrl: lk.url, apiKey: T4.apiKey, tenantId: tA });
  await env.su.query('UPDATE media_servers SET compose_key_hash = $2 WHERE id = $1', [t4, crypto.createHash('sha256').update(KEY).digest()]);
  await env.media.reload();
  assert.equal((await admin.client.patch(`${E}/tracks/${ev.trackId}`, { defaultMediaServerId: t4, cameraPip: true })).status, 200);
  assert.equal((await admin.client.patch(`${E}/programs/${ev.programId}`, { mediaServerId: t4 })).status, 200);
  op = await socketOf(env, admin.client, sockets);
  viewer = await socketOf(env, member.client, sockets);
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
  await lk?.close();
});

test('LT の起動の直後: まだ聞いてきていない合成サーバも、しばらくは応答ありとみなす（完成映像が出ていれば、サーバ合成を続ける）。聞いてこないまま過ぎたら端末合成へ', async () => {
  // 起動し直した直後の状態にする（この試験の準備に時間がかかるので、みなしの時間を数え直す）。合成プログラムはまだ 1 度も聞いていない
  env.media.compose.stop();
  env.media.compose.start();
  const t0 = Date.now();
  // 起動のときに仕事を組み立てておく（問い合わせを待たない）
  await until(() => env.media.compose.serverStatus(t4).jobs === 1, { msg: '起動のときの仕事の組み立て' });
  // 照合・Webhook で完成映像の部屋が見つかった → すぐサーバ合成
  assert.equal(await postWebhook(env, published(outRoom(), composeId(), 'TR_boot'), T4), 200);
  await until(() => env.media.compose.isActive(ev.trackId), { msg: '起動の直後のサーバ合成' });
  assert.ok(Date.now() - t0 < BOOT_GRACE_MS);
  assert.deepEqual((await ask(viewer, 'track:join', { trackId: ev.trackId })).track.compose, { server: true, active: true });
  assert.equal((await member.client.post('/api/livekit/view-token', { trackId: ev.trackId, kind: 'stage' })).status, 200);
  // サーバ管理の「応答あり」は、実際に聞いてきたかどうか（みなしは入れない）
  assert.equal(env.media.compose.serverStatus(t4).alive, false);
  // 聞いてこないまま、みなしの時間が過ぎた → 端末合成へ
  const off = await waitFor(viewer, 'track:compose', { ms: BOOT_GRACE_MS + 1500, filter: (x) => x.trackId === ev.trackId && x.active === false });
  assert.ok(off, '知らせ track:compose {active: false}');
  assert.ok(Date.now() - t0 >= BOOT_GRACE_MS - 50, `みなしの時間の前に戻った（${Date.now() - t0} ms）`);
  // 聞いてくれば、ふつうの判定に戻る（完成映像は出たまま）
  assert.equal((await jobs()).status, 200);
  await until(() => env.media.compose.isActive(ev.trackId), { msg: '問い合わせの後のサーバ合成' });
});

test('相手が応答の前に居なくなった問い合わせは、待ちをすぐ解く（「待たせている」に数え続けない。応答なしになるのは、そこから aliveMs 後）', async () => {
  const version = (await jobs()).body.version;
  assert.equal(env.media.compose.isActive(ev.trackId), true);
  // 待たされている問い合わせ（3 秒）を、150 ms で捨てる（合成プログラムが落ちた）。完成映像の部屋は出たまま
  const ctrl = new AbortController();
  const t0 = Date.now();
  const last = jobs({ since: version, waitMs: 3000 }, { signal: ctrl.signal }).catch(() => null);
  await sleep(150);
  assert.equal(env.media.compose.serverStatus(t4).waiting, 1);
  ctrl.abort();
  await last;
  await until(() => env.media.compose.serverStatus(t4).waiting === 0, { ms: 500, msg: '待ちを解く' });
  await until(() => !env.media.compose.isActive(ev.trackId), { ms: 1500, msg: '端末合成へ戻る' });
  assert.ok(Date.now() - t0 < 1700, `waitMs（3 秒）を待たずに戻る（${Date.now() - t0} ms）`);
  await postWebhook(env, unpublished(outRoom(), composeId(), 'TR_boot'), T4);
});

test('終わった大会（archived）の合成トラックで使われているだけの NanoKVM は、ホームを変えられる（開催前・開催中の大会は、今までどおり断る）', async () => {
  const old = await seedEvent(env, tA, { slug: 'old', title: '前の大会' });
  const E2 = '/api/t/demo/e/old';
  assert.equal((await admin.client.patch(`${E2}/tracks/${old.trackId}`, { defaultMediaServerId: t4 })).status, 200);
  assert.equal((await admin.client.patch(`${E2}/programs/${old.programId}`, { mediaServerId: t4 })).status, 200);
  const kvm = (await admin.client.post(A, { kind: 'nanokvm', name: '前の大会の KVM', mediaServerId: t4 })).body.device;
  assert.equal((await admin.client.put(`${A}/${kvm.id}/events/${old.eventId}`)).status, 201);
  const s = await ask(op, 'program:set-source', { programId: old.programId, kind: 'device', deviceId: kvm.id });
  assert.ok(!s.error, JSON.stringify(s.error));
  assert.equal((await admin.client.patch(`${A}/${kvm.id}`, { mediaServerId: env.mediaServerId })).status, 409, '開催中の大会で使われている間は断る');
  await env.su.query("UPDATE events SET status = 'archived' WHERE id = $1", [old.eventId]);
  assert.equal((await admin.client.patch(`${A}/${kvm.id}`, { mediaServerId: env.mediaServerId })).status, 200);
});

test('合成プログラムの報告（stats）: 形を確かめて覚える（トラックの ID・決まった数値・短い文字列だけ）。サーバ管理の一覧に、仕事のトラックごとの fps と最後のエラーを出す', async () => {
  const r = await jobs({
    stats: [
      { trackId: ev.trackId.toUpperCase(), fps: 29.64, dropped: 3, restarts: 1, upSec: 12.5, main: '1920x1080', lastError: `符号化\u0000の\nエラー${'x'.repeat(500)}`, extra: { a: 1 } },
      { trackId: 'not-a-uuid', fps: 30 },
      'junk',
      null,
      { trackId: crypto.randomUUID(), fps: -1, dropped: 'たくさん', lastError: 42, main: { w: 1 } },
    ],
  });
  assert.equal(r.status, 200);
  const st = env.media.compose.serverStatus(t4).stats;
  assert.equal(st.length, 2, '形の違う要素は捨てる');
  assert.deepEqual(Object.keys(st[0]).sort(), ['dropped', 'fps', 'lastError', 'main', 'restarts', 'trackId', 'upSec']);
  assert.deepEqual([st[0].trackId, st[0].fps, st[0].dropped, st[0].restarts, st[0].upSec, st[0].main], [ev.trackId, 29.6, 3, 1, 12.5, '1920x1080']);
  assert.equal([...st[0].lastError].length, 200, '長さを切る');
  assert.ok(st[0].lastError.startsWith('符号化 の エラー'), '制御文字は空白にする');
  assert.deepEqual([st[1].fps, st[1].dropped, st[1].lastError, st[1].main], [null, null, null, null], '範囲の外・形の違う値は null');
  // サーバ管理の一覧
  const c = (await sysRow()).state.compose;
  assert.deepEqual([c.alive, c.jobs, c.multiple], [true, 1, false]);
  assert.deepEqual(c.tracks.map((t) => [t.trackId, t.label, t.fps]), [[ev.trackId, 'LT 大会 ／ メイン', 29.6]]);
  assert.equal(c.tracks[0].lastError, st[0].lastError);
  // 配列でない報告は、前の報告を消さない
  await jobs({ stats: 'x' });
  assert.equal(env.media.compose.serverStatus(t4).stats.length, 2);
});

test('同じ合成キーで合成プログラムが複数動いている（問い合わせが続けて重なる）と、サーバ管理の一覧に印が出る。1 度重なっただけでは出ない', async () => {
  const version = (await jobs()).body.version;
  // 1 度だけ重なる（合成プログラムの起動し直しの前後）
  let held = jobs({ since: version, waitMs: 300 });
  await sleep(30);
  await jobs({ since: version, waitMs: 50 });
  await held;
  await jobs({ since: version, waitMs: 20 }); // 重ならない問い合わせで、数え直し
  assert.equal((await sysRow()).state.compose.multiple, false);
  // 続けて重なる（2 つ目の合成プログラムが聞き続けている）
  held = jobs({ since: version, waitMs: 800 });
  await sleep(30);
  for (let i = 0; i < 3; i += 1) await jobs({ since: version, waitMs: 20 });
  assert.equal((await sysRow()).state.compose.multiple, true);
  await held;
});

test('確かめ直し: 積んだがまだ始まっていないものがあれば、重ねて積まない', async () => {
  const a = env.media.compose.refresh();
  const b = env.media.compose.refresh();
  assert.equal(a, b);
  await a;
  const c = env.media.compose.refresh();
  assert.notEqual(c, a, '始まった後は、新しく積む');
  await c;
});

test('トラックの演目をまとめて移す（movePrograms）ときも、移した先の同時配信の目安の警告を返す（07 §3.1）', async () => {
  await env.su.query('UPDATE media_servers SET max_live_programs = 1 WHERE id = $1', [t4]);
  await env.media.reload();
  const tr = (await admin.client.post(`${E}/tracks`, { name: 'サブ', slug: 'sub' })).body.track;
  assert.equal((await admin.client.patch(`${E}/tracks/${tr.id}`, { defaultMediaServerId: env.mediaServerId })).status, 200);
  assert.equal((await admin.client.post(`${E}/programs`, { trackId: tr.id, title: '一番手' })).status, 201);
  const r = await admin.client.patch(`${E}/tracks/${tr.id}`, { defaultMediaServerId: t4, movePrograms: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.moved, 1);
  assert.deepEqual(r.body.warnings.map((w) => [w.code, w.mediaServerId, w.planned, w.max]), [['MEDIA_SERVER_BUSY', t4, 2, 1]]);
  // 移すものが無ければ、警告も無い
  const again = await admin.client.patch(`${E}/tracks/${tr.id}`, { defaultMediaServerId: t4, movePrograms: true });
  assert.deepEqual([again.body.moved, again.body.warnings], [0, []]);
});

test('合成キーを発行し直す・消す: 前の合成プログラムを、いまの仕事の部屋から外す。前のキーのトークンでの入り直しも外す。中継サーバに届かなくても、キーの操作は成功する', async () => {
  const before = (await jobs()).body.jobs.find((j) => j.trackId === ev.trackId);
  assert.ok(before && before.inputs.camera, '仕事（演目の映像・演者映像）');
  const oldMeta = claimsOf(before.output.token).metadata;
  assert.ok(JSON.parse(oldMeta).keyGen, 'トークンに合成キーの世代が入っている');
  assert.equal(claimsOf(before.inputs.program.token).metadata, oldMeta);
  assert.ok(!oldMeta.includes(KEY));
  lk.state.removed.length = 0; // 前の試験（NanoKVM のホームの付け替え）の分
  // 発行し直す → 完成映像の部屋の送出・元の映像の部屋の受信（見えない参加者）を外しに行く
  const issued = await sysadmin.client.post(`/api/sys/media-servers/${t4}/compose-key`);
  assert.equal(issued.status, 200);
  await until(() => lk.state.removed.length >= 3, { msg: '前の合成プログラムを外す' });
  await env.media.compose.cutsSettled();
  assert.deepEqual(lk.state.removed.map((x) => x.join(' ')).sort(), [
    `${outRoom()} ${composeId()}`,
    `lt-${ev.programId} ${composeId()}-in`,
    `lt-cam-${ev.trackId} ${composeId()}-cam`,
  ].sort());
  assert.equal((await jobs()).status, 403, '前のキーは使えない');
  // 前のキーで受け取ったトークン（世代が古い）で入り直した参加者は、入室の知らせで外す
  const joined = async (room, identity, metadata) => {
    lk.state.rooms[room] = [{ identity, ...(metadata === undefined ? {} : { metadata }), tracks: [] }];
    lk.state.removed.length = 0;
    assert.equal(await postWebhook(env, {
      event: 'participant_joined', room: { name: room }, participant: { sid: 'PA_c', identity, ...(metadata === undefined ? {} : { metadata }) },
    }, T4), 200);
    await env.media.joinChecksSettled();
    return lk.state.removed.map((x) => x.join(' '));
  };
  assert.deepEqual(await joined(outRoom(), composeId(), oldMeta), [`${outRoom()} ${composeId()}`]);
  assert.deepEqual(await joined(`lt-${ev.programId}`, `${composeId()}-in`, oldMeta), [`lt-${ev.programId} ${composeId()}-in`]);
  // 今のキーのトークンは残す。世代の無いトークン（この確かめを入れる前のもの）と、視聴の参加者も残す
  const now = (await jobs({}, { key: issued.body.composeKey })).body.jobs.find((j) => j.trackId === ev.trackId);
  const newMeta = claimsOf(now.output.token).metadata;
  assert.notEqual(newMeta, oldMeta);
  assert.deepEqual(await joined(outRoom(), composeId(), newMeta), []);
  assert.deepEqual(await joined(outRoom(), composeId(), undefined), []);
  assert.deepEqual(await joined(outRoom(), 'lt-view-abc', oldMeta), []);
  // 中継サーバに届かない間でも、キーを消せる（外すのは、できる範囲で）
  lk.state.fail = true;
  lk.state.removed.length = 0;
  assert.equal((await sysadmin.client.delete(`/api/sys/media-servers/${t4}/compose-key`)).status, 200);
  await sleep(200);
  await env.media.compose.cutsSettled();
  assert.deepEqual(lk.state.removed, []);
  assert.equal((await jobs({}, { key: issued.body.composeKey })).status, 403);
  // 消した後は、世代つきのトークンでの入り直しはすべて外す
  lk.state.fail = false;
  assert.deepEqual(await joined(outRoom(), composeId(), newMeta), [`${outRoom()} ${composeId()}`]);
});
