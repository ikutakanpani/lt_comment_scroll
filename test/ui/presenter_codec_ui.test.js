'use strict';

// 画面: 発表ページの「送出コーデック」。サーバ合成のトラックのときだけ、自動の優先順（VP9HW→AV1HW→H264HW→VP9SW→
// AV1SW→H264SW）で選び、プルダウンで固定もできる。合成でないときは H.264 に固定し、選択肢も出さない。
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
let tA;

const presentUrl = (query = '') => `/t/demo/lt1/p/${ev.programId}/present${query}`;
const QUALITY = { width: 1920, height: 1080, fps: 24, maxBitrate: 6_000_000 };

/** 画面共有（getDisplayMedia）と、符号化の問い合わせ（Media Capabilities）の偽物を置く。
 *  hw: { vp9: [true], av1: [true], h264: [false] } のように、コーデックごとに powerEfficient を返す（未指定は false）。
 *  unsupported: Set にコーデック名を入れると、それを send できない（supported:false）と答える */
function fakeBrowser({ hw = {}, unsupported = new Set(), asked = [] } = {}) {
  return (w) => {
    const track = { kind: 'video', contentHint: '', stop() {}, addEventListener() {} };
    w.__track = track;
    Object.defineProperty(w.navigator, 'mediaDevices', {
      configurable: true,
      value: { getDisplayMedia: async () => ({ getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track] }) },
    });
    Object.defineProperty(w.navigator, 'mediaCapabilities', {
      configurable: true,
      value: {
        encodingInfo: async (c) => {
          const codec = String(c.video.contentType).split('/')[1].toLowerCase();
          asked.push({ codec, c });
          if (unsupported.has(codec)) return { supported: false, smooth: false, powerEfficient: false };
          return { supported: true, smooth: true, powerEfficient: !!hw[codec] };
        },
      },
    });
    Object.defineProperty(w.HTMLMediaElement.prototype, 'srcObject', { configurable: true, get() { return this.__src || null; }, set(v) { this.__src = v; } });
  };
}

/** このアプリの中継サーバに合成キーを発行する（＝そのトラックはサーバ合成になる） */
async function makeComposed() {
  await env.su.query(
    "UPDATE media_servers SET compose_key_hash = $2 WHERE id = $1",
    [env.mediaServerId, require('node:crypto').randomBytes(32)],
  );
  await env.media.reload();
}

const open = (query, setup) => openPage(env, admin.client, presentUrl(query), { html: 'present.html', script: 'present.js', setup });
const codecLine = (page) => page.$('#p-codec');
const codecHidden = (page) => page.$('#p-codec').classList.contains('hidden');
const selectWrap = (page) => page.$('#p-codec-wrap');
const selectVisible = (page) => !page.$('#p-codec-wrap').classList.contains('hidden');
const published = () => (globalThis.__livekit.publishes || []).map((p) => p.opts);
/** 送出の統計（RTCStatsReport）の偽物 */
const statsOf = (out, mimeType) => new Map([
  ['C1', { id: 'C1', type: 'codec', mimeType }],
  ['O1', { id: 'O1', type: 'outbound-rtp', kind: 'video', codecId: 'C1', bytesSent: 1000, ...out }],
]);

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  admin = await newUser(env, authnFactory, { tenantId: tA, email: 'admin@example.com', nickname: '管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tA, admin.userId]);
});
test.after(async () => {
  await env?.stop();
});

test('部品: 優先順の自動選択・固定の確認・表示の文言・統計の読み方', async () => {
  const lib = await import(pathToFileURL(path.join(__dirname, '..', '..', 'public', 'js', 'publish-codec.js')).href);

  // 自動の優先順: 上から順に、送れる・ハードウェアかを確かめ、最初に当てはまるものを選ぶ
  const mkProbe = (caps) => async (codec) => caps[codec] || { supported: false, hw: null };
  // 全部ハードウェアが使える: 先頭の VP9(HW)
  assert.equal((await lib.pickAuto(mkProbe({ vp9: { supported: true, hw: true }, av1: { supported: true, hw: true }, h264: { supported: true, hw: true } }), QUALITY)).codec, 'vp9');
  // VP9 はソフト、AV1 はハード: AV1(HW)（VP9HW は無いので飛ばす）
  assert.equal((await lib.pickAuto(mkProbe({ vp9: { supported: true, hw: false }, av1: { supported: true, hw: true }, h264: { supported: true, hw: true } }), QUALITY)).codec, 'av1');
  // HW がどれも無い: SW の先頭＝VP9(SW)
  const sw = await lib.pickAuto(mkProbe({ vp9: { supported: true, hw: false }, av1: { supported: true, hw: false }, h264: { supported: true, hw: false } }), QUALITY);
  assert.deepEqual([sw.codec, sw.hw], ['vp9', false]);
  // VP9・AV1 が送れない: H.264(HW) があればそれ
  assert.equal((await lib.pickAuto(mkProbe({ h264: { supported: true, hw: true } }), QUALITY)).codec, 'h264');
  // 何も分からない（probe が null）: 先頭の VP9 を試す（送れないとは言えない）→ hw は null
  assert.deepEqual(await lib.pickAuto(async () => ({ supported: null, hw: null }), QUALITY).then((p) => [p.codec, p.hw]), ['vp9', null]);
  // 全部だめ: H.264(ソフト) に落ちる（配信を止めない）
  assert.deepEqual(await lib.pickAuto(mkProbe({}), QUALITY).then((p) => [p.codec, p.hw]), ['h264', false]);

  // 固定: 送れるものはそのまま。送れない・HW が無いのに HW を望むと null（呼び出し側で自動に落とす）
  const probe = mkProbe({ vp9: { supported: true, hw: false }, h264: { supported: true, hw: true } });
  assert.deepEqual(await lib.pickFixed({ codec: 'vp9', hw: false }, probe, QUALITY).then((p) => p.codec), 'vp9');
  assert.equal(await lib.pickFixed({ codec: 'vp9', hw: true }, probe, QUALITY), null, 'HW を望むのにソフト');
  assert.equal(await lib.pickFixed({ codec: 'av1', hw: false }, probe, QUALITY), null, '送れない');

  // 決め方（発表ページ・カメラ入力で共通）: 合成でなければ選択を見ずに H.264。固定が使えなければ自動に落とし、選んだ値を残す
  assert.deepEqual(await lib.decideCodec({ composed: false, want: { codec: 'av1', hw: false }, probe, quality: QUALITY }).then((p) => [p.codec, p.auto]), ['h264', false]);
  const failed = await lib.decideCodec({ composed: true, want: { codec: 'vp9', hw: true }, probe, quality: QUALITY });
  assert.deepEqual([failed.codec, failed.hw, failed.auto, failed.fixedFailed], ['h264', true, true, { codec: 'vp9', hw: true }]);
  const fixed = await lib.decideCodec({ composed: true, want: { codec: 'vp9', hw: false }, probe, quality: QUALITY });
  assert.deepEqual([fixed.codec, fixed.hw, fixed.auto], ['vp9', false, false]);
  assert.deepEqual((await lib.decideCodec({ composed: true, want: null, probe, quality: QUALITY })).probe, { supported: true, hw: true }, '自動でも、選んだコーデックの見込みを持つ（配信中の表示で使う）');

  // 表示の文言
  assert.equal(lib.pickText({ codec: 'vp9', hw: true, auto: true }), '送出コーデック: VP9（自動・ハードウェア）');
  assert.equal(lib.pickText({ codec: 'av1', hw: false, auto: false }), '送出コーデック: AV1（固定・ソフトウェア（CPU））');
  assert.equal(lib.pickText(failed), '送出コーデック: H.264（自動・ハードウェア） ／ 選んだ「VP9（ハードウェア）」はこの端末では使えません');

  // publishTrack に渡す設定: VP9・AV1 は時間方向だけの階層（L1T3。livekit-client の既定の L3T3_KEY にしない）。
  // 合成のトラックは予備なし（false を明示。指定しないと既定で VP8 が付く）。合成でないトラック（H.264）は今までどおり
  assert.deepEqual(lib.codecPublishOptions('h264', { composed: false }), { videoCodec: 'h264' });
  assert.deepEqual(lib.codecPublishOptions('h264', { composed: true }), { videoCodec: 'h264', backupCodec: false });
  assert.deepEqual(lib.codecPublishOptions('vp9', { composed: true }), { videoCodec: 'vp9', scalabilityMode: 'L1T3', backupCodec: false });
  assert.deepEqual(lib.codecPublishOptions('av1', { composed: true }), { videoCodec: 'av1', scalabilityMode: 'L1T3', backupCodec: false });

  // 統計: 実際の符号化器
  assert.equal(lib.readEncoder(new Map()), null);
  const s = lib.readEncoder(statsOf({ encoderImplementation: 'libaom', powerEfficientEncoder: false, framesPerSecond: 23.6, qualityLimitationReason: 'cpu' }, 'video/AV1'));
  assert.deepEqual(s, { codec: 'AV1', encoder: 'libaom', hw: false, fps: 24, limit: 'cpu' });
  assert.equal(lib.encoderText(s), '送出コーデック: AV1 ／ 符号化器: libaom（ソフトウェア（CPU）） ／ 24 fps ／ 制限: CPU');
  // ブラウザが符号化器を出さないときは、見込みで補って「・見込み」と付ける
  const hidden = lib.readEncoder(statsOf({ framesPerSecond: 15 }, 'video/AV1'));
  assert.equal(lib.encoderText(hidden, { supported: true, hw: false }), '送出コーデック: AV1 ／ 符号化器: —（ソフトウェア（CPU）・見込み） ／ 15 fps');
});

test('合成でないトラック: H.264 に固定して送り、プルダウンも出さない', async () => {
  const page = await open('', fakeBrowser({ hw: { vp9: true, av1: true } }));
  try {
    await until(() => page.$('#p-title').textContent.includes('発表'), { msg: '読み込み' });
    click(page, page.$('#p-start'));
    await until(() => published().length === 1, { msg: '送出' });
    const o = published()[0];
    assert.deepEqual([o.videoCodec, o.simulcast, o.backupCodec, o.scalabilityMode], ['h264', false, undefined, undefined]);
    assert.deepEqual(o.screenShareEncoding, { maxBitrate: 6_000_000, maxFramerate: 24 }, '画質のプリセットを画面共有の送出に渡す');
    assert.deepEqual([o.degradationPreference, page.window.__track.contentHint], ['maintain-resolution', 'motion'], '動き優先・解像度は維持（今までどおり）');
    assert.equal(selectVisible(page), false, '合成でないので選択肢は出さない');
    assert.ok(codecHidden(page), '合成でないので 1 行も出さない');
  } finally {
    page.close();
  }
});

test('合成のトラック・自動: VP9 をソフトでしか送れない端末では、VP9（HW）を飛ばして H.264（HW）を選ぶ', async () => {
  await makeComposed();
  const asked = [];
  // VP9 はソフト、AV1 は送れない、H.264 はハード → 自動は VP9HW→(VP9SW は後に回る)→AV1HW(送れない)→H264HW で H.264
  const page = await open('', fakeBrowser({ hw: { vp9: false, h264: true }, unsupported: new Set(['av1']), asked }));
  try {
    await until(() => selectVisible(page), { msg: 'プルダウンが出る' });
    click(page, page.$('#p-start'));
    await until(() => published().length === 1, { msg: '送出' });
    const o = published()[0];
    assert.deepEqual([o.videoCodec, o.backupCodec], ['h264', false], '自動でハードウェアのある H.264 を選ぶ（合成なので予備なし）');
    const askedCodecs = asked.map((a) => a.codec);
    assert.ok(askedCodecs.indexOf('vp9') < askedCodecs.indexOf('h264'), '優先順に確かめる（VP9 → … → H.264）');
  } finally {
    page.close();
  }
});

test('合成のトラック・自動: ハードウェアがどれも無ければ、ソフトの先頭（VP9）で送る（L1T3・予備なし）', async () => {
  await makeComposed();
  const page = await open('', fakeBrowser({ hw: {} }));
  try {
    await until(() => codecLine(page).textContent === '送出コーデック: VP9（自動・ソフトウェア（CPU））', { msg: '配信の前の見込み' });
    click(page, page.$('#p-start'));
    await until(() => published().length === 1, { msg: '送出' });
    const o = published()[0];
    assert.equal(o.videoCodec, 'vp9', 'ソフトの先頭は VP9');
    assert.deepEqual([o.scalabilityMode, o.backupCodec], ['L1T3', false], '合成のトラックは予備なし（livekit-client の既定の VP8 も付けない）');
  } finally {
    page.close();
  }
});

test('合成のトラック: プルダウンの変更の処理は 1 回だけ（配信を始め・止めしても重ならない）', async () => {
  await makeComposed();
  const asked = [];
  // VP9 がハード＝自動は 1 回の問い合わせで決まる
  const page = await open('', fakeBrowser({ hw: { vp9: true }, asked }));
  try {
    await until(() => selectVisible(page) && codecLine(page).textContent === '送出コーデック: VP9（自動・ハードウェア）', { msg: '見込み' });
    for (let i = 0; i < 2; i++) {
      click(page, page.$('#p-start'));
      await until(() => published().length === i + 1 && page.$('#p-live').textContent === '● LIVE', { msg: '配信' });
      click(page, page.$('#p-stop'));
      await until(() => page.$('#p-live').textContent === '停止中', { msg: '停止' });
    }
    await new Promise((r) => setTimeout(r, 100));
    const before = asked.length;
    page.$('#p-codec-sel').value = 'auto';
    page.$('#p-codec-sel').dispatchEvent(new page.window.Event('change'));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(asked.length - before, 1, '変更 1 回につき、問い合わせは 1 回（処理が重なっていない）');
  } finally {
    page.close();
  }
});

test('合成のトラック・プルダウンで固定: 選んだコーデックで送り、配信中は実際の符号化器を出す', async () => {
  await makeComposed();
  const page = await open('', fakeBrowser({ hw: { av1: true } }));
  try {
    await until(() => selectVisible(page), { msg: 'プルダウンが出る' });
    // 選択肢は「自動」＋6 通り
    const opts = [...page.$('#p-codec-sel').options].map((o) => o.value);
    assert.deepEqual(opts, ['auto', 'vp9:hw', 'av1:hw', 'h264:hw', 'vp9:sw', 'av1:sw', 'h264:sw']);
    page.$('#p-codec-sel').value = 'av1:hw';
    page.$('#p-codec-sel').dispatchEvent(new page.window.Event('change'));
    globalThis.__livekit.stats = statsOf({ encoderImplementation: 'VideoToolbox', powerEfficientEncoder: true, framesPerSecond: 24, qualityLimitationReason: 'none' }, 'video/AV1');
    await until(() => codecLine(page).textContent === '送出コーデック: AV1（固定・ハードウェア）', { msg: '固定の見込み' });
    click(page, page.$('#p-start'));
    await until(() => published().length === 1, { msg: '送出' });
    assert.equal(published()[0].videoCodec, 'av1');
    await until(() => codecLine(page).textContent.includes('符号化器: VideoToolbox（ハードウェア）'), { msg: '実際の符号化器' });
    // 端末に覚える
    assert.equal(page.window.localStorage.getItem('ltcs_publish_codec'), 'av1:hw');
  } finally {
    page.close();
  }
});