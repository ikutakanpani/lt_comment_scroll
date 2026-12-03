// I420 の映像フレームを、縦横比を保ったまま dw×dh に収めて縮小する（余白は黒）。最近傍。
// 入出力とも「Y（w×h）→ U（cw×ch）→ V（cw×ch）」を詰めて並べた 1 本の配列（cw=ceil(w/2), ch=ceil(h/2)）。
// 確認用の小さい映像なので、画質より軽さを優先する（1 フレームあたり 約 20 万画素の代入だけ）。

const mapCache = new Map(); // "sw,sh,dw,dh" -> 対応表

function buildMap(sw, sh, dw, dh) {
  const scale = Math.min(dw / sw, dh / sh);
  // 出力の中で映像が占める大きさと位置（色差が 2 画素に 1 つなので偶数にそろえる）
  const tw = Math.max(2, Math.min(dw, Math.round(sw * scale)) & ~1);
  const th = Math.max(2, Math.min(dh, Math.round(sh * scale)) & ~1);
  const ox = ((dw - tw) >> 1) & ~1;
  const oy = ((dh - th) >> 1) & ~1;
  const scw = (sw + 1) >> 1, sch = (sh + 1) >> 1;
  const xs = new Int32Array(tw), ys = new Int32Array(th);
  for (let x = 0; x < tw; x++) xs[x] = Math.min(sw - 1, Math.floor(((x + 0.5) * sw) / tw));
  for (let y = 0; y < th; y++) ys[y] = Math.min(sh - 1, Math.floor(((y + 0.5) * sh) / th));
  const cxs = new Int32Array(tw >> 1), cys = new Int32Array(th >> 1);
  for (let x = 0; x < cxs.length; x++) cxs[x] = Math.min(scw - 1, Math.floor(((x + 0.5) * scw) / cxs.length));
  for (let y = 0; y < cys.length; y++) cys[y] = Math.min(sch - 1, Math.floor(((y + 0.5) * sch) / cys.length));
  return { tw, th, ox, oy, scw, sch, xs, ys, cxs, cys, full: tw === dw && th === dh };
}

/**
 * @param {Uint8Array} src I420（sw×sh）
 * @returns {Uint8Array} I420（dw×dh。dw・dh は偶数）
 */
export function scaleI420(src, sw, sh, dw, dh) {
  const key = `${sw},${sh},${dw},${dh}`;
  let m = mapCache.get(key);
  if (!m) {
    if (mapCache.size > 16) mapCache.clear();
    m = buildMap(sw, sh, dw, dh);
    mapCache.set(key, m);
  }
  const dcw = dw >> 1, dch = dh >> 1;
  const out = new Uint8Array(dw * dh + 2 * dcw * dch);
  const dU = dw * dh, dV = dU + dcw * dch;
  if (!m.full) { out.fill(16, 0, dU); out.fill(128, dU); } // 余白は黒（Y=16, U=V=128）
  const sU = sw * sh, sV = sU + m.scw * m.sch;
  const { xs, ys, cxs, cys, tw, th, ox, oy } = m;
  for (let y = 0; y < th; y++) {
    const srow = ys[y] * sw;
    let d = (y + oy) * dw + ox;
    for (let x = 0; x < tw; x++) out[d++] = src[srow + xs[x]];
  }
  const ctw = tw >> 1, cth = th >> 1, cox = ox >> 1, coy = oy >> 1;
  for (let y = 0; y < cth; y++) {
    const srow = cys[y] * m.scw;
    let du = dU + (y + coy) * dcw + cox;
    let dv = dV + (y + coy) * dcw + cox;
    for (let x = 0; x < ctw; x++) {
      const s = srow + cxs[x];
      out[du++] = src[sU + s];
      out[dv++] = src[sV + s];
    }
  }
  return out;
}
