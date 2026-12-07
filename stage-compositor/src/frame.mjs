// I420 の絵の操作（黒で塗る・縮めて置く・透過で重ねる）。仕様: doc/v2/15_server_compose_test.md §5.1
//
// I420: 明るさ（Y）の面が幅×高さ、色（U・V）の面がそれぞれ半分×半分。1 本のバッファに Y・U・V の順で並ぶ。
// 位置と大きさは偶数で渡す（layout.mjs がそろえる）。

/** I420 の絵（中身は未初期化ではなく 0。黒にするには fillBlack）。 */
export function createFrame(width, height) {
  return { width, height, data: new Uint8Array(width * height + 2 * ((width >> 1) * (height >> 1))) };
}

export function fillBlack(f) {
  const ySize = f.width * f.height;
  f.data.fill(16, 0, ySize);
  f.data.fill(128, ySize);
}

/** 面（Y・U・V）の場所。 */
export function planes(f) {
  const cw = f.width >> 1;
  const ch = f.height >> 1;
  const ySize = f.width * f.height;
  return [
    { off: 0, stride: f.width, w: f.width, h: f.height },
    { off: ySize, stride: cw, w: cw, h: ch },
    { off: ySize + cw * ch, stride: cw, w: cw, h: ch },
  ];
}

// 列ごとの対応（縮小・拡大の計算の使い回し。大きさの組は数通りしか出ない）
const mapCache = new Map();
function cached(kind, s, d, build) {
  const key = `${kind}:${s}:${d}`;
  let m = mapCache.get(key);
  if (!m) {
    if (mapCache.size > 64) mapCache.clear();
    m = build();
    mapCache.set(key, m);
  }
  return m;
}

// 面積平均の、出力の列ごとの合計の置き場所（使い回す）
let accBuf = new Uint32Array(2048);
function accBuffer(n) {
  if (accBuf.length < n) accBuf = new Uint32Array(n);
  return accBuf;
}

// 面積平均（大きく縮めるとき。元の画素をすべて使うので、細い線が消えたりちらついたりしにくい）
function boxMap(s, d) {
  return cached('box', s, d, () => {
    const start = new Int32Array(d + 1);
    for (let i = 0; i <= d; i++) start[i] = Math.min(s, Math.floor((i * s) / d));
    for (let i = 0; i < d; i++) if (start[i + 1] <= start[i]) start[i + 1] = Math.min(s, start[i] + 1);
    return start;
  });
}

// 2 点の補間（少し縮める・広げるとき）。位置と重み（0〜256）
function lerpMap(s, d) {
  return cached('lerp', s, d, () => {
    const pos = new Int32Array(d);
    const frac = new Int32Array(d);
    const scale = s / d;
    for (let i = 0; i < d; i++) {
      const x = Math.min(Math.max((i + 0.5) * scale - 0.5, 0), s - 1);
      const x0 = Math.min(Math.floor(x), Math.max(s - 2, 0));
      pos[i] = x0;
      frac[i] = s > 1 ? Math.round((x - x0) * 256) : 0;
    }
    return { pos, frac };
  });
}

function scalePlane(dst, dOff, dStride, dx, dy, dw, dh, src, sOff, sStride, sx, sy, sw, sh, r0 = 0, r1 = dh) {
  if (dw <= 0 || dh <= 0 || sw <= 0 || sh <= 0) return;
  if (dw === sw && dh === sh) {
    for (let y = r0; y < r1; y++) {
      const s0 = sOff + (sy + y) * sStride + sx;
      dst.set(src.subarray(s0, s0 + dw), dOff + (dy + y) * dStride + dx);
    }
    return;
  }
  if (sw >= 2 * dw && sh >= 2 * dh) {
    // 縦横とも半分以下に縮める: 「2×2 の平均で半分にする」を、残りが 2 倍未満になるまで繰り返してから、残りを 2 点の補間で合わせる。
    // 元の画素はすべて使う（細い線が消えたりちらついたりしにくいのは、面積平均と同じ）。半分にする計算は、決まった位置の 4 つを
    // 足すだけの単純な繰り返しなので速い。1080p の演者映像を小さな PIP に縮めるのを、出力の列ごとに範囲を足していく面積平均で
    // 行っていたときは、1 回 7.4 ms（毎秒 30 回で 1 コアの 2 割強）掛かっていた（2026-12-07 に合成サーバで測った。16 §13.7）
    let levels = 1;
    while ((sw >> levels) >= 2 * dw && (sh >> levels) >= 2 * dh) levels += 1;
    const fw = sw >> levels;
    const fh = sh >> levels;
    const same = fw === dw && fh === dh; // ちょうど 2 倍・4 倍…: 半分にした絵が、そのまま出力
    const my = same ? null : lerpMap(fh, dh);
    // 半分にした絵のうち、この行の範囲（r0〜r1）の計算に要る行だけを作る
    const f0 = same ? r0 : my.pos[r0];
    const f1 = same ? r1 : Math.min(fh, my.pos[r1 - 1] + 2);
    let cur = src;
    let cOff = sOff;
    let cStride = sStride;
    let cx = sx;
    let cy = sy;
    let w = sw;
    for (let l = 1; l <= levels; l++) {
      const hw = w >> 1;
      const y0 = f0 << (levels - l);
      const y1 = f1 << (levels - l);
      const last = l === levels;
      if (last && same) { // 最後の段は、出力へじかに書く
        halveRows(dst, dOff + (dy + y0) * dStride + dx, dStride, cur, cOff, cStride, cx, cy, hw, y0, y1);
        return;
      }
      const out = halfBuffer(l & 1, hw * (y1 - y0));
      halveRows(out, 0, hw, cur, cOff, cStride, cx, cy, hw, y0, y1);
      cur = out;
      cOff = 0;
      cStride = hw;
      cx = 0;
      cy = -y0; // この段の y 行目は、置き場所の (y − y0) 行目
      w = hw;
    }
    lerpRows(dst, dOff, dStride, dx, dy, dw, dh, cur, cOff, cStride, cx, cy, fw, fh, r0, r1);
    return;
  }
  if (sw >= 2 * dw || sh >= 2 * dh) {
    // 縦か横の片方だけを半分以下に縮めるとき（まれ）: 面積平均。
    // 面積平均。元の画素を行ごとに先頭から順に読み、出力の列ごとの合計に足していく（読む位置の計算を画素ごとにしない。
    // 1080p の演者映像を小さな PIP に縮めるとき、ここが重ねる処理の大半だった。2026-12-06 に合成サーバで測って直した）
    // 4 倍以上に縮める向きでは、元の画素を 1 つおきに読む（範囲の全体から均等に拾うので、絵は平均に近いまま、読む量は半分。
    // 縦横とも 4 倍なら 4 分の 1。カメラの映像を小さな PIP にするときの負荷を下げる）
    const xs = boxMap(sw, dw);
    const ys = boxMap(sh, dh);
    const stepX = sw >= 4 * dw ? 2 : 1;
    const stepY = sh >= 4 * dh ? 2 : 1;
    const acc = accBuffer(dw);
    for (let y = r0; y < r1; y++) {
      const y0 = ys[y];
      const y1 = ys[y + 1];
      acc.fill(0, 0, dw);
      let rows = 0;
      for (let yy = y0; yy < y1; yy += stepY) {
        rows += 1;
        const row = sOff + (sy + yy) * sStride + sx;
        if (stepX === 1) {
          let p = row;
          for (let x = 0; x < dw; x++) {
            const end = row + xs[x + 1];
            let sum = 0;
            while (p < end) sum += src[p++];
            acc[x] += sum;
          }
        } else {
          for (let x = 0; x < dw; x++) {
            const end = row + xs[x + 1];
            let sum = 0;
            for (let p = row + xs[x]; p < end; p += 2) sum += src[p];
            acc[x] += sum;
          }
        }
      }
      let d = dOff + (dy + y) * dStride + dx;
      if (stepX === 1) for (let x = 0; x < dw; x++) dst[d++] = (acc[x] / ((xs[x + 1] - xs[x]) * rows) + 0.5) | 0;
      else for (let x = 0; x < dw; x++) dst[d++] = (acc[x] / (((xs[x + 1] - xs[x] + 1) >> 1) * rows) + 0.5) | 0;
    }
    return;
  }
  lerpRows(dst, dOff, dStride, dx, dy, dw, dh, src, sOff, sStride, sx, sy, sw, sh, r0, r1);
}

// 横に補間した 1 行の置き場所（値は 256 倍。スレッドごとに使い回す。上の行・下の行の 2 本）
let lerpBufs = [new Uint16Array(0), new Uint16Array(0)];
function lerpBuffers(n) {
  if (lerpBufs[0].length < n) lerpBufs = [new Uint16Array(n), new Uint16Array(n)];
  return lerpBufs;
}

/**
 * 2 点の補間で合わせる（少し縮める・広げるとき。出力の行 r0〜r1 だけ）。
 * 横と縦に分けて計算する: 元の行を横に補間した 1 行（幅は出力と同じ）を作っておき、出力の行は、その 2 本を縦に混ぜる。
 * 隣り合う出力の行は元の行を共有する（広げるときは 2 本とも同じことも多い）ので、横の補間は元の行ごとに 1 回で済む。
 * 画素ごとに 4 点を読んで混ぜていたときの、半分ほどの時間になる（2026-12-07 に合成サーバで測った。16 §13.7）
 */
function lerpRows(dst, dOff, dStride, dx, dy, dw, dh, src, sOff, sStride, sx, sy, sw, sh, r0, r1) {
  const mx = lerpMap(sw, dw);
  const my = lerpMap(sh, dh);
  const one = sw > 1 ? 1 : 0;
  const xp = mx.pos;
  const xf = mx.frac;
  const bufs = lerpBuffers(dw);
  let top = bufs[0]; // 元の topRow 行目を横に補間したもの
  let bot = bufs[1];
  let topRow = -1;
  let botRow = -1;
  for (let y = r0; y < r1; y++) {
    const p0 = my.pos[y];
    const p1 = sh > 1 ? p0 + 1 : p0;
    if (p0 !== topRow) {
      if (p0 === botRow) { // 前の行の「下」が、この行の「上」: 入れ替えて使う
        const t = top; top = bot; bot = t;
        topRow = botRow; botRow = -1;
      } else {
        lerpRow(top, src, sOff + (sy + p0) * sStride + sx, xp, xf, one, dw);
        topRow = p0;
      }
    }
    if (p1 !== botRow) {
      if (p1 === topRow) bot.set(top.subarray(0, dw));
      else lerpRow(bot, src, sOff + (sy + p1) * sStride + sx, xp, xf, one, dw);
      botRow = p1;
    }
    const fy = my.frac[y];
    const gy = 256 - fy;
    let d = dOff + (dy + y) * dStride + dx;
    if (fy === 0) for (let x = 0; x < dw; x++) dst[d++] = (top[x] + 128) >> 8;
    else for (let x = 0; x < dw; x++) dst[d++] = (top[x] * gy + bot[x] * fy + 32768) >> 16;
  }
}

/** 元の 1 行（base から）を、横に補間して out に置く（値は 256 倍） */
function lerpRow(out, src, base, xp, xf, one, dw) {
  for (let x = 0; x < dw; x++) {
    const p = base + xp[x];
    const fx = xf[x];
    out[x] = src[p] * (256 - fx) + src[p + one] * fx;
  }
}

// 半分に縮めた絵の置き場所（スレッドごとに使い回す。段を重ねるときは 2 枚を交互に使う）
const halfBufs = [new Uint8Array(0), new Uint8Array(0)];
function halfBuffer(i, n) {
  if (halfBufs[i].length < n) halfBufs[i] = new Uint8Array(n);
  return halfBufs[i];
}

/**
 * 2×2 の平均で、縦横とも半分にする（半分にした絵の y0〜y1 行だけ。幅は hw）。
 * 出力は out の oOff から、1 行ごとに oStride ずつ進めて置く。元の絵の (sx, sy) が、半分にした絵の左上。
 */
function halveRows(out, oOff, oStride, src, sOff, sStride, sx, sy, hw, y0, y1) {
  for (let y = y0; y < y1; y++) {
    let a = sOff + (sy + 2 * y) * sStride + sx;
    let b = a + sStride;
    let d = oOff + (y - y0) * oStride;
    for (let x = 0; x < hw; x++) {
      out[d++] = (src[a] + src[a + 1] + src[b] + src[b + 1] + 2) >> 2;
      a += 2;
      b += 2;
    }
  }
}

/**
 * 元の絵の四角形（srcRect。省けば全面）を、出力の四角形（dstRect）へ縮めて（広げて）置く。どちらも偶数。
 * @param {{width:number,height:number,data:Uint8Array}} dst
 * @param {{width:number,height:number,data:Uint8Array}} src
 */
export function blit(dst, src, dstRect, srcRect = null, rows = null) {
  const s = srcRect || { x: 0, y: 0, w: src.width, h: src.height };
  const dp = planes(dst);
  const sp = planes(src);
  // rows = [y0, y1): 出力の四角形の中の、この行の範囲だけを計算する（偶数。並列に分けて計算するとき。scaler.mjs）
  const y0 = rows ? rows[0] : 0;
  const y1 = rows ? rows[1] : dstRect.h;
  for (let i = 0; i < 3; i++) {
    const k = i === 0 ? 0 : 1;
    scalePlane(
      dst.data, dp[i].off, dp[i].stride, dstRect.x >> k, dstRect.y >> k, dstRect.w >> k, dstRect.h >> k,
      src.data, sp[i].off, sp[i].stride, s.x >> k, s.y >> k, s.w >> k, s.h >> k,
      y0 >> k, y1 >> k,
    );
  }
}

/** ほかのスレッドと共有できる絵（SharedArrayBuffer。並列の拡大・縮小の入れ物。scaler.mjs） */
export function createSharedFrame(width, height) {
  return { width, height, data: new Uint8Array(new SharedArrayBuffer(width * height + 2 * ((width >> 1) * (height >> 1)))) };
}

/**
 * 幅か高さが奇数の絵（受信した I420）を、偶数の大きさに切り詰めて詰め直す（右端の 1 列・下端の 1 行を捨てる）。
 * 映像の部品（@livekit/rtc-node）は、奇数のとき色の面を (幅+1)/2 × (高さ+1)/2 で渡す。ここの計算は「色の面は半分×半分」で
 * そろえているので、そのまま使うと色の面が 1 行ごとに 1 画素ずれて、色が斜めに流れる（2026-12-06 の点検。演者カメラの
 * 小さい層は 853×480 になりうる）。偶数ならそのまま返す（写さない）。小さすぎて絵にならなければ null。
 * @param {{width:number,height:number,data:Uint8Array}} f
 * @returns {{width:number,height:number,data:Uint8Array}|null}
 */
export function evenFrame(f) {
  if (!((f.width | f.height) & 1)) return f;
  const w = f.width & ~1;
  const h = f.height & ~1;
  if (w < 2 || h < 2) return null;
  const scw = (f.width + 1) >> 1; // 元の色の面の幅・高さ（切り上げ）
  const sch = (f.height + 1) >> 1;
  const cw = w >> 1;
  const ch = h >> 1;
  const out = createFrame(w, h);
  const src = f.data;
  const dst = out.data;
  for (let y = 0; y < h; y++) dst.set(src.subarray(y * f.width, y * f.width + w), y * w);
  const sU = f.width * f.height;
  const sV = sU + scw * sch;
  const dU = w * h;
  const dV = dU + cw * ch;
  for (let y = 0; y < ch; y++) {
    dst.set(src.subarray(sU + y * scw, sU + y * scw + cw), dU + y * cw);
    dst.set(src.subarray(sV + y * scw, sV + y * scw + cw), dV + y * cw);
  }
  return out;
}

/** 全面へそのまま写す（同じ大きさのとき。いちばん多い場合なので 1 回の複写で済ませる）。 */
export function copyFrame(dst, src) {
  dst.data.set(src.data.subarray(0, dst.data.length));
}

/**
 * RGBA（透過あり。事前乗算なし）を、重ねる用の絵に直す（外部 PIP。画像が替わったときに 1 回だけ）。
 * 色は BT.601・狭い範囲（WebRTC の映像のならい）。透過の無い行・列は飛ばせるように、行ごとの範囲を持つ。
 * @param {Uint8Array|Uint8ClampedArray} rgba @param {number} w @param {number} h（どちらも偶数）
 */
export function overlayFromRgba(rgba, w, h) {
  const cw = w >> 1;
  const ch = h >> 1;
  const Y = new Uint8Array(w * h);
  const A = new Uint8Array(w * h);
  const U = new Uint8Array(cw * ch);
  const V = new Uint8Array(cw * ch);
  const CA = new Uint8Array(cw * ch);
  const rows = new Int32Array(h * 2); // 行ごとの [x0, x1)（透過でない範囲。無ければ x0 = x1）
  const crows = new Int32Array(ch * 2);
  for (let y = 0; y < h; y++) {
    let x0 = w;
    let x1 = 0;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const a = rgba[i + 3];
      A[y * w + x] = a;
      if (a) {
        Y[y * w + x] = ((66 * rgba[i] + 129 * rgba[i + 1] + 25 * rgba[i + 2] + 128) >> 8) + 16;
        if (x < x0) x0 = x;
        x1 = x + 1;
      }
    }
    rows[y * 2] = x0 < x1 ? x0 : 0;
    rows[y * 2 + 1] = x0 < x1 ? x1 : 0;
  }
  for (let y = 0; y < ch; y++) {
    let x0 = cw;
    let x1 = 0;
    for (let x = 0; x < cw; x++) {
      // 2×2 の平均（色は透過の重みつき。透けている画素の色を混ぜない）
      let r = 0; let g = 0; let b = 0; let a = 0;
      for (let k = 0; k < 4; k++) {
        const i = ((y * 2 + (k >> 1)) * w + x * 2 + (k & 1)) * 4;
        const ak = rgba[i + 3];
        r += rgba[i] * ak; g += rgba[i + 1] * ak; b += rgba[i + 2] * ak; a += ak;
      }
      if (!a) continue;
      r /= a; g /= a; b /= a;
      const c = y * cw + x;
      U[c] = Math.round((-38 * r - 74 * g + 112 * b + 128) / 256) + 128;
      V[c] = Math.round((112 * r - 94 * g - 18 * b + 128) / 256) + 128;
      CA[c] = (a + 2) >> 2;
      if (x < x0) x0 = x;
      x1 = x + 1;
    }
    crows[y * 2] = x0 < x1 ? x0 : 0;
    crows[y * 2 + 1] = x0 < x1 ? x1 : 0;
  }
  // 行ごとの「透過でない区間」（枠だけの画像は、真ん中の透明な所を読み飛ばす。間が 16 画素より短い区間はつなぐ）
  return { w, h, Y, U, V, A, CA, rows, crows, runs: runsOf(A, w, h), cruns: runsOf(CA, cw, ch) };
}

/** 行ごとの「透過でない区間」。@returns {{start: Int32Array, seg: Int32Array}} start[y]〜start[y+1] が、その行の seg（x0, x1 の並び）の範囲 */
function runsOf(alpha, w, h) {
  const start = new Int32Array(h + 1);
  const seg = [];
  for (let y = 0; y < h; y++) {
    start[y] = seg.length;
    let x = 0;
    const row = y * w;
    while (x < w) {
      while (x < w && !alpha[row + x]) x++;
      if (x >= w) break;
      const x0 = x;
      let end = x;
      for (;;) {
        while (x < w && alpha[row + x]) x++;
        end = x;
        let gap = x;
        while (gap < w && gap - x < 16 && !alpha[row + gap]) gap++;
        if (gap < w && gap - x < 16) x = gap; else break; // 短い切れ目はつなぐ
      }
      seg.push(x0, end);
      x = end;
    }
  }
  start[h] = seg.length;
  return { start, seg: Int32Array.from(seg) };
}

function blendPlane(dst, dOff, dStride, dW, dH, ox, oy, src, alpha, sW, sH, runs) {
  const { start, seg } = runs;
  for (let y = 0; y < sH; y++) {
    const ty = oy + y;
    if (ty < 0 || ty >= dH) continue;
    for (let k = start[y]; k < start[y + 1]; k += 2) {
      let x0 = seg[k];
      let x1 = seg[k + 1];
      if (x0 + ox < 0) x0 = -ox;
      if (x1 + ox > dW) x1 = dW - ox;
      let s = y * sW + x0;
      let d = dOff + ty * dStride + ox + x0;
      for (let x = x0; x < x1; x++, s++, d++) {
        const a = alpha[s];
        if (a === 255) dst[d] = src[s];
        else if (a) dst[d] = ((src[s] * a + dst[d] * (255 - a) + 128) * 257) >> 16;
      }
    }
  }
}

/** 重ねる用の絵（overlayFromRgba）を、出力の (x, y) へ透過で重ねる。出力の外へ出る分は切る。 */
export function blendOverlay(dst, ov, x, y) {
  const p = planes(dst);
  blendPlane(dst.data, p[0].off, p[0].stride, p[0].w, p[0].h, x, y, ov.Y, ov.A, ov.w, ov.h, ov.runs);
  blendPlane(dst.data, p[1].off, p[1].stride, p[1].w, p[1].h, x >> 1, y >> 1, ov.U, ov.CA, ov.w >> 1, ov.h >> 1, ov.cruns);
  blendPlane(dst.data, p[2].off, p[2].stride, p[2].w, p[2].h, x >> 1, y >> 1, ov.V, ov.CA, ov.w >> 1, ov.h >> 1, ov.cruns);
}
