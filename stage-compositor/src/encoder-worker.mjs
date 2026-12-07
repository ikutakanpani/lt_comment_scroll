// 符号化と送出だけを行う子プロセス（encoder.mjs が起動する）。仕様: doc/v2/15_server_compose_test.md §5.1
//
// 親（合成）から、重ね終えた絵（I420。大きさは固定）を続けて受け取り、コーデックごとの部屋へ送る。受け取り方は 2 つ
// （親が選ぶ。encoder.mjs の説明。2026-12-07。doc/v2/16_server_compose.md §13.7）: 共有メモリ（親が「どの枠に置いたか」を
// 知らせてくる。その枠を読んで「受け取った」と返す）／標準入力のパイプ（前からの受け取り方）。どちらも、いつでも受け取れる。
// 親と分けるのは、GPU を「符号化には使う・復号には使わない」を選べるようにするため（この部品は、プロセスごとにしか選べない。
// GPU の復号は 1 回あたり 50 ms ほど遅く、GPU の符号化は速い。2026-12-06 に T4 で測った）。
import fs from 'node:fs';
import {
  Room, RoomEvent, TrackSource, TrackPublishOptions, VideoCodec, VideoBufferType, VideoFrame, VideoSource, LocalVideoTrack,
} from '@livekit/rtc-node';

import { outboundDelta, readRtcStats } from './rtcstats.mjs';

const CODECS = { h264: VideoCodec.H264, h265: VideoCodec.H265, av1: VideoCodec.AV1, vp9: VideoCodec.VP9, vp8: VideoCodec.VP8 };
const RETRY_MIN_MS = 2000; // 送れなかったときに、やり直すまでの時間（倍にしていく。はじめの値と上限）
const RETRY_MAX_MS = 30000;
const cfg = JSON.parse(process.env.ENCODER_CONFIG || '{}');
const W = cfg.video.width;
const H = cfg.video.height;
const FRAME = W * H + 2 * ((W >> 1) * (H >> 1));
const log = (m) => process.send({ type: 'log', m });
let stopped = false;

// 親にトークンを作ってもらう（キーは親だけが持つ）
let askSeq = 0;
const waiting = new Map();
function askConnect(codec) {
  return new Promise((resolve, reject) => {
    const id = ++askSeq;
    waiting.set(id, { resolve, reject });
    process.send({ type: 'connect', id, codec });
    setTimeout(() => { if (waiting.delete(id)) reject(new Error('親から応答がありません')); }, 10000);
  });
}
process.on('message', (m) => {
  if (m && m.type === 'connect') {
    const w = waiting.get(m.id);
    waiting.delete(m.id);
    if (w) { if (m.error) w.reject(new Error(m.error)); else w.resolve(m); }
  }
});

const outs = cfg.outputs.map((o) => ({ ...o, vsrc: null, room: null, frames: 0, live: false, error: null }));
async function connect(out) {
  if (stopped) return;
  try {
    const conn = await askConnect(out.codec);
    const room = new Room();
    out.room = room;
    room.on(RoomEvent.Disconnected, () => {
      if (out.room !== room) return;
      out.live = false;
      // つなぎ直すと数え直しになるので、前の読み取りを捨てる（残すと、直後の 1 回、差が負になる。2026-12-06 の点検）
      out.prevOut = null;
      out.prevAt = 0;
      out.rtc = null;
      const v = out.vsrc;
      out.vsrc = null;
      if (v) v.close().catch(() => {});
      if (!stopped) { log(`出力 ${out.codec}: 中継サーバと切れました。つなぎ直します`); setTimeout(() => connect(out), 2000); }
    });
    await room.connect(conn.url, conn.token, { autoSubscribe: false, dynacast: false });
    const vsrc = new VideoSource(W, H);
    const track = LocalVideoTrack.createVideoTrack(`stage-${out.codec}`, vsrc);
    await room.localParticipant.publishTrack(track, new TrackPublishOptions({
      source: cfg.source === 'screenshare' ? TrackSource.SOURCE_SCREENSHARE : TrackSource.SOURCE_CAMERA,
      videoCodec: CODECS[out.codec],
      simulcast: false,
      videoEncoding: { maxBitrate: BigInt(out.bitrate), maxFramerate: cfg.video.fps },
    }));
    out.vsrc = vsrc;
    out.live = true;
    out.error = null;
    out.retryMs = 0;
    if (cfg.padSec > 0) warmUp(out, room).catch((e) => log(`出力 ${out.codec}: 帯域の見積もりの引き上げに失敗（${e.message}）`));
    log(`出力 ${out.codec}: 送り始めました（部屋 ${out.room_name}・${Math.round(out.bitrate / 1000)} kbps）`);
  } catch (e) {
    out.error = e.message;
    // やり直しの間隔は 2 秒から倍にしていき、30 秒まで（送り始めたら 2 秒に戻す）。前は 30 秒で固定だったので、中継サーバを
    // 起動し直すと、起動の途中の 1 回目が失敗して、完成映像だけ 30 秒遅れて戻っていた（2026-12-06 の点検）
    out.retryMs = Math.min(out.retryMs ? out.retryMs * 2 : RETRY_MIN_MS, RETRY_MAX_MS);
    log(`出力 ${out.codec}: 送れません（${e.message}）。${Math.round(out.retryMs / 1000)} 秒後にやり直します`);
    const r = out.room;
    out.room = null;
    if (r) r.disconnect().catch(() => {});
    if (!stopped) setTimeout(() => connect(out), out.retryMs);
  }
}

// 帯域の見積もりの引き上げ（実験）: 止まった絵ばかりだと、送り出しの速さの見積もりが低いまま上がらず、全体が書き換わる大きな 1 枚を
// 送り切るのに時間がかかる。つないだ直後の数秒だけ、同じ接続にもう 1 本（細かい模様の小さい映像）を流して、見積もりを引き上げる。
// この 1 本は名前が pad で、見る側は受けない（確認用ページ・自己診断は無視する）。
async function warmUp(out, room) {
  const PW = 1280;
  const PH = 720;
  const src = new VideoSource(PW, PH);
  const track = LocalVideoTrack.createVideoTrack('pad', src);
  const pub = await room.localParticipant.publishTrack(track, new TrackPublishOptions({
    source: TrackSource.SOURCE_CAMERA, videoCodec: VideoCodec.H264, simulcast: false,
    videoEncoding: { maxBitrate: BigInt(cfg.padKbps ? cfg.padKbps * 1000 : out.bitrate), maxFramerate: cfg.video.fps },
  }));
  const size = PW * PH + 2 * ((PW >> 1) * (PH >> 1));
  const noise = [0, 1, 2, 3].map(() => { const b = Buffer.allocUnsafe(size); for (let i = 0; i < size; i += 1) b[i] = (Math.random() * 256) | 0; return b; });
  let n = 0;
  const timer = setInterval(() => { try { src.captureFrame(new VideoFrame(noise[n++ % 4], PW, PH, VideoBufferType.I420)); } catch (e) { /* 閉じた後 */ } }, 1000 / cfg.video.fps);
  await new Promise((r) => setTimeout(r, cfg.padSec * 1000));
  clearInterval(timer);
  if (cfg.padKeep) {
    // 枠だけ残す: 止まった絵を 1 秒に 1 枚（ほとんど流れない）。送り出しの速さの上限は、この 1 本の分だけ高いまま
    const still = Buffer.alloc(size, 128);
    out.padTimer = setInterval(() => { try { src.captureFrame(new VideoFrame(still, PW, PH, VideoBufferType.I420)); } catch (e) { clearInterval(out.padTimer); } }, 1000);
    log(`出力 ${out.codec}: 帯域の見積もりの引き上げを終えました（${cfg.padSec} 秒。枠は残す）`);
    return;
  }
  try { await room.localParticipant.unpublishTrack(pub.sid); } catch (e) { /* 切断済み */ }
  await src.close().catch(() => {});
  log(`出力 ${out.codec}: 帯域の見積もりの引き上げを終えました（${cfg.padSec} 秒）`);
}

function emit(buf) {
  const vf = new VideoFrame(buf, W, H, VideoBufferType.I420);
  for (const o of outs) {
    if (!o.vsrc) continue;
    try { o.vsrc.captureFrame(vf); o.frames += 1; } catch (e) { o.error = e.message; }
  }
}

// 絵を受け取る ①共有メモリ（2026-12-07。16 §13.7）: 親が、絵を置いた枠（slot）と通し番号（seq）を知らせてくる。その枠を、
// 符号化へ渡す入れ物へ直接読み（1 回の読み込み。細切れをつなぎ直さない）、送ってから「受け取った」（done）を返す。親は、
// それまでその枠を書き換えない。読めなかったら、理由を付けて返す（親は、以後パイプで渡す）。
// 入れ物は、パイプの分（下）とは別に持つ（親が途中でパイプに切り替えたとき、読みかけの絵と混ざらないように）。使うまで作らない
const shm = cfg.shm || null; // {fd: 親から引き継いだファイルの番号, slots: 枠の数}
let shmPool = null;
let shmAt = 0;
process.on('message', (m) => {
  if (!m || m.type !== 'frame') return;
  let error = null;
  try {
    if (!shm) throw new Error('共有メモリを受け取っていません');
    if (!(Number.isInteger(m.slot) && m.slot >= 0 && m.slot < shm.slots)) throw new Error('枠の番号が違います');
    if (!shmPool) shmPool = [Buffer.allocUnsafe(FRAME), Buffer.allocUnsafe(FRAME), Buffer.allocUnsafe(FRAME)];
    const buf = shmPool[shmAt];
    const n = fs.readSync(shm.fd, buf, 0, FRAME, m.slot * FRAME);
    if (n !== FRAME) throw new Error(`読めたのは ${n} バイト`);
    emit(buf);
    shmAt = (shmAt + 1) % shmPool.length;
  } catch (e) {
    error = String((e && (e.code || e.message)) || e);
  }
  try { process.send(error ? { type: 'done', seq: m.seq, error } : { type: 'done', seq: m.seq }); } catch (e) { /* 親が終わった */ }
});

// 絵を受け取る ②パイプ（1 枚＝FRAME バイト。届いた分をつないで、そろったら送る）
const pool = [Buffer.allocUnsafe(FRAME), Buffer.allocUnsafe(FRAME), Buffer.allocUnsafe(FRAME)];
let poolAt = 0;
let fill = 0;
process.stdin.on('data', (chunk) => {
  let off = 0;
  while (off < chunk.length) {
    const n = Math.min(FRAME - fill, chunk.length - off);
    chunk.copy(pool[poolAt], fill, off, off + n);
    fill += n;
    off += n;
    if (fill === FRAME) {
      fill = 0;
      emit(pool[poolAt]);
      poolAt = (poolAt + 1) % pool.length;
    }
  }
});

async function shutdown() {
  if (stopped) return;
  stopped = true;
  for (const o of outs) {
    const v = o.vsrc;
    o.vsrc = null;
    if (v) await v.close().catch(() => {});
    if (o.room) await o.room.disconnect().catch(() => {});
  }
  process.exit(0);
}
process.stdin.on('end', shutdown); // 親が終わった
process.on('SIGTERM', shutdown);
process.on('disconnect', shutdown);

// 送出の内部の数字（符号化器の名前・目標のビットレート・1 枚の符号化の時間・送り出しの待ち）。1 秒ごと
async function pollStats() {
  for (const o of outs) {
    if (!o.live || !o.room) { o.rtc = null; continue; }
    try {
      const s = await readRtcStats(o.room);
      const t = performance.now();
      o.rtc = { ...outboundDelta(o.prevOut, s.out, o.prevAt ? (t - o.prevAt) / 1000 : 0), availableKbps: s.pair && s.pair.availableOutgoingBitrate ? Math.round(s.pair.availableOutgoingBitrate / 1000) : null };
      o.prevOut = s.out;
      o.prevAt = t;
      if (process.env.ENC_STATS_DUMP && !o.dumped && s.out) { o.dumped = true; log(`統計の項目（${o.codec}）: ${Object.keys(s.out).join(',')}`); }
    } catch (e) { o.rtc = null; }
  }
}
setInterval(() => {
  pollStats().finally(() => process.send({ type: 'state', outs: outs.map((o) => ({ codec: o.codec, live: o.live, frames: o.frames, error: o.error, rtc: o.rtc || null })) }));
}, 1000);
for (const o of outs) await connect(o);
