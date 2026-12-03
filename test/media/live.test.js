'use strict';

// 中継サーバ: 配信中の判定（Webhook・照合）・配信中の付け替えの禁止・一括プレビューと変換のジョブ。
// 仕様: doc/v2/07_media_servers.md §7〜§9、06 §2.6・§2.7・§4.4（live:status）、v1 の live_sync_spec.md・multiview_spec.md
//   偽の LiveKit（RoomService の Twirp/JSON）に、本物の RoomServiceClient で問い合わせる。
//   v1 の変換プログラム（preview-transcoder/ の制御部分）を、v2 の preview-jobs にそのままつないで確かめる。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser, MEDIA_SECRET } = require('../helpers/flows');
const { socketOf, ask, waitFor, sleep } = require('../helpers/socket');
const { verify, webhookAuth, postWebhook, published, unpublished, fakeLiveKit, addMediaServer } = require('../helpers/media');
const { createLiveState } = require('../../src/media/liveState');
const { createRegistry } = require('../../src/media/registry');

const authnFactory = () => new SoftAuthenticator();
const SECRET2 = 'vm2-livekit-api-secret-abcdefghijklmn';
const sockets = [];
let env;
let lk1;
let lk2;
let tA;
let ev;
let p2;
let vm2;
let kvm;
let admin;
let member;
let sock;

const one = async (text, params) => (await env.su.query(text, params)).rows[0];
const err = (r) => r.body && r.body.error && r.body.error.code;
const sha = (s) => crypto.createHash('sha256').update(s).digest();
const isLive = (id) => env.media.live.statusOf(id).live;
const video = (identity, sid) => ({ identity, tracks: [{ sid, type: 'VIDEO' }] });

test.before(async () => {
  env = await startTestApp({ socket: true, mediaOpts: { syncTimeoutMs: 400, demandTtlMs: 800 } });
  lk1 = await fakeLiveKit({ apiKey: 'key-vm1', secret: MEDIA_SECRET });
  lk2 = await fakeLiveKit({ apiKey: 'key-vm2', secret: SECRET2 });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  await env.su.query('UPDATE media_servers SET api_url = $2 WHERE id = $1', [env.mediaServerId, lk1.url]);
  vm2 = await addMediaServer(env, { name: 'VM2', wsUrl: 'wss://vm2.example.test', apiUrl: lk2.url, apiKey: 'key-vm2', secret: SECRET2, tenantId: tA });
  kvm = (await one(
    "INSERT INTO devices (tenant_id, code, kind, io_class, name, media_server_id) VALUES ($1, 'kvm-1', 'nanokvm', 'input', 'KVM', $2) RETURNING id",
    [tA, vm2],
  )).id;
  await env.su.query('INSERT INTO device_event_bindings (device_id, event_id, tenant_id) VALUES ($1, $2, $3)', [kvm, ev.eventId, tA]);
  await env.su.query("UPDATE programs SET title = '一番目', sort_order = 1 WHERE id = $1", [ev.programId]);
  // 二番目の演目: 演目のサーバは VM1、入力ソースは NanoKVM（ホームは VM2）
  p2 = (await one(
    `INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, sort_order, source_kind, source_device_id)
     VALUES ($1, $2, $3, '二番目', $4, 2, 'device', $5) RETURNING id`,
    [tA, ev.eventId, ev.trackId, env.mediaServerId, kvm],
  )).id;
  await env.media.reload();
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
  sock = await socketOf(env, member.client, sockets);
  await ask(sock, 'event:join', { eventId: ev.eventId });
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
  await lk1?.close();
  await lk2?.close();
});

const statusEvent = (programId, live) => waitFor(sock, 'live:status', { filter: (x) => x.programId === programId && x.live === live });

test('Webhook: 署名を確かめて配信状態へ（live:status・大会の情報の live）。知らない iss・署名違い・本文の改ざんは 401', async () => {
  const pid = ev.programId;
  const on = statusEvent(pid, true);
  assert.equal(await postWebhook(env, published(`lt-${pid}`, `lt-present-${pid}`, 'TR_1')), 200);
  const s = await on;
  assert.ok(s && s.startedAt > 0, 'live:status');
  const detail = await member.client.get('/api/t/demo/e/lt1');
  const prog = detail.body.programs.find((p) => p.id === pid);
  assert.deepEqual([prog.live, prog.startedAt], [true, s.startedAt]);

  // 音声だけ・一括プレビューの部屋・規則外の部屋は数えない
  assert.equal(await postWebhook(env, { event: 'track_published', room: { name: `lt-${p2}` }, participant: { identity: 'x' }, track: { sid: 'TR_a', type: 'AUDIO' } }), 200);
  assert.equal(await postWebhook(env, published(`lt-pv-${ev.trackId}`, 'lt-pv-transcoder', 'TR_pv')), 200);
  assert.equal(await postWebhook(env, published('lobby', 'x', 'TR_x')), 200);
  assert.equal(isLive(p2), false);

  // 知らない iss・署名違い・本文の改ざん・署名なし
  assert.equal(await postWebhook(env, published(`lt-${p2}`, `lt-present-${p2}`, 'TR_9'), { apiKey: 'key-unknown' }), 401);
  assert.equal(await postWebhook(env, published(`lt-${p2}`, `lt-present-${p2}`, 'TR_9'), { secret: 'wrong-secret-0123456789abcdef' }), 401);
  const body = JSON.stringify(published(`lt-${p2}`, `lt-present-${p2}`, 'TR_9'));
  const tampered = await fetch(`${env.base}/api/livekit/webhook`, {
    method: 'POST', headers: { 'content-type': 'application/webhook+json', authorization: webhookAuth(body) }, body: body.replace('TR_9', 'TR_8'),
  });
  assert.equal(tampered.status, 401);
  assert.equal(await postWebhook(env, published(`lt-${p2}`, `lt-present-${p2}`, 'TR_9'), { auth: '' }), 401);
  // 期限切れの署名
  const old = JSON.stringify(published(`lt-${p2}`, `lt-present-${p2}`, 'TR_9'));
  const expired = await fetch(`${env.base}/api/livekit/webhook`, { method: 'POST', headers: { authorization: webhookAuth(old, { expSec: -120 }) }, body: old });
  assert.equal(expired.status, 401);
  assert.equal(isLive(p2), false);

  // 停止・参加者の退出・部屋の終了
  const off = statusEvent(pid, false);
  assert.equal(await postWebhook(env, unpublished(`lt-${pid}`, `lt-present-${pid}`, 'TR_1')), 200);
  assert.ok(await off, '停止の live:status');
  await postWebhook(env, published(`lt-${pid}`, `lt-present-${pid}`, 'TR_2'));
  await postWebhook(env, { event: 'participant_left', room: { name: `lt-${pid}` }, participant: { identity: `lt-present-${pid}` } });
  assert.equal(isLive(pid), false);
  await postWebhook(env, published(`lt-${pid}`, `lt-present-${pid}`, 'TR_3'));
  assert.equal(isLive(pid), true);
  await postWebhook(env, { event: 'room_finished', room: { name: `lt-${pid}` } });
  assert.equal(isLive(pid), false);
});

test('配信中の演目は中継サーバを変えられない（PROGRAM_LIVE）。止まれば変えられる', async () => {
  const pid = ev.programId;
  await postWebhook(env, published(`lt-${pid}`, `lt-present-${pid}`, 'TR_L'));
  const r = await admin.client.patch(`/api/t/demo/e/lt1/programs/${pid}`, { mediaServerId: vm2 });
  assert.deepEqual([r.status, err(r)], [409, 'PROGRAM_LIVE']);
  await postWebhook(env, unpublished(`lt-${pid}`, `lt-present-${pid}`, 'TR_L'));
  assert.equal((await admin.client.patch(`/api/t/demo/e/lt1/programs/${pid}`, { mediaServerId: vm2 })).status, 200);
  assert.equal((await admin.client.patch(`/api/t/demo/e/lt1/programs/${pid}`, { mediaServerId: env.mediaServerId })).status, 200);
});

test('照合: 起動の照合で配信中に戻る（サーバごと）・取りこぼした停止を直す。一括プレビューの部屋・音声だけ・規則外は数えない', async () => {
  const pid = ev.programId;
  lk1.state.rooms = {
    [`lt-${pid}`]: [{ identity: `lt-present-${pid}`, tracks: [{ sid: 'TR_v', type: 'VIDEO' }, { sid: 'TR_au', type: 'AUDIO' }] }],
    [`lt-${p2}`]: [{ identity: 'someone', tracks: [{ sid: 'TR_a2', type: 'AUDIO' }] }],
    [`lt-pv-${ev.trackId}`]: [video('lt-pv-transcoder', 'TR_p')],
    'other-room': [video('x', 'TR_o')],
  };
  lk2.state.rooms = { 'lt-dev-kvm-1': [{ identity: 'lt-dev-kvm-1', tracks: [{ sid: 'TR_k', type: 1 }] }] };
  lk1.state.calls.length = 0;
  const on = statusEvent(pid, true);
  await env.media.sync.syncOnce('startup');
  assert.ok(await on, 'live:status');
  assert.equal(isLive(p2), false);
  assert.equal(env.media.live.deviceStatus('kvm-1').live, true);
  assert.deepEqual(lk1.state.calls.filter((c) => c === 'ListParticipants').length, 2, '一括プレビュー・規則外の部屋は参加者を聞かない');
  assert.deepEqual(env.media.sync.health(env.mediaServerId), { up: true, failures: 0 });
  // 停止の知らせを取りこぼした → 次の照合で直す
  lk1.state.rooms = {};
  const off = statusEvent(pid, false);
  await env.media.sync.syncOnce();
  assert.ok(await off);
});

test('照合に 2 回続けて失敗したサーバは「応答なし」→ 配信中を外す（ほかのサーバは続く）。応答が戻れば照合で戻る', async () => {
  const pid = ev.programId;
  await postWebhook(env, published(`lt-${pid}`, `lt-present-${pid}`, 'TR_u'));
  lk1.state.rooms = { [`lt-${pid}`]: [video(`lt-present-${pid}`, 'TR_u')] };
  lk1.state.fail = true;
  await env.media.sync.syncOnce();
  assert.equal(isLive(pid), true, '1 回目の失敗では変えない');
  assert.deepEqual(env.media.sync.health(env.mediaServerId), { up: true, failures: 1 });
  const off = statusEvent(pid, false);
  await env.media.sync.syncOnce();
  assert.ok(await off, '2 回目で配信中を外す');
  assert.deepEqual(env.media.sync.health(env.mediaServerId), { up: false, failures: 2 });
  assert.equal(env.media.live.deviceStatus('kvm-1').live, true, 'VM2 は影響を受けない');
  assert.deepEqual(env.media.sync.health(vm2), { up: true, failures: 0 });
  // 応答しない（打ち切り）も失敗
  lk1.state.fail = false;
  lk1.state.hang = true;
  const t0 = Date.now();
  await env.media.sync.syncOnce();
  assert.ok(Date.now() - t0 < 3000, `打ち切り（${Date.now() - t0} ms）`);
  assert.equal(env.media.sync.health(env.mediaServerId).failures, 3);
  // 戻る
  lk1.state.hang = false;
  const on = statusEvent(pid, true);
  await env.media.sync.syncOnce();
  assert.ok(await on, '照合で戻る');
  assert.deepEqual(env.media.sync.health(env.mediaServerId), { up: true, failures: 0 });
});

test('一括プレビュー: 変換キーが無ければ 503。タイル（演目順・実効ソース）と NanoKVM、変換キーのある中継サーバごとの接続', async () => {
  assert.deepEqual([(await admin.client.post('/api/livekit/multiview-token', { trackId: ev.trackId })).status], [503]);
  assert.equal(err(await admin.client.post('/api/livekit/multiview-token', { trackId: ev.trackId })), 'PREVIEW_UNCONFIGURED');
  assert.equal((await member.client.post('/api/livekit/multiview-token', { trackId: ev.trackId })).status, 403);
  await env.su.query('UPDATE media_servers SET preview_key_hash = $2 WHERE id = $1', [env.mediaServerId, sha('preview-key-of-vm1-0123456789')]);
  await env.media.reload();
  const r = await admin.client.post('/api/livekit/multiview-token', { trackId: ev.trackId });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.tiles.map((t) => [t.title, t.sourceKind, t.sourceId, t.sourceLabel, t.live, t.preview]), [
    ['一番目', 'screen', ev.programId, '画面共有', true, true],
    ['二番目', 'device', 'dev-kvm-1', 'KVM', true, false],
  ]);
  assert.deepEqual(r.body.devices.map((d) => [d.id, d.sourceId, d.name, d.live, d.preview]), [[kvm, 'dev-kvm-1', 'KVM', true, false]]);
  assert.equal(r.body.ttlSec, 1800);
  assert.deepEqual(r.body.servers.map((s) => [s.url, s.room]), [['wss://webrtc.example.test', `lt-pv-${ev.trackId}`]]);
  const c = verify(r.body.servers[0].token);
  assert.deepEqual([c.video.room, c.video.canSubscribe, c.video.canPublish], [`lt-pv-${ev.trackId}`, true, false]);
  // VM2 にも変換キー → 2 つの中継サーバへつなぐ
  await env.su.query('UPDATE media_servers SET preview_key_hash = $2 WHERE id = $1', [vm2, sha('preview-key-of-vm2-0123456789')]);
  await env.media.reload();
  const r2 = await admin.client.post('/api/livekit/multiview-token', { trackId: ev.trackId });
  assert.deepEqual(r2.body.servers.map((s) => s.url).sort(), ['wss://vm2.example.test', 'wss://webrtc.example.test']);
  verify(r2.body.servers.find((s) => s.url === 'wss://vm2.example.test').token, SECRET2);
  assert.equal(r2.body.tiles[1].preview, true);
});

test('変換のジョブ: キーでサーバが決まり、そのサーバに載っている配信中のソースだけ。需要が切れたら無し。v1 の変換プログラムがそのまま動く', async () => {
  const jobs = async (key) => env.client().post('/api/livekit/preview-jobs', {}, { csrf: false, headers: { authorization: `Bearer ${key}` } });
  await admin.client.post('/api/livekit/multiview-token', { trackId: ev.trackId }); // 需要
  const j1 = await jobs('preview-key-of-vm1-0123456789');
  assert.equal(j1.status, 200);
  assert.deepEqual([j1.body.pollMs, j1.body.video], [2000, { width: 480, height: 270, fps: 10, bitrate: 200000 }]);
  assert.equal(j1.body.jobs.length, 1);
  const job = j1.body.jobs[0];
  assert.deepEqual([job.eventId, job.trackId, job.room.url, job.room.name], [ev.trackId, ev.trackId, 'wss://webrtc.example.test', `lt-pv-${ev.trackId}`]);
  const pub = verify(job.room.token);
  assert.deepEqual([pub.sub, pub.video.room, pub.video.canPublish, pub.video.canSubscribe], ['lt-pv-transcoder', `lt-pv-${ev.trackId}`, true, false]);
  assert.deepEqual(job.sources.map((s) => [s.id, s.room]), [[ev.programId, `lt-${ev.programId}`]], 'VM1 の配信中のソース（二番目は NanoKVM ＝ VM2）');
  const src = verify(job.sources[0].token);
  assert.deepEqual([src.video.hidden, src.video.canSubscribe, src.video.canPublish], [true, true, false]);
  const j2 = await jobs('preview-key-of-vm2-0123456789');
  assert.deepEqual(j2.body.jobs[0].sources.map((s) => s.id), ['dev-kvm-1']);
  assert.equal(j2.body.jobs[0].room.url, 'wss://vm2.example.test');
  verify(j2.body.jobs[0].sources[0].token, SECRET2);
  // 知らないキーは 403、停止中のサーバは 503（v1 の変換プログラムは 403・503 で止まって待つ）
  assert.equal((await jobs('x'.repeat(40))).status, 403);
  assert.equal((await env.client().post('/api/livekit/preview-jobs', {}, { csrf: false })).status, 403);
  await env.su.query("UPDATE media_servers SET status = 'disabled' WHERE id = $1", [vm2]);
  await env.media.reload();
  assert.equal((await jobs('preview-key-of-vm2-0123456789')).status, 503);
  await env.su.query("UPDATE media_servers SET status = 'active' WHERE id = $1", [vm2]);
  await env.media.reload();
  // 需要が切れる（試験は 0.8 秒）
  await sleep(900);
  assert.deepEqual((await jobs('preview-key-of-vm1-0123456789')).body.jobs, []);

  // v1 の変換プログラム（preview-transcoder/src の poller と reconcile）を v2 にそのままつなぐ
  const dir = path.join(__dirname, '..', '..', 'preview-transcoder', 'src');
  const { createPoller } = await import(pathToFileURL(path.join(dir, 'poller.mjs')).href);
  const { createReconciler } = await import(pathToFileURL(path.join(dir, 'reconcile.mjs')).href);
  const outputs = [];
  const media = {
    async openOutput({ url, token, video: v }) {
      const out = { url, token, video: v, sources: [], closed: false };
      out.addSource = async (s) => { out.sources.push(s.id); };
      out.removeSource = async (id) => { out.sources = out.sources.filter((x) => x !== id); };
      out.close = async () => { out.closed = true; };
      outputs.push(out);
      return out;
    },
  };
  const reconciler = createReconciler({ media });
  const poller = createPoller({ ltUrl: env.base, serviceKey: 'preview-key-of-vm1-0123456789', reconciler, fetchImpl: fetch });
  await admin.client.post('/api/livekit/multiview-token', { trackId: ev.trackId });
  assert.equal(await poller.tick(), 2000);
  assert.deepEqual(reconciler.snapshot(), { [ev.trackId]: [ev.programId] });
  assert.deepEqual([outputs[0].url, verify(outputs[0].token).video.room, outputs[0].video.fps], ['wss://webrtc.example.test', `lt-pv-${ev.trackId}`, 10]);
  // 配信が止まればソースを外す
  await postWebhook(env, unpublished(`lt-${ev.programId}`, `lt-present-${ev.programId}`, 'TR_u'));
  await poller.tick();
  assert.deepEqual(reconciler.snapshot(), { [ev.trackId]: [] });
});

test('liveState: 照合の最中に届いた Webhook は古い一覧で消さない・複数のサーバの集計・開始時刻・サーバの状態の破棄', () => {
  let t = 1000;
  const ls = createLiveState({ now: () => t, log: { error() {} } });
  const changes = [];
  ls.onChange((c) => changes.push(c));
  const pid = '11111111-1111-4111-8111-111111111111';
  ls.handleWebhook('A', published(`lt-${pid}`, 'p', 'T1'));
  assert.deepEqual(ls.statusOf(pid), { live: true, startedAt: 1000 });
  // 照合の開始（since=1000）より後の Webhook（t=1500）は、その回の照合で上書きしない
  t = 1500;
  ls.handleWebhook('A', unpublished(`lt-${pid}`, 'p', 'T1'));
  assert.equal(ls.isProgramLive(pid), false);
  ls.reconcile('A', [{ room: `lt-${pid}`, identity: 'p', sid: 'T1' }], 1000);
  assert.equal(ls.isProgramLive(pid), false, '古い一覧で戻さない');
  // 2 台で同じ部屋（付け替えの途中など）: どちらかで出ていれば配信中・開始時刻は早いほう
  t = 2000;
  ls.handleWebhook('A', published(`lt-${pid}`, 'p', 'T2'));
  t = 3000;
  ls.handleWebhook('B', published(`lt-${pid}`, 'p', 'T3'));
  assert.deepEqual(ls.statusOf(pid), { live: true, startedAt: 2000 });
  assert.equal(ls.isRoomLive('B', `lt-${pid}`), true);
  ls.clearServer('A');
  assert.deepEqual(ls.statusOf(pid), { live: true, startedAt: 3000 });
  ls.clearServer('B');
  assert.equal(ls.isProgramLive(pid), false);
  assert.deepEqual(changes.map((c) => [c.kind, c.programId, c.live]), [
    ['program', pid, true], ['program', pid, false], ['program', pid, true], ['program', pid, false],
  ]);
  ls.handleWebhook('A', published('lt-dev-kvm-9', 'lt-dev-kvm-9', 'K'));
  assert.deepEqual([changes.at(-1).kind, changes.at(-1).code, changes.at(-1).live], ['device', 'kvm-9', true]);
});

test('台帳: Secret を復号できないサーバは使わず、記録は 1 回。見つからないときの読み直しは間を空ける', async () => {
  const logs = [];
  let loads = 0;
  let t = 0;
  const rows = [
    { id: 'a', name: 'A', ws_url: 'wss://a', api_url: 'https://a', api_key: 'ka', api_secret_enc: 'ok', status: 'active' },
    { id: 'b', name: 'B', ws_url: 'wss://b', api_url: 'https://b', api_key: 'kb', api_secret_enc: 'bad', status: 'active' },
  ];
  const reg = createRegistry({
    load: async () => { loads += 1; return rows; },
    decrypt: (row) => { if (row.api_secret_enc !== 'ok') throw new Error('x'); return 'secret-a-0123456789'; },
    log: { error: (m) => logs.push(m) },
    now: () => t,
  });
  await reg.reload();
  await reg.reload();
  assert.equal(reg.get('a').usable, true);
  assert.deepEqual([reg.get('b').usable, reg.get('b').ready], [false, false]);
  assert.equal(logs.length, 1, '復号できない記録は 1 回');
  assert.equal(await reg.findByApiKey('nope'), null);
  const n = loads;
  assert.equal(await reg.findByApiKey('nope'), null);
  assert.equal(loads, n, '5 秒以内は読み直さない');
  t = 6000;
  await reg.findByApiKey('nope');
  assert.equal(loads, n + 1);
  // 消えたサーバは知らせる（配信中の扱いを外す）
  const lost = [];
  reg.onChange((c) => lost.push(...c.lost));
  rows.shift();
  await reg.reload();
  assert.deepEqual(lost, ['a']);
});
