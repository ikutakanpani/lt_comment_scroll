// 配置の計算（どこへ・どの大きさで置くか）。絵には触れない。仕様: doc/v2/15_server_compose_test.md §5.3
//
// 位置は、会場モニターと同じ「映像の 16:9 の枠」に対する百分率で届く（外部 PIP は overlay-view.js、演者 PIP は camera-view.js）。
// ここでは出力の画素に直す。I420 は色の面が半分の大きさなので、位置と大きさは偶数にそろえる。

export const REF_RATIO = 16 / 9;

const even = (n) => Math.max(0, Math.round(n / 2) * 2);
const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);

/** 縦横比を保って、枠の中央にいちばん大きく置く（余白は黒）。 */
export function containRect(srcW, srcH, boxW, boxH) {
  if (!(srcW > 0) || !(srcH > 0)) return { x: 0, y: 0, w: even(boxW), h: even(boxH) };
  let w;
  let h;
  if (srcW / srcH > boxW / boxH) { w = boxW; h = boxW * (srcH / srcW); } else { h = boxH; w = boxH * (srcW / srcH); }
  w = Math.min(even(w), boxW);
  h = Math.min(even(h), boxH);
  return { x: even((boxW - w) / 2), y: even((boxH - h) / 2), w, h };
}

/** 出力の中の 16:9 の枠（出力が 16:9 なら全面）。 */
export const frameRect = (outW, outH) => containRect(16, 9, outW, outH);

/**
 * 演者 PIP の置き場所と、元の映像のうち使う四角形（14 §6。camera-view.js の pipRect と同じ計算）。
 * @param {{x:number,y:number,w:number}} pip 位置と幅（枠に対する %）
 * @param {{x:number,y:number,w:number,h:number}|null} crop 切り抜き（元の映像に対する %）
 * @param {{x:number,y:number,w:number,h:number}} frame 16:9 の枠（出力の画素）
 * @param {number} videoW 元の映像の幅 @param {number} videoH 元の映像の高さ
 * @returns {{dst:{x:number,y:number,w:number,h:number}, src:{x:number,y:number,w:number,h:number}}|null}
 */
export function cameraPipRect(pip, crop, frame, videoW, videoH) {
  if (!pip || !(videoW > 0) || !(videoH > 0)) return null;
  const c = crop || { x: 0, y: 0, w: 100, h: 100 };
  const cw = Math.max(c.w, 1);
  const ch = Math.max(c.h, 1);
  const width = frame.w * (pip.w / 100);
  const height = width * ((ch / 100) * videoH) / ((cw / 100) * videoW);
  const left = Math.max(0, Math.min(frame.w * (pip.x / 100), frame.w - width));
  const top = Math.max(0, Math.min(frame.h * (pip.y / 100), frame.h - height));
  const dst = { x: frame.x + even(left), y: frame.y + even(top), w: even(width), h: even(height) };
  // 枠からはみ出す分は切る（幅 100% を超える指定など）
  dst.w = Math.min(dst.w, frame.x + frame.w - dst.x);
  dst.h = Math.min(dst.h, frame.y + frame.h - dst.y);
  if (dst.w < 2 || dst.h < 2) return null;
  const sx = clamp(even(videoW * (c.x / 100)), 0, videoW - 2);
  const sy = clamp(even(videoH * (c.y / 100)), 0, videoH - 2);
  const src = {
    x: sx,
    y: sy,
    w: clamp(even(videoW * (cw / 100)), 2, videoW - sx),
    h: clamp(even(videoH * (ch / 100)), 2, videoH - sy),
  };
  return { dst, src };
}

/**
 * 外部 PIP の置き場所（overlay-view.js と同じ。x,y＝左上、w,h＝大きさ。枠に対する %）。出力の外へ出る分は呼び出し側で切る。
 * @returns {{x:number,y:number,w:number,h:number}|null}
 */
export function overlayRect(ov, frame) {
  if (!ov) return null;
  const w = even(frame.w * (ov.w / 100));
  const h = even(frame.h * (ov.h / 100));
  if (w < 2 || h < 2) return null;
  // 位置は負にもなりうる（画面の外へはみ出す指定）。偶数へのそろえは符号を保つ
  const ex = (n) => Math.round(n / 2) * 2;
  return { x: frame.x + ex(frame.w * (ov.x / 100)), y: frame.y + ex(frame.h * (ov.y / 100)), w, h };
}
