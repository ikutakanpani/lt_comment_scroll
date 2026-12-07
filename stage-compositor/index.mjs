// サーバ側の映像合成。仕様: doc/v2/16_server_compose.md（本番）・doc/v2/15_server_compose_test.md（検証）、導入: README.md
//   動かし方は 3 つ（.env で決まる。src/config.mjs の cfg.mode）:
//     jobs  … 本番。LT に仕事を聞き（COMPOSE_KEY）、トラックごとに重ねて、LT が指定した部屋へ送出する（src/jobs.mjs）
//     kiosk … 検証。本番 LT にキオスクとしてつないで画面の状態に追従し（KIOSK_KEY）、重ねて、試験用の中継サーバへ出す
//     demo  … 検証。どちらのキーも無いとき。試験用の映像を重ねて、試験用の中継サーバへ出す
//   起動: node --env-file=.env index.mjs（本番は systemd。stage-compositor.service）
import { loadConfig } from './src/config.mjs';
import { createDirector } from './src/director.mjs';
import { startDemo } from './src/demo.mjs';
import { createEncoder } from './src/encoder.mjs';
import { createGpuStats } from './src/gpustats.mjs';
import { createJobRunner } from './src/jobs.mjs';
import { decodeOverlay } from './src/overlay.mjs';
import { signToken } from './src/tokens.mjs';
import { createWeb } from './src/web.mjs';

const log = (msg) => console.log(`${new Date().toISOString()} [compositor] ${msg}`);

// 受け止められなかった例外・失敗: 1 行記録して終わる（終了コード 1。常駐なら起動し直される）。何もしなくても Node は終わるが、
// 記録に「何が起きたか」が 1 行で残るようにする（2026-12-06 の点検）。続けて動かすことはしない（中の状態が信用できない）
const fatal = (what) => (e) => {
  const where = e && e.stack ? String(e.stack).split('\n').slice(1, 2).map((s) => s.trim()).join('') : '';
  try { console.error(`${new Date().toISOString()} [compositor] ${what}: ${(e && e.message) || e}${where ? `（${where}）` : ''}。終わります`); } catch (e2) { /* 出せなくても終わる */ }
  process.exit(1);
};
process.on('uncaughtException', fatal('受け止めていない例外'));
process.on('unhandledRejection', fatal('受け止めていない失敗'));

const { cfg, missing, warnings } = loadConfig();
if (missing.length) {
  console.error(`設定が足りません: ${missing.join('・')}（${cfg.mode === 'jobs' ? '/etc/lt-stage-compositor.env' : '.env'} を確かめてください。env.example）`);
  // 本番（常駐）では、設定の不足で起動し直しを繰り返さない（stage-compositor.service の RestartPreventExitStatus=78）
  process.exit(cfg.mode === 'jobs' ? 78 : 2);
}
for (const w of warnings) log(`注意: ${w}`);

// 復号に GPU を使うかどうかは、映像の部品（@livekit/rtc-node）を読み込む前に決める（このプロセスは復号だけ。符号化は子プロセス）
if (cfg.decoder === 'sw') process.env.LK_DISABLE_NVDEC = '1';
else delete process.env.LK_DISABLE_NVDEC;
const { createMixer } = await import('./src/mixer.mjs');
const { createScaler } = await import('./src/scaler.mjs');
// 拡大・縮小を別スレッドで並列に行う（全トラックで共有。SCALE_THREADS=0 で使わない）
const scaler = cfg.scaleThreads > 0 ? createScaler({ threads: cfg.scaleThreads, log }) : null;

const modeText = `出力 ${cfg.video.width}x${cfg.video.height}@${cfg.video.fps}・復号=${cfg.decoder === 'sw' ? 'ソフトウェア' : 'GPU'}・符号化=${cfg.encoder === 'sw' ? 'ソフトウェア' : 'GPU があれば GPU'}・符号化への絵の受け渡し=${cfg.frameTransport === 'pipe' ? 'パイプ' : '共有メモリ（使えなければパイプ）'}`;

// 止め方（どの動かし方でも同じ: SIGINT・SIGTERM で、合成を止めてから終わる）
function onSignals(stop) {
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    log('止めます');
    await stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// ---------- 本番: LT に仕事を聞いて、トラックごとに合成する ----------
// 確認用ページ・試験用の映像・キオスクとしての追従は使わない（持つ秘密は合成キーだけ。トークンは LT が出す）
async function runJobs() {
  delete process.env.COMPOSE_KEY; // 子プロセス（符号化）へは渡さない
  // GPU の状態を LT へ報告する（メトリクス画面。GPU_METRICS=off で止める）
  const gpuStats = process.env.GPU_METRICS === 'off' ? null : createGpuStats();
  if (gpuStats) gpuStats.start();
  const runner = createJobRunner({
    ltUrl: cfg.ltUrl,
    composeKey: cfg.composeKey,
    video: cfg.video,
    codec: cfg.jobs.codec,
    bitrate: cfg.jobs.bitrate,
    encoderMode: cfg.encoder,
    frameTransport: cfg.frameTransport,
    outputSource: cfg.outputSource,
    cameraStandby: cfg.cameraStandby,
    scaler,
    gpuStats,
    waitMs: 8000, // 変化が無くても 8 秒ごとに聞き直す（GPU の状態の報告を、メトリクス画面の採取の間隔に合わせる）
    localLivekitUrl: cfg.localLivekitUrl,
    decodeOverlay,
    createMixer,
    createEncoder,
    log,
  });
  log(`起動しました（仕事を聞く・LT=${cfg.ltUrl}・${modeText}・${cfg.jobs.codec} ${Math.round(cfg.jobs.bitrate / 1000)} kbps・同じ機械の中継サーバ=${cfg.localLivekitUrl || 'LT の案内のまま'}）`);
  runner.start();

  // 1 分ごとに状態を 1 行（合成しているトラックの数と、トラックごとの出力の fps）
  setInterval(() => {
    const s = runner.stats({ interval: true });
    // トラックごと: 出力の fps・重ねる時間（平均／最大）・送出（符号化器・実際のビットレート・1 枚の符号化の時間）・捨てた枚数
    // 重ねる時間は、この 1 分の分（起動からの通算だと、はじめの頃の大きな値がずっと残って、いまの様子が分からない）
    const per = s.tracks.map((t) => {
      const m = t.mixer;
      if (!m) return `${t.label}=?`;
      const r = m.outputs && m.outputs[0] && m.outputs[0].rtc;
      const enc = r ? `・${r.encoder || '?'} ${r.sentKbps}kbps 符号化 ${r.encodeMs ?? '-'}ms` : '';
      const c = (t.interval || m).composeMs;
      // 止めた絵: 映像が途切れて、最後の絵を出している（09 §7.17）
      // 受け渡し: 符号化のプロセスへの絵の渡し方（shm＝共有メモリ／pipe）と、写さずにそのまま渡した枚数（起動からの通算。16 §13.7）
      const pass = m.encoder && m.encoder.transport ? `・受け渡し ${m.encoder.transport}（そのまま ${m.directFrames || 0} 枚）` : '';
      return `${t.label}=${m.output.fps}fps${m.held ? '・止めた絵' : ''}・重ねる ${c.avg}ms（最大 ${c.max}）${enc}・捨てた ${m.encoder ? m.encoder.dropped : 0}${pass}`;
    }).join('、');
    log(`状態: ${s.status}・合成中のトラック=${s.tracks.length}${per ? `（${per}）` : ''}・メモリ=${Math.round(process.memoryUsage().rss / 1048576)}MB`);
  }, 60000).unref();

  onSignals(() => Promise.race([runner.stop(), new Promise((r) => setTimeout(r, 5000))]));
}

// ---------- 検証: キオスクとして追従（kiosk）・試験用の映像（demo）。合成は 1 つ ----------
async function runSingle() {
  let director = null;
  const demo = cfg.demo ? startDemo({ cfg, log }) : null;
  const encoder = createEncoder({
    video: cfg.video,
    mode: cfg.encoder,
    transport: cfg.frameTransport,
    source: cfg.outputSource,
    outputs: cfg.outputs.map((o) => ({
      ...o,
      // つなぎ直すたびに新しいトークンを作る（期限切れで戻れなくならないように）
      connect: async () => ({ url: cfg.livekit.url, token: signToken(cfg.livekit, { identity: `compositor-${o.codec}`, room: o.room, publish: true }) }),
    })),
    log,
  });
  const mixer = createMixer({
    video: cfg.video,
    encoder,
    source: demo ? demo.source : {
      fetchViewToken: (body) => director.fetchViewToken(body),
      fetchImage: (url) => director.fetchImage(url),
    },
    decodeOverlay,
    cameraStandby: cfg.cameraStandby,
    scaler,
    log,
  });
  if (!demo) director = createDirector({
    ltUrl: cfg.ltUrl,
    origin: cfg.ltOrigin || null,
    key: cfg.kioskKey,
    onScene: (scene, hint) => mixer.setScene(scene, hint),
    log,
  });
  const web = createWeb({ cfg, mixer, director, log });

  log(`起動しました（${demo ? '試験用の映像（KIOSK_KEY が空なので、本番 LT にはつなぎません）' : `LT=${cfg.ltUrl}`}・出力 ${cfg.video.width}x${cfg.video.height}@${cfg.video.fps}・${cfg.outputs.map((o) => o.codec).join(',')}・復号=${cfg.decoder === 'sw' ? 'ソフトウェア' : 'GPU'}・符号化=${cfg.encoder === 'sw' ? 'ソフトウェア' : 'GPU があれば GPU'}）`);
  await mixer.start();
  const addr = await web.listen();
  log(`確認用ページ: https://<このサーバの IP>:${addr.port}/?k=<合言葉>`);
  if (director) await director.start();
  else setTimeout(() => mixer.setScene(demo.scene), 4000); // 試験用の映像が流れ始めてから

  // 1 分ごとに状態を 1 行（長時間の確かめ用。止まった・増え続けたが記録から分かるように）
  setInterval(() => {
    const s = mixer.stats();
    const m = s.main ? `${s.main.label} ${s.main.size}` : 'なし';
    const c = mixer.intervalStats().composeMs; // この 1 分の分
    log(`状態: 主=${m} 出力=${s.output.fps}fps 重ねる=${c.avg}ms(最大${c.max}) 保持=${s.holdMs.avg}ms(最大${s.holdMs.max}) 切替=${s.switches} 入力断=${s.inputLost} 捨てた枚数=${s.encoder.dropped} 符号化の起動し直し=${s.encoder.restarts} メモリ=${s.memMb}MB`);
  }, 60000).unref();

  onSignals(async () => {
    if (director) director.stop();
    if (demo) demo.stop();
    await Promise.race([mixer.stop(), new Promise((r) => setTimeout(r, 4000))]);
    await Promise.race([web.close(), new Promise((r) => setTimeout(r, 1000))]);
  });
}

if (cfg.mode === 'jobs') await runJobs();
else await runSingle();
