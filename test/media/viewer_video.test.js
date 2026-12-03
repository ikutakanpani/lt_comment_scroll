'use strict';

// 一般参加者への映像の公開（中継サーバの負荷を抑える）。仕様: doc/v2/07_media_servers.md §17、05 §4.3・§4.4、09 §2.8
//   設定はテナント・大会・トラック。トラック → 大会 → テナントの順に上書きし、どれも決めていなければ公開する。
//   OFF のときに映像（視聴のトークン）を受け取れるのは、運営（event.operate）と会場の機器（キオスク）だけ。
//   メンバー・ゲスト・発表者は VIDEO_CLOSED（コメントは使える）。変えたら、トラックを見ている画面へ track:viewer-video。

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { socketOf, ask, waitFor } = require('../helpers/socket');
const { createGuestLink } = require('../../src/auth/guests');

const authnFactory = () => new SoftAuthenticator();
const sockets = [];
let env;
let tA;
let ev;
let admin;
let member;
let presenter;
let guest;
let kiosk;
const err = (r) => r.body && r.body.error && r.body.error.code;
const E = '/api/t/demo/e/lt1';

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
  presenter = await newUser(env, authnFactory, { tenantId: tA, email: 'p@example.com', nickname: '発表者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role, event_id, program_id) VALUES ($1, $2, 'presenter', $3, $4)",
    [tA, presenter.userId, ev.eventId, ev.programId]);
  // ゲスト
  const link = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.eventId });
  guest = env.client({ ip: '203.0.113.9' });
  assert.equal((await guest.post(`/api/guest-links/${link.token}/join`, { nickname: 'ゲスト', acceptTerms: true })).status, 201);
  // キオスク（会場モニター。トラックに割り当て）
  const A = '/api/t/demo/admin/devices';
  const k = (await admin.client.post(A, { kind: 'kiosk', name: '会場モニター' })).body.device;
  const key = (await admin.client.post(`${A}/${k.id}/key`)).body.key;
  assert.equal((await admin.client.put(`${A}/${k.id}/assignment`, { eventId: ev.eventId, trackId: ev.trackId })).status, 200);
  kiosk = env.client();
  assert.equal((await kiosk.post('/api/kiosk/resolve', { key }, { csrf: false })).status, 200);
  // オンエア
  const op = await socketOf(env, admin.client, sockets);
  assert.equal((await ask(op, 'track:set-on-air', { trackId: ev.trackId, programId: ev.programId })).ok, true);
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
});

const viewStatus = async (client, body = { trackId: ev.trackId }) => {
  const r = await client.post('/api/livekit/view-token', body);
  return r.status === 200 ? 'ok' : err(r);
};
const everyone = async () => ({
  admin: await viewStatus(admin.client),
  kiosk: await viewStatus(kiosk),
  member: await viewStatus(member.client),
  presenter: await viewStatus(presenter.client, { programId: ev.programId }),
  guest: await viewStatus(guest),
});
const tenantVideo = (v) => admin.client.patch('/api/t/demo/admin/settings', { viewerVideo: v });
const eventVideo = (v) => admin.client.patch(`${E}/manage`, { settings: { viewerVideo: v } });
const trackVideo = (v) => admin.client.patch(`${E}/tracks/${ev.trackId}`, { viewerVideo: v });

test('既定は公開（いまと同じ）。テナントで OFF にすると、運営と会場の機器だけが映像を受け取れる', async () => {
  assert.deepEqual(await everyone(), { admin: 'ok', kiosk: 'ok', member: 'ok', presenter: 'ok', guest: 'ok' });
  const r = await tenantVideo(false);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.settings.viewerVideo, false);
  assert.deepEqual(await everyone(), { admin: 'ok', kiosk: 'ok', member: 'VIDEO_CLOSED', presenter: 'VIDEO_CLOSED', guest: 'VIDEO_CLOSED' });
  // 演目を指定した視聴も同じ（会場モニターの演目指定の URL を一般参加者が開いても出ない）
  assert.equal(await viewStatus(member.client, { programId: ev.programId }), 'VIDEO_CLOSED');
  // 断られた理由は日本語で
  const denied = await member.client.post('/api/livekit/view-token', { trackId: ev.trackId });
  assert.equal(denied.status, 403);
  assert.match(denied.body.error.message, /会場/);
});

test('大会・トラックで上書きでき、既定（null）は上位に従う', async () => {
  // テナントは OFF のまま（前の試験）。大会で ON → 公開
  assert.equal((await eventVideo(true)).status, 200);
  assert.equal(await viewStatus(member.client), 'ok');
  // トラックで OFF → 非公開（大会より優先）
  const t = await trackVideo(false);
  assert.equal(t.status, 200, JSON.stringify(t.body));
  assert.equal(t.body.track.viewerVideoSetting, false);
  assert.equal(t.body.track.viewerVideo, false);
  assert.equal(await viewStatus(member.client), 'VIDEO_CLOSED');
  // トラックを「大会に従う」へ → 大会の ON
  assert.equal((await trackVideo(null)).body.track.viewerVideo, true);
  assert.equal(await viewStatus(member.client), 'ok');
  // 大会を「テナントに従う」へ → テナントの OFF
  assert.equal((await eventVideo(null)).status, 200);
  assert.equal(await viewStatus(member.client), 'VIDEO_CLOSED');
  // 大会の中身（参加者の画面）は実効の値を返す。大会の管理は上書きの値も返す
  const d = await member.client.get(E);
  assert.equal(d.body.tracks[0].viewerVideo, false);
  const m = await admin.client.get(`${E}/manage`);
  assert.equal(m.body.tracks[0].viewerVideoSetting, null);
  assert.equal(m.body.tenantViewerVideo, false);
  assert.equal(m.body.event.settings.viewerVideo, undefined);
  // テナントを公開に戻す
  assert.equal((await tenantVideo(true)).status, 200);
  assert.equal(await viewStatus(member.client), 'ok');
});

test('入力の誤り: true・false・null（大会・トラック）以外は断る。テナントは null も断る', async () => {
  assert.equal(err(await tenantVideo('off')), 'VALIDATION_ERROR');
  assert.equal(err(await tenantVideo(null)), 'VALIDATION_ERROR');
  assert.equal(err(await eventVideo('yes')), 'VALIDATION_ERROR');
  assert.equal(err(await trackVideo(1)), 'VALIDATION_ERROR');
  // 変えられるのは管理者だけ
  assert.equal((await member.client.patch(`${E}/tracks/${ev.trackId}`, { viewerVideo: false })).status, 403);
  // 記録に残る
  const a = await env.su.query("SELECT action, details FROM audit_logs WHERE action IN ('tenant.settings', 'event.update', 'track.update') AND details->'keys' ? 'viewerVideo'");
  assert.ok(a.rows.some((x) => x.action === 'tenant.settings'));
  assert.ok(a.rows.some((x) => x.action === 'track.update'));
});

test('変えたら、トラックを見ている画面へすぐ知らせる（track:join の応答にも実効の値）', async () => {
  const s = await socketOf(env, member.client, sockets);
  await ask(s, 'event:join', { eventId: ev.eventId });
  const j = await ask(s, 'track:join', { trackId: ev.trackId });
  assert.equal(j.track.viewerVideo, true);
  let got = waitFor(s, 'track:viewer-video');
  assert.equal((await trackVideo(false)).status, 200);
  assert.deepEqual(await got, { trackId: ev.trackId, viewerVideo: false });
  got = waitFor(s, 'track:viewer-video');
  assert.equal((await tenantVideo(false)).status, 200); // テナントを変えても、トラックの上書き（OFF）のまま
  assert.deepEqual(await got, { trackId: ev.trackId, viewerVideo: false });
  got = waitFor(s, 'track:viewer-video');
  assert.equal((await trackVideo(null)).status, 200);
  assert.deepEqual(await got, { trackId: ev.trackId, viewerVideo: false }); // 大会 → テナントの OFF
  got = waitFor(s, 'track:viewer-video');
  assert.equal((await tenantVideo(true)).status, 200);
  assert.deepEqual(await got, { trackId: ev.trackId, viewerVideo: true });
});
