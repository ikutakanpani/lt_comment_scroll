// 拡大・縮小を、別のスレッドで並列に行う。仕様: doc/v2/16_server_compose.md §13.3
//
// 重ねる処理は 1 つのスレッド（JS）で動く。1080p でない映像の拡大（ウィンドウの画面共有など）や、1080p の演者映像を PIP に縮める
// 計算は 1 枚 10〜20 ms かかり、同じスレッドでやると、ほかの処理（符号化のプロセスへ渡す・LT への問い合わせ）が進まなくなって
// 完成映像が止まった（2026-12-06）。計算を行の帯に分けて、スレッドの数だけ並列に行う。結果は共有の入れ物に直接書く。
import { Worker } from 'node:worker_threads';
import { blit, createSharedFrame } from './frame.mjs';

const WORKER = new URL('./scaler-worker.mjs', import.meta.url);

/**
 * @param {{threads?: number, log?: (m: string) => void}} [o]
 * @returns {{scale: Function, release: (purpose: string) => void, close: () => Promise<void>, threads: number}}
 */
// 1 本のスレッドに任せる出力の広さ（画素）。これより広い出力は、この広さごとに帯に分ける（1080p の全面なら 4 本）
const BAND_PIXELS = 480000;

export function createScaler({ threads = 4, log = () => {} } = {}) {
  const n = Math.max(1, Math.min(threads, 8));
  let seq = 0;
  let turn = 0;
  let closed = false;
  const waiting = new Map(); // id -> {resolve}
  const workers = [];
  function spawn(i) {
    const w = new Worker(WORKER);
    w.on('message', (m) => { const p = waiting.get(m.id); if (p) { waiting.delete(m.id); p.resolve(m.ok); } });
    w.on('error', (e) => log(`拡大・縮小のスレッドでエラー（${e.message}）`));
    w.on('exit', () => {
      // 落ちたら、待っている計算は失敗として返し、少し置いてから作り直す（起動できない状態で、作り直しを繰り返さない）
      for (const [id, p] of waiting) if (p.worker === i) { waiting.delete(id); p.resolve(false); }
      workers[i] = null;
      if (!closed) setTimeout(() => { if (!closed && !workers[i]) workers[i] = spawn(i); }, 1000).unref();
    });
    return w;
  }
  for (let i = 0; i < n; i++) workers.push(spawn(i));
  const srcBufs = new Map(); // 大きさごとの、元の絵の共有の入れ物（用途ごとに 1 つ）

  /**
   * src の四角形（srcRect。省けば全面）を、dst（createSharedFrame で作った絵）の dstRect へ縮めて（広げて）置く。
   * 終わったら true（スレッドが使えなければ、その場で計算して true）。同じ purpose の計算は、前のものが終わってから頼むこと。
   * @param {string} purpose 元の絵の入れ物の名前（'main'・'pip' など。入れ物を使い回す）
   */
  async function scale(purpose, src, srcRect, dst, dstRect) {
    if (closed) return false;
    const size = src.width * src.height + 2 * ((src.width >> 1) * (src.height >> 1));
    let sb = srcBufs.get(purpose);
    if (!sb || sb.byteLength !== size) { sb = new Uint8Array(new SharedArrayBuffer(size)); srcBufs.set(purpose, sb); }
    sb.set(src.data.subarray(0, size)); // 元の絵は、次の 1 枚で書き換わるので写しておく
    const h = dstRect.h;
    // 帯に分けるのは、出力が大きいとき（主の映像を出力の大きさへ合わせる）だけ。小さい出力（演者 PIP）は 1 本で足りる
    // （計算は 1〜2 ms。4 本に分けても速くならず、スレッドを起こす分だけ損をする。2026-12-07 に合成サーバで測った。16 §13.7）
    const bands = Math.min(n, Math.max(1, Math.floor((dstRect.w * h) / BAND_PIXELS)), Math.max(1, Math.floor(h / 64)));
    const first = (turn++) % n; // 1 本で足りる計算が、いつも同じスレッドに集まらないように回す（合成するトラックが複数のとき）
    const jobs = [];
    for (let b = 0; b < bands; b++) {
      const y0 = (Math.floor((h * b) / bands) >> 1) << 1;
      const y1 = b === bands - 1 ? h : (Math.floor((h * (b + 1)) / bands) >> 1) << 1;
      const id = ++seq;
      const worker = (first + b) % n;
      jobs.push(new Promise((resolve) => {
        if (!workers[worker]) { resolve(false); return; } // 落ちていて、まだ作り直していない
        waiting.set(id, { resolve, worker });
        workers[worker].postMessage({
          id, src: sb.buffer, sw: src.width, sh: src.height, dst: dst.data.buffer, dw: dst.width, dh: dst.height, dstRect, srcRect, rows: [y0, y1],
        });
      }));
    }
    const ok = (await Promise.all(jobs)).every(Boolean);
    if (!ok && !closed) blit(dst, { width: src.width, height: src.height, data: sb }, dstRect, srcRect); // 失敗したら、その場で計算する
    return true;
  }

  return {
    scale,
    threads: n,
    createFrame: createSharedFrame,
    /**
     * その用途の、元の絵の入れ物を手放す（合成を止めるときに呼ぶ）。この部品は全トラックで共有してプロセスの終わりまで生きるので、
     * 手放さないと、合成を作り直すたびに入れ物（1080p で 3 MB）が残り続ける（2026-12-06 の点検）。計算の途中でもよい
     * （途中の計算は、自分で入れ物をつかんでいる）。
     * @param {string} purpose
     */
    release(purpose) { srcBufs.delete(purpose); },
    /** いま持っている、元の絵の入れ物の数（増え続けていないかの確かめ用） */
    bufferCount: () => srcBufs.size,
    async close() {
      closed = true;
      for (const p of waiting.values()) p.resolve(false);
      waiting.clear();
      await Promise.all(workers.filter(Boolean).map((w) => w.terminate().catch(() => {})));
    },
  };
}
