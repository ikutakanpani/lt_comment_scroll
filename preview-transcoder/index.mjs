#!/usr/bin/env node
// LT 一括プレビュー用のプレビュー変換（中継サーバの機械で常駐）。仕様: doc/v2/07_media_servers.md §9（もとの設計: doc/02_design/multiview_spec.md）
// LT に「変換する対象」を聞き、各ソースを小さく・低フレームレートにして、プレビュー用ルームへ出し直す。
// 見ている人（一括プレビュー画面）がいない間は、LT が対象を返さないので何もしない。
//
// 環境変数:
//   LT_URL                 LT サーバの URL（例 https://lt.example.com）【必須】
//   PREVIEW_SERVICE_KEY    LT で発行した、この中継サーバの変換キー（32 文字以上）【必須】
//   LIVEKIT_URL_OVERRIDE   LiveKit への接続先を差し替える（同じ機械の LiveKit なら ws://127.0.0.1:7880）【任意】
//   PREVIEW_CODEC          送出の符号化方式 vp8（既定）/ h264 / vp9【任意】
//   HOST_METRICS           off にすると、この機械の状態（CPU・メモリ・ネットワーク）を LT へ報告しない【任意。既定は報告する】
//   HOST_NET_IF            ネットワークを数えるインターフェース（省くと既定の経路のもの）【任意】
import { dispose } from '@livekit/rtc-node';
import { createMedia } from './src/media.mjs';
import { createReconciler } from './src/reconcile.mjs';
import { createPoller } from './src/poller.mjs';
import { createHostStats } from './src/hoststats.mjs';

const LT_URL = (process.env.LT_URL || '').trim();
const KEY = (process.env.PREVIEW_SERVICE_KEY || '').trim();
const log = (msg) => console.log(`[preview] ${msg}`);

if (!/^https?:\/\//.test(LT_URL)) { console.error('[preview] LT_URL を設定してください（例 https://lt.example.com）'); process.exit(78); }
if (KEY.length < 32 || /\s/.test(KEY)) { console.error('[preview] PREVIEW_SERVICE_KEY を設定してください（32 文字以上・空白なし。LT で発行した変換キー）'); process.exit(78); }

const media = createMedia({ log, codec: process.env.PREVIEW_CODEC || 'vp8' });
const reconciler = createReconciler({ media, log, urlOverride: (process.env.LIVEKIT_URL_OVERRIDE || '').trim() });
// この機械の状態を、仕事を聞く要求に載せて LT へ報告する（LT のメトリクス画面。doc/v2/07_media_servers.md §18.2）
const hostStats = /^(off|false|0|no)$/i.test((process.env.HOST_METRICS || '').trim())
  ? null : createHostStats({ netIf: (process.env.HOST_NET_IF || '').trim() });
const poller = createPoller({ ltUrl: LT_URL, serviceKey: KEY, reconciler, log, hostStats });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  log('終了します');
  try { await reconciler.stopAll(); } catch (e) { /* 無視 */ }
  try { await dispose(); } catch (e) { /* 無視 */ }
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// 動いている間だけ、1 分ごとに状況を 1 行（何を変換しているか・CPU）
let lastCpu = process.cpuUsage();
let lastAt = Date.now();
setInterval(() => {
  const snap = reconciler.snapshot();
  const cpu = process.cpuUsage(lastCpu);
  const sec = (Date.now() - lastAt) / 1000;
  lastCpu = process.cpuUsage(); lastAt = Date.now();
  const n = Object.values(snap).reduce((a, s) => a + s.length, 0);
  if (n) log(`変換中 ${n} 本（大会 ${Object.keys(snap).length}）・CPU ${(((cpu.user + cpu.system) / 1e6) / sec * 100).toFixed(0)}%（1 コア＝100%）`);
}, 60000).unref();

log(`起動しました（LT=${LT_URL}${process.env.LIVEKIT_URL_OVERRIDE ? `、LiveKit=${process.env.LIVEKIT_URL_OVERRIDE}` : ''}）`);
while (!stopping) {
  let wait = 5000;
  try { wait = await poller.tick(); } catch (e) { log(`予期しないエラー: ${e.message}`); }
  await sleep(wait);
}
