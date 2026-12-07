'use strict';

// 「発表者が止めた」の印（2026-12-07。仕様: doc/v2/09_portal_pwa.md §7.17、06 §2.6）。
//   発表ページが「配信停止」を押したことを知らせる（POST /api/livekit/publish-stopped {programId}。権限は配信のトークンと同じ）。
//   LT は、その演目に印を付け（メモリの中だけ）、演目の表現（live:status・program:update・入室の応答・大会の中身・サーバ合成の仕事）に
//   stopped を載せる。次に配信が始まったら消える。画面と合成プログラムは、この印のある演目の最後の絵を残さない。

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask, waitFor } = require('../helpers/socket');
const { postWebhook, published, unpublished, addMediaServer } = require('../helpers/media');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];
const KEY = 'compose-key-0123456789abcdef-0123456789';
const E = '/api/t/demo/e/lt1';
const A = '/api/t/demo/admin/devices';
const T4 = { apiKey: 'key-t4' };
let env;
let tA;
let ev;
let admin;
let member;
let presenter;
let op; // 運営の接続（大会とトラックのルームに入る）
let t4;

const room = () => `lt-${ev.programId}`;
const who = () => `lt-present-${ev.programId}`;
const stop = (client, programId = ev.programId) => client.post('/api/livekit/publish-stopped', { programId });
const stoppedOf = () => env.media.live.statusOf(ev.programId).stopped;
const statusEvent = (filter) => waitFor(op, 'live:status', { filter: (x) => x.programId === ev.programId && filter(x) });
const detail = async () => (await member.client.get(E)).body.programs.find((p) => p.id === ev.programId);
async function jobs(body = {}) {
  const res = await fetch(`${env.base}/api/livekit/compose-jobs`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify(body),
  });
  return res.json();
}
const jobOf = async () => { const r = await jobs(); return { version: r.version, job: r.jobs.find((j) => j.trackId === ev.trackId) }; };

test.before(async () => {
  env = await startTestApp({ socket: true, mediaOpts: { compose: { aliveMs: 400, recheckMs: 100 } } });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
  presenter = await newUser(env, authnFactory, { tenantId: tA, email: 'p@example.com', nickname: '発表者' });
  assert.equal((await admin.client.post(`${E}/programs/${ev.programId}/presenters`, { userId: presenter.userId })).status, 201);
  op = await socketOf(env, admin.client, sockets);
  await ask(op, 'event:join', { eventId: ev.eventId });
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

test('権限: 知らせを送れるのは、その演目を配信できる人（発表者・大会を管理できる人）だけ。CSRF の対象', async () => {
  assert.equal((await member.client.post('/api/livekit/publish-token', { programId: ev.programId })).status, 403);
  assert.equal((await stop(member.client)).status, 403, '配信のトークンと同じ権限');
  assert.equal(stoppedOf(), false);
  assert.equal((await stop(env.client())).status, 401, 'ログインしていない');
  assert.equal((await stop(admin.client, crypto.randomUUID())).status, 404);
  // 別のサイトからの要求（Origin が違う）は断る
  const res = await fetch(`${env.base}/api/livekit/publish-stopped`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example.test', cookie: [...presenter.client.jar].map(([k, v]) => `${k}=${v}`).join('; ') },
    body: JSON.stringify({ programId: ev.programId }),
  });
  assert.equal(res.status, 403);
  assert.equal(stoppedOf(), false);
});

test('印: 知らせで付き、演目の表現（live:status・大会の中身・入室の応答・program:update）に stopped が載る。次に配信が始まったら消える', async () => {
  // 配信中
  let ev1 = statusEvent((x) => x.live === true);
  assert.equal(await postWebhook(env, published(room(), who(), 'TR_1')), 200);
  assert.deepEqual([(await ev1).live, (await ev1).stopped], [true, false]);
  assert.equal((await detail()).stopped, false);
  // 発表者が「配信停止」を押した（切る前に知らせる）: 配信中のまま、印が付く
  ev1 = statusEvent((x) => x.stopped === true);
  const r = await stop(presenter.client);
  assert.deepEqual([r.status, r.body], [200, { ok: true }]);
  assert.deepEqual([(await ev1).live, (await ev1).stopped], [true, true], '配信の状態と同じ知らせ（live:status）で伝える');
  assert.equal(stoppedOf(), true);
  assert.deepEqual([(await detail()).live, (await detail()).stopped], [true, true], '大会の中身');
  // 切れた（映像が外れた）: 印は残る
  ev1 = statusEvent((x) => x.live === false);
  await postWebhook(env, unpublished(room(), who(), 'TR_1'));
  assert.deepEqual([(await ev1).live, (await ev1).stopped], [false, true]);
  // 入室の応答・オンエアの知らせ・演目の知らせにも載る
  const onAir = waitFor(op, 'track:on-air', { filter: (x) => x.trackId === ev.trackId && !!x.program });
  await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
  assert.equal((await onAir).program.stopped, true);
  assert.equal((await ask(op, 'track:join', { trackId: ev.trackId })).onAir.stopped, true);
  assert.equal((await ask(op, 'program:join', { programId: ev.programId })).program.stopped, true);
  const upd = waitFor(op, 'program:update', { filter: (p) => p.id === ev.programId });
  assert.equal((await admin.client.patch(`${E}/programs/${ev.programId}`, { title: '演目（改）' })).status, 200);
  assert.equal((await upd).stopped, true);
  // もう一度知らせても同じ（知らせは重ねて流さない）
  assert.equal((await stop(admin.client)).status, 200);
  // 次に配信が始まった: 印が消える
  ev1 = statusEvent((x) => x.live === true);
  await postWebhook(env, published(room(), who(), 'TR_2'));
  assert.deepEqual([(await ev1).live, (await ev1).stopped], [true, false]);
  assert.equal(stoppedOf(), false);
  assert.equal((await detail()).stopped, false);
  // 止まった知らせ（Webhook）を取りこぼして配信中のままでも、次の送出が始まれば消える
  assert.equal((await stop(presenter.client)).status, 200);
  assert.equal(stoppedOf(), true);
  ev1 = statusEvent((x) => x.live === true && x.stopped === false);
  await postWebhook(env, published(room(), who(), 'TR_2b'));
  assert.ok(await ev1, '印が消えた知らせ');
  assert.equal(stoppedOf(), false);
  await postWebhook(env, unpublished(room(), who(), 'TR_2b'));
  // 知らせなしで切れた（回線断・ブラウザが落ちた）: 印は付かない＝異常の扱い
  ev1 = statusEvent((x) => x.live === false);
  await postWebhook(env, unpublished(room(), who(), 'TR_2'));
  assert.equal((await ev1).stopped, false);
});

test('サーバ合成の仕事: 演目に stopped が載り、版が変わる（合成プログラムへすぐ伝わる）。入力ソースが NanoKVM の間は付けない', async () => {
  // 合成サーバ（T4）にトラックと演目を載せる
  t4 = await addMediaServer(env, { name: 'T4', wsUrl: 'wss://t4.example.test', apiKey: T4.apiKey, tenantId: tA });
  await env.su.query('UPDATE media_servers SET compose_key_hash = $2 WHERE id = $1', [t4, crypto.createHash('sha256').update(KEY).digest()]);
  await env.media.reload();
  assert.equal((await admin.client.patch(`${E}/tracks/${ev.trackId}`, { defaultMediaServerId: t4 })).status, 200);
  assert.equal((await admin.client.patch(`${E}/programs/${ev.programId}`, { mediaServerId: t4 })).status, 200);
  const a = await jobOf();
  assert.equal(a.job.scene.program.stopped, false);
  // 配信が始まっても・止まっても（live）、版は変わらない
  await postWebhook(env, published(room(), who(), 'TR_3'), T4);
  assert.equal((await jobOf()).version, a.version);
  // 発表者が止めた: 待たせている問い合わせが、すぐ返る
  const held = jobs({ since: a.version, waitMs: 5000 });
  const t0 = Date.now();
  assert.equal((await stop(presenter.client)).status, 200);
  const b = await held;
  assert.ok(Date.now() - t0 < 2000, `すぐ返る（${Date.now() - t0} ms）`);
  assert.notEqual(b.version, a.version);
  assert.equal(b.jobs.find((j) => j.trackId === ev.trackId).scene.program.stopped, true);
  await postWebhook(env, unpublished(room(), who(), 'TR_3'), T4);
  assert.equal((await jobOf()).version, b.version);
  // 入力ソースを NanoKVM にした: 画面共有の印は、NanoKVM の映像には関係ない
  const kvm = (await admin.client.post(A, { kind: 'nanokvm', name: 'KVM', mediaServerId: t4 })).body.device;
  assert.equal((await admin.client.put(`${A}/${kvm.id}/events/${ev.eventId}`)).status, 201);
  assert.ok(!(await ask(op, 'program:set-source', { programId: ev.programId, kind: 'device', deviceId: kvm.id })).error);
  const c = await jobOf();
  assert.deepEqual([c.job.scene.program.sourceKind, c.job.scene.program.stopped], ['device', false]);
  assert.ok(!(await ask(op, 'program:set-source', { programId: ev.programId, kind: 'screen' })).error);
  assert.equal((await jobOf()).job.scene.program.stopped, true);
  // 次に配信が始まった: 印が消え、版が変わる
  const d0 = await jobOf();
  const again = jobs({ since: d0.version, waitMs: 5000 });
  await postWebhook(env, published(room(), who(), 'TR_4'), T4);
  const d = await again;
  assert.notEqual(d.version, d0.version);
  assert.equal(d.jobs.find((j) => j.trackId === ev.trackId).scene.program.stopped, false);
});
