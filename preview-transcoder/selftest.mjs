#!/usr/bin/env node
// 自己診断: LiveKit サーバを使って「H.264 1080p の送出 → プレビュー変換 → 受信」を通し、
//   ・H.264 を復号できるか  ・変換後の大きさとフレームレート  ・CPU 負荷
// を確かめる。本番と同じ変換の処理（src/media.mjs）をそのまま使う。
//
// 使い方（試験用のルームを作るだけで、既存のルームには触れない）:
//   LIVEKIT_URL=ws://127.0.0.1:7880 LIVEKIT_API_KEY=xxx LIVEKIT_API_SECRET=yyy node selftest.mjs
//   任意: SELFTEST_SECONDS=15（測る時間） PREVIEW_CODEC=vp8 PREVIEW_WIDTH=480 PREVIEW_HEIGHT=270 PREVIEW_FPS=10 PREVIEW_BITRATE=200000
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { AccessToken } from 'livekit-server-sdk';
import { Room, RoomEvent, TrackKind, VideoStream, dispose } from '@livekit/rtc-node';
import { createMedia } from './src/media.mjs';

const URL_ = process.env.LIVEKIT_URL, KEY = process.env.LIVEKIT_API_KEY, SECRET = process.env.LIVEKIT_API_SECRET;
if (!URL_ || !KEY || !SECRET) { console.error('LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET を指定してください'); process.exit(2); }
const SECONDS = Number(process.env.SELFTEST_SECONDS || 15);
const video = {
  width: Number(process.env.PREVIEW_WIDTH || 480), height: Number(process.env.PREVIEW_HEIGHT || 270),
  fps: Number(process.env.PREVIEW_FPS || 10), bitrate: Number(process.env.PREVIEW_BITRATE || 200000),
};
const suffix = Math.random().toString(36).slice(2, 8);
const SRC = `lt-selftest-src-${suffix}`, PV = `lt-pv-selftest-${suffix}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const token = (room, identity, grants) => {
  const at = new AccessToken(KEY, SECRET, { identity, ttl: 600 });
  at.addGrant({ roomJoin: true, room, canPublishData: false, ...grants });
  return at.toJwt();
};

console.log(`LiveKit: ${URL_} / 変換: ${video.width}×${video.height} ${video.fps}fps ${video.bitrate / 1000}kbps / ${SECONDS} 秒測ります`);
let failed = 0;
const check = (name, ok, extra = '') => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ` … ${extra}` : ''}`); if (!ok) failed++; };

// 1) 送出側（別プロセス。CPU を分けて測るため）
const pub = fork(path.join(path.dirname(fileURLToPath(import.meta.url)), 'selftest-publisher.mjs'), [], {
  env: { ...process.env, LK_URL: URL_, LK_TOKEN: await token(SRC, 'selftest-publisher', { canPublish: true, canSubscribe: false }) },
  stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
});
const ready = await Promise.race([new Promise((r) => pub.on('message', (m) => { if (m && m.ready) r(true); })), sleep(15000).then(() => false)]);
check('H.264 1080p の送出を開始できる', ready);

let output = null, viewer = null;
try {
  if (!ready) throw new Error('送出を開始できません');
  // 2) 変換（本番と同じ処理）
  const media = createMedia({ log: (m) => console.log(`    [media] ${m}`), codec: process.env.PREVIEW_CODEC || 'vp8' });
  output = await media.openOutput({ url: URL_, token: await token(PV, 'lt-pv-transcoder', { canPublish: true, canSubscribe: false }), video });
  await output.addSource({ id: 'selftest', url: URL_, token: await token(SRC, 'lt-pv-transcoder', { canPublish: false, canSubscribe: true, hidden: true }) });

  // 3) 受信側（一括プレビュー画面の代わり）
  viewer = new Room();
  const got = { frames: 0, size: '', first: 0, last: 0, name: '', mime: '' };
  viewer.on(RoomEvent.TrackSubscribed, async (track, publication) => {
    if (track.kind !== TrackKind.KIND_VIDEO) return;
    got.name = publication.name || ''; got.mime = publication.mimeType || '';
    for await (const ev of new VideoStream(track)) {
      const now = performance.now();
      if (!got.first) got.first = now;
      got.last = now; got.frames++; got.size = `${ev.frame.width}x${ev.frame.height}`;
    }
  });
  await viewer.connect(URL_, await token(PV, 'selftest-viewer', { canPublish: false, canSubscribe: true }), { autoSubscribe: true, dynacast: false });

  for (let i = 0; i < 100 && !got.first; i++) await sleep(100); // 最初のフレームを待つ（最大 10 秒）
  check('変換後の映像が届く（＝ H.264 を復号できた）', got.first > 0, got.first ? '' : '10 秒待っても届きません');
  if (got.first) {
    const cpu0 = process.cpuUsage(), t0 = performance.now(), f0 = got.frames;
    const src0 = output.stats()[0].frames;
    await sleep(SECONDS * 1000);
    const cpu = process.cpuUsage(cpu0), sec = (performance.now() - t0) / 1000;
    const fps = (got.frames - f0) / sec;
    const sent = (output.stats()[0].frames - src0) / sec;
    const pct = ((cpu.user + cpu.system) / 1e6) / sec * 100;
    const st = output.stats()[0];
    check('元の映像は 1920×1080', st.srcSize === '1920x1080', st.srcSize);
    check(`変換後の大きさは ${video.width}×${video.height}`, got.size === `${video.width}x${video.height}`, got.size);
    check(`変換後のフレームレートが目標（${video.fps}fps）付近`, fps > video.fps * 0.7 && fps < video.fps * 1.3, `受信 ${fps.toFixed(1)} fps／送出 ${sent.toFixed(1)} fps`);
    check('トラック名＝ソースの識別子', got.name === 'selftest', `${got.name}（${got.mime}）`);
    console.log(`  CPU: このプロセス（復号 1080p＋縮小＋符号化＋確認用の受信） ${pct.toFixed(0)}%（1 コア＝100%）`);
  }
} catch (e) {
  failed++;
  console.log(`  FAIL 例外: ${e.message}`);
} finally {
  try { if (output) await output.close(); } catch (e) { /* 無視 */ }
  try { if (viewer) await viewer.disconnect(); } catch (e) { /* 無視 */ }
  pub.send('stop');
  await sleep(800);
  if (pub.exitCode === null) pub.kill('SIGKILL');
  try { await dispose(); } catch (e) { /* 無視 */ }
}
console.log(failed ? `自己診断 NG（${failed} 件）` : '自己診断 OK');
process.exit(failed ? 1 : 0);
