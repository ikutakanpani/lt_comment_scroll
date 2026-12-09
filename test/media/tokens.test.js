'use strict';

// 中継サーバ: トークンの API（発表・視聴・プレビュー・NanoKVM）・入力デバイスの配信状態・変換キーの発行。
// 仕様: doc/v2/06_api_realtime.md §2.6・§2.7・§2.8、07_media_servers.md §2・§4〜§6・§14、08 §6・§8

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { AccessToken, TokenVerifier } = require('livekit-server-sdk');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser, MEDIA_SECRET } = require('../helpers/flows');
const { verify, claimsOf, addMediaServer, postWebhook, published } = require('../helpers/media');
const { until } = require('../helpers/ui');
const tokens = require('../../src/media/tokens');

const authnFactory = () => new SoftAuthenticator();
const SECRET2 = 'vm2-livekit-api-secret-abcdefghijklmn';
const KVM_KEY = crypto.randomBytes(24).toString('base64url');
const OV_KEY = crypto.randomBytes(24).toString('base64url');
let env;
let tA;
let ev;
let vm2;
let kvm;
let kvm2;
let admin;
let presenter;
let member;
let sysAdmin;
let otherProgram;

const one = async (text, params) => (await env.su.query(text, params)).rows[0];
const sha = (s) => crypto.createHash('sha256').update(s).digest();
const err = (r) => r.body && r.body.error && r.body.error.code;

test.before(async () => {
  env = await startTestApp();
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  vm2 = await addMediaServer(env, { name: 'VM2', wsUrl: 'wss://vm2.example.test', apiKey: 'key-vm2', secret: SECRET2, tenantId: tA });
  // NanoKVM（ホームは VM2）を大会に括り付ける。もう 1 台は括り付けない
  kvm = (await one(
    "INSERT INTO devices (tenant_id, code, kind, io_class, name, media_server_id, key_hash) VALUES ($1, 'kvm-1', 'nanokvm', 'input', 'KVM 一号', $2, $3) RETURNING id",
    [tA, vm2, sha(KVM_KEY)],
  )).id;
  kvm2 = (await one(
    "INSERT INTO devices (tenant_id, code, kind, io_class, name, media_server_id) VALUES ($1, 'kvm-2', 'nanokvm', 'input', 'KVM 二号', $2) RETURNING id",
    [tA, vm2],
  )).id;
  const ov = (await one(
    "INSERT INTO devices (tenant_id, code, kind, io_class, name, key_hash) VALUES ($1, 'ov-1', 'overlay', 'input', 'PIP', $2) RETURNING id",
    [tA, sha(OV_KEY)],
  )).id;
  for (const d of [kvm, ov]) await env.su.query('INSERT INTO device_event_bindings (device_id, event_id, tenant_id) VALUES ($1, $2, $3)', [d, ev.eventId, tA]);
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  presenter = await newUser(env, authnFactory, { tenantId: tA, email: 'p@example.com', nickname: '発表者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role, event_id, program_id) VALUES ($1, $2, 'presenter', $3, $4)",
    [tA, presenter.userId, ev.eventId, ev.programId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
  sysAdmin = await newUser(env, authnFactory, { tenantId: tA, email: 'root@example.com', nickname: 'サーバ管理者' });
  await env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [sysAdmin.userId]);
  const tB = await seedTenant(env, 'other', 'Other');
  otherProgram = (await seedEvent(env, tB, { slug: 'b1' })).programId;
});
test.after(async () => {
  await env?.stop();
});

test('トークンの形: livekit-server-sdk の検証に通り、SDK の AccessToken と同じ中身（権限・名前・期限）', async () => {
  const server = env.media.registry.get(env.mediaServerId);
  const mine = tokens.publishToken(server, ev.programId, '題名');
  const claims = await new TokenVerifier('key-vm1', MEDIA_SECRET).verify(mine);
  assert.deepEqual(claims.video, { roomJoin: true, room: `lt-${ev.programId}`, canPublish: true, canSubscribe: false, canPublishData: false });
  assert.equal(claims.sub, `lt-present-${ev.programId}`);
  assert.equal(claims.exp - claims.nbf, 6 * 3600);
  // SDK の AccessToken で同じものを作って比べる（時刻以外）
  const at = new AccessToken('key-vm1', MEDIA_SECRET, { identity: `lt-present-${ev.programId}`, ttl: 6 * 3600, name: '題名' });
  at.addGrant({ roomJoin: true, room: `lt-${ev.programId}`, canPublish: true, canSubscribe: false, canPublishData: false });
  const sdk = claimsOf(await at.toJwt());
  const strip = (c) => ({ ...c, nbf: undefined, exp: undefined });
  assert.deepEqual(strip(claimsOf(mine)), strip(sdk));
  // 秘密を JSON・列挙に出さない
  assert.ok(!JSON.stringify(server).includes(MEDIA_SECRET));
  assert.ok(!Object.keys(server).includes('secret'));
});

test('publish-token: 発表者・大会管理者に演目の中継サーバのトークン。聴講者は 403、ほかのテナントは 404。画質は大会 → テナント', async () => {
  const r = await presenter.client.post('/api/livekit/publish-token', { programId: ev.programId });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual({ ...r.body, token: undefined }, {
    url: 'wss://webrtc.example.test', token: undefined, room: `lt-${ev.programId}`, roomId: ev.programId,
    publishAudio: false, streamQuality: 'standard', composed: false,
  });
  const c = verify(r.body.token);
  assert.equal(c.iss, 'key-vm1');
  assert.equal(c.sub, `lt-present-${ev.programId}`);
  assert.equal(c.name, '演目');
  assert.deepEqual([c.video.canPublish, c.video.canSubscribe], [true, false]);
  assert.equal((await admin.client.post('/api/livekit/publish-token', { programId: ev.programId })).status, 200);
  // 画質: テナント → 大会の上書き
  await env.su.query(`UPDATE tenants SET settings = '{"streamQuality":"lite"}' WHERE id = $1`, [tA]);
  assert.equal((await presenter.client.post('/api/livekit/publish-token', { programId: ev.programId })).body.streamQuality, 'lite');
  await env.su.query(`UPDATE events SET settings = '{"streamQuality":"high"}' WHERE id = $1`, [ev.eventId]);
  assert.equal((await presenter.client.post('/api/livekit/publish-token', { programId: ev.programId })).body.streamQuality, 'high');
  await env.su.query("UPDATE tenants SET settings = '{}' WHERE id = $1", [tA]);
  await env.su.query("UPDATE events SET settings = '{}' WHERE id = $1", [ev.eventId]);
  // 互換モードの受け口（中継サーバにある場合だけ）
  await env.su.query("UPDATE media_servers SET fallback_url = 'wss://sidecar.example.test' WHERE id = $1", [env.mediaServerId]);
  await env.media.reload();
  assert.equal((await presenter.client.post('/api/livekit/publish-token', { programId: ev.programId })).body.fallbackUrl, 'wss://sidecar.example.test');
  await env.su.query('UPDATE media_servers SET fallback_url = NULL WHERE id = $1', [env.mediaServerId]);
  await env.media.reload();
  // 権限・見えないもの
  const m = await member.client.post('/api/livekit/publish-token', { programId: ev.programId });
  assert.deepEqual([m.status, err(m)], [403, 'FORBIDDEN']);
  assert.equal((await admin.client.post('/api/livekit/publish-token', { programId: otherProgram })).status, 404);
  assert.equal((await admin.client.post('/api/livekit/publish-token', { programId: 'nope' })).status, 404);
  assert.equal((await env.client().post('/api/livekit/publish-token', { programId: ev.programId })).status, 401);
  // 画面向けの API は CSRF の対象（X-LTCS・Origin が無ければ断る）
  assert.equal((await presenter.client.post('/api/livekit/publish-token', { programId: ev.programId }, { csrf: false })).status, 403);
});

test('publish-token の composed: 合成のトラックかどうか（合成のときだけ、発表ページで送出コーデックを選べる。09 §2.10）', async () => {
  // 合成キーの無い中継サーバ: 合成でない
  assert.equal((await presenter.client.post('/api/livekit/publish-token', { programId: ev.programId })).body.composed, false);
  // 合成キーを発行すると、そのトラックは合成になる
  await env.su.query('UPDATE media_servers SET compose_key_hash = $1 WHERE id = $2', [crypto.randomBytes(32), env.mediaServerId]);
  await env.media.reload();
  try {
    assert.equal((await presenter.client.post('/api/livekit/publish-token', { programId: ev.programId })).body.composed, true);
  } finally {
    await env.su.query('UPDATE media_servers SET compose_key_hash = NULL WHERE id = $1', [env.mediaServerId]);
    await env.media.reload();
  }
});

test('view-token: 実効ソース（画面共有 → 演目のサーバ、NanoKVM → ホームのサーバ）。トラック指定はオンエア、待機は programId: null', async () => {
  const screen = await member.client.post('/api/livekit/view-token', { programId: ev.programId });
  assert.equal(screen.status, 200, JSON.stringify(screen.body));
  assert.deepEqual({ ...screen.body, token: undefined }, {
    programId: ev.programId, url: 'wss://webrtc.example.test', token: undefined, room: `lt-${ev.programId}`, sourceId: ev.programId, sourceKind: 'screen',
  });
  const c = verify(screen.body.token);
  assert.deepEqual([c.video.canPublish, c.video.canSubscribe, c.video.room], [false, true, `lt-${ev.programId}`]);
  assert.match(c.sub, /^lt-view-/);
  assert.equal(c.exp - c.nbf, 3600);

  // 入力ソースを NanoKVM へ → ホーム（VM2）の部屋・VM2 の鍵
  await env.su.query("UPDATE programs SET source_kind = 'device', source_device_id = $2 WHERE id = $1", [ev.programId, kvm]);
  const dev = await member.client.post('/api/livekit/view-token', { programId: ev.programId });
  assert.deepEqual([dev.body.url, dev.body.room, dev.body.sourceId, dev.body.sourceKind], ['wss://vm2.example.test', 'lt-dev-kvm-1', 'dev-kvm-1', 'device']);
  assert.equal(verify(dev.body.token, SECRET2).iss, 'key-vm2');
  assert.throws(() => verify(dev.body.token), /署名/);
  // NanoKVM が無効なら画面共有に戻す（v1 と同じ）
  await env.su.query("UPDATE devices SET status = 'disabled' WHERE id = $1", [kvm]);
  assert.equal((await member.client.post('/api/livekit/view-token', { programId: ev.programId })).body.room, `lt-${ev.programId}`);
  await env.su.query("UPDATE devices SET status = 'active' WHERE id = $1", [kvm]);

  // トラック: 待機 → オンエア
  const idle = await member.client.post('/api/livekit/view-token', { trackId: ev.trackId });
  assert.deepEqual([idle.status, idle.body], [200, { programId: null }]);
  await env.su.query('UPDATE tracks SET on_air_program_id = $2 WHERE id = $1', [ev.trackId, ev.programId]);
  const onAir = await member.client.post('/api/livekit/view-token', { trackId: ev.trackId });
  assert.deepEqual([onAir.body.programId, onAir.body.room], [ev.programId, 'lt-dev-kvm-1']);
  await env.su.query('UPDATE tracks SET on_air_program_id = NULL WHERE id = $1', [ev.trackId]);
  await env.su.query("UPDATE programs SET source_kind = 'screen', source_device_id = NULL WHERE id = $1", [ev.programId]);

  // 下書きの大会は聴講者に見えない（404）。管理者は見える
  await env.su.query("UPDATE events SET status = 'draft' WHERE id = $1", [ev.eventId]);
  assert.equal((await member.client.post('/api/livekit/view-token', { programId: ev.programId })).status, 404);
  assert.equal((await admin.client.post('/api/livekit/view-token', { programId: ev.programId })).status, 200);
  await env.su.query("UPDATE events SET status = 'published' WHERE id = $1", [ev.eventId]);
  assert.equal((await member.client.post('/api/livekit/view-token', { programId: otherProgram })).status, 404);
  assert.equal((await member.client.post('/api/livekit/view-token', { trackId: 'x' })).status, 404);
});

test('preview-token: 進行の権限。演目は実効ソース、NanoKVM はトラックの大会に括り付けたものだけ（短い期限）', async () => {
  assert.equal((await member.client.post('/api/livekit/preview-token', { programId: ev.programId })).status, 403);
  const p = await admin.client.post('/api/livekit/preview-token', { programId: ev.programId });
  assert.equal(p.status, 200);
  assert.deepEqual([p.body.room, p.body.sourceKind], [`lt-${ev.programId}`, 'screen']);
  const c = verify(p.body.token);
  assert.deepEqual([c.video.canSubscribe, c.video.canPublish, c.exp - c.nbf], [true, false, 1800]);
  const d = await admin.client.post('/api/livekit/preview-token', { deviceId: kvm, trackId: ev.trackId });
  assert.deepEqual([d.status, d.body.url, d.body.room, d.body.sourceId], [200, 'wss://vm2.example.test', 'lt-dev-kvm-1', 'dev-kvm-1']);
  verify(d.body.token, SECRET2);
  // 括り付けていない NanoKVM・トラックの指定が無い・NanoKVM でない
  assert.equal((await admin.client.post('/api/livekit/preview-token', { deviceId: kvm2, trackId: ev.trackId })).status, 404);
  assert.equal((await admin.client.post('/api/livekit/preview-token', { deviceId: kvm })).status, 404);
  assert.equal((await member.client.post('/api/livekit/preview-token', { deviceId: kvm, trackId: ev.trackId })).status, 403);
});

test('preview-token {programId, kind: "screen"}: 入力ソースが NanoKVM の演目でも、演目の画面共有の部屋（会場コントロールの行のプレビュー。v1 と同じ）', async () => {
  await env.su.query("UPDATE programs SET source_kind = 'device', source_device_id = $2 WHERE id = $1", [ev.programId, kvm]);
  try {
    // 指定なしは実効ソース（NanoKVM のホームの VM2。オーバーレイ編集）
    const eff = await admin.client.post('/api/livekit/preview-token', { programId: ev.programId });
    assert.deepEqual([eff.status, eff.body.room, eff.body.sourceKind], [200, 'lt-dev-kvm-1', 'device']);
    // 画面共有: 演目の中継サーバ（VM1）の lt-<演目>。受信だけ・短い期限
    const scr = await admin.client.post('/api/livekit/preview-token', { programId: ev.programId, kind: 'screen' });
    assert.equal(scr.status, 200, JSON.stringify(scr.body));
    assert.deepEqual({ ...scr.body, token: undefined }, {
      url: 'wss://webrtc.example.test', token: undefined, room: `lt-${ev.programId}`, sourceId: ev.programId, sourceKind: 'screen',
    });
    const c = verify(scr.body.token);
    assert.deepEqual([c.video.room, c.video.canSubscribe, c.video.canPublish, c.exp - c.nbf], [`lt-${ev.programId}`, true, false, 1800]);
    assert.match(c.sub, /^lt-view-/);
    // 権限は今までと同じ（進行）。見えない演目は 404
    assert.equal((await member.client.post('/api/livekit/preview-token', { programId: ev.programId, kind: 'screen' })).status, 403);
    assert.equal((await admin.client.post('/api/livekit/preview-token', { programId: otherProgram, kind: 'screen' })).status, 404);
    // 種類の誤り・NanoKVM の指定との組み合わせは 400（null は指定なしと同じ）
    for (const b of [{ programId: ev.programId, kind: 'device' }, { programId: ev.programId, kind: 1 },
      { deviceId: kvm, trackId: ev.trackId, kind: 'screen' }]) {
      const r = await admin.client.post('/api/livekit/preview-token', b);
      assert.deepEqual([r.status, err(r)], [400, 'VALIDATION_ERROR'], JSON.stringify(b));
    }
    assert.equal((await admin.client.post('/api/livekit/preview-token', { programId: ev.programId, kind: null })).body.room, 'lt-dev-kvm-1');
  } finally {
    await env.su.query("UPDATE programs SET source_kind = 'screen', source_device_id = NULL WHERE id = $1", [ev.programId]);
  }
});

test('中継サーバが「停止」・Secret を復号できないならトークンを出さない（503）。「縮退中」は出す', async () => {
  await env.su.query("UPDATE media_servers SET status = 'disabled' WHERE id = $1", [env.mediaServerId]);
  await env.media.reload();
  for (const [client, path] of [[presenter.client, 'publish-token'], [member.client, 'view-token'], [admin.client, 'preview-token']]) {
    const r = await client.post(`/api/livekit/${path}`, { programId: ev.programId });
    assert.deepEqual([r.status, err(r)], [503, 'MEDIA_SERVER_UNAVAILABLE'], path);
  }
  const scr = await admin.client.post('/api/livekit/preview-token', { programId: ev.programId, kind: 'screen' });
  assert.deepEqual([scr.status, err(scr)], [503, 'MEDIA_SERVER_UNAVAILABLE'], 'preview-token（画面共有）');
  await env.su.query("UPDATE media_servers SET status = 'draining' WHERE id = $1", [env.mediaServerId]);
  await env.media.reload();
  assert.equal((await presenter.client.post('/api/livekit/publish-token', { programId: ev.programId })).status, 200);
  await env.su.query("UPDATE media_servers SET status = 'active' WHERE id = $1", [env.mediaServerId]);
  // 別のマスターキーで暗号化された Secret（復号できない）
  const vm3 = (await one(
    `INSERT INTO media_servers (name, ws_url, api_url, api_key, api_secret_enc) VALUES ('VM3', 'wss://vm3.example.test', 'https://vm3.example.test', 'key-vm3', $1) RETURNING id`,
    [require('../../src/services/crypto').createCipher(crypto.randomBytes(32)).encrypt('x'.repeat(20), 'media_server')],
  )).id;
  await env.su.query('INSERT INTO tenant_media_servers (tenant_id, media_server_id) VALUES ($1, $2)', [tA, vm3]);
  const p3 = (await one("INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id) VALUES ($1, $2, $3, '三', $4) RETURNING id",
    [tA, ev.eventId, ev.trackId, vm3])).id;
  await env.media.reload();
  assert.equal(env.media.registry.get(vm3).usable, false);
  assert.equal((await member.client.post('/api/livekit/view-token', { programId: p3 })).status, 503);
  await env.su.query('DELETE FROM programs WHERE id = $1', [p3]);
});

test('device-token: NanoKVM のキーでホームの中継サーバのトークン（v1 と同じ形）。ほかの種類・無効・テナント停止・キー違いは 403', async () => {
  const anon = env.client();
  const r = await anon.post('/api/livekit/device-token', {}, { csrf: false, headers: { 'x-device-key': KVM_KEY } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual({ ...r.body, token: undefined }, {
    url: 'wss://vm2.example.test', roomId: 'dev-kvm-1', room: 'lt-dev-kvm-1', publishAudio: false, token: undefined, deviceId: 'kvm-1',
  });
  const c = verify(r.body.token, SECRET2);
  assert.deepEqual([c.sub, c.video.room, c.video.canPublish, c.video.canSubscribe, c.exp - c.nbf], ['lt-dev-kvm-1', 'lt-dev-kvm-1', true, false, 21600]);
  assert.ok((await one('SELECT last_seen_at FROM devices WHERE id = $1', [kvm])).last_seen_at, '最終接続');
  // 本文で渡す形（v1 のブラウザ）
  assert.equal((await anon.post('/api/livekit/device-token', { deviceId: 'kvm-1', key: KVM_KEY }, { csrf: false })).status, 200);
  assert.equal((await anon.post('/api/livekit/device-token', { deviceId: 'kvm-9', key: KVM_KEY }, { csrf: false })).status, 403);
  // キー違い・オーバーレイ送出のキー・キーなし
  for (const key of ['x'.repeat(32), OV_KEY]) {
    assert.equal((await anon.post('/api/livekit/device-token', {}, { csrf: false, headers: { 'x-device-key': key } })).status, 403);
  }
  assert.equal((await anon.post('/api/livekit/device-token', {}, { csrf: false })).status, 403);
  // デバイスが無効・テナントが停止中
  await env.su.query("UPDATE devices SET status = 'disabled' WHERE id = $1", [kvm]);
  assert.equal((await anon.post('/api/livekit/device-token', {}, { csrf: false, headers: { 'x-device-key': KVM_KEY } })).status, 403);
  await env.su.query("UPDATE devices SET status = 'active' WHERE id = $1", [kvm]);
  await env.su.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [tA]);
  assert.equal((await anon.post('/api/livekit/device-token', {}, { csrf: false, headers: { 'x-device-key': KVM_KEY } })).status, 403);
  await env.su.query("UPDATE tenants SET status = 'active' WHERE id = $1", [tA]);
  // ホームの中継サーバが停止中
  await env.su.query("UPDATE media_servers SET status = 'disabled' WHERE id = $1", [vm2]);
  await env.media.reload();
  const down = await anon.post('/api/livekit/device-token', {}, { csrf: false, headers: { 'x-device-key': KVM_KEY } });
  assert.deepEqual([down.status, err(down)], [503, 'MEDIA_SERVER_UNAVAILABLE']);
  await env.su.query("UPDATE media_servers SET status = 'active' WHERE id = $1", [vm2]);
  await env.media.reload();
});

test('devices-status: 括り付けた入力デバイスと、NanoKVM の配信中（ホームのサーバの Webhook で変わる）', async () => {
  const before = await admin.client.post('/api/livekit/devices-status', { eventId: ev.eventId });
  assert.equal(before.status, 200);
  assert.deepEqual(before.body.devices.map((d) => [d.code, d.kind, d.live]), [['kvm-1', 'nanokvm', false], ['ov-1', 'overlay', null]]);
  assert.equal(await postWebhook(env, published('lt-dev-kvm-1', 'lt-dev-kvm-1', 'TR_k'), { apiKey: 'key-vm2', secret: SECRET2 }), 200);
  const after = await admin.client.post('/api/livekit/devices-status', { eventId: ev.eventId });
  assert.equal(after.body.devices.find((d) => d.code === 'kvm-1').live, true);
  assert.equal((await member.client.post('/api/livekit/devices-status', { eventId: ev.eventId })).status, 403);
});

test('サーバ管理: 縮小変換のキーの発行（表示は 1 回・前のキーは無効・台帳の変更はすぐ効く）', async () => {
  const jobs = (key) => env.client().post('/api/livekit/preview-jobs', {}, { csrf: false, headers: { authorization: `Bearer ${key}` } });
  const r1 = await sysAdmin.client.post(`/api/sys/media-servers/${env.mediaServerId}/preview-key`);
  assert.equal(r1.status, 200);
  assert.match(r1.body.previewKey, /^[A-Za-z0-9_-]{43}$/);
  await until(async () => (await jobs(r1.body.previewKey)).status === 200, { msg: '発行したキーが効く' });
  const list = await sysAdmin.client.get('/api/sys/media-servers');
  assert.equal(list.body.mediaServers.find((s) => s.id === env.mediaServerId).has_preview_key, true);
  // 照合の応答（試験では照合していない）と配信中の数（VM2 は前の試験の NanoKVM が配信中）
  assert.deepEqual(list.body.mediaServers.find((s) => s.id === vm2).state, { up: null, failures: 0, live: 1 });
  assert.ok(!JSON.stringify(list.body).includes(r1.body.previewKey));
  const r2 = await sysAdmin.client.post(`/api/sys/media-servers/${env.mediaServerId}/preview-key`);
  await until(async () => (await jobs(r2.body.previewKey)).status === 200, { msg: '新しいキー' });
  assert.equal((await jobs(r1.body.previewKey)).status, 403, '前のキーは無効');
  assert.equal((await jobs('nope')).status, 403);
  assert.equal((await admin.client.post(`/api/sys/media-servers/${env.mediaServerId}/preview-key`)).status, 403);
  const audit = (await env.su.query("SELECT details FROM audit_logs WHERE action = 'media_server.preview_key'")).rows;
  assert.equal(audit.length, 2);
  assert.ok(!JSON.stringify(audit).includes(r2.body.previewKey));
  // 管理の API で停止にすると、すぐにトークンを出さなくなる（media_servers.changed で読み直す）
  assert.equal((await sysAdmin.client.patch(`/api/sys/media-servers/${env.mediaServerId}`, { status: 'disabled' })).status, 200);
  await until(async () => (await presenter.client.post('/api/livekit/publish-token', { programId: ev.programId })).status === 503, { msg: '停止' });
  assert.equal((await sysAdmin.client.patch(`/api/sys/media-servers/${env.mediaServerId}`, { status: 'active' })).status, 200);
  await until(async () => (await presenter.client.post('/api/livekit/publish-token', { programId: ev.programId })).status === 200, { msg: '再開' });
});
