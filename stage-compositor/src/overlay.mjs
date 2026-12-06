// 外部 PIP の画像（透過 WebP・PNG）→ 重ねる用の絵。画像か大きさが替わったときに 1 回だけ。
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { overlayFromRgba } from './frame.mjs';

/** @param {Buffer} buf 画像 @param {number} w @param {number} h 置く大きさ（偶数） */
export async function decodeOverlay(buf, w, h) {
  const img = await loadImage(buf);
  const canvas = createCanvas(w, h);
  const g = canvas.getContext('2d');
  g.drawImage(img, 0, 0, w, h);
  return overlayFromRgba(g.getImageData(0, 0, w, h).data, w, h);
}
