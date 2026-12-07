'use strict';

// 画面: 発表ページの「送出コーデックの切り替え」（試験用。URL の ?codec=）と、ハードウェア符号化の確認。
// 仕様: doc/v2/09_portal_pwa.md §2.10。実物の画面の JS を jsdom で動かす（LiveKit・画面共有・ブラウザの問い合わせは偽物）。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser } = require('../helpers/flows');
const { openPage, until, click } = require('../helpers/ui');

const authnFactory = () => new SoftAuthenticator();
let env;
let ev;
let admin;
let lib;

const presentUrl = (query = '') => `/t/demo/lt1/p/${ev.programId}/present${query}`;
const QUALITY = { width: 1920, height: 1080, fps: 24, maxBitrate: 6_000_000 };

/** 画面共有（getDisplayMedia）と、符号化の問い合わせ（Media Capabilities）の偽物を置く */
function fakeBrowser({ powerEfficient = false, supported = true, asked = [] } = {}) {
  return (w) => {
    const track = { kind: 'video', contentHint: '', stop() {}, addEventListener() {} };
    Object.defineProperty(w.navigator, 'mediaDevices', {
      configurable: true,
      value: { getDisplayMedia: async () => ({ getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track] }) },
    });
    Object.defineProperty(w.navigator, 'mediaCapabilities', {
      configurable: true,
      value: { encodingInfo: async (c) => { asked.push(c); return { supported, smooth: supported, powerEfficient }; } },
    });
    // jsdom の video は MediaStream を受け取れない（プレビュー）
    Object.defineProperty(w.HTMLMediaElement.prototype, 'srcObject', { configurable: true, get() { return this.__src || null; }, set(v) { this.__src = v; } });
  };
}
const open = (query, setup) => openPage(env, admin.client, presentUrl(query), { html: 'present.html', script: 'present.js', setup });
const codecLine = (page) => page.$('#p-codec');
const published = () => (globalThis.__livekit.publishes || []).map((p) => p.opts);
/** 送出の統計（RTCStatsReport）の偽物 */
const statsOf = (out, mimeType) => new Map([
  ['C1', { id: 'C1', type: 'codec', mimeType }],
  ['O1', { id: 'O1', type: 'outbound-rtp', kind: 'video', codecId: 'C1', bytesSent: 1000, ...out }],
]);

test.before(async () => {
  lib = await import(pathToFileURL(path.join(__dirname, '..', '..', 'public', 'js', 'publish-codec.js')).href);
  env = await startTestApp({ socket: true });
  const tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
});
test.after(async () => {
  await env?.stop();
});

test('部品: URL の ?codec= の読み方・見込みの問い合わせ・統計の読み方', async () => {
  assert.deepEqual(lib.codecFromSearch(''), { codec: null, unknown: null });
  assert.deepEqual(lib.codecFromSearch('?x=1'), { codec: null, unknown: null });
  assert.deepEqual(lib.codecFromSearch('?codec=AV1'), { codec: 'av1', unknown: null });
  assert.deepEqual(lib.codecFromSearch('?codec=vp9&x=1'), { codec: 'vp9', unknown: null });
  assert.deepEqual(lib.codecFromSearch('?codec=h264'), { codec: 'h264', unknown: null });
  assert.deepEqual(lib.codecFromSearch('?codec=h265'), { codec: null, unknown: 'h265' }, 'H.265 は選べない（合成プログラムにソフトウェアの復号器が無い）');
  assert.deepEqual(lib.codecFromSearch('?codec=__proto__'), { codec: null, unknown: '__proto__' });

  // 見込み: ブラウザに、その大きさ・コマ数・ビットレートで聞く。powerEfficient がハードウェアの見込み
  const asked = [];
  const nav = (answer) => ({ mediaCapabilities: { encodingInfo: async (c) => { asked.push(c); return answer; } } });
  assert.deepEqual(await lib.probeEncoder('av1', QUALITY, nav({ supported: true, smooth: true, powerEfficient: true })), { supported: true, smooth: true, hw: true });
  assert.deepEqual(asked[0], { type: 'webrtc', video: { contentType: 'video/AV1', width: 1920, height: 1080, bitrate: 6_000_000, framerate: 24 } });
  assert.deepEqual(await lib.probeEncoder('vp9', QUALITY, nav({ supported: true, smooth: false, powerEfficient: false })), { supported: true, smooth: false, hw: false });
  assert.deepEqual(await lib.probeEncoder('av1', QUALITY, nav({ supported: false, smooth: false, powerEfficient: false })), { supported: false, smooth: false, hw: null });
  // 聞けないブラウザ・聞き方を知らないブラウザ: 分からない
  const none = { supported: null, smooth: null, hw: null };
  assert.deepEqual(await lib.probeEncoder('av1', QUALITY, {}), none);
  assert.deepEqual(await lib.probeEncoder('av1', QUALITY, { mediaCapabilities: { encodingInfo: async () => { throw new TypeError('x'); } } }), none);
  assert.equal(lib.probeText('av1', { supported: true, hw: true }), '送出コーデック（試験）: AV1 ／ ハードウェア符号化: あり');
  assert.equal(lib.probeText('vp9', { supported: true, hw: false }), '送出コーデック（試験）: VP9 ／ ハードウェア符号化: なし（CPU で符号化）');
  assert.equal(lib.probeText('h264', none), '送出コーデック（試験）: H.264 ／ ハードウェア符号化: 不明');
  assert.equal(lib.probeText('av1', { supported: false, hw: null }), '送出コーデック（試験）: AV1 ／ この端末では送れません');

  // 実際: 送出の統計から、コーデック・符号化器・ハードウェアかどうか・コマ数・制限の理由
  assert.equal(lib.readEncoder(new Map()), null);
  assert.equal(lib.readEncoder(null), null);
  const sw = lib.readEncoder(statsOf({ encoderImplementation: 'libaom', powerEfficientEncoder: false, framesPerSecond: 23.6, qualityLimitationReason: 'cpu' }, 'video/AV1'));
  assert.deepEqual(sw, { codec: 'AV1', encoder: 'libaom', hw: false, fps: 24, limit: 'cpu' });
  assert.equal(lib.encoderText(sw), '送出コーデック（試験）: AV1 ／ 符号化器: libaom（ソフトウェア（CPU）） ／ 24 fps ／ 制限: CPU');
  const hw = lib.readEncoder(statsOf({ encoderImplementation: 'VideoToolbox', powerEfficientEncoder: true, framesPerSecond: 24, qualityLimitationReason: 'none' }, 'video/H264'));
  assert.deepEqual(hw, { codec: 'H264', encoder: 'VideoToolbox', hw: true, fps: 24, limit: null });
  assert.equal(lib.encoderText(hw), '送出コーデック（試験）: H264 ／ 符号化器: VideoToolbox（ハードウェア） ／ 24 fps');
  assert.equal(lib.encoderText(null), '送出コーデック（試験）: 確認中…');
  // ブラウザが符号化器の名前・種類を出さないとき（実物の Chromium で、取り込みをしていないページがそうだった）: 見込みで補う
  const hidden = lib.readEncoder(statsOf({ framesPerSecond: 15 }, 'video/AV1'));
  assert.deepEqual(hidden, { codec: 'AV1', encoder: null, hw: null, fps: 15, limit: null });
  assert.equal(lib.encoderText(hidden), '送出コーデック（試験）: AV1 ／ 符号化器: —（種類は不明） ／ 15 fps');
  assert.equal(lib.encoderText(hidden, { supported: true, hw: false }), '送出コーデック（試験）: AV1 ／ 符号化器: —（ソフトウェア（CPU）・見込み） ／ 15 fps');
  assert.equal(lib.encoderText(hidden, { supported: true, hw: true }), '送出コーデック（試験）: AV1 ／ 符号化器: —（ハードウェア・見込み） ／ 15 fps');
  assert.equal(lib.encoderText(sw, { supported: true, hw: true }), '送出コーデック（試験）: AV1 ／ 符号化器: libaom（ソフトウェア（CPU）） ／ 24 fps ／ 制限: CPU', '実際の値があれば、見込みは使わない');
});

test('?codec= が無い: 今までどおり H.264 で送り、何も出さない（符号化の問い合わせもしない）', async () => {
  const asked = [];
  const page = await open('', fakeBrowser({ asked }));
  try {
    await until(() => !page.$('#p-start').classList.contains('hidden') && page.$('#p-title').textContent.includes('発表'), { msg: '読み込み' });
    click(page, page.$('#p-start'));
    await until(() => published().length === 1, { msg: '送出' });
    const o = published()[0];
    assert.deepEqual([o.videoCodec, o.simulcast, o.backupCodec], ['h264', false, undefined]);
    assert.deepEqual(o.videoEncoding, { maxBitrate: 6_000_000, maxFramerate: 24 });
    // 画面共有の送出の上限は screenShareEncoding で決まる（渡さないと、部品の既定の 2.5 Mbps・15 fps になる。2026-12-07 に見つけた）
    assert.deepEqual(o.screenShareEncoding, { maxBitrate: 6_000_000, maxFramerate: 24 }, '画質のプリセットを、画面共有の送出に渡す');
    await until(() => page.$('#p-live').textContent === '● LIVE', { msg: '配信中' });
    assert.ok(codecLine(page).classList.contains('hidden'), '試験用の 1 行は出さない');
    assert.equal(asked.length, 0);
  } finally {
    page.close();
  }
});

test('?codec=av1: 配信の前にハードウェア符号化の見込みを出し、AV1（予備に H.264）で送り、配信中は実際の符号化器を出す', async () => {
  const asked = [];
  const page = await open('?codec=av1', fakeBrowser({ powerEfficient: false, asked }));
  try {
    await until(() => codecLine(page).textContent === '送出コーデック（試験）: AV1 ／ ハードウェア符号化: なし（CPU で符号化）', { msg: '見込み' });
    assert.ok(!codecLine(page).classList.contains('hidden'));
    assert.equal(asked[0].video.contentType, 'video/AV1');
    globalThis.__livekit.stats = statsOf({ encoderImplementation: 'libaom', powerEfficientEncoder: false, framesPerSecond: 24, qualityLimitationReason: 'cpu' }, 'video/AV1');
    click(page, page.$('#p-start'));
    await until(() => published().length === 1, { msg: '送出' });
    const o = published()[0];
    assert.equal(o.videoCodec, 'av1');
    assert.deepEqual(o.backupCodec, { codec: 'h264', encoding: { maxBitrate: 6_000_000, maxFramerate: 24 } }, '復号できない端末のための予備');
    assert.deepEqual([o.simulcast, o.degradationPreference], [false, 'maintain-resolution']);
    assert.deepEqual(o.screenShareEncoding, { maxBitrate: 6_000_000, maxFramerate: 24 });
    await until(() => codecLine(page).textContent === '送出コーデック（試験）: AV1 ／ 符号化器: libaom（ソフトウェア（CPU）） ／ 24 fps ／ 制限: CPU', { msg: '実際の符号化器' });
    // 止めたら、見込みの表示に戻る
    click(page, page.$('#p-stop'));
    await until(() => codecLine(page).textContent === '送出コーデック（試験）: AV1 ／ ハードウェア符号化: なし（CPU で符号化）', { msg: '止めた後' });
  } finally {
    page.close();
  }
});

test('?codec=vp9 でハードウェアあり／このブラウザが送れないコーデック・知らない値は、案内を出して H.264 で送る', async () => {
  let page = await open('?codec=vp9', fakeBrowser({ powerEfficient: true }));
  try {
    await until(() => codecLine(page).textContent === '送出コーデック（試験）: VP9 ／ ハードウェア符号化: あり', { msg: 'VP9 の見込み' });
  } finally {
    page.close();
  }

  page = await open('?codec=av1', fakeBrowser());
  try {
    globalThis.__livekit.noAV1 = true; // このブラウザは AV1 で送れない（Safari など）
    await until(() => !page.$('#p-fallback-wrap') || page.$('#p-title').textContent.includes('発表'), { msg: '読み込み' });
    click(page, page.$('#p-start'));
    await until(() => published().length === 1, { msg: '送出' });
    assert.deepEqual([published()[0].videoCodec, published()[0].backupCodec], ['h264', undefined]);
    click(page, page.$('#p-stop'));
    await until(() => codecLine(page).textContent === '送出コーデック（試験）: このブラウザは AV1 で送れません。H.264 で送ります', { msg: '送れない案内' });
  } finally {
    page.close();
  }

  page = await open('?codec=h265', fakeBrowser());
  try {
    await until(() => codecLine(page).textContent === '送出コーデック（試験）: 「h265」は選べません（h264・vp9・av1）。H.264 で送ります', { msg: '知らない値' });
    click(page, page.$('#p-start'));
    await until(() => published().length === 1, { msg: '送出' });
    assert.equal(published()[0].videoCodec, 'h264');
  } finally {
    page.close();
  }
});
