'use strict';

// v2 の設定（環境変数）。仕様: doc/v2/02_architecture.md §7
//   必須: DATABASE_URL（ltcs_app）・DATABASE_SYSTEM_URL（ltcs_system）・LTCS_MASTER_KEY・PUBLIC_ORIGIN
//   任意: WEBAUTHN_RP_ID（既定は PUBLIC_ORIGIN のホスト名。D-12）・WEBAUTHN_RP_NAME・PORT（3000）・TRUST_PROXY（1）・
//         RATE_PER_SEC・RATE_BURST（投稿の間引き）・REACTION_REFLOW・REFLOW_WINDOW_MS（再表示）・
//         SOCKET_RATE_PER_SEC・SOCKET_RATE_BURST・SOCKET_MAX_CONCURRENT・SOCKET_KICK_REFUSALS（Socket の接続ごとの回数の制限）・
//         JOIN_RATE_PER_SEC・JOIN_RATE_BURST（演目への入室の間引き）・SOCKET_MAX_PER_PRINCIPAL（主体ごとの接続の数）・
//         SOCKET_RECHECK_SEC（開いている接続の照合の間隔）・DB_SYSTEM_POOL_MAX・DB_REALTIME_POOL_MAX・DB_POOL_WAIT_MS
//         （ltcs_system の 2 つのプールの本数と、空きを待つ上限。どれも 2026-12-01 の点検で足した。既定のままでよい）・
//         IOT_SCREEN_TOKEN・IOT_SCREEN_URL・LCD_*（発表者モニター）・OVERLAY_CORS_ORIGINS・OVERLAY_MAX_BYTES（W8）・
//         MEDIA_PUBLISH_AUDIO（発表・NanoKVM の音声を配信するか。既定は false＝映像だけ。v1 の LIVEKIT_PUBLISH_AUDIO）・
//         PREVIEW_WIDTH・PREVIEW_HEIGHT・PREVIEW_FPS・PREVIEW_BITRATE・PREVIEW_POLL_MS・PREVIEW_DEMAND_TTL_MS
//         （一括プレビューの縮小変換。既定と下限は v1 と同じ。2026-12-01 に戻した）・
//         DEVICE_KICK_WAIT_MS（NanoKVM のキーの再発行・無効化・削除で、中継サーバから外す依頼の結果を待つ上限。2026-12-01）
//   廃止（読まない）: ADMIN_PASSCODE・DB_PATH・LIVEKIT_*・PREVIEW_SERVICE_KEY（中継サーバは台帳へ。W7）
//   秘密の値は、誤りのメッセージにも出さない。

const path = require('node:path');

const intOf = (v, def) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
};
const floatOf = (v, def) => {
  const n = Number.parseFloat(v);
  return Number.isFinite(n) && n > 0 ? n : def;
};

/** TRUST_PROXY: 数・true/false・アドレス（Express の trust proxy にそのまま渡す）。 */
function trustProxyOf(v) {
  const s = String(v ?? '').trim();
  if (s === '') return 1;
  if (/^\d+$/.test(s)) return Number(s);
  if (s === 'true') return true;
  if (s === 'false') return false;
  return s;
}

/**
 * 外部 PIP の送出を許すオリジン（CORS。v1 と同じ書き方）。
 *   未設定・'*' … どこでも / 'off' … 許さない / カンマ区切り … 書いたオリジンだけ
 */
function corsOrigins(value) {
  const raw = String(value ?? '').trim();
  if (raw === '' || raw === '*') return { any: true, origins: [] };
  if (raw.toLowerCase() === 'off') return { any: false, origins: [] };
  const origins = raw.split(',').map((s) => s.trim().replace(/\/+$/, '').toLowerCase()).filter(Boolean);
  return origins.includes('*') ? { any: true, origins: [] } : { any: false, origins };
}

/**
 * @param {Record<string, string|undefined>} env
 */
function loadConfig(env = process.env) {
  const missing = ['DATABASE_URL', 'DATABASE_SYSTEM_URL', 'LTCS_MASTER_KEY', 'PUBLIC_ORIGIN'].filter((k) => !String(env[k] ?? '').trim());
  if (missing.length) throw new Error(`環境変数が足りません: ${missing.join('・')}（deploy/ltcs.env.example を参照）`);
  const publicOrigin = String(env.PUBLIC_ORIGIN).trim().replace(/\/+$/, '');
  let host;
  try {
    const u = new URL(publicOrigin);
    if (!/^https?:$/.test(u.protocol) || u.pathname !== '/' || u.search || u.hash) throw new Error('形');
    host = u.hostname;
  } catch {
    throw new Error('PUBLIC_ORIGIN は https://ホスト名 の形にしてください（例 https://lt.example.com）');
  }
  const rpId = String(env.WEBAUTHN_RP_ID || host).trim().toLowerCase();
  if (!(host === rpId || host.endsWith(`.${rpId}`))) {
    throw new Error('WEBAUTHN_RP_ID は PUBLIC_ORIGIN のホスト名か、その親のドメインにしてください');
  }
  const iotToken = String(env.IOT_SCREEN_TOKEN || '').trim();
  const iotUrl = String(env.IOT_SCREEN_URL || '').trim().replace(/\/+$/, '');
  // 外部 PIP の 1 枚の上限（合計の上限の下限にも使う）
  const overlayMaxBytes = Math.max(intOf(env.OVERLAY_MAX_BYTES, 1024 * 1024), 1024);

  return Object.freeze({
    port: intOf(env.PORT, 3000),
    trustProxy: trustProxyOf(env.TRUST_PROXY),
    publicOrigin,
    rpId,
    rpName: String(env.WEBAUTHN_RP_NAME || 'LT Comment Scroll').trim(),
    databaseUrl: String(env.DATABASE_URL).trim(),
    databaseSystemUrl: String(env.DATABASE_SYSTEM_URL).trim(),
    masterKey: String(env.LTCS_MASTER_KEY).trim(),
    publicDir: path.join(__dirname, '..', 'public'),
    // DB のプール（src/db/pool.js）。ltcs_system は、認証・HTTP 用と Socket の操作の解決用に分ける。
    // 本番の PostgreSQL は max_connections=30（05 §8）: app 10 + system 4 + 解決 4 + LISTEN 1 = 19 本
    db: {
      systemMax: Math.min(Math.max(intOf(env.DB_SYSTEM_POOL_MAX, 4), 1), 20),
      realtimeMax: Math.min(Math.max(intOf(env.DB_REALTIME_POOL_MAX, 4), 1), 20),
      // 空きの接続を待つ上限（ms）。超えたらその要求は失敗にする（待ち行列に上限なしで並ばせない）
      waitMs: Math.max(intOf(env.DB_POOL_WAIT_MS, 5000), 100),
    },
    realtime: {
      // 投稿の間引き（主体ごと。v1 の RATE_BURST・RATE_PER_SEC と同じ）。自分のコメントの編集・削除も同じ値で別に数える
      postBurst: Math.max(intOf(env.RATE_BURST, 5), 1),
      postPerSec: floatOf(env.RATE_PER_SEC, 1),
      // Socket の接続ごとの制限（全部の操作を合わせて。瞬間 40 回・以後 1 秒に 20 回、同時に処理するのは 8 つ）
      socketBurst: Math.max(intOf(env.SOCKET_RATE_BURST, 40), 1),
      socketPerSec: floatOf(env.SOCKET_RATE_PER_SEC, 20),
      socketMaxConcurrent: Math.max(intOf(env.SOCKET_MAX_CONCURRENT, 8), 1),
      // 制限を超えて断った回数が、1 秒の間にこの数を超えた接続は切る（2026-12-01 の確かめ: 断るだけでは、休みなく送り
      // 続ける 1 本の接続に、断る応答を返す処理だけで全員の応答を遅くされた）。下限 10（ふつうの画面を切らないため）
      socketKickRefusals: Math.max(intOf(env.SOCKET_KICK_REFUSALS, 100), 10),
      // 演目への入室（program:join）の間引き（主体ごと。30 回まで続けて、以後 1 秒に 5 回）
      joinBurst: Math.max(intOf(env.JOIN_RATE_BURST, 30), 1),
      joinPerSec: floatOf(env.JOIN_RATE_PER_SEC, 5),
      // 1 つの主体（利用者・ゲスト・デバイス）が同時に開ける接続の数
      maxPerPrincipal: Math.max(intOf(env.SOCKET_MAX_PER_PRINCIPAL, 30), 1),
      // 開いている接続を DB と照合する間隔（秒で書く。下限 5 秒。失効の知らせの取りこぼし・期限切れを塞ぐ）
      recheckMs: Math.max(intOf(env.SOCKET_RECHECK_SEC, 60), 5) * 1000,
      // リアクションでの再表示（REACTION_REFLOW=off で止める。モデレーターの「流す」は対象外）
      reflow: {
        enabled: env.REACTION_REFLOW !== 'off',
        windowMs: Math.max(intOf(env.REFLOW_WINDOW_MS, 5000), 200),
      },
    },
    // 中継サーバ（台帳は DB。ここは全体の既定だけ）。src/media の createMedia の opts にそのまま渡す
    media: {
      publishAudio: String(env.MEDIA_PUBLISH_AUDIO || '').trim() === 'true',
      // 一括プレビューの縮小変換（v1 の PREVIEW_*。既定と下限・上限も v1 と同じ）。変換プログラムへ preview-jobs の応答で伝える
      previewVideo: {
        width: Math.max(intOf(env.PREVIEW_WIDTH, 480), 160),
        height: Math.max(intOf(env.PREVIEW_HEIGHT, 270), 90),
        fps: Math.min(Math.max(intOf(env.PREVIEW_FPS, 10), 1), 30),
        bitrate: Math.max(intOf(env.PREVIEW_BITRATE, 200000), 50000),
      },
      // 変換プログラムが仕事を聞く間隔（ms）
      previewPollMs: Math.max(intOf(env.PREVIEW_POLL_MS, 2000), 500),
      // 「見ている人がいる」の有効期間（ms。一括プレビューの画面が表示中に延ばす。切れたトラックは変換しない）
      demandTtlMs: Math.max(intOf(env.PREVIEW_DEMAND_TTL_MS, 30000), 5000),
      // NanoKVM のキーの再発行・無効化・削除で、中継サーバから外す依頼の結果を待つ上限（ms。http/deviceRoutes.js）。
      // 越えたら、操作は成功のまま「切れませんでした」（kicked: false）を返す。2026-12-01
      kickWaitMs: Math.min(Math.max(intOf(env.DEVICE_KICK_WAIT_MS, 3000), 100), 8000),
    },
    // 発表者モニター（IoT 液晶）。トークンが 32 文字以上・空白なしで、送り先（IOT_SCREEN_URL）が http(s) の URL のときだけ有効。
    // 送り先に既定は無い（前は特定のサーバの URL が既定だった。2026-12-03 に外した）
    lcd: {
      enabled: iotToken.length >= 32 && !/\s/.test(iotToken) && /^https?:\/\/[^/\s]+/.test(iotUrl),
      token: iotToken,
      url: iotUrl,
      imageIntervalMs: Math.max(intOf(env.LCD_IMAGE_INTERVAL_MS, 1000), 200),
      timeoutMs: Math.max(intOf(env.LCD_HTTP_TIMEOUT_MS, 5000), 500),
      fontPath: env.LCD_FONT_PATH || path.join(__dirname, '..', 'assets', 'fonts', 'SourceHanSansJP-Bold.otf'),
      backoffScale: floatOf(env.LCD_BACKOFF_SCALE, 1),
      pollMs: 1000,
      maxImagePixels: 4 * 1000 * 1000,
    },
    // 外部 PIP（W8 の受け取りが使う）
    overlay: {
      maxBytes: overlayMaxBytes,
      // 保持する画像の合計の上限（全テナントの合計。メモリに置くので、台数 × 1 枚の上限で青天井にしない。2026-12-01）。
      // 1 枚の上限より小さくはしない（1 枚も受け取れなくなる）
      totalMaxBytes: Math.max(intOf(env.OVERLAY_TOTAL_MAX_BYTES, 64 * 1024 * 1024), overlayMaxBytes),
      cors: corsOrigins(env.OVERLAY_CORS_ORIGINS),
    },
  });
}

module.exports = { loadConfig, corsOrigins, trustProxyOf };
