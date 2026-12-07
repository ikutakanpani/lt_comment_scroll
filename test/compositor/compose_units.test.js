'use strict';

// サーバ側の映像合成（検証）の計算部分。仕様: doc/v2/15_server_compose_test.md §5.3
//   配置（stage-compositor/src/layout.mjs）が会場モニター（public/js/camera-view.js・overlay-view.js）と同じ結果になること、
//   I420 の絵の操作（frame.mjs: 置く・縮める・透過で重ねる）、試験用のトークン（tokens.mjs）。

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', '..', 'stage-compositor', 'src');
const load = (name) => import(path.join(SRC, name));

// 会場モニターの計算（camera-view.js の pipRect）。ブラウザ用の import を外して、計算の関数だけを読む
async function browserPipRect() {
  const file = path.join(__dirname, '..', '..', 'public', 'js', 'camera-view.js');
  const code = fs.readFileSync(file, 'utf8').replace(/^import .*$/m, '');
  const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
  return mod.pipRect;
}

test('演者 PIP の置き場所は、会場モニターの計算（camera-view.js）と同じ（偶数へのそろえの分だけ違ってよい）', async () => {
  const { cameraPipRect, frameRect } = await load('layout.mjs');
  const pipRect = await browserPipRect();
  const frame = frameRect(1920, 1080);
  assert.deepEqual(frame, { x: 0, y: 0, w: 1920, h: 1080 });
  const cases = [
    [{ x: 5, y: 70, w: 25 }, { x: 0, y: 0, w: 100, h: 100 }, 1920, 1080],
    [{ x: 70, y: 62, w: 25 }, { x: 20, y: 10, w: 60, h: 80 }, 854, 480],
    [{ x: 90, y: 90, w: 30 }, { x: 0, y: 0, w: 100, h: 100 }, 640, 480], // 右下へはみ出す → 内側へ寄せる
    [{ x: 0, y: 0, w: 40 }, { x: 30, y: 0, w: 40, h: 100 }, 1920, 1080], // 縦長に切り抜く
    [{ x: 50, y: 95, w: 20 }, { x: 10, y: 10, w: 50, h: 50 }, 1280, 720],
  ];
  for (const [pip, crop, vw, vh] of cases) {
    const want = pipRect(pip, crop, 1920, 1080, vw, vh);
    const got = cameraPipRect(pip, crop, frame, vw, vh);
    const near = (a, b, what) => assert.ok(Math.abs(a - b) <= 1.01, `${what}: ${a} と ${b}（${JSON.stringify({ pip, crop, vw, vh })}）`);
    near(got.dst.x, want.left, '左');
    near(got.dst.y, want.top, '上');
    near(got.dst.w, want.width, '幅');
    near(got.dst.h, Math.min(want.height, 1080 - got.dst.y), '高さ');
    // 切り抜き: 元の映像のうち使う四角形
    near(got.src.x, vw * (crop.x / 100), '切り抜きの左');
    near(got.src.w, vw * (crop.w / 100), '切り抜きの幅');
    near(got.src.h, vh * (crop.h / 100), '切り抜きの高さ');
    for (const v of [got.dst.x, got.dst.y, got.dst.w, got.dst.h, got.src.x, got.src.y, got.src.w, got.src.h]) assert.equal(v % 2, 0, '偶数');
    assert.ok(got.dst.x + got.dst.w <= 1920 && got.dst.y + got.dst.h <= 1080, '枠の中');
    assert.ok(got.src.x + got.src.w <= vw && got.src.y + got.src.h <= vh, '元の映像の中');
  }
  assert.equal(cameraPipRect({ x: 0, y: 0, w: 25 }, null, frame, 0, 0), null, '映像の大きさが分からない間は置かない');
});

test('主の映像の置き場所: 縦横比を保って中央（16:9 は全面・4:3 は左右に余白・縦長は上下いっぱい）。外部 PIP は百分率のとおり', async () => {
  const { containRect, overlayRect, frameRect } = await load('layout.mjs');
  assert.deepEqual(containRect(1280, 720, 1920, 1080), { x: 0, y: 0, w: 1920, h: 1080 });
  assert.deepEqual(containRect(1024, 768, 1920, 1080), { x: 240, y: 0, w: 1440, h: 1080 });
  assert.deepEqual(containRect(2560, 1080, 1920, 1080), { x: 0, y: 136, w: 1920, h: 810 });
  const frame = frameRect(1920, 1080);
  assert.deepEqual(overlayRect({ x: 70, y: 5, w: 25, h: 25 }, frame), { x: 1344, y: 54, w: 480, h: 270 });
  assert.deepEqual(overlayRect({ x: -10, y: 0, w: 100, h: 100 }, frame), { x: -192, y: 0, w: 1920, h: 1080 }, '画面の外へはみ出す指定もそのまま（重ねるときに切る）');
  assert.equal(overlayRect({ x: 0, y: 0, w: 0, h: 10 }, frame), null);
});

test('絵を置く: 同じ大きさはそのまま・大きく縮めるときは面積の平均・少し広げるときは補間。色の面も同じ位置へ', async () => {
  const { createFrame, fillBlack, blit, planes } = await load('frame.mjs');
  const dst = createFrame(64, 36);
  fillBlack(dst);
  assert.equal(dst.data[0], 16);
  assert.equal(dst.data[64 * 36], 128);
  // 同じ大きさ: 元の四角形がそのまま入る
  const src = createFrame(16, 8);
  src.data.fill(200, 0, 16 * 8);
  src.data.fill(90, 16 * 8, 16 * 8 + 8 * 4);
  src.data.fill(240, 16 * 8 + 8 * 4);
  blit(dst, src, { x: 10, y: 4, w: 16, h: 8 });
  const p = planes(dst);
  assert.equal(dst.data[4 * 64 + 10], 200);
  assert.equal(dst.data[11 * 64 + 25], 200);
  assert.equal(dst.data[4 * 64 + 9], 16, '左の外は黒のまま');
  assert.equal(dst.data[12 * 64 + 10], 16, '下の外は黒のまま');
  assert.equal(dst.data[p[1].off + 2 * 32 + 5], 90, 'U');
  assert.equal(dst.data[p[2].off + 5 * 32 + 12], 240, 'V');
  // 3 分の 1 に縮める: 元の画素をすべて使う（2×2 の平均で半分にしてから、残りを補間で合わせる。16 §13.7）。
  // 市松模様（0 と 200）は、どこも平均の 100 になる（点を拾うだけだと 0 か 200）
  const big = createFrame(48, 24);
  for (let y = 0; y < 24; y++) for (let x = 0; x < 48; x++) big.data[y * 48 + x] = (x + y) % 2 ? 200 : 0;
  const small = createFrame(16, 8);
  blit(small, big, { x: 0, y: 0, w: 16, h: 8 });
  for (const i of [0, 7, 16 * 4 + 3, 16 * 8 - 1]) assert.equal(small.data[i], 100, `平均: ${small.data[i]}`);
  // なだらかな絵（x + y）を 2.4 分の 1 に（演者 PIP の縮め方と同じ比）: 面積の平均とほぼ同じ
  const slope = createFrame(240, 120);
  for (let y = 0; y < 120; y++) for (let x = 0; x < 240; x++) slope.data[y * 240 + x] = (x + y) >> 1;
  const s24 = createFrame(100, 50);
  blit(s24, slope, { x: 0, y: 0, w: 100, h: 50 });
  for (const [x, y] of [[0, 0], [37, 21], [99, 49]]) {
    const want = ((x + 0.5) * 2.4 - 0.5 + (y + 0.5) * 2.4 - 0.5) / 2;
    assert.ok(Math.abs(s24.data[y * 100 + x] - want) <= 1.5, `(${x},${y}): ${s24.data[y * 100 + x]} ≒ ${want}`);
  }
  // ちょうど半分: 2×2 の平均そのもの。出力の一部（位置をずらして置く）でも、まわりを書き換えない
  const quad = createFrame(8, 4);
  quad.data.set([10, 20, 30, 40, 50, 60, 70, 80, 30, 40, 50, 60, 70, 80, 90, 100, 0, 0, 0, 0, 255, 255, 255, 255, 0, 4, 0, 0, 255, 255, 255, 251]);
  const halfOut = createFrame(8, 4);
  halfOut.data.fill(9);
  blit(halfOut, quad, { x: 2, y: 2, w: 4, h: 2 });
  assert.deepEqual([...halfOut.data.subarray(16, 24)], [9, 9, 25, 45, 65, 85, 9, 9]);
  assert.deepEqual([...halfOut.data.subarray(24, 32)], [9, 9, 1, 0, 255, 254, 9, 9]);
  assert.ok([...halfOut.data.subarray(0, 16)].every((v) => v === 9), '上の行は書き換えない');
  // 4 倍以上に縮める: 半分にするのを 2 回。なだらかな絵は平均とほぼ同じ・一様な絵はそのまま
  const grad = createFrame(128, 64);
  for (let y = 0; y < 64; y++) for (let x = 0; x < 128; x++) grad.data[y * 128 + x] = x + y;
  const tiny4 = createFrame(16, 8);
  blit(tiny4, grad, { x: 0, y: 0, w: 16, h: 8 });
  for (const [x, y] of [[0, 0], [5, 3], [15, 7]]) {
    const want = (x * 8 + 3.5) + (y * 8 + 3.5); // 8×8 の範囲の平均
    assert.ok(Math.abs(tiny4.data[y * 16 + x] - want) <= 1.5, `(${x},${y}): ${tiny4.data[y * 16 + x]} ≒ ${want}`);
  }
  const flat = createFrame(128, 64);
  flat.data.fill(77);
  const flat4 = createFrame(16, 8);
  blit(flat4, flat, { x: 0, y: 0, w: 16, h: 8 });
  assert.ok(flat4.data.every((v) => v === 77), '一様な絵は値が変わらない（色の面も）');
  // 元の一部（切り抜き）だけを使う
  const half = createFrame(32, 16);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 32; x++) half.data[y * 32 + x] = x < 16 ? 50 : 150;
  const out = createFrame(16, 16);
  blit(out, half, { x: 0, y: 0, w: 16, h: 16 }, { x: 16, y: 0, w: 16, h: 16 });
  assert.equal(out.data[0], 150);
  assert.equal(out.data[16 * 16 - 1], 150);
  // 広げる: 値は元の範囲に収まり、端は元の端の値
  const tiny = createFrame(4, 2);
  tiny.data.set([10, 10, 250, 250, 10, 10, 250, 250]);
  const wide = createFrame(12, 6);
  blit(wide, tiny, { x: 0, y: 0, w: 12, h: 6 });
  assert.equal(wide.data[0], 10);
  assert.equal(wide.data[11], 250);
  for (let i = 0; i < 12 * 6; i++) assert.ok(wide.data[i] >= 10 && wide.data[i] <= 250);
});

test('透過で重ねる: 透明は下の絵のまま・不透明は上の絵・半透明は混ぜる。画面の外へ出る分は切る', async () => {
  const { createFrame, fillBlack, overlayFromRgba, blendOverlay } = await load('frame.mjs');
  const w = 8;
  const h = 4;
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      rgba[i] = 255; rgba[i + 1] = 255; rgba[i + 2] = 255; // 白
      rgba[i + 3] = x < 2 ? 0 : (x < 4 ? 128 : 255);
    }
  }
  const ov = overlayFromRgba(rgba, w, h);
  assert.deepEqual([ov.rows[0], ov.rows[1]], [2, 8], '透明な列は飛ばす');
  assert.deepEqual([...ov.runs.seg.slice(ov.runs.start[0], ov.runs.start[1])], [2, 8], '行ごとの「透過でない区間」');
  // 枠だけの画像（真ん中が透明）: 真ん中は読み飛ばす（左右の区間だけ）
  const fw = 64;
  const frameRgba = new Uint8Array(fw * 4 * 4);
  for (let y = 0; y < 4; y++) for (const x of [0, 1, 62, 63]) frameRgba[(y * fw + x) * 4 + 3] = 255;
  const fr = overlayFromRgba(frameRgba, fw, 4);
  assert.deepEqual([...fr.runs.seg.slice(fr.runs.start[1], fr.runs.start[2])], [0, 2, 62, 64]);
  const dst = createFrame(16, 8);
  fillBlack(dst);
  blendOverlay(dst, ov, 4, 2);
  const at = (x, y) => dst.data[y * 16 + x];
  assert.equal(at(4, 2), 16, '透明: 下のまま');
  assert.equal(at(8, 2), 235, '不透明: 白（狭い範囲の 235）');
  assert.ok(Math.abs(at(6, 2) - (16 + (235 - 16) * (128 / 255))) <= 1, `半透明: ${at(6, 2)}`);
  assert.equal(at(3, 2), 16);
  assert.equal(at(8, 6), 16, '下の外は触らない');
  // 画面の外へはみ出す位置でも壊れない（切るだけ）
  const d2 = createFrame(16, 8);
  fillBlack(d2);
  blendOverlay(d2, ov, -4, -2);
  blendOverlay(d2, ov, 12, 6);
  assert.equal(d2.data[0], 235, '左上にはみ出した分の残り（不透明の所）');
  assert.ok(Math.abs(d2.data[7 * 16 + 15] - (16 + (235 - 16) * (128 / 255))) <= 1, '右下は半透明の列まで');
  assert.equal(d2.data.length, 16 * 8 * 1.5);
});

test('拡大・縮小を別スレッドで並列に行う（scaler.mjs）: 結果は 1 つのスレッドで計算したものと同じ。続けて頼んでも、止めても壊れない', async () => {
  const { createFrame, blit } = await load('frame.mjs');
  const { createScaler } = await load('scaler.mjs');
  const sc = createScaler({ threads: 3 });
  try {
    // 1080p でない主の映像を、中央へ広げて置く（ウィンドウの画面共有）
    const src = createFrame(828, 486);
    for (let i = 0; i < src.data.length; i++) src.data[i] = (i * 31 + (i >> 5)) & 255;
    const rect = { x: 0, y: 2, w: 960, h: 536 };
    const want = createFrame(960, 540);
    blit(want, src, rect);
    const got = sc.createFrame(960, 540);
    assert.equal(await sc.scale('main', src, null, got, rect), true);
    assert.deepEqual(Buffer.from(got.data), Buffer.from(want.data));
    // 切り抜いて小さくする（演者 PIP）。元の絵は、頼んだ後で書き換えてもよい（写しを取る）
    const cam = createFrame(960, 540);
    for (let i = 0; i < cam.data.length; i++) cam.data[i] = (i * 17) & 255;
    const crop = { x: 192, y: 54, w: 576, h: 432 };
    const pipWant = createFrame(240, 180);
    blit(pipWant, cam, { x: 0, y: 0, w: 240, h: 180 }, crop);
    const pipGot = sc.createFrame(240, 180);
    const p = sc.scale('pip', cam, crop, pipGot, { x: 0, y: 0, w: 240, h: 180 });
    cam.data.fill(0);
    await p;
    assert.deepEqual(Buffer.from(pipGot.data), Buffer.from(pipWant.data));
    // 別々の用途は同時に頼める
    const [a, b] = await Promise.all([sc.scale('main', src, null, got, rect), sc.scale('pip', src, null, pipGot, { x: 0, y: 0, w: 240, h: 180 })]);
    assert.deepEqual([a, b], [true, true]);
    // 出力が大きいとき（1080p の全面）は帯に分けて並列に計算する（小さい出力は 1 本。16 §13.7）。帯に分けても、どの縮め方・
    // 広げ方でも、1 つのスレッドで計算したものと 1 画素も違わない（帯の境目で、要る行が欠けない）
    const cases = [
      ['広げる（1656×972 の画面共有）', 1656, 972, null],
      ['少し縮める（1.5 分の 1）', 2880, 1620, null],
      ['ちょうど半分（4K）', 3840, 2160, null],
      ['半分にしてから補間（2.5 分の 1）', 4800, 2700, null],
      ['半分を 2 回（5 分の 1 に近い切り抜き）', 4800, 2700, { x: 100, y: 60, w: 4608, h: 2592 }],
    ];
    for (const [name, sw, sh, crop2] of cases) {
      const s2 = createFrame(sw, sh);
      for (let i = 0; i < s2.data.length; i++) s2.data[i] = (i * 2654435761 >>> 24) & 255;
      const full = { x: 0, y: 0, w: 1920, h: 1080 };
      const dr = crop2 ? { x: 480, y: 270, w: 960, h: 540 } : full; // 切り抜きは、出力の一部へ置く（1 本で計算する大きさ）
      const want2 = createFrame(1920, 1080);
      blit(want2, s2, dr, crop2);
      const got2 = sc.createFrame(1920, 1080);
      assert.equal(await sc.scale('main', s2, crop2, got2, dr), true);
      assert.ok(Buffer.from(got2.data).equals(Buffer.from(want2.data)), name);
    }
  } finally {
    await sc.close();
  }
  assert.equal(await sc.scale('main', createFrame(16, 16), null, sc.createFrame(16, 16), { x: 0, y: 0, w: 16, h: 16 }), false, '止めた後は計算しない');
});

test('拡大・縮小の元の絵の入れ物は、用途ごとに 1 つ。手放せば（release）残らない（合成を作り直すたびに増え続けない）', async () => {
  const { createFrame, blit } = await load('frame.mjs');
  const { createScaler } = await load('scaler.mjs');
  const sc = createScaler({ threads: 2 });
  try {
    const src = createFrame(320, 180);
    for (let i = 0; i < src.data.length; i++) src.data[i] = (i * 7) & 255;
    const rect = { x: 0, y: 0, w: 160, h: 90 };
    const want = createFrame(160, 90);
    blit(want, src, rect);
    const dst = sc.createFrame(160, 90);
    // 合成（mixer.mjs）は、用途の名前に自分の番号を入れる（main-1・pip-1・main-2 …）
    for (let i = 1; i <= 5; i++) {
      await sc.scale(`main-${i}`, src, null, dst, rect);
      await sc.scale(`pip-${i}`, src, null, dst, rect);
      await sc.scale(`main-${i}`, src, null, dst, rect);
      assert.equal(sc.bufferCount(), 2, '同じ用途は使い回す');
      sc.release(`main-${i}`);
      sc.release(`pip-${i}`);
      assert.equal(sc.bufferCount(), 0);
    }
    sc.release('無い用途'); // 無くてもよい
    // 計算の途中で手放しても、その計算は壊れない。手放した後も、同じ用途をまた頼める
    const p = sc.scale('main-9', src, null, dst, rect);
    sc.release('main-9');
    assert.equal(await p, true);
    assert.deepEqual(Buffer.from(dst.data), Buffer.from(want.data));
    assert.equal(await sc.scale('main-9', src, null, dst, rect), true);
    assert.equal(sc.bufferCount(), 1);
  } finally {
    await sc.close();
  }
});

test('幅・高さが奇数の絵は、偶数に切り詰めて詰め直す（色の面の並びを直す）。偶数の絵は、そのまま返す', async () => {
  const { evenFrame, createFrame, blit } = await load('frame.mjs');
  // 映像の部品（@livekit/rtc-node）の並び: 奇数のとき、色の面は (幅+1)/2 × (高さ+1)/2
  const sdkFrame = (w, h) => {
    const cw = (w + 1) >> 1;
    const ch = (h + 1) >> 1;
    const data = new Uint8Array(w * h + 2 * cw * ch);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data[y * w + x] = (x + y * 3) & 255;
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        data[w * h + y * cw + x] = x < cw / 2 ? 60 : 200; // U: 左半分 60・右半分 200
        data[w * h + cw * ch + y * cw + x] = y < ch / 2 ? 90 : 170; // V: 上半分 90・下半分 170
      }
    }
    return { width: w, height: h, data };
  };
  const even = createFrame(64, 36);
  assert.equal(evenFrame(even), even, '偶数はそのまま（写さない）');
  for (const [w, h] of [[853, 481], [853, 480], [854, 481]]) {
    const src = sdkFrame(w, h);
    const f = evenFrame(src);
    const W = w & ~1;
    const H = h & ~1;
    assert.deepEqual([f.width, f.height, f.data.length], [W, H, W * H + 2 * (W >> 1) * (H >> 1)]);
    const cw = W >> 1;
    const ch = H >> 1;
    const scw = (w + 1) >> 1;
    // 明るさ: 同じ位置の画素
    for (const [x, y] of [[0, 0], [W - 1, 0], [5, 7], [W - 1, H - 1]]) assert.equal(f.data[y * W + x], (x + y * 3) & 255, `Y(${x},${y}) ${w}x${h}`);
    // 色: どの行でも、左は 60・右は 200（ずれていれば、下の行ほど境目が流れる）。V は上が 90・下が 170
    for (const y of [0, ch >> 1, ch - 1]) {
      assert.equal(f.data[W * H + y * cw + (cw >> 2)], 60, `U 左 行${y} ${w}x${h}`);
      assert.equal(f.data[W * H + y * cw + cw - (cw >> 2)], 200, `U 右 行${y} ${w}x${h}`);
    }
    assert.equal(f.data[W * H + cw * ch + 2 * cw + 3], 90, `V 上 ${w}x${h}`);
    assert.equal(f.data[W * H + cw * ch + (ch - 1) * cw + cw - 1], 170, `V 下 ${w}x${h}`);
    assert.ok(scw >= cw);
    // そのまま拡大・縮小に掛けられる（色の面が、出力でも左 60・右 200）
    const out = createFrame(320, 180);
    blit(out, f, { x: 0, y: 0, w: 320, h: 180 });
    for (const y of [2, 45, 88]) {
      assert.equal(out.data[320 * 180 + y * 160 + 30], 60);
      assert.equal(out.data[320 * 180 + y * 160 + 130], 200);
    }
  }
  assert.equal(evenFrame({ width: 1, height: 9, data: new Uint8Array(20) }), null, '小さすぎて絵にならない');
});

test('試験用の中継サーバのトークン: LiveKit の形（HS256）。送出は canPublish だけ・視聴は canSubscribe だけ', async () => {
  const { signToken } = await load('tokens.mjs');
  const keys = { apiKey: 'APItest', apiSecret: 's'.repeat(32) };
  const t = signToken(keys, { identity: 'viewer-1', room: 'out-h264', subscribe: true, ttlSec: 60 });
  const [h, p, s] = t.split('.');
  assert.equal(crypto.createHmac('sha256', keys.apiSecret).update(`${h}.${p}`).digest('base64url'), s);
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
  assert.equal(claims.iss, 'APItest');
  assert.equal(claims.sub, 'viewer-1');
  assert.deepEqual(claims.video, { room: 'out-h264', roomJoin: true, canPublish: false, canSubscribe: true, canPublishData: false });
  assert.ok(claims.exp - Math.floor(Date.now() / 1000) <= 60);
  const pub = JSON.parse(Buffer.from(signToken(keys, { identity: 'c', room: 'r', publish: true }).split('.')[1], 'base64url').toString());
  assert.deepEqual([pub.video.canPublish, pub.video.canSubscribe], [true, false]);
});
