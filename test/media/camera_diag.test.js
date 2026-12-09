'use strict';

// カメラ入力の送出の状態の記録（doc/v2/14_presenter_camera.md §5.1.1）: 報告の比べ方・ログに残す行・経路の権限。

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCameraDiag, sanitize, problemsOf, GAP_MS } = require('../../src/media/cameraDiag');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');

const ok = { codec: 'vp9', quality: '1080', vis: 'visible', focus: true, capFrames: 300, capFps: 30, encFrames: 290, sentFps: 29.6,
  paintFps: 30, lagMs: 12, width: 1920, height: 1080, limit: 'none', encoder: 'libvpx', trackState: 'live', muted: false };

function harness() {
  const lines = [];
  let t = 1_000_000;
  const d = createCameraDiag({ log: { info: (m) => lines.push(m) }, now: () => t });
  return { d, lines, advance: (ms) => { t += ms; }, clear: () => lines.splice(0) };
}

test('取り出し: 形の違う値・知らない値は null。符号化器の名前は印字できる文字だけ・40 文字まで', () => {
  const s = sanitize({ ...ok, codec: 'h265', vis: 'x', capFps: -1, lagMs: 'a', encoder: `ab\u0000c${'x'.repeat(60)}`, extra: 1 });
  assert.deepEqual([s.codec, s.vis, s.capFps, s.lagMs, s.encoder.length, s.encoder.slice(0, 3)], [null, null, null, null, 40, 'abc']);
  assert.equal('extra' in s, false);
  assert.deepEqual(sanitize(null).codec, null);
});

test('異常の判定: 取り込みが止まった／符号化だけ止まった／描画だけ止まった／隠れ扱い・処理の遅れ', () => {
  const prev = sanitize(ok);
  assert.deepEqual(problemsOf(sanitize({ ...ok, capFrames: 480, encFrames: 470 }), prev), [], '進んでいれば異常なし');
  assert.deepEqual(problemsOf(sanitize({ ...ok, capFrames: 300, encFrames: 290, paintFps: 0 }), prev), ['capture'], '取り込みが止まれば、描画の止まりは数えない');
  assert.deepEqual(problemsOf(sanitize({ ...ok, capFrames: 480, encFrames: 290 }), prev), ['encode']);
  assert.deepEqual(problemsOf(sanitize({ ...ok, capFrames: 480, encFrames: 470, paintFps: 0, vis: 'hidden' }), prev), ['paint', 'hidden'], '送出は続いていて、描画だけ止まった');
  assert.deepEqual(problemsOf(sanitize({ ...ok, capFrames: 480, encFrames: 470, lagMs: 2500 }), prev), ['lag']);
  assert.deepEqual(problemsOf(sanitize({ ...ok, trackState: 'ended', muted: true }), null), ['ended', 'muted'], '比べる相手が無くても分かるもの');
});

test('ログ: 始め・異常が起きた瞬間と戻った瞬間・報告の途切れ・1 分ごとの要約・止めた', () => {
  const { d, lines, advance, clear } = harness();
  d.report('T1', '大会 ／ メイン', { ...ok, start: true });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[camdiag\] \[大会 ／ メイン\] 送出を始めました: VP9（libvpx）・1920×1080・取り込み 30fps・送出 30fps・描画 30fps・処理の遅れ 最大 12ms・表示中$/);
  clear();
  // ふつうに進んでいる間は、何も残さない
  advance(6000);
  d.report('T1', '大会 ／ メイン', { ...ok, capFrames: 480, encFrames: 470 });
  assert.deepEqual(lines, []);
  // 送出は続いているのに描画が止まり、隠れ扱い → その瞬間に 1 行
  advance(6000);
  d.report('T1', '大会 ／ メイン', { ...ok, capFrames: 660, encFrames: 650, paintFps: 0, vis: 'hidden' });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /異常: 確認の映像の描画が止まっている（送出は続いている）／ウィンドウが隠れ扱い。いま: .*描画 0fps.*隠れ扱い/);
  clear();
  advance(6000);
  d.report('T1', '大会 ／ メイン', { ...ok, capFrames: 840, encFrames: 830, paintFps: 0, vis: 'hidden' });
  assert.deepEqual(lines, [], '同じ異常が続く間は、くり返さない');
  // 戻った
  advance(6000);
  d.report('T1', '大会 ／ メイン', { ...ok, capFrames: 1020, encFrames: 1010 });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /戻りました: 確認の映像の描画が止まっている（送出は続いている）／ウィンドウが隠れ扱い/);
  clear();
  // 報告が途切れた（ウィンドウごと止まった）: 戻ったときに、何秒来なかったか
  advance(GAP_MS + 20000);
  d.report('T1', '大会 ／ メイン', { ...ok, capFrames: 2000, encFrames: 1990, lagMs: 38000 });
  assert.match(lines[0], /報告が 38 秒届いていませんでした（ウィンドウごと止まっていた・回線）/);
  assert.match(lines[1], /異常: ウィンドウの処理が止まった。いま: .*処理の遅れ 最大 38000ms/);
  // 1 分ごとの要約（始めてから 1 分たった: 6 秒×4＋38 秒）
  assert.match(lines[2], /要約: VP9（libvpx）.*（異常: ウィンドウの処理が止まった）$/);
  clear();
  d.stopped('T1', '大会 ／ メイン');
  assert.deepEqual(lines, ['[camdiag] [大会 ／ メイン] 送出を止めました']);
  clear();
  // 始め直し（つなぎ直し）は、前と比べない（コマ数が 0 から数え直しになる）
  d.report('T1', '大会 ／ メイン', { ...ok, start: true, capFrames: 5, encFrames: 4 });
  advance(6000);
  d.report('T1', '大会 ／ メイン', { ...ok, capFrames: 185, encFrames: 180 });
  assert.equal(lines.length, 1, '始めの 1 行だけ');
});

test('経路 POST /api/livekit/camera-diag: 会場コントロールを開ける人だけ（送出のトークンと同じ）', async () => {
  const env = await startTestApp();
  try {
    const tA = await seedTenant(env, 'demo', 'Demo');
    const ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
    const authn = () => new SoftAuthenticator();
    const admin = await newUser(env, authn, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
    await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
    const member = await newUser(env, authn, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
    const r = await admin.client.post('/api/livekit/camera-diag', { trackId: ev.trackId, ...ok, start: true });
    assert.deepEqual([r.status, r.body], [200, { ok: true }]);
    assert.equal((await admin.client.post('/api/livekit/camera-diag', { trackId: ev.trackId, stop: true })).status, 200);
    assert.equal((await member.client.post('/api/livekit/camera-diag', { trackId: ev.trackId, ...ok })).status, 403);
    assert.equal((await env.client().post('/api/livekit/camera-diag', { trackId: ev.trackId, ...ok })).status, 401);
    assert.equal((await admin.client.post('/api/livekit/camera-diag', { trackId: 'nope' })).status, 404);
  } finally {
    await env.stop();
  }
});
