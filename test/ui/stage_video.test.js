'use strict';

// 会場モニター・オーバーレイ編集の映像（livekitView.js）とオンエアの追従（stage-follow.js）の結合試験。
//   2026-11-30 の点検で見つかった不具合の再発の見張り:
//   - 発表者があとから配信を始め、配信中の知らせ（live:status）が映像（TrackSubscribed）より先に届くと、
//     同じ部屋への show() が今の部屋の映像の受け手を無効にして、映像が出ないままになった
//   - 照合の一時的な失敗で「停止」と知らされると、流れている映像に幕がかかり、配信中に戻っても消えなかった
//   - オーバーレイ編集で PIP の表示を切り替えた後（program:update）に配信が始まると、映像が出なかった
//   - 演目固定の画面で、その演目をほかのトラックへ移すと、切断で応答が消えて 10 秒後に「見られません」で止まった

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { openPage, until } = require('../helpers/ui');
const { socketOf, ask } = require('../helpers/socket');
const { postWebhook, published, unpublished } = require('../helpers/media');

const authnFactory = () => new SoftAuthenticator();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fakeTrack = () => ({ kind: 'video', attach() {}, detach() {} });
let env;
let tA;
let ev;
let admin;
let member;
const sockets = [];

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

const newProgram = async (title, trackId = ev.trackId) => (await env.su.query(
  'INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id, sort_order) VALUES ($1, $2, $3, $4, $5, 9) RETURNING id',
  [tA, ev.eventId, trackId, title, env.mediaServerId],
)).rows[0].id;

for (const order of ['track-first', 'webhook-first']) {
  test(`会場モニター: 発表者があとから配信を始めると映像が出る（${order === 'track-first' ? '映像が先' : '配信中の知らせが先'}）`, async () => {
    const p = await newProgram(`演目 ${order}`);
    const page = await openPage(env, member.client, `/t/demo/lt1/p/${p}/live`, { html: 'live.html', script: 'live.js' });
    try {
      await until(() => globalThis.__livekit.connects.length === 1, { msg: '接続' });
      await sleep(1800); // 映像が来ないまま待機の表示へ（SWAP_GRACE_MS 1.5 秒）
      assert.ok(!page.$('#l-wait').classList.contains('hidden'), '待機の表示');
      const room = globalThis.__livekit.connects[0].room;
      if (order === 'track-first') room.emit('trackSubscribed', fakeTrack(), {});
      assert.equal(await postWebhook(env, published(`lt-${p}`, `lt-present-${p}`, `TR_${order}`)), 200);
      await sleep(600); // 配信中の知らせで視聴のトークンを取り直す（同じ部屋なのでつなぎ直さない）
      if (order === 'webhook-first') room.emit('trackSubscribed', fakeTrack(), {});
      await until(() => page.$('#l-wait').classList.contains('hidden'), { msg: '映像が出る' });
      assert.equal(globalThis.__livekit.connects.length, 1, '同じ部屋へつなぎ直さない');
    } finally {
      page.close();
    }
  });
}

test('会場モニター: 映像が出ている間の「停止」の知らせでは幕をかけない（照合の一時的な失敗など）', async () => {
  const p = await newProgram('停止の揺れ');
  const page = await openPage(env, member.client, `/t/demo/lt1/p/${p}/live`, { html: 'live.html', script: 'live.js' });
  try {
    await until(() => globalThis.__livekit.connects.length === 1, { msg: '接続' });
    globalThis.__livekit.connects[0].room.emit('trackSubscribed', fakeTrack(), {});
    await until(() => page.$('#l-wait').classList.contains('hidden'), { msg: '映像が出る' });
    assert.equal(await postWebhook(env, published(`lt-${p}`, `lt-present-${p}`, 'TR_D')), 200);
    await sleep(400);
    assert.equal(await postWebhook(env, unpublished(`lt-${p}`, `lt-present-${p}`, 'TR_D')), 200);
    await sleep(400);
    assert.ok(page.$('#l-wait').classList.contains('hidden'), '停止の知らせだけでは幕をかけない');
    assert.equal(await postWebhook(env, published(`lt-${p}`, `lt-present-${p}`, 'TR_D2')), 200);
    await sleep(600);
    assert.ok(page.$('#l-wait').classList.contains('hidden'), '配信中に戻っても幕なし');
    assert.equal(globalThis.__livekit.connects.length, 1);
  } finally {
    page.close();
  }
});

test('オーバーレイ編集: PIP の表示を切り替えた後に配信が始まっても映像が出る', async () => {
  const p2 = await newProgram('PIP の後');
  const op = await socketOf(env, admin.client, sockets);
  await ask(op, 'event:join', { eventId: ev.eventId });
  assert.equal((await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: p2 })).ok, true);
  const page = await openPage(env, admin.client, '/t/demo/lt1/tr/main/overlay-edit', { html: 'overlay-edit.html', script: 'overlay-edit.js' });
  try {
    await until(() => globalThis.__livekit.connects.length === 1, { msg: '接続' });
    await sleep(1800);
    assert.equal((await ask(op, 'program:set-overlay-visible', { programId: p2, visible: true })).ok, true);
    await sleep(600);
    globalThis.__livekit.connects[0].room.emit('trackSubscribed', fakeTrack(), {});
    await until(() => page.text('#oe-live') === '● 受信中', { msg: '受信中' });
    assert.ok(page.$('#oe-wait').classList.contains('hidden'));
    assert.equal(globalThis.__livekit.connects.length, 1);
  } finally {
    page.close();
  }
});

test('演目固定の会場モニター（キオスク）: 演目をほかのトラックへ移しても止まらない', async () => {
  const sub = (await env.su.query(
    "INSERT INTO tracks (tenant_id, event_id, slug, name, sort_order) VALUES ($1, $2, 'sub', 'サブ', 2) RETURNING id",
    [tA, ev.eventId],
  )).rows[0].id;
  const p2 = await newProgram('サブの演目', sub);
  const A = '/api/t/demo/admin/devices';
  const kiosk = (await admin.client.post(A, { kind: 'kiosk', name: '控室' })).body.device;
  const key = (await admin.client.post(`${A}/${kiosk.id}/key`)).body.key;
  assert.equal((await admin.client.put(`${A}/${kiosk.id}/assignment`, { eventId: ev.eventId, programId: p2 })).status, 200);
  const k = env.client();
  assert.equal((await k.post('/api/kiosk/resolve', { key }, { csrf: false })).status, 200);
  const page = await openPage(env, k, `/t/demo/lt1/p/${p2}/live`, { html: 'live.html', script: 'live.js' });
  try {
    await until(() => globalThis.__livekit.connects.length === 1, { msg: '接続' });
    const mv = await admin.client.patch(`/api/t/demo/e/lt1/programs/${p2}`, { trackId: ev.trackId });
    assert.equal(mv.status, 200, JSON.stringify(mv.body));
    // 前は、切断で消えた応答が 10 秒後に「応答なし」になり、「このトラックは見られません」で止まった
    await sleep(11500);
    assert.doesNotMatch(page.text('#l-wait'), /見られません/);
    assert.match(page.text('#l-wait'), /お待ちください/);
  } finally {
    page.close();
  }
});
