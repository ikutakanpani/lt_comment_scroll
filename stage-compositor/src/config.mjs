// 設定（環境変数。node --env-file=.env で読む）。一覧は env.example と README。
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');

const DEFAULT_BITRATE = { h264: 6_000_000, h265: 4_000_000, av1: 3_000_000, vp9: 4_000_000, vp8: 6_000_000 };

export function loadConfig(env = process.env) {
  const num = (name, def) => {
    const n = Number(env[name]);
    return Number.isFinite(n) && n > 0 ? n : def;
  };
  // 出力の幅・高さは偶数の整数（I420 は色の面が半分×半分。奇数・小数だと、符号化へ渡す絵の大きさが映像の部品の想定と合わず、
  // 範囲の外を読ませることになる。2026-12-06 の点検）。奇数・小数は、下の偶数へ丸める
  const evenSize = (name, def) => {
    const n = Math.floor(num(name, def) / 2) * 2;
    return n >= 2 ? n : def;
  };
  const codecs = String(env.OUTPUT_CODECS || 'h264,h265').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  // LT_URL は、キオスクの起動 URL（https://…/kiosk#k=…）を貼られてもよいように、ホストの部分（origin）だけを使う
  let ltUrl = String(env.LT_URL || '').trim();
  try { if (ltUrl) ltUrl = new URL(ltUrl).origin; } catch (e) { ltUrl = ''; }
  if (!/^https?:\/\//i.test(ltUrl)) ltUrl = ''; // http・https だけ（ほかは「未設定」として知らせる）
  const cfg = {
    ltUrl,
    ltOrigin: env.LT_ORIGIN || '',
    kioskKey: String(env.KIOSK_KEY || '').trim(),
    // 本番（仕事を聞く。doc/v2/16_server_compose.md §8）: LT で発行した合成キーと、同じ機械の中継サーバの URL（あれば、そこへつなぐ）
    composeKey: String(env.COMPOSE_KEY || '').trim(),
    localLivekitUrl: String(env.LIVEKIT_LOCAL_URL || '').trim(),
    // 本番の出力は H.264 だけ（会場のキオスクがハードウェアで復号できるコーデック）
    jobs: { codec: 'h264', bitrate: num('BITRATE_H264', DEFAULT_BITRATE.h264) },
    livekit: {
      url: env.LIVEKIT_URL || 'ws://127.0.0.1:7880',
      apiKey: env.LIVEKIT_API_KEY || '',
      apiSecret: env.LIVEKIT_API_SECRET || '',
    },
    video: { width: evenSize('OUTPUT_WIDTH', 1920), height: evenSize('OUTPUT_HEIGHT', 1080), fps: num('OUTPUT_FPS', 30) },
    // 復号: sw（既定。ソフトウェア＝遅延が小さい）／gpu（NVDEC）。符号化: auto（既定。GPU があれば NVENC）／sw
    decoder: String(env.DECODER || 'sw').toLowerCase() === 'gpu' ? 'gpu' : 'sw',
    encoder: String(env.ENCODER || 'auto').toLowerCase() === 'sw' ? 'sw' : 'auto',
    // 演者映像を、出していない間も受け続けておく（カメラ割込み・演者 PIP の表示を、押された次の 1 枚から反映する）。0 で、出すときだけつなぐ
    cameraStandby: env.CAMERA_STANDBY !== '0',
    // 拡大・縮小（1080p でない映像・演者 PIP）を計算するスレッドの数。0 で、合成のスレッドで計算する（遅い）
    scaleThreads: env.SCALE_THREADS === '0' ? 0 : num('SCALE_THREADS', 4),
    // 符号化のプロセスへの絵の渡し方: shm（既定。共有メモリ。使えなければパイプになる）／pipe（前からのパイプ）。
    // encoder.mjs の説明（2026-12-07。16 §13.7）
    frameTransport: String(env.FRAME_TRANSPORT || 'shm').trim().toLowerCase() === 'pipe' ? 'pipe' : 'shm',
    // 出力の映像の種別（中継サーバ・端末への知らせ方。符号化器の動きが変わる）: camera／screenshare
    outputSource: String(env.OUTPUT_SOURCE || 'camera').toLowerCase() === 'screenshare' ? 'screenshare' : 'camera',
    outputs: codecs.map((codec) => ({ codec, room: `out-${codec}`, bitrate: num(`BITRATE_${codec.toUpperCase()}`, DEFAULT_BITRATE[codec] || 4_000_000) })),
    web: {
      port: num('HTTPS_PORT', 8443),
      bind: env.HTTPS_BIND || '0.0.0.0',
      cert: path.resolve(ROOT, env.TLS_CERT || 'certs/server.crt'),
      key: path.resolve(ROOT, env.TLS_KEY || 'certs/server.key'),
      ca: path.resolve(ROOT, env.TLS_CA || 'certs/ca.crt'),
      pageKey: env.PAGE_KEY || '',
      ltPublicDir: path.resolve(ROOT, env.LT_PUBLIC_DIR || '../public'),
    },
  };
  // 動かし方: jobs＝仕事を聞く（本番。COMPOSE_KEY があるとき。KIOSK_KEY より優先）／kiosk＝キオスクとして追従（検証）／
  // demo＝試験用の映像（検証。どちらのキーも無いとき。本番 LT につながない。src/demo.mjs）
  cfg.mode = cfg.composeKey ? 'jobs' : (cfg.kioskKey ? 'kiosk' : 'demo');
  cfg.demo = cfg.mode === 'demo';
  const missing = [];
  /** @type {string[]} 起動はするが、記録に出して知らせること */
  const warnings = [];
  if (cfg.mode === 'jobs') {
    // 本番で要るのは LT_URL と COMPOSE_KEY だけ（中継サーバの API Secret・確認用ページの設定は使わない。トークンは LT が出す）
    if (!cfg.ltUrl) missing.push('LT_URL');
    if (/\s/.test(cfg.composeKey) || /^https?:/i.test(cfg.composeKey)) missing.push('COMPOSE_KEY（LT で発行した合成キーだけを書いてください）');
    if (cfg.localLivekitUrl && !/^wss?:\/\//i.test(cfg.localLivekitUrl)) missing.push('LIVEKIT_LOCAL_URL（ws:// か wss:// で始まる URL。例 ws://127.0.0.1:7880）');
    // 暗号化なし（http://）の LT: 合成キーとトークンが、そのまま回線を流れる。同じ機械の LT（試験）のほかは知らせる
    if (/^http:\/\//i.test(cfg.ltUrl) && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(cfg.ltUrl).hostname)) {
      warnings.push('LT_URL が http:// です（合成キーとトークンが、暗号化されずに流れます。https:// の URL にしてください）');
    }
    return { cfg, missing, warnings };
  }
  if (!cfg.demo && !cfg.ltUrl) missing.push('LT_URL');
  // 起動 URL を KIOSK_KEY に貼った（# から後ろは設定ファイルの注釈として捨てられるので、キーが残らない）
  if (/^https?:/i.test(cfg.kioskKey)) missing.push('KIOSK_KEY（起動 URL ではなく、#k= の後ろのキーだけを書いてください）');
  if (!cfg.livekit.apiKey) missing.push('LIVEKIT_API_KEY');
  if (!cfg.livekit.apiSecret) missing.push('LIVEKIT_API_SECRET');
  if (!cfg.web.pageKey) missing.push('PAGE_KEY');
  return { cfg, missing, warnings };
}
