// 自己診断: 合成で増える遅延を測る（試験用の中継サーバの中だけ。本番 LT・VM1 には触れない）。
// 仕様: doc/v2/15_server_compose_test.md §5.6
//
// 時刻を絵に埋めた 1080p の映像（H.264）を送り、①そのまま受ける（今の方式と同じ 1 回の中継）②合成を通して受ける、を同時に
// 受けて、絵から時刻を読んで遅延を出す。②−①＝合成で増える分。演者 PIP と外部 PIP も重ねた状態で測る。
//   node --env-file=.env selftest.mjs [--codecs h264,h265] [--seconds 20] [--plain] [--pub hw|sw] [--mix hw|sw] [--recv hw|sw]
//   --plain: 演者 PIP・外部 PIP を重ねない（主の映像だけ）
//   --cut <秒>: カメラ割込みの反応を測る。<秒> ごとに割込みを入れる・解除するを繰り返し、操作してから絵が入れ替わるまでの時間を出す
//     （CAMERA_STANDBY=0 で、あらかじめ受けておかない場合と比べられる）
//   --flip <秒>: 全体の書き換えを測る。主の映像を「止まったスライド」にして、<秒> ごとに別のスライドへ丸ごと切り替え、
//     切り替えてから、出始めるまで・読めるまで・くっきりするまでの時間を出す（絵を元のスライドと比べる）
//   --pub / --recv: 送る側・受ける側で、GPU（hw）を使うか、ソフトウェア（sw。既定）にするか。
//   --mix: 合成。split（既定。復号はソフトウェア・符号化は GPU＝本番と同じ既定）／hw（復号も GPU）／sw（どちらもソフトウェア）
//     それぞれ別々のプロセスで動かす（この部品は、GPU を使うかどうかをプロセスごとにしか選べない。sw は LK_DISABLE_NVDEC=1 で、
//     復号も符号化もソフトウェアになる。2026-12-06 に T4 で確かめた）。H.265 はソフトウェアの復号器が無いので、H.265 を測るときは
//     --recv hw（受ける側の GPU の復号の遅れは、そのまま受ける経路にも同じだけ乗る）。
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  Room, RoomEvent, TrackKind, TrackSource, TrackPublishOptions, VideoCodec,
  VideoBufferType, VideoFrame, VideoSource, VideoStream, LocalVideoTrack,
} from '@livekit/rtc-node';
import { createCanvas } from '@napi-rs/canvas';
import { loadConfig } from './src/config.mjs';
import { createFrame, fillBlack } from './src/frame.mjs';
import { createEncoder } from './src/encoder.mjs';
import { createScaler } from './src/scaler.mjs';
import { readRtcStats } from './src/rtcstats.mjs';
import { CODECS, createMixer } from './src/mixer.mjs';
import { decodeOverlay } from './src/overlay.mjs';
import { signToken } from './src/tokens.mjs';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
};
const { cfg } = loadConfig();
if (!cfg.livekit.apiKey || !cfg.livekit.apiSecret) { console.error('LIVEKIT_API_KEY・LIVEKIT_API_SECRET が要ります（.env）'); process.exit(2); }
const codecs = String(arg('codecs', cfg.outputs.map((o) => o.codec).join(','))).split(',').map((s) => s.trim()).filter((c) => CODECS[c] !== undefined);
const seconds = Number(arg('seconds', 20));
const plain = process.argv.includes('--plain');
const flipMs = Number(arg('flip', 0)) * 1000;
const cutMs = Number(arg('cut', 0)) * 1000;
const role = arg('role', null);
const W = 1920;
const H = 1080;
const FPS = 30;
const run = arg('run', Date.now().toString(36));
const base = Number(arg('base', Date.now())); // 時刻の起点（プロセスをまたいで同じ値。同じ機械の時計で比べる）
const ROOM_SRC = `selftest-src-${run}`;
const ROOM_CAM = `selftest-cam-${run}`;
const roomOut = (c) => `selftest-out-${c}-${run}`;
const tok = (o) => signToken(cfg.livekit, { ttlSec: 3600, ...o });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (tag, obj) => process.stdout.write(`${tag} ${JSON.stringify(obj)}\n`);

// ---- 時刻を絵に埋める（左上に 40 個の四角。32 ビットの時刻（ms）＋ 8 ビットの確かめ） ----
const BLOCK = 32;
const BITS = 40;
const checkOf = (v) => ((v & 255) ^ ((v >>> 8) & 255) ^ ((v >>> 16) & 255) ^ ((v >>> 24) & 255) ^ 0x5a) & 255;
function stamp(frame, ms) {
  const v = ms >>> 0;
  const check = checkOf(v);
  for (let b = 0; b < BITS; b++) {
    const bit = b < 32 ? (v >>> (31 - b)) & 1 : (check >>> (39 - b)) & 1;
    const val = bit ? 235 : 16;
    for (let y = 0; y < BLOCK; y++) frame.data.fill(val, y * frame.width + b * BLOCK, y * frame.width + (b + 1) * BLOCK);
  }
}
function readStamp(data, width) {
  let v = 0;
  let check = 0;
  for (let b = 0; b < BITS; b++) {
    // 四角の真ん中あたりの 4 点の平均（圧縮でにじんでも読めるように）
    const cx = b * BLOCK + BLOCK / 2;
    const cy = BLOCK / 2;
    const s = data[cy * width + cx] + data[cy * width + cx - 4] + data[(cy - 4) * width + cx] + data[(cy + 4) * width + cx + 4];
    const bit = s > 4 * 126 ? 1 : 0;
    if (b < 32) v = ((v << 1) | bit) >>> 0;
    else check = (check << 1) | bit;
  }
  return check === checkOf(v) ? v : null;
}

// ---- 全体の書き換えの測定用のスライド（2 枚。送る側と受ける側が同じ絵を作る） ----
function slideLuma(n) {
  const c = createCanvas(W, H);
  const g = c.getContext('2d');
  const dark = n === 1;
  g.fillStyle = dark ? '#1b2430' : '#fafafa';
  g.fillRect(0, 0, W, H);
  g.fillStyle = dark ? '#f2c14e' : '#1f4e79';
  g.fillRect(0, 60, W, 110);
  g.fillStyle = dark ? '#1b2430' : '#ffffff';
  g.font = 'bold 64px sans-serif';
  g.fillText(dark ? 'Slide B: latency and bitrate' : 'Slide A: server side compositing', 80, 140);
  g.font = '34px sans-serif';
  for (let i = 0; i < 16; i++) {
    g.fillStyle = dark ? (i % 3 ? '#dfe6ee' : '#7fd1b9') : (i % 4 ? '#222222' : '#b03a2e');
    const t = dark
      ? `${i + 1}. decode ${17 + i * 3} ms / compose ${i % 7} ms / encode ${9 + i} ms : total ${(i * 37) % 211} ms  [${'#'.repeat(1 + (i * 5) % 23)}]`
      : `(${String.fromCharCode(97 + i)}) The quick brown fox jumps over the lazy dog ${i * 1234567 % 99991} times; 0123456789 +-*/=<>`;
    g.fillText(t, 80 + (i % 2) * 40, 250 + i * 50);
  }
  for (let i = 0; i < 12; i++) {
    g.fillStyle = `hsl(${(i * 47 + n * 90) % 360} 70% ${dark ? 60 : 40}%)`;
    g.fillRect(1500 + (i % 4) * 100, 200 + Math.floor(i / 4) * 100 + n * 20, 80, 80);
  }
  const d = g.getImageData(0, 0, W, H).data;
  const y = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) y[i] = ((66 * d[i * 4] + 129 * d[i * 4 + 1] + 25 * d[i * 4 + 2] + 128) >> 8) + 16;
  return y;
}
function slideFrame(luma) {
  const f = createFrame(W, H);
  fillBlack(f);
  f.data.set(luma, 0);
  return f;
}
// 比べる範囲（時刻の印・演者 PIP・外部 PIP が重ならない所）。4 画素おき
const CMP = { x0: 80, x1: 1900, y0: 64, y1: 520, step: 4 };
function lumaError(data, width, ref) {
  let sum = 0;
  let n = 0;
  for (let y = CMP.y0; y < CMP.y1; y += CMP.step) {
    for (let x = CMP.x0; x < CMP.x1; x += CMP.step) { sum += Math.abs(data[y * width + x] - ref[y * W + x]); n += 1; }
  }
  return sum / n;
}
const slideAt = (ms) => Math.floor(ms / flipMs) % 2;

// ---- 送る側（動きのある絵。符号化に仕事をさせる） ----
function makeBackground(w = W, h = H) {
  const f = createFrame(w, h);
  fillBlack(f);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) f.data[y * w + x] = 40 + ((x * 3 + y * 5) % 160) + (((x >> 5) + (y >> 5)) & 1) * 20;
  return f;
}
// 主の映像の大きさ（SRC_SIZE=1656x972 のように。1080p でない映像＝ウィンドウの画面共有などの負荷を確かめる。
// その場合、合成を通した経路の時刻の印は読めない（拡大でずれる）ので、遅延ではなく合成プログラムの中の数字を見る）
const [SW, SH] = (() => { const m = /^(\d+)x(\d+)$/.exec(process.env.SRC_SIZE || ''); return m ? [Number(m[1]) & ~1, Number(m[2]) & ~1] : [W, H]; })();
async function publish(room, name, draw) {
  const w = name === 'src' ? SW : W;
  const h = name === 'src' ? SH : H;
  const r = new Room();
  await r.connect(cfg.livekit.url, tok({ identity: `selftest-pub-${name}`, room, publish: true }), { autoSubscribe: false, dynacast: false });
  const vsrc = new VideoSource(w, h);
  const track = LocalVideoTrack.createVideoTrack(name, vsrc);
  await r.localParticipant.publishTrack(track, new TrackPublishOptions({
    source: TrackSource.SOURCE_SCREENSHARE, videoCodec: VideoCodec.H264, simulcast: false,
    videoEncoding: { maxBitrate: BigInt(3_000_000), maxFramerate: FPS },
  }));
  const bg = makeBackground(w, h);
  const slides = flipMs && name === 'src' && w === W ? [slideFrame(slideLuma(0)), slideFrame(slideLuma(1))] : null;
  const f = createFrame(w, h);
  let n = 0;
  setInterval(() => {
    if (slides) f.data.set(slides[slideAt(Date.now() - base)].data); // 止まったスライド（切り替えのときだけ全体が変わる）
    else {
      f.data.set(bg.data);
      const bar = (n * 12) % (w - 64); // 動く帯
      for (let y = 200; y < h - 200; y++) f.data.fill(220, y * w + bar, y * w + bar + 64);
    }
    n += 1;
    draw(f);
    vsrc.captureFrame(new VideoFrame(f.data, w, h, VideoBufferType.I420));
  }, 1000 / FPS);
}
async function rolePub() {
  await publish(ROOM_SRC, 'src', (f) => stamp(f, Date.now() - base));
  if (!plain) await publish(ROOM_CAM, 'cam', () => {});
  await sleep(3000); // 送り出しが落ち着いてから、合成を始める
  say('READY', {});
}

// ---- 合成 ----
async function overlayPng() {
  // 透過の枠と札（外部 PIP の代わり）
  const c = createCanvas(960, 540);
  const g = c.getContext('2d');
  g.strokeStyle = 'rgba(255, 200, 0, 0.9)';
  g.lineWidth = 12;
  g.strokeRect(6, 6, 948, 528);
  g.fillStyle = 'rgba(0, 60, 120, 0.6)';
  g.fillRect(40, 420, 360, 90);
  return c.toBuffer('image/png');
}
async function roleMix() {
  const png = plain ? null : await overlayPng();
  const encoder = createEncoder({
    video: { width: W, height: H, fps: FPS },
    mode: arg('mixmode', 'split') === 'sw' ? 'sw' : 'auto',
    transport: cfg.frameTransport, // 絵の渡し方（FRAME_TRANSPORT=pipe で、前からのパイプと比べられる。16 §13.7）
    source: process.env.OUTPUT_SOURCE || 'camera',
    padSec: Number(process.env.PAD_SEC || 0),
    padKbps: Number(process.env.PAD_KBPS || 0),
    padKeep: process.env.PAD_KEEP === '1',
    outputs: codecs.map((codec) => ({
      codec, room: roomOut(codec), bitrate: cfg.outputs.find((o) => o.codec === codec)?.bitrate || 4_000_000,
      connect: async () => ({ url: cfg.livekit.url, token: tok({ identity: `selftest-mix-${codec}`, room: roomOut(codec), publish: true }) }),
    })),
    log: (m) => say('LOG', { m }),
  });
  const mixer = createMixer({
    video: { width: W, height: H, fps: FPS },
    encoder,
    source: {
      fetchViewToken: async (body) => {
        const room = body.kind === 'camera' ? ROOM_CAM : ROOM_SRC;
        return { url: cfg.livekit.url, room, token: tok({ identity: `selftest-view-${body.kind || 'main'}-${Math.random().toString(36).slice(2, 7)}`, room, subscribe: true }) };
      },
      fetchImage: async () => png,
    },
    decodeOverlay,
    scaler: process.env.SCALE_THREADS === '0' ? null : createScaler({ threads: Number(process.env.SCALE_THREADS || 4) }),
    cameraStandby: process.env.CAMERA_STANDBY !== '0',
    log: (m) => say('LOG', { m }),
  });
  await mixer.start();
  const scene = {
    trackId: 'selftest',
    program: { id: 'p1', title: '自己診断', sourceKind: 'screen', sourceDeviceId: null, overlayVisible: !plain, cameraPipVisible: !plain && process.env.NO_PIP !== '1' },
    camera: plain ? null : {
      enabled: true, pipEnabled: true, cutEnabled: cutMs > 0, cut: false, live: true, source: { kind: 'browser', deviceId: null },
      pip: { x: 70, y: 62, w: 25 }, crop: { x: 20, y: 10, w: 60, h: 80 },
    },
    overlay: plain ? null : { hasImage: true, imageUrl: '/selftest.png', x: 0, y: 50, w: 50, h: 50 },
  };
  mixer.setScene(scene);
  // カメラ割込みの入り切り（決まった時刻に切り替え、その時刻を親へ知らせる）
  if (cutMs && scene.camera) {
    let on = false;
    setInterval(() => {
      const want = Math.floor((Date.now() - base) / cutMs) % 2 === 1;
      if (want === on) return;
      on = want;
      scene.camera = { ...scene.camera, cut: on };
      const t = Date.now() - base;
      mixer.setScene({ ...scene });
      say('CUT', { t, on });
    }, 5);
  }
  process.on('SIGUSR2', () => mixer.resetPeaks()); // 計り始めに、立ち上がりの分を捨てる
  process.on('SIGTERM', async () => { await mixer.stop(); process.exit(0); });
  // 出力が流れ始めて落ち着いてから、受ける側を始める（立ち上がりの乱れを測らない。会場の端末は、合成が動いている所へ後からつなぐ）
  for (let i = 0; i < 300 + 10 * Number(process.env.PAD_SEC || 0); i++) {
    const s = mixer.stats();
    if (s.outputs.length && s.outputs.every((o) => o.live && o.frames > 120 + 30 * Number(process.env.PAD_SEC || 0))) break;
    if (s.outputs.some((o) => o.error) && i > 100) break; // 送れないコーデックがあっても、ほかは測る
    await sleep(100);
  }
  say('READY', {});
  setInterval(() => say('STATS', mixer.stats()), 1000);
}

// ---- 受ける側（絵から時刻を読む） ----
const refs = flipMs ? [slideLuma(0), slideLuma(1)] : null;
function receive(room, name) {
  const rec = { name, samples: [], times: [], flips: [], turns: [], lastOk: null, bad: 0, frames: 0, size: '', on: false, room: new Room() };
  rec.room.on(RoomEvent.TrackSubscribed, async (track, publication) => {
    if (track.kind !== TrackKind.KIND_VIDEO) return;
    if (publication && publication.name === 'pad') { publication.setSubscribed(false); return; } // 帯域の見積もりの引き上げ用の 1 本は受けない
    for await (const ev of new VideoStream(track)) {
      const at = Date.now() - base;
      let f = ev.frame;
      if (f.type !== VideoBufferType.I420) f = f.convert(VideoBufferType.I420);
      rec.size = `${f.width}x${f.height}`;
      rec.frames += 1;
      if (!rec.on) continue;
      const sent = readStamp(f.data, f.width);
      // 時刻の印が読める＝演目の映像、読めない＝演者映像（割込み中）。変わり目の時刻を覚える（--cut）
      if (cutMs && (sent !== null) !== rec.lastOk) { rec.lastOk = sent !== null; rec.turns.push({ a: at, ok: rec.lastOk }); }
      if (sent === null) { rec.bad += 1; continue; }
      const d = at - sent;
      if (d < 0 || d > 5000) { rec.bad += 1; continue; }
      rec.samples.push(d);
      rec.times.push(at);
      if (refs && f.width === W) rec.flips.push({ s: sent, a: at, e: lumaError(f.data, f.width, refs[slideAt(sent)]) });
    }
  });
  rec.ready = rec.room.connect(cfg.livekit.url, tok({ identity: `selftest-recv-${name}`, room, subscribe: true }), { autoSubscribe: true, dynacast: false });
  return rec;
}
function summary(samples) {
  if (!samples.length) return null;
  const s = samples.slice().sort((a, b) => a - b);
  const at = (p) => s[Math.min(s.length - 1, Math.floor(s.length * p))];
  return { n: s.length, p50: at(0.5), p95: at(0.95), max: s[s.length - 1] };
}
async function roleRecv() {
  const recs = [receive(ROOM_SRC, 'direct'), ...codecs.map((c) => receive(roomOut(c), c))];
  await Promise.all(recs.map((r) => r.ready));
  await sleep(8000); // 映像が流れ始めるのを待つ
  // 受ける側の内部の数字（1 秒ごと。--trace のとき親が出す）: 1 枚あたりの、受信の待ち・組み立て・復号の時間
  for (const r of recs) {
    let prev = null;
    setInterval(async () => {
      try {
        const s = (await readRtcStats(r.room)).in;
        if (!s) return;
        if (!r.keysShown) { r.keysShown = true; say('RKEYS', { name: r.name, keys: Object.keys(s).join(',') }); }
        const d = (k) => (s[k] || 0) - ((prev && prev[k]) || 0);
        const n = d('framesDecoded');
        const e = d('jitterBufferEmittedCount');
        if (prev) say('RSTAT', {
          name: r.name, fps: n, decoder: s.decoderImplementation,
          decodeMs: n ? +((d('totalDecodeTime') * 1000) / n).toFixed(1) : null,
          jbMs: e ? +((d('jitterBufferDelay') * 1000) / e).toFixed(1) : null,
          procMs: n ? +((d('totalProcessingDelay') * 1000) / n).toFixed(1) : null,
          asmMs: d('framesAssembledFromMultiplePackets') ? +((d('totalAssemblyTime') * 1000) / d('framesAssembledFromMultiplePackets')).toFixed(1) : null,
          kbps: Math.round((d('bytesReceived') * 8) / 1000), lost: d('packetsLost'), nack: d('nackCount'), dropped: d('framesDropped'), freeze: d('freezeCount'),
        });
        prev = s;
      } catch (e) { /* 数字が取れなくても測定は続ける */ }
    }, 1000);
  }
  say('MEASURE', {});
  for (const r of recs) r.on = true;
  await sleep(seconds * 1000);
  for (const r of recs) r.on = false;
  // 時間ごとの中央値（5 秒きざみ。だんだん増える・減るが分かるように）
  const series = (r) => {
    if (!r.times.length) return [];
    const t0 = r.times[0];
    const out = [];
    for (let k = 0; k * 5000 < seconds * 1000; k++) {
      const part = r.samples.filter((_, i) => r.times[i] - t0 >= k * 5000 && r.times[i] - t0 < (k + 1) * 5000);
      const s = summary(part);
      out.push(s ? Math.round(s.p50) : null);
    }
    return out;
  };
  // 全体の書き換え: 切り替えごとに、出始め・読める（誤差 8 未満）・くっきり（誤差 4 未満）までの時間と、落ち着いた後の誤差
  const flipOf = (r) => {
    if (!flipMs || !r.flips.length) return null;
    const med = (a) => (a.length ? a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)] : null);
    const first = []; const read = []; const sharp = []; const settled = []; const peak = [];
    const k0 = Math.ceil(r.flips[0].s / flipMs) + 1;
    const k1 = Math.floor(r.flips[r.flips.length - 1].s / flipMs) - 1;
    for (let k = k0; k <= k1; k++) {
      const T = k * flipMs;
      const fr = r.flips.filter((x) => x.s >= T && x.s < T + flipMs);
      if (fr.length < 5) continue;
      first.push(fr[0].a - T);
      const rd = fr.find((x) => x.e < 8);
      const sh = fr.find((x) => x.e < 4);
      read.push(rd ? rd.a - T : flipMs);
      sharp.push(sh ? sh.a - T : flipMs);
      settled.push(med(fr.slice(-10).map((x) => x.e)));
      peak.push(fr[0].e);
    }
    return { n: first.length, first: med(first), read: med(read), sharp: med(sharp), settled: med(settled), peak: med(peak) };
  };
  say('RESULT', recs.map((r) => ({ name: r.name, bad: r.bad, size: r.size, series: series(r), flip: flipOf(r), turns: r.turns, ...(summary(r.samples) || { n: 0 }) })));
  process.exit(0);
}

// ---- 全体（3 つのプロセスを動かして、結果をまとめる） ----
function gpuLine() {
  return new Promise((resolve) => {
    execFile('nvidia-smi', ['--query-gpu=name,utilization.encoder,utilization.decoder,encoder.stats.sessionCount', '--format=csv,noheader,nounits'], { timeout: 4000 }, (err, out) => {
      if (err) return resolve('GPU: 見つかりません（ソフトウェアで符号化・復号）');
      const v = String(out).trim().split('\n')[0].split(',').map((x) => x.trim());
      return resolve(`GPU ${v[0]}: 符号化 ${v[1]}%・復号 ${v[2]}%・符号化の本数 ${v[3]}`);
    });
  });
}

function child(name, mode, onLine) {
  const env = { ...process.env };
  if (mode === 'sw' || mode === 'split') env.LK_DISABLE_NVDEC = '1'; // 合成の split: このプロセス（復号）だけソフトウェア。符号化は孫プロセス
  else delete env.LK_DISABLE_NVDEC;
  const args = [fileURLToPath(import.meta.url), '--role', name, '--run', run, '--base', String(base), '--codecs', codecs.join(','), '--seconds', String(seconds), '--mixmode', mode];
  if (plain) args.push('--plain');
  if (flipMs) args.push('--flip', String(flipMs / 1000));
  if (cutMs) args.push('--cut', String(cutMs / 1000));
  const p = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const cpu = { ms: 0 };
  let buf = '';
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const m = /^(READY|STATS|RESULT|MEASURE|LOG|RSTAT|RKEYS|CUT) (.*)$/.exec(line);
      if (m) { try { onLine(m[1], JSON.parse(m[2])); } catch (e) { /* 壊れた行は捨てる */ } }
    }
  });
  // 部品（SDK）の記録のうち、失敗だけを出す
  p.stderr.on('data', (d) => { for (const l of String(d).split('\n')) if (/fail|error/i.test(l)) console.log(`  [${name}] ${l.slice(0, 160)}`); });
  return { p, cpu, name };
}
const waitFor = (set) => new Promise((resolve) => { set(resolve); });
const ms = (n) => (n === null || n === undefined ? '     -' : n.toFixed(1).padStart(6));
const label = (m) => ({ sw: 'ソフトウェア', hw: 'GPU', split: '復号はソフトウェア・符号化は GPU' }[m] || m);

async function orchestrate() {
  const modes = { pub: arg('pub', 'sw'), mix: arg('mix', 'split'), recv: arg('recv', 'sw') };
  console.log(`自己診断: 合成で増える遅延（${W}x${H}@${FPS}・${seconds} 秒・${codecs.join(',')}・${plain ? '主の映像だけ' : '演者 PIP と外部 PIP を重ねる'}）`);
  console.log(`  送る側=${label(modes.pub)} ／ 合成=${label(modes.mix)} ／ 受ける側=${label(modes.recv)}`);
  const kids = [];
  let stats = null;
  let result = null;
  const cuts = [];
  let ready;
  const pub = child('pub', modes.pub, (tag) => { if (tag === 'READY') ready(); });
  kids.push(pub);
  await waitFor((r) => { ready = r; });
  const mix = child('mix', modes.mix, (tag, v) => {
    if (tag === 'READY') ready();
    if (tag === 'CUT') cuts.push(v);
    if (tag === 'STATS') {
      stats = v;
      // --trace: 送出の内部の数字を 1 秒ごとに出す（目標・実際のビットレート、1 枚の符号化の時間、送り出しの待ち、キーフレームの数）
      if (process.argv.includes('--trace')) {
        for (const o of v.outputs) {
          const r = o.rtc;
          if (r) console.log(`  [送出 ${o.codec}] ${r.encoder} 目標 ${r.targetKbps}kbps 実際 ${r.sentKbps}kbps 空き ${r.availableKbps ?? '-'}kbps ${r.fps}fps 符号化 ${r.encodeMs ?? '-'}ms/枚 送り出しの待ち ${r.sendDelayMs ?? '-'}ms 再送の求め ${r.nack} 再送 ${r.resentKbps}kbps キー ${r.keyFrames}`);
        }
      }
    }
    if (tag === 'LOG') console.log(`  [合成] ${v.m}`);
  });
  kids.push(mix);
  await waitFor((r) => { ready = r; });
  let measuring;
  let done;
  const measuringP = waitFor((r) => { measuring = r; });
  const doneP = waitFor((r) => { done = r; });
  const recv = child('recv', modes.recv, (tag, v) => {
    if (tag === 'MEASURE') measuring();
    if (tag === 'RKEYS' && process.argv.includes('--keys')) console.log(`  [受信 ${v.name}] 項目: ${v.keys}`);
    if (tag === 'RSTAT' && process.argv.includes('--trace')) console.log(`  [受信 ${v.name}] ${v.fps}枚 ${v.kbps}kbps 受信の待ち ${v.jbMs}ms 組み立て ${v.asmMs}ms 復号 ${v.decodeMs}ms 全体 ${v.procMs}ms 欠落 ${v.lost} 捨てた ${v.dropped} 止まり ${v.freeze}`);
    if (tag === 'RESULT') { result = v; done(); }
  });
  kids.push(recv);
  const timeout = setTimeout(() => { console.error('時間切れ（受ける側が終わりません）'); for (const k of kids) k.p.kill('SIGKILL'); process.exit(1); }, (seconds + 60) * 1000);
  await measuringP;
  mix.p.kill('SIGUSR2');
  await sleep(seconds * 500);
  const gpu = await gpuLine();
  const top = await new Promise((resolve) => execFile('ps', ['-o', 'pid=,pcpu=', '-p', kids.map((k) => k.p.pid).join(',')], (e, out) => resolve(String(out || ''))));
  await doneP;
  clearTimeout(timeout);
  for (const k of kids) k.p.kill('SIGTERM');

  const d = result.find((r) => r.name === 'direct');
  console.log('');
  console.log('経路                    枚数   中央値(ms)  95%(ms)  最大(ms)   読めず');
  const row = (name, s) => console.log(`${name.padEnd(22)} ${String(s.n).padStart(5)}   ${ms(s.p50)}   ${ms(s.p95)}   ${ms(s.max)}   ${String(s.bad).padStart(5)}`);
  row('そのまま（中継 1 回）', d);
  let ok = d.n > 0;
  for (const c of codecs) {
    const s = result.find((r) => r.name === c);
    row(`合成 → ${c}`, s);
    if (!s.n) { ok = false; console.log(`  ※ ${c}: 受けられませんでした（符号化器か復号器が無い・送れていない）`); }
  }
  console.log('');
  console.log(`5 秒ごとの中央値(ms): そのまま ${d.series.join(' ')}`);
  for (const c of codecs) console.log(`                      合成 → ${c} ${result.find((r) => r.name === c).series.join(' ')}`);
  for (const c of codecs) {
    const s = result.find((r) => r.name === c);
    if (s.n && d.n) console.log(`合成で増えた遅延（${c}）: 中央値 ${(s.p50 - d.p50).toFixed(1)} ms ／ 95% ${(s.p95 - d.p95).toFixed(1)} ms`);
  }
  if (flipMs) {
    console.log('');
    console.log(`全体の書き換え（${flipMs / 1000} 秒ごとにスライドを丸ごと切り替え。切り替えてからの時間・中央値）`);
    console.log('経路                    回数   出始め(ms)  読める(ms)  くっきり(ms)  最初の誤差  落ち着いた後の誤差');
    const frow = (name, r) => {
      const f = r.flip;
      if (!f || !f.n) { console.log(`${name.padEnd(22)}     -`); return; }
      console.log(`${name.padEnd(22)} ${String(f.n).padStart(5)}   ${ms(f.first)}     ${ms(f.read)}      ${ms(f.sharp)}      ${f.peak.toFixed(1).padStart(6)}      ${f.settled.toFixed(1).padStart(6)}`);
    };
    frow('そのまま（中継 1 回）', d);
    for (const c of codecs) frow(`合成 → ${c}`, result.find((r) => r.name === c));
    console.log('  （誤差＝元のスライドとの明るさの差の平均。8 未満＝文字が読める、4 未満＝くっきり、の目安）');
  }
  if (cutMs) {
    console.log('');
    console.log(`カメラ割込みの反応（${cutMs / 1000} 秒ごとに入れる・解除する。操作してから、受ける側で絵が入れ替わるまで）`);
    const med = (a) => (a.length ? a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)] : null);
    for (const c of codecs) {
      const turns = result.find((r) => r.name === c).turns || [];
      const delay = (on) => cuts.filter((x) => x.on === on).map((x) => { const t = turns.find((y) => y.a >= x.t && y.ok === !on); return t && t.a - x.t < cutMs ? t.a - x.t : null; }).filter((v) => v !== null);
      const a = delay(true);
      const b = delay(false);
      console.log(`  ${c}: 入れる ${a.length} 回 中央値 ${ms(med(a))} ms（最大 ${ms(a.length ? Math.max(...a) : null)}）／ 解除 ${b.length} 回 中央値 ${ms(med(b))} ms（最大 ${ms(b.length ? Math.max(...b) : null)}）`);
    }
  }
  if (stats) {
    console.log(`合成プログラムの中: 重ねる ${stats.composeMs.avg} ms（最大 ${stats.composeMs.max}）・受けてから送り出すまで ${stats.holdMs.avg} ms（最大 ${stats.holdMs.max}）・出力 ${stats.output.fps} fps・捨てた枚数 ${stats.encoder.dropped}`);
    console.log(`主=${stats.main ? `${stats.main.size}（飛ばした絵 ${stats.main.skipped}）` : 'なし'} 演者PIP=${stats.cameraPip ? `${stats.cameraPip.size}（飛ばした絵 ${stats.cameraPip.skipped}）` : 'なし'} 外部PIP=${stats.overlay ? `${stats.overlay.w}x${stats.overlay.h}` : 'なし'} 符号化の起動し直し=${stats.encoder.restarts}`);
  }
  const cpuOf = (k) => { const m = new RegExp(`^\\s*${k.p.pid}\\s+([0-9.]+)`, 'm').exec(top); return m ? `${Math.round(Number(m[1]))}%` : '-'; };
  console.log(`CPU（1 コア＝100%）: 送る側 ${cpuOf(pub)} ／ 合成 ${cpuOf(mix)} ／ 受ける側 ${cpuOf(recv)}`);
  console.log(gpu);
  console.log(ok ? '自己診断 OK' : '自己診断: 一部の経路で受けられませんでした');
  process.exit(ok ? 0 : 1);
}

const roles = { pub: rolePub, mix: roleMix, recv: roleRecv };
(role ? roles[role] : orchestrate)().catch((e) => { console.error(`自己診断に失敗しました: ${e.stack || e.message}`); process.exit(1); });
