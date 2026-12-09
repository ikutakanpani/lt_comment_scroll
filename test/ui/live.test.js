'use strict';

// 画面: 会場モニター（public/live.html・js/live.js）。実物の画面の JS を jsdom で動かす（LiveKit の接続は偽物）。
// 視聴のトークンは本物の API（POST /api/livekit/view-token。演目の実効ソースの部屋と中継サーバ）。
// 仕様: doc/v2/06_api_realtime.md §2.6・§4、07 §5・§6、01 §4.9

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask } = require('../helpers/socket');
const { openPage, until } = require('../helpers/ui');
const { verify, addMediaServer, postWebhook, published, unpublished } = require('../helpers/media');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];
let env;
let tA;
let ev;
let p2;
let kvm;
let admin;
let member;

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  p2 = (await env.su.query(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, sort_order) VALUES ($1, $2, $3, '二番目', $4, 2) RETURNING id",
    [tA, ev.eventId, ev.trackId, env.mediaServerId],
  )).rows[0].id;
  kvm = (await env.su.query(
    "INSERT INTO devices (tenant_id, code, kind, io_class, name, media_server_id) VALUES ($1, 'kvm-1', 'nanokvm', 'input', 'KVM', $2) RETURNING id",
    [tA, env.mediaServerId],
  )).rows[0].id;
  await env.su.query('INSERT INTO device_event_bindings (device_id, event_id, tenant_id) VALUES ($1, $2, $3)', [kvm, ev.eventId, tA]);
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

const rooms = () => globalThis.__livekit.connects.length;
/** つないだ部屋（偽の LiveKit の記録。トークンは VM1 の鍵で署名されている） */
const connected = () => globalThis.__livekit.connects.map((c) => ({ url: c.url, room: verify(c.token).video.room }));

test('会場モニター: オンエア・入力ソースの切替で映像をつなぎ替え、コメントを流し、投影・PIP を重ねる', async () => {
  const op = await socketOf(env, admin.client, sockets);
  const poster = await socketOf(env, member.client, sockets);
  await ask(poster, 'program:join', { programId: ev.programId });
  const page = await openPage(env, member.client, '/t/demo/lt1/tr/main/live', { html: 'live.html', script: 'live.js' });
  try {
    await until(() => page.text('#l-wait') === '演目の開始をお待ちください', { msg: '待機' });
    // オンエア → 視聴トークン → 部屋につなぐ
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId });
    await until(() => rooms() === 1, { msg: '映像の接続' });
    assert.deepEqual(connected().at(-1), { url: 'wss://webrtc.example.test', room: `lt-${ev.programId}` });
    // 流れるコメント
    await ask(poster, 'comment:create', { programId: ev.programId, body: '流れて' });
    await until(() => page.$$('#l-dm .dm-item').some((n) => n.textContent === '流れて'), { msg: '流れるコメント' });
    // もう一度流す（モデレーター）
    const c = (await ask(poster, 'comment:create', { programId: ev.programId, body: '強調' })).comment;
    assert.equal((await admin.client.post(`/api/t/demo/e/lt1/comments/${c.id}/flow`)).status, 200);
    await until(() => page.$('#l-dm .dm-item.dm-pick'), { msg: '強調の再表示' });
    // 投影（一覧）
    await admin.client.post(`/api/t/demo/e/lt1/programs/${ev.programId}/projection`, { kind: 'list', title: 'ランキング', commentIds: [c.id] });
    await until(() => page.$('.proj-layer:not(.hidden) .proj-item'), { msg: '一覧の投影' });
    // 入力ソースを NanoKVM へ → 同じ演目のまま映像だけ取り直す（ダブルバッファ）
    await ask(op, 'program:set-source', { programId: ev.programId, kind: 'device', deviceId: kvm });
    await until(() => rooms() === 2, { msg: 'ソースの切替で取り直し' });
    assert.deepEqual(connected().at(-1), { url: 'wss://webrtc.example.test', room: 'lt-dev-kvm-1' }, 'NanoKVM の部屋（ホームの中継サーバ）');
    assert.ok(page.$('.proj-layer:not(.hidden) .proj-item'), 'ソースの切替では投影は残る');
    // PIP: 送出元と画像があり、演目の表示が ON のときだけ出る
    const ov = (await env.su.query("INSERT INTO devices (tenant_id, code, kind, io_class, name) SELECT tenant_id, 'ov-1', 'overlay', 'input', 'OV' FROM events WHERE id = $1 RETURNING id", [ev.eventId])).rows[0].id;
    await env.su.query('INSERT INTO device_event_bindings (device_id, event_id, tenant_id) SELECT $1, id, tenant_id FROM events WHERE id = $2', [ov, ev.eventId]);
    await ask(op, 'track:overlay-device', { trackId: ev.trackId, deviceId: ov });
    env.deps.overlayImages.save(ov, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(8)]));
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(page.$('.overlay-wrap.hidden'), '演目の PIP の表示が OFF の間は出ない');
    await ask(op, 'program:set-overlay-visible', { programId: ev.programId, visible: true });
    await until(() => page.$('.overlay-wrap:not(.hidden) img.overlay-img'), { msg: 'PIP の表示' });
    assert.match(page.$('img.overlay-img').getAttribute('src'), /^\/api\/t\/demo\/e\/lt1\/tr\/main\/overlay\.webp\?v=\d+$/);
    // 別の演目へ: 流れるコメント・投影は消え、映像をつなぎ替える
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: p2 });
    await until(() => rooms() === 3 && page.$$('#l-dm .dm-item').length === 0 && page.$('.proj-layer.hidden'), { msg: '演目の切替' });
    assert.deepEqual(connected().at(-1), { url: 'wss://webrtc.example.test', room: `lt-${p2}` });
    // 前の演目のコメントは流れない
    await ask(poster, 'comment:create', { programId: ev.programId, body: '前の演目' });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(page.$$('#l-dm .dm-item').length, 0);
    // 待機へ
    await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: null });
    await until(() => page.text('#l-wait') === '演目の開始をお待ちください' && !page.$('#l-wait').classList.contains('hidden'), { msg: '待機へ' });
  } finally {
    page.close();
  }
});

test('演目を指定した会場モニター: 中継サーバが停止中なら映像は出せない旨を出し（コメントは流す）、演目の削除で知らせる', async () => {
  // 二番目の演目を「停止」の中継サーバへ（トークンを出さない）
  const vm2 = await addMediaServer(env, { name: 'VM2', wsUrl: 'wss://vm2.example.test', apiKey: 'key-vm2', status: 'disabled', tenantId: tA });
  await env.su.query('UPDATE programs SET media_server_id = $2 WHERE id = $1', [p2, vm2]);
  const page = await openPage(env, member.client, `/t/demo/lt1/p/${p2}/live`, { html: 'live.html', script: 'live.js' });
  try {
    await until(() => page.text('#l-wait') === '中継サーバが使えません（停止中か未割当です。管理者にお問い合わせください）。', { msg: 'トークンが取れない' });
    assert.equal(rooms(), 0);
    const poster = await socketOf(env, member.client, sockets);
    await ask(poster, 'program:join', { programId: p2 });
    await ask(poster, 'comment:create', { programId: p2, body: '演目指定' });
    await until(() => page.$$('#l-dm .dm-item').some((n) => n.textContent === '演目指定'), { msg: 'コメント' });
    assert.equal((await admin.client.delete(`/api/t/demo/e/lt1/programs/${p2}`)).status, 200);
    await until(() => page.text('#l-wait') === 'この演目は削除されました', { msg: '削除' });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(page.text('#l-wait'), 'この演目は削除されました', '後から待機の文言で上書きしない');
  } finally {
    page.close();
  }
});

test('会場モニター: 中継サーバを付け替えた演目は、配信が始まったら新しいサーバへつなぎ直す（同じ部屋ならつなぎ直さない）', async () => {
  const SECRET3 = 'vm3-livekit-api-secret-abcdefghijklmn';
  const vm3 = await addMediaServer(env, { name: 'VM3', wsUrl: 'wss://vm3.example.test', apiKey: 'key-vm3', secret: SECRET3, tenantId: tA });
  const p3 = (await env.su.query(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, sort_order) VALUES ($1, $2, $3, '三番目', $4, 3) RETURNING id",
    [tA, ev.eventId, ev.trackId, env.mediaServerId],
  )).rows[0].id;
  const page = await openPage(env, member.client, `/t/demo/lt1/p/${p3}/live`, { html: 'live.html', script: 'live.js' });
  try {
    await until(() => rooms() === 1, { msg: 'VM1 へ接続' });
    assert.equal(connected()[0].url, 'wss://webrtc.example.test');
    // 配信していない間に、トラックの中継サーバを VM3 へ付け替える（演目も一緒に移る。07 §4。画面には中継サーバを出さないので、
    // この時点ではつなぎ直さない）
    assert.ok((await admin.client.patch(`/api/t/demo/e/lt1/tracks/${ev.trackId}`, { defaultMediaServerId: vm3 })).body.moved >= 1);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(rooms(), 1);
    // 発表者が VM3 で配信を始める → live:status → 視聴のトークンを取り直して VM3 へ
    assert.equal(await postWebhook(env, published(`lt-${p3}`, `lt-present-${p3}`, 'TR_3'), { apiKey: 'key-vm3', secret: SECRET3 }), 200);
    await until(() => rooms() === 2, { msg: 'VM3 へつなぎ直し' });
    const last = globalThis.__livekit.connects[1];
    assert.deepEqual([last.url, verify(last.token, SECRET3).video.room], ['wss://vm3.example.test', `lt-${p3}`]);
  } finally {
    page.close();
    // 後の試験のために戻す（トラックはテナントの既定＝VM1 に従う。演目も一緒に戻る）
    await postWebhook(env, unpublished(`lt-${p3}`, `lt-present-${p3}`, 'TR_3'), { apiKey: 'key-vm3', secret: SECRET3 });
    await admin.client.patch(`/api/t/demo/e/lt1/tracks/${ev.trackId}`, { defaultMediaServerId: null });
  }
});
