// 自己診断用の送出側（selftest.mjs から起動される）。合成した 1920×1080 の映像を H.264 で送出する。
// 本番の配信（画面共有・NanoKVM）と同じ「H.264・1 品質・1080p」を再現するためのもの。
import {
  Room, VideoSource, LocalVideoTrack, TrackPublishOptions, TrackSource, VideoCodec,
  VideoFrame, VideoBufferType, dispose,
} from '@livekit/rtc-node';

const W = 1920, H = 1080, FPS = Number(process.env.SELFTEST_FPS || 24);
const room = new Room();
await room.connect(process.env.LK_URL, process.env.LK_TOKEN, { autoSubscribe: false, dynacast: false });
const src = new VideoSource(W, H);
const track = LocalVideoTrack.createVideoTrack('screen', src);
await room.localParticipant.publishTrack(track, new TrackPublishOptions({
  source: TrackSource.SOURCE_SCREENSHARE,
  videoCodec: VideoCodec.H264,
  simulcast: false,
  videoEncoding: { maxBitrate: 6_000_000n, maxFramerate: FPS },
}));

// 土台の絵（横の濃淡＋格子）。毎フレーム、明るい帯を横へ動かす（符号化器に仕事をさせる）。
const CW = W / 2, CH = H / 2;
const base = new Uint8Array(W * H + 2 * CW * CH);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) base[y * W + x] = 40 + ((x >> 3) % 120) + ((y % 64) < 2 ? 60 : 0);
base.fill(110, W * H, W * H + CW * CH);
base.fill(150, W * H + CW * CH);
let n = 0;
const timer = setInterval(() => {
  const buf = new Uint8Array(base);
  const x0 = (n * 16) % (W - 160);
  for (let y = 200; y < 880; y++) buf.fill(235, y * W + x0, y * W + x0 + 160);
  src.captureFrame(new VideoFrame(buf, W, H, VideoBufferType.I420));
  n++;
}, 1000 / FPS);
if (process.send) process.send({ ready: true });

async function stop() {
  clearInterval(timer);
  try { await room.disconnect(); } catch (e) { /* 無視 */ }
  try { await dispose(); } catch (e) { /* 無視 */ }
  process.exit(0);
}
process.on('message', (m) => { if (m === 'stop') stop(); });
process.on('SIGTERM', stop);
