// 拡大・縮小を行うスレッド（scaler.mjs が動かす）。共有の入れ物（SharedArrayBuffer）の絵を、指定の行の範囲だけ計算する。
import { parentPort } from 'node:worker_threads';
import { blit } from './frame.mjs';

parentPort.on('message', (m) => {
  try {
    const src = { width: m.sw, height: m.sh, data: new Uint8Array(m.src) };
    const dst = { width: m.dw, height: m.dh, data: new Uint8Array(m.dst) };
    blit(dst, src, m.dstRect, m.srcRect, m.rows);
    parentPort.postMessage({ id: m.id, ok: true });
  } catch (e) {
    parentPort.postMessage({ id: m.id, ok: false, error: e.message });
  }
});
