'use strict';

// デバイスのキーの再発行・無効化・削除を、すでに出したもの（中継サーバの接続とトークン・PIP の画像）にも効かせる。
// 2026-12-01 の点検の指摘（デバイス）:
//   - NanoKVM: キーを発行し直しても・無効にしても、中継サーバの接続と発行済みのトークン（6 時間）が残った。
//   - オーバーレイ送出: 削除・無効化・キーの再発行の後も、前の画像がメモリに残り、画面に出続けた。合計の上限も無かった。
// その直しの確かめで出た点（同じ日）:
//   - 受け取りがデバイスの行を共有ロックしていたので、前のキーで送り続けると、無効化・再発行・削除を止められた。
//   - NanoKVM を外す依頼が中継サーバに届かないと、前のキーの接続が残り、後から外す仕組みも、画面への知らせも無かった。
// 仕様: doc/v2/08_devices.md §6・§9、07_media_servers.md §6

const test = require('node:test');
const assert = require('node:assert/strict');
const { Client: PgClient } = require('pg');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask, waitFor, sleep } = require('../helpers/socket');
const { fakeLiveKit, postWebhook, claimsOf } = require('../helpers/media');
const { until } = require('../helpers/ui');
const { sha256 } = require('../../src/services/crypto');
const { createOverlayImages } = require('../../src/services/overlayImages');
const { createSync } = require('../../src/media/sync');
const { TARGETS_SQL } = require('../../src/services/presenterLcd');
const { loadConfig } = require('../../src/config');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];
const HEAD = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(8)]);
/** 決まった大きさの WebP（署名だけ本物） */
const webp = (bytes = HEAD.length) => Buffer.concat([HEAD, Buffer.alloc(Math.max(bytes - HEAD.length, 0), 1)]);
const TOTAL_MAX = 4096; // 保持する画像の合計の上限（試験用に小さく）
let env;
let lk;
let tA;
let tB;
let ev;
let admin;
let otherAdmin;

const one = async (text, params) => (await env.su.query(text, params)).rows[0];
const A = '/api/t/demo/admin/devices';
const OVERLAY_URL = '/api/t/demo/e/lt1/tr/main/overlay.webp';

test.before(async () => {
  // kickWaitMs: 中継サーバから外す依頼の結果を待つ上限（応答しない中継サーバの試験を短くする。既定は 3 秒）
  env = await startTestApp({ socket: true, overlayOpts: { totalMaxBytes: TOTAL_MAX }, cfg: { media: { kickWaitMs: 300 } } });
  lk = await fakeLiveKit();
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  await env.su.query('UPDATE media_servers SET api_url = $2 WHERE id = $1', [env.mediaServerId, lk.url]);
  await env.media.reload();
  await env.su.query('INSERT INTO tenant_iot_numbers (tenant_id, iot_number) VALUES ($1, 7)', [tA]);
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  tB = await seedTenant(env, 'other', 'Other');
  otherAdmin = await newUser(env, authnFactory, { tenantId: tB, email: 'o@example.com', nickname: '他' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tB, otherAdmin.userId]);
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
  await lk?.close();
});

const create = async (body, who = admin, base = A) => {
  const r = await who.client.post(base, body);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.device;
};
const issueKey = async (id, who = admin, base = A) => {
  const r = await who.client.post(`${base}/${id}/key`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.key;
};
const deviceToken = (key) => env.client().post('/api/livekit/device-token', {}, { csrf: false, headers: { 'x-device-key': key } });
const push = (key, body) => fetch(`${env.base}/api/overlay/push`, {
  method: 'POST', headers: { 'content-type': 'image/webp', 'x-device-key': key }, body,
});
const pushOk = async (key, body) => {
  const r = await push(key, body);
  assert.equal(r.status, 200, await r.text());
};
const images = () => env.deps.overlayImages;
/** 中継サーバから外した記録が n 件を越えるまで待つ */
const removedMoreThan = (n) => until(() => lk.state.removed.length > n, { msg: '中継サーバの部屋から外す' });
/** オーバーレイ送出を作り、大会に括り付け、メインのトラックの PIP の送出元にする。@returns {{ov, key, op}} */
async function overlayOnMain(name) {
  const ov = await create({ kind: 'overlay', name });
  const key = await issueKey(ov.id);
  assert.equal((await admin.client.put(`${A}/${ov.id}/events/${ev.eventId}`)).status, 201);
  const op = await socketOf(env, admin.client, sockets);
  await ask(op, 'event:join', { eventId: ev.eventId });
  assert.equal((await ask(op, 'track:overlay-device', { trackId: ev.trackId, deviceId: ov.id })).ok, true);
  await ask(op, 'track:join', { trackId: ev.trackId });
  return { ov, key, op };
}
const shown = (op) => waitFor(op, 'overlay:update', { filter: (x) => x.trackId === ev.trackId && x.hasImage });
const hidden = (op) => waitFor(op, 'overlay:update', { filter: (x) => x.trackId === ev.trackId && !x.hasImage });
const joinOverlay = async (op) => (await ask(op, 'track:join', { trackId: ev.trackId })).track.overlay;

test('NanoKVM: キーを発行し直したとき・無効にしたときに、ホームの中継サーバの部屋から外す（初めての発行では外さない。届かなくても操作は成功）。外せたかを応答に載せる（kicked）', async () => {
  const kvm = await create({ kind: 'nanokvm', name: 'KVM 再発行' });
  const room = `lt-dev-${kvm.code}`;
  const n0 = lk.state.removed.length;
  const reissue = async () => {
    const r = await admin.client.post(`${A}/${kvm.id}/key`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const first = await reissue(); // 初めての発行（前のキーが無いので、外すものも無い）
  const k1 = first.key;
  assert.ok(!('kicked' in first), '外す依頼をしていないときは kicked を載せない');
  assert.equal((await deviceToken(k1)).status, 200);
  // 再発行: 前のキーでつないでいる参加者を外す（応答の時点で、中継サーバに届いている）
  const second = await reissue();
  const k2 = second.key;
  assert.equal(second.kicked, true);
  assert.deepEqual(lk.state.removed.slice(n0), [[room, room]], '再発行の 1 回だけ（初めての発行では呼ばない）');
  assert.equal((await deviceToken(k1)).status, 403);
  assert.equal((await deviceToken(k2)).status, 200);
  // 無効化: つないだままにしない（有効に戻したとき、前の接続の映像がそのまま出ないように）
  const n1 = lk.state.removed.length;
  const off = await admin.client.patch(`${A}/${kvm.id}`, { status: 'disabled' });
  assert.deepEqual([off.status, off.body.kicked], [200, true]);
  assert.deepEqual(lk.state.removed.slice(n1), [[room, room]]);
  // 有効に戻すだけ・名前を変えるだけでは外さない（kicked も載せない）
  const n2 = lk.state.removed.length;
  const on = await admin.client.patch(`${A}/${kvm.id}`, { status: 'active', name: 'KVM 再発行 2' });
  assert.equal(on.status, 200);
  assert.ok(!('kicked' in on.body));
  // 中継サーバに届かないとき: 失敗を記録して、操作そのものは成功させる。外せなかったことを応答で知らせる（kicked: false）
  lk.state.fail = true;
  let k3;
  try {
    const r = await reissue();
    k3 = r.key;
    assert.equal(r.kicked, false, '届かなかった');
    assert.equal(lk.state.calls.at(-1), 'RemoveParticipant', '届かない中継サーバへの依頼');
    assert.equal((await deviceToken(k2)).status, 403);
    assert.equal((await deviceToken(k3)).status, 200);
    const off2 = await admin.client.patch(`${A}/${kvm.id}`, { status: 'disabled' });
    assert.deepEqual([off2.status, off2.body.kicked, off2.body.device.status], [200, false, 'disabled']);
    assert.equal((await admin.client.patch(`${A}/${kvm.id}`, { status: 'active' })).status, 200);
  } finally {
    lk.state.fail = false;
  }
  // 中継サーバが応答しないとき: 待つのは決めた時間まで（ここでは 0.3 秒。中継サーバへの依頼そのものの打ち切りは 8 秒）
  lk.state.hang = true;
  try {
    const t0 = Date.now();
    const r = await reissue();
    assert.equal(r.kicked, false, '間に合わなかった');
    assert.ok(Date.now() - t0 < 4000, `応答を待ちすぎない（${Date.now() - t0} ms）`);
    assert.equal((await deviceToken(k3)).status, 403, '再発行そのものは済んでいる');
  } finally {
    lk.state.hang = false;
  }
  assert.equal(lk.state.removed.length, n2, '有効に戻す・名前の変更では外さない（届かなかった分も数えない）');
  // 削除: 外せたかを応答に載せる
  const del = await admin.client.delete(`${A}/${kvm.id}`);
  assert.deepEqual([del.status, del.body.ok, del.body.kicked], [200, true, true]);
  assert.deepEqual(lk.state.removed.at(-1), [room, room]);
  // NanoKVM でないデバイスの応答には載せない
  const kiosk = await create({ kind: 'kiosk', name: 'kicked の無いキオスク' });
  await issueKey(kiosk.id);
  assert.ok(!('kicked' in (await admin.client.post(`${A}/${kiosk.id}/key`)).body));
  assert.ok(!('kicked' in (await admin.client.patch(`${A}/${kiosk.id}`, { status: 'disabled' })).body));
  assert.ok(!('kicked' in (await admin.client.delete(`${A}/${kiosk.id}`)).body));
});

test('NanoKVM のトークンにキーの世代を入れる（参加者の metadata。キー・ハッシュそのものは入れない。有効期間は 6 時間のまま）', async () => {
  const kvm = await create({ kind: 'nanokvm', name: 'KVM 世代' });
  const k1 = await issueKey(kvm.id);
  const c1 = claimsOf((await deviceToken(k1)).body.token);
  assert.equal(c1.exp - c1.nbf, 6 * 3600, '有効期間は変えない');
  assert.equal(typeof c1.metadata, 'string');
  const g1 = JSON.parse(c1.metadata).keyGen;
  assert.match(g1, /^[A-Za-z0-9_-]{12}$/);
  assert.equal(JSON.parse(claimsOf((await deviceToken(k1)).body.token).metadata).keyGen, g1, '同じキーなら同じ世代');
  const hash = sha256(k1);
  for (const secret of [k1, hash.toString('hex'), hash.toString('base64'), hash.toString('base64url')]) {
    assert.ok(!JSON.stringify(c1).includes(secret), 'キー・ハッシュそのものをトークンに入れない');
    assert.ok(!secret.includes(g1), '世代はハッシュの一部ではない');
  }
  const k2 = await issueKey(kvm.id);
  const g2 = JSON.parse(claimsOf((await deviceToken(k2)).body.token).metadata).keyGen;
  assert.notEqual(g2, g1, '再発行で世代が変わる');
});

test('Webhook の participant_joined: NanoKVM の部屋に、前のキーの世代・世代なし・無効や削除済みのデバイスのトークンで入った参加者を外す', async () => {
  const kvm = await create({ kind: 'nanokvm', name: 'KVM 入室' });
  const room = `lt-dev-${kvm.code}`;
  const metaOf = async (key) => claimsOf((await deviceToken(key)).body.token).metadata;
  const oldMeta = await metaOf(await issueKey(kvm.id));
  const n0 = lk.state.removed.length;
  const key = await issueKey(kvm.id);
  const meta = await metaOf(key);
  await removedMoreThan(n0); // 再発行で外す依頼が届いてから数え始める
  const joined = (identity, metadata) => ({
    event: 'participant_joined', room: { name: room }, participant: { sid: 'PA_test', identity, ...(metadata === undefined ? {} : { metadata }) },
  });
  /**
   * 入室の知らせを送り、外した数を返す。metadata は入ってきたトークンのもの、now は確かめの時点で部屋に居る参加者のもの。
   * 外すのは応答の後（待たせない）なので、確かめが終わるのを待ってから数える。
   */
  const kicked = async (identity, metadata, { now = metadata } = {}) => {
    const n = lk.state.removed.length;
    lk.state.rooms[room] = [{ identity, metadata: now, tracks: [] }];
    assert.equal(await postWebhook(env, joined(identity, metadata)), 200);
    await env.media.joinChecksSettled();
    if (lk.state.removed.length > n) assert.deepEqual(lk.state.removed.at(-1), [room, room]);
    return lk.state.removed.length - n;
  };
  // 前のキーの世代（発行済みのトークンでのつなぎ直し）は外す
  assert.equal(await kicked(room, oldMeta), 1, '前のキーの世代');
  // 今のキーの世代は外さない。視聴者・変換（別の identity。受信だけ）も外さない
  assert.equal(await kicked(room, meta), 0, '今の世代');
  assert.equal(await kicked('lt-view-abcdefgh', undefined), 0, '視聴者');
  assert.equal(await kicked('lt-pv-transcoder', undefined), 0, '変換');
  // 世代の無いトークン（この直しより前に出したもの）・形の違う metadata は外す
  assert.equal(await kicked(room, undefined), 1, '世代なし');
  assert.equal(await kicked(room, 'not json'), 1, '形の違う metadata');
  // 知らせが届くまでに正規の機器が入り直していたら（同じ identity。今の世代）、外さない
  assert.equal(await kicked(room, oldMeta, { now: meta }), 0, '入り直した正規の機器は外さない');
  // 無効のデバイスは、今の世代でも外す。有効に戻せば外さない
  await env.su.query("UPDATE devices SET status = 'disabled' WHERE id = $1", [kvm.id]);
  assert.equal(await kicked(room, meta), 1, '無効');
  await env.su.query("UPDATE devices SET status = 'active' WHERE id = $1", [kvm.id]);
  assert.equal(await kicked(room, meta), 0, '有効に戻した');
  // 削除したデバイスの部屋（トークンは 6 時間残る）も外す
  const n1 = lk.state.removed.length;
  assert.equal((await admin.client.delete(`${A}/${kvm.id}`)).status, 200);
  await removedMoreThan(n1); // 削除そのものでも外す（前からの動き）。届いてから数える
  assert.equal(await kicked(room, meta), 1, '削除済み');
  // 署名の合わない知らせでは何もしない
  const n2 = lk.state.removed.length;
  assert.equal(await postWebhook(env, joined(room, oldMeta), { secret: 'wrong-secret-0123456789' }), 401);
  await env.media.joinChecksSettled();
  assert.equal(lk.state.removed.length, n2);
  delete lk.state.rooms[room];
});

test('1 分ごとの照合: NanoKVM の部屋に残った前のキーの参加者（再発行・無効化・削除が中継サーバに届かなかった・入室の知らせの取りこぼし）を外す', async () => {
  const kvm = await create({ kind: 'nanokvm', name: 'KVM 照合' });
  const room = `lt-dev-${kvm.code}`;
  const metaOf = async (key) => claimsOf((await deviceToken(key)).body.token).metadata;
  const oldMeta = await metaOf(await issueKey(kvm.id));
  const video = { sid: 'TR_kvm', type: 'VIDEO' };
  /** 部屋の参加者を決めて照合を 1 回行い、外した参加者を返す */
  const synced = async (parts) => {
    const n = lk.state.removed.length;
    lk.state.rooms[room] = parts;
    await env.media.sync.syncOnce();
    return lk.state.removed.slice(n);
  };
  const sender = (metadata) => ({ identity: room, ...(metadata === undefined ? {} : { metadata }), tracks: [video] });
  try {
    // 再発行が中継サーバに届かなかった（前のキーの参加者が残る。入室の知らせは、もう来ない）
    lk.state.fail = true;
    const r = await admin.client.post(`${A}/${kvm.id}/key`);
    lk.state.fail = false;
    assert.deepEqual([r.status, r.body.kicked], [200, false]);
    const meta = await metaOf(r.body.key);
    // 次の照合で外す。視聴者・変換（別の identity。受信だけ）は外さない
    assert.deepEqual(await synced([sender(oldMeta), { identity: 'lt-view-abcdefgh', tracks: [] }, { identity: 'lt-pv-transcoder', tracks: [] }]),
      [[room, room]], '前のキーの世代');
    assert.equal(env.media.sync.health(env.mediaServerId).up, true);
    // 今の世代は外さない（映像を出していなくても見る）。世代の無いトークン（入室の知らせを取りこぼした古い接続）は外す
    assert.deepEqual(await synced([sender(meta)]), [], '今の世代');
    assert.deepEqual(await synced([{ identity: room, metadata: oldMeta, tracks: [] }]), [[room, room]], '映像を出していない前の世代');
    assert.deepEqual(await synced([sender(undefined)]), [[room, room]], '世代なし');
    // 無効化が届かなかった → 次の照合で外す。有効に戻せば外さない
    lk.state.fail = true;
    const off = await admin.client.patch(`${A}/${kvm.id}`, { status: 'disabled' });
    lk.state.fail = false;
    assert.deepEqual([off.status, off.body.kicked], [200, false]);
    assert.deepEqual(await synced([sender(meta)]), [[room, room]], '無効');
    assert.equal((await admin.client.patch(`${A}/${kvm.id}`, { status: 'active' })).status, 200);
    assert.deepEqual(await synced([sender(meta)]), [], '有効に戻した');
    // 削除が届かなかった → 次の照合で外す（台帳に無いデバイス）
    lk.state.fail = true;
    const del = await admin.client.delete(`${A}/${kvm.id}`);
    lk.state.fail = false;
    assert.deepEqual([del.status, del.body.kicked], [200, false]);
    assert.deepEqual(await synced([sender(meta)]), [[room, room]], '削除済み');
    // 規則に合わない identity（部屋の名前と違う）は、送出の参加者ではないので見ない
    assert.deepEqual(await synced([{ identity: 'lt-dev-someone-else', metadata: oldMeta, tracks: [video] }]), []);
  } finally {
    lk.state.fail = false;
    delete lk.state.rooms[room];
  }
});

test('照合の部品: NanoKVM の部屋の確かめの失敗は記録だけ（配信中の照合・サーバの応答の判定を変えない）。映像トラックの配列だけを返す list（前からの形）も受け付ける', async () => {
  const server = { id: 's1', name: 'VM', ready: true };
  const registry = { reload: async () => {}, list: () => [server] };
  const reconciled = [];
  const liveState = { reconcile: (id, tracks) => { reconciled.push(tracks.length); return { added: 0, removed: 0, live: tracks.length }; }, clearServer: () => 0 };
  const errors = [];
  const log = { error: (m) => errors.push(m), warn: () => {}, info: () => {} };
  const devices = [{ room: 'lt-dev-x', code: 'x', identity: 'lt-dev-x', metadata: '' }];
  const seen = [];
  // 確かめが失敗する
  let sync = createSync({
    registry, liveState, log, intervalMs: 0,
    list: async () => ({ tracks: [{ room: 'lt-dev-x', identity: 'lt-dev-x', sid: 'TR_1' }], devices }),
    checkDevices: async (s, list) => { seen.push([s.id, list.length]); throw new Error('届きません'); },
  });
  await sync.syncOnce();
  assert.deepEqual([seen, reconciled], [[['s1', 1]], [1]]);
  assert.deepEqual(sync.health('s1'), { up: true, failures: 0 }, '確かめの失敗は、照合の失敗に数えない');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /NanoKVM の部屋を確かめられません（届きません）/);
  // 確かめが応答しない: 1 台あたりの打ち切りで切り上げる
  sync = createSync({
    registry, liveState, log, intervalMs: 0, timeoutMs: 100,
    list: async () => ({ tracks: [], devices }), checkDevices: () => new Promise(() => {}),
  });
  await sync.syncOnce();
  assert.deepEqual(sync.health('s1'), { up: true, failures: 0 });
  assert.equal(errors.length, 2);
  // 前からの形（配列）: 確かめるものが無いので checkDevices は呼ばない。NanoKVM が居ないときも呼ばない
  seen.length = 0;
  for (const list of [async () => [{ room: 'lt-dev-x', identity: 'lt-dev-x', sid: 'TR_1' }], async () => ({ tracks: [], devices: [] })]) {
    sync = createSync({ registry, liveState, log, intervalMs: 0, list, checkDevices: async (s) => { seen.push(s.id); } });
    await sync.syncOnce();
  }
  assert.deepEqual(seen, []);
  assert.deepEqual(reconciled, [1, 0, 1, 0]);
});

test('オーバーレイ送出の削除: 画像をメモリから消し、使っていたトラックの画面へ知らせる', async () => {
  const { ov, key, op } = await overlayOnMain('削除する送出');
  const on = shown(op);
  await pushOk(key, webp(200));
  assert.ok(await on, '送った画像が出る');
  assert.equal((await admin.client.get(OVERLAY_URL)).status, 200);
  assert.equal(images().totalBytes, 200);
  const off = hidden(op);
  assert.equal((await admin.client.delete(`${A}/${ov.id}`)).status, 200);
  const u = await off;
  assert.ok(u, '削除で overlay:update が届く');
  assert.deepEqual([u.deviceId, u.hasImage, u.imageUrl], [null, false, null]);
  assert.equal(images().get(ov.id), null, '画像を消す');
  assert.deepEqual([images().size, images().totalBytes], [0, 0]);
  assert.equal((await admin.client.get(OVERLAY_URL)).status, 404);
  assert.equal((await push(key, webp(200))).status, 403, '消したデバイスのキーでは送れない');
  assert.equal(images().size, 0);
});

test('オーバーレイ送出の無効化・キーの再発行: 前の画像を消し、画面へ知らせる（発行し直したキーで送れば戻る）', async () => {
  const { ov, key, op } = await overlayOnMain('止める送出');
  // 無効化
  let on = shown(op);
  await pushOk(key, webp(300));
  assert.ok(await on);
  let off = hidden(op);
  assert.equal((await admin.client.patch(`${A}/${ov.id}`, { status: 'disabled' })).status, 200);
  const u = await off;
  assert.ok(u, '無効化で overlay:update が届く');
  assert.deepEqual([u.deviceId, u.hasImage, u.imageUrl], [ov.id, false, null]);
  assert.equal(images().get(ov.id), null);
  assert.equal((await admin.client.get(OVERLAY_URL)).status, 404);
  assert.equal((await joinOverlay(op)).hasImage, false, '後から開いた画面にも出さない');
  assert.equal((await push(key, webp(300))).status, 403);
  // 有効に戻しても、前の画像は戻らない（次の送信で戻る）
  assert.equal((await admin.client.patch(`${A}/${ov.id}`, { status: 'active' })).status, 200);
  assert.equal((await joinOverlay(op)).hasImage, false);
  // キーの再発行
  on = shown(op);
  await pushOk(key, webp(300));
  assert.ok(await on);
  off = hidden(op);
  const key2 = await issueKey(ov.id);
  assert.ok(await off, '再発行で overlay:update が届く');
  assert.equal(images().get(ov.id), null);
  assert.equal((await admin.client.get(OVERLAY_URL)).status, 404);
  assert.equal((await push(key, webp(300))).status, 403, '前のキーでは送れない');
  on = shown(op);
  await pushOk(key2, webp(300));
  assert.ok(await on, '新しいキーで送れば出る');
  assert.equal((await admin.client.delete(`${A}/${ov.id}`)).status, 200);
  assert.equal(images().size, 0);
});

/** 行のロックを待っている接続が出るまで待つ（受け取りが、試験のつかんだ行の手前で止まったことの確かめ） */
const waitingOnLock = (msg) => until(
  async () => (await one("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock'")).n > 0, { msg },
);
/** 別の接続でトランザクションを開いて fn を実行する。@returns 確定して閉じる関数 */
async function openTx(fn) {
  const tx = new PgClient({ connectionString: env.db.superUrl });
  await tx.connect();
  await tx.query('BEGIN');
  await fn(tx);
  let open = true;
  return async () => {
    if (!open) return;
    open = false;
    await tx.query('COMMIT').finally(() => tx.end());
  };
}

test('オーバーレイの受け取りの途中でキーが発行し直されたら断る（キーの照合の後に確定した再発行を、位置を書く前の確かめ直しで見つける）', async () => {
  const ov = await create({ kind: 'overlay', name: '途中で再発行' });
  const key = await issueKey(ov.id);
  // 再発行が確定する直前を作る（デバイスの行のキーを書き換えたが、まだコミットしていない）
  const commit = await openTx((tx) => tx.query('UPDATE devices SET key_hash = $2 WHERE id = $1', [ov.id, sha256('k'.repeat(32))]));
  try {
    // この時点の送信は、キーの照合を通る（確定しているのは前のキー）。その先の最終接続の記録（同じ行の UPDATE）で、確定を待つ
    const sending = push(key, webp(100));
    await waitingOnLock('受け取りが最終接続の記録でデバイスの行を待つ');
    await commit();
    assert.equal((await sending).status, 403, '確定した後は前のキーの画像を置かない');
  } finally {
    await commit();
  }
  assert.equal(images().get(ov.id), null);
  assert.equal((await admin.client.delete(`${A}/${ov.id}`)).status, 200);
  assert.equal(images().size, 0);
});

test('受け取りが進行中でも、キーの再発行・無効化を待たせない（デバイスの行をロックしない）。取り消しの後に届いた保存は断り、前のキーの画像を戻さない', async () => {
  const { ov, key, op } = await overlayOnMain('進行中に取り消す送出');
  await pushOk(key, webp(100));
  /**
   * 受け取りを、キーの照合と確かめ直しを通った後（位置を書くためにトラックの行を待つところ）で止め、その間に what を行う。
   * @returns {Promise<number>} 止めていた受け取りの応答の状態
   */
  const during = async (sendKey, what) => {
    const release = await openTx((tx) => tx.query('SELECT 1 FROM tracks WHERE id = $1 FOR UPDATE', [ev.trackId]));
    try {
      let done = false;
      const sending = push(sendKey, webp(100)).then((r) => { done = true; return r.status; });
      await waitingOnLock('受け取りがトラックの行を待つ');
      await what();
      assert.equal(done, false, '進行中の受け取りが終わるのを待たずに、操作が終わる');
      assert.equal(images().get(ov.id), null, '操作で前の画像を消す');
      await release();
      return await sending;
    } finally {
      await release();
    }
  };
  // キーの再発行
  let key2;
  assert.equal(await during(key, async () => { key2 = await issueKey(ov.id); }), 403, '再発行の後に届いた保存は断る');
  assert.equal(images().get(ov.id), null, '消した後に前のキーの画像が戻らない');
  assert.equal((await joinOverlay(op)).hasImage, false);
  // 取り消しより後に始めた送信（新しいキー）は通る
  await pushOk(key2, webp(100));
  assert.ok(images().get(ov.id));
  // 無効化
  assert.equal(await during(key2, async () => {
    assert.equal((await admin.client.patch(`${A}/${ov.id}`, { status: 'disabled' })).status, 200);
  }), 403, '無効化の後に届いた保存は断る');
  assert.equal(images().get(ov.id), null);
  // 有効に戻した後に始めた送信は通る（前の取り消しは、後から始めた送信を止めない）
  assert.equal((await admin.client.patch(`${A}/${ov.id}`, { status: 'active' })).status, 200);
  await pushOk(key2, webp(100));
  assert.equal((await admin.client.delete(`${A}/${ov.id}`)).status, 200);
  assert.equal(images().size, 0);
});

test('前のキーで休みなく送り続けられていても、キーの再発行・無効化・削除が通る（並び 12 ＝ DB の接続の数より多い）。終わった後に画像は残らない', async () => {
  const ov = await create({ kind: 'overlay', name: '送り続けられる送出' });
  /** 12 本を並べて送り続ける（断られた本は止まる）。@returns {{statuses: number[], end: () => Promise<void>}} */
  const flood = (key) => {
    const statuses = [];
    let stop = false;
    const loops = Array.from({ length: 12 }, async () => {
      while (!stop) {
        const r = await push(key, webp(64));
        await r.arrayBuffer();
        statuses.push(r.status);
        if (r.status !== 200) break;
      }
    });
    return { statuses, end: async () => { stop = true; await Promise.all(loops); } };
  };
  /** 送り続けている間に what を行い（200 で終わること）、送信がすべて止まってから、画像が残っていないことを確かめる */
  const under = async (key, what, label) => {
    const f = flood(key);
    try {
      await until(() => f.statuses.length >= 36, { ms: 10000, msg: `${label}: 送信が続く` });
      const r = await what();
      assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.body)}`);
      // 12 本とも、断られて止まる（操作の後は、前のキー・無効・削除済みのデバイスでは送れない）
      await until(() => f.statuses.filter((s) => s !== 200).length === 12, { ms: 10000, msg: `${label}: 前のキーの送信が断られる` });
      await f.end();
      return r;
    } finally {
      await f.end();
      assert.deepEqual([...new Set(f.statuses)].sort(), [200, 403], `${label}: 送信は 200 か 403 だけ`);
      assert.equal(images().get(ov.id), null, `${label}: 画像は残らない`);
    }
  };
  const key1 = await issueKey(ov.id);
  const key2 = (await under(key1, () => admin.client.post(`${A}/${ov.id}/key`), '再発行')).body.key;
  await under(key2, () => admin.client.patch(`${A}/${ov.id}`, { status: 'disabled' }), '無効化');
  assert.equal((await admin.client.patch(`${A}/${ov.id}`, { status: 'active' })).status, 200);
  await under(key2, () => admin.client.delete(`${A}/${ov.id}`), '削除');
  assert.deepEqual([images().size, images().totalBytes], [0, 0]);
});

test('画像の置き場所: 取り消し（revoke）より前に始めた受け取り（mark）の保存を断る。取り消しの記録は古いものから捨てる', () => {
  let t = 0;
  const store = createOverlayImages({ totalMaxBytes: 1000, now: () => t, revokeKeepMs: 1000 });
  const refused = (fn, code) => assert.throws(fn, (e) => e.code === code);
  // 取り消しより前に始めた受け取りは断る。後から始めたものは通る
  const m0 = store.mark();
  store.save('a', webp(50), { tenantId: 't1', mark: m0 });
  const changed = [];
  store.onChange((id) => changed.push(id));
  assert.equal(store.revoke('a'), true, '画像を消した');
  assert.deepEqual(changed, ['a']);
  assert.deepEqual([store.get('a'), store.totalBytes], [null, 0]);
  refused(() => store.save('a', webp(50), { tenantId: 't1', mark: m0 }), 'OVERLAY_REVOKED');
  assert.equal(store.get('a'), null);
  store.save('b', webp(50), { tenantId: 't1', mark: m0 }); // ほかのデバイスの取り消しは関係ない
  store.save('a', webp(50), { tenantId: 't1', mark: store.mark() });
  assert.ok(store.get('a'));
  // 画像が無くても、取り消しは覚える（まだ置いていない受け取りを断るため）
  const m1 = store.mark();
  assert.equal(store.revoke('c'), false);
  refused(() => store.save('c', webp(50), { tenantId: 't1', mark: m1 }), 'OVERLAY_REVOKED');
  // 消すだけ（会場コントロールのクリア）は取り消しではない。mark を渡さない保存（試験・内部）も断らない
  const m2 = store.mark();
  assert.equal(store.remove('a'), true);
  store.save('a', webp(50), { tenantId: 't1', mark: m2 });
  store.revoke('a');
  store.save('a', webp(50), { tenantId: 't1' });
  // テナントの削除: そのテナントのデバイスへの、進行中の受け取りも断る
  const m3 = store.mark();
  assert.equal(store.removeTenant('t1'), 2);
  refused(() => store.save('d', webp(50), { tenantId: 't1', mark: m3 }), 'OVERLAY_REVOKED');
  store.save('d', webp(50), { tenantId: 't2', mark: m3 });
  // 取り消しの記録は、保持する時間（既定 5 分。ここでは 1 秒）を過ぎたら捨てる（作成と削除の繰り返しで増え続けない）
  assert.ok(store.revocations > 0);
  const old = store.mark();
  t = 500;
  store.revoke('e');
  t = 1400; // a・c・t1 の取り消し（t=0）は捨て、e（t=500）は残る
  store.revoke('f');
  assert.equal(store.revocations, 2);
  // 捨てた取り消しより前に始めた受け取りは、どのデバイスでも断る（取り消されたかどうかを、もう確かめられないため）
  refused(() => store.save('g', webp(50), { tenantId: 't2', mark: m3 }), 'OVERLAY_MARK_EXPIRED');
  store.save('g', webp(50), { tenantId: 't2', mark: old }); // 捨てた取り消しより後に始めたものは通る
  refused(() => store.save('e', webp(50), { tenantId: 't2', mark: old }), 'OVERLAY_REVOKED');
  t = 5000;
  store.revoke('h');
  assert.equal(store.revocations, 1);
});

test('配信側: 送出元のデバイスが有効のときだけ画像を出す（画像の経路・overlay の知らせ・track:join・発表者モニター）', async () => {
  const { ov, op } = await overlayOnMain('配信側の確かめ');
  const lcd = await create({ kind: 'lcd', name: '手元', iotNumber: 7 });
  assert.equal((await admin.client.put(`${A}/${lcd.id}/assignment`, { eventId: ev.eventId, trackId: ev.trackId })).status, 200);
  const lcdOverlay = async () => (await env.sys(TARGETS_SQL)).rows.find((r) => r.id === lcd.id).overlay_device_id;
  assert.equal(await lcdOverlay(), ov.id);
  // 無効のデバイスに画像が残っていた場合（台帳の操作を通らずに状態だけが変わった・受け取りの途中で無効になった）を作る
  await env.su.query("UPDATE devices SET status = 'disabled' WHERE id = $1", [ov.id]);
  const off = hidden(op);
  images().save(ov.id, webp(100), { tenantId: tA });
  const u = await off;
  assert.ok(u, '画像が変わった知らせ');
  assert.deepEqual([u.deviceId, u.hasImage, u.imageUrl], [ov.id, false, null]);
  assert.equal((await admin.client.get(OVERLAY_URL)).status, 404, '画像の経路');
  assert.equal((await joinOverlay(op)).hasImage, false, 'track:join');
  const lock = await ask(op, 'track:overlay-lock', { trackId: ev.trackId, locked: true });
  assert.equal(lock.overlay.hasImage, false, '操作の応答');
  assert.equal(await lcdOverlay(), null, '発表者モニター');
  // 有効なら出す
  await env.su.query("UPDATE devices SET status = 'active' WHERE id = $1", [ov.id]);
  assert.equal((await admin.client.get(OVERLAY_URL)).status, 200);
  assert.equal((await joinOverlay(op)).hasImage, true);
  assert.equal(await lcdOverlay(), ov.id);
  assert.equal((await admin.client.delete(`${A}/${lcd.id}`)).status, 200);
  assert.equal((await admin.client.delete(`${A}/${ov.id}`)).status, 200);
  assert.equal(images().size, 0);
});

test('保持する画像の合計の上限（OVERLAY_TOTAL_MAX_BYTES）: 超える送信は 507 で断る。差し替えは差し引きで数え、削除で空く', async () => {
  assert.equal(images().totalBytes, 0, '前の試験の画像は残っていない');
  const devs = [];
  for (const name of ['上限 1', '上限 2', '上限 3']) {
    const d = await create({ kind: 'overlay', name });
    devs.push({ id: d.id, key: await issueKey(d.id) });
  }
  const [d1, d2, d3] = devs;
  await pushOk(d1.key, webp(1500));
  await pushOk(d2.key, webp(1500));
  const full = await push(d3.key, webp(1500)); // 3000 + 1500 > 4096
  assert.equal(full.status, 507);
  const body = await full.json();
  assert.equal(body.error.code, 'OVERLAY_STORAGE_FULL');
  assert.match(body.error.message, /合計の上限/);
  assert.equal(images().get(d3.id), null);
  // すでに持っているデバイスの差し替えは、前の画像の分を差し引いて数える
  await pushOk(d1.key, webp(1500));
  await pushOk(d1.key, webp(2500)); // 1500 + 2500 = 4000
  assert.equal(images().totalBytes, 4000);
  assert.equal((await push(d1.key, webp(2700))).status, 507, '差し替えでも合計を超えるなら断る'); // 1500 + 2700 > 4096
  assert.equal(images().get(d1.id).buf.length, 2500, '断ったときは前の画像のまま');
  // 削除で空く
  assert.equal((await admin.client.delete(`${A}/${d2.id}`)).status, 200);
  assert.equal(images().totalBytes, 2500);
  await pushOk(d3.key, webp(1500));
  assert.equal(images().totalBytes, 4000);
  for (const d of [d1, d3]) assert.equal((await admin.client.delete(`${A}/${d.id}`)).status, 200);
  assert.deepEqual([images().size, images().totalBytes], [0, 0]);

  // 設定: 既定は 64 MiB。1 枚の上限（OVERLAY_MAX_BYTES）より小さくはならない
  const base = { DATABASE_URL: 'postgres://a', DATABASE_SYSTEM_URL: 'postgres://b', LTCS_MASTER_KEY: 'k', PUBLIC_ORIGIN: 'https://lt.example.com' };
  assert.deepEqual(loadConfig(base).overlay.totalMaxBytes, 64 * 1024 * 1024);
  assert.equal(loadConfig({ ...base, OVERLAY_TOTAL_MAX_BYTES: '8388608' }).overlay.totalMaxBytes, 8388608);
  assert.equal(loadConfig({ ...base, OVERLAY_TOTAL_MAX_BYTES: '10', OVERLAY_MAX_BYTES: '2048' }).overlay.totalMaxBytes, 2048);
  assert.equal(createOverlayImages().totalMaxBytes, 64 * 1024 * 1024, '設定を渡さないときも既定の上限');

  // 置き場所だけの確かめ（上限・差し引き・テナントごとの破棄）
  const store = createOverlayImages({ totalMaxBytes: 100 });
  store.save('a', webp(60), { tenantId: 't1' });
  assert.equal(store.fits('b', 41), false);
  assert.equal(store.fits('b', 40), true);
  assert.equal(store.fits('a', 100), true, '差し替えは差し引き');
  assert.throws(() => store.save('b', webp(41), { tenantId: 't2' }), (e) => e.code === 'OVERLAY_TOTAL_EXCEEDED');
  store.save('b', webp(40), { tenantId: 't2' });
  assert.equal(store.totalBytes, 100);
  const changed = [];
  store.onChange((id) => changed.push(id));
  assert.equal(store.removeTenant('t1'), 1);
  assert.deepEqual(changed, ['a']);
  assert.deepEqual([store.size, store.totalBytes, store.get('a')], [1, 40, null]);
});

test('テナントの削除（CLI からの tenant.deleted の知らせ）: そのテナントのデバイスの画像を消す（ほかのテナントの画像は残す）', async () => {
  const B = '/api/t/other/admin/devices';
  const mine = await create({ kind: 'overlay', name: '残る送出' });
  const mineKey = await issueKey(mine.id);
  const theirs = await create({ kind: 'overlay', name: '消える送出' }, otherAdmin, B);
  const theirsKey = await issueKey(theirs.id, otherAdmin, B);
  await pushOk(mineKey, webp(100));
  await pushOk(theirsKey, webp(100));
  assert.equal(images().size, 2);
  // CLI は別のプロセスで行を消し、知らせ（NOTIFY → bus）だけが届く
  env.deps.bus.emit('tenant.deleted', { tenantId: tB });
  assert.equal(images().get(theirs.id), null);
  assert.ok(images().get(mine.id));
  assert.equal((await admin.client.delete(`${A}/${mine.id}`)).status, 200);
  assert.deepEqual([images().size, images().totalBytes], [0, 0]);
  assert.equal((await one('SELECT count(*)::int AS n FROM devices WHERE id = $1', [theirs.id])).n, 1);
});
