'use strict';

// DB の接続（2 系統）。仕様: doc/v2/05_database.md §5・§8
//   app    … ltcs_app（RLS の対象）。テナント配下の処理は必ず context.withTenant の中で行う。
//   system … ltcs_system（RLS を通らない）。使ってよいのは、認証・機器の照合・Webhook・照合・
//            サーバ管理・リソースの解決（ID → テナント）・通知・CLI・掃除だけ（05 §5.1）。
//   systemRealtime … 同じ ltcs_system の、Socket の操作の解決（ID → テナント）だけに使う別のプール。
//            2026-12-01 の点検: Socket の操作（参加 QR から入ったゲストでも送れる）の解決と、認証の照合
//            （HTTP の Cookie・Socket の接続時）が同じ 4 本を取り合い、操作を流し続けるだけで全員の照合を待たせられた。
//            プールを分け、操作をいくら流しても認証・HTTP の側の接続は減らないようにした（使うのは
//            authz/http.js の createResolver(pools, { realtime: true }) だけ）。
//   ltcs_system の 2 つのプールは、空きを待つ時間に上限を付ける（waitMs。既定 5 秒。待ち行列に上限なしで並ばせない。
//   超えたら 'timeout exceeded when trying to connect' の例外＝ HTTP は 500・Socket は INTERNAL）。

const { Pool, Client } = require('pg');

/**
 * @param {{appUrl: string, systemUrl: string, appMax?: number, systemMax?: number, realtimeMax?: number, waitMs?: number}} opts
 * @returns {{app: import('pg').Pool, system: import('pg').Pool, systemRealtime: import('pg').Pool, end: () => Promise<void>}}
 */
/**
 * 接続文字列（postgres://…）が URL として読めるかを先に確かめる。読めないと、pg は「Invalid URL」としか言わず、
 * どの設定のどこが悪いのか分からない（パスワードに / ? # があると起きる。openssl rand -base64 の出力には / が入りうる）。
 * 値（パスワード）はメッセージに出さない。postgres:// で始まらない書き方（ソケットのパスなど）は、そのまま pg に任せる。
 * @param {string} name 設定の名前（メッセージ用）
 * @param {string} url
 */
function assertDbUrl(name, url) {
  if (!/^postgres(ql)?:\/\//i.test(String(url || ''))) return;
  try {
    new URL(url); // eslint-disable-line no-new
  } catch {
    throw new Error(`${name} を URL として読めません。パスワードに / ? # などの記号があるときは、記号の無い値（例: openssl rand -hex 24）に`
      + '作り直すか、%2F のように書き換えてください');
  }
}

function createPools({ appUrl, systemUrl, appMax = 10, systemMax = 4, realtimeMax = 4, waitMs = 5000 } = {}) {
  if (!appUrl || !systemUrl) throw new Error('DATABASE_URL と DATABASE_SYSTEM_URL が要ります');
  assertDbUrl('DATABASE_URL', appUrl);
  assertDbUrl('DATABASE_SYSTEM_URL', systemUrl);
  // 時刻は UTC で扱う（表示は大会のタイムゾーン）。トランザクションの放置は 10 秒で切る。
  const common = { idle_in_transaction_session_timeout: 10000, options: '-c timezone=UTC' };
  const app = new Pool({ connectionString: appUrl, max: appMax, application_name: 'ltcs-app', statement_timeout: 5000, ...common });
  const system = new Pool({
    connectionString: systemUrl, max: systemMax, application_name: 'ltcs-system', statement_timeout: 30000,
    connectionTimeoutMillis: waitMs, ...common,
  });
  // Socket の操作の解決は主キーで 1 行を引くだけなので、文の時間制限は app と同じ 5 秒
  const systemRealtime = new Pool({
    connectionString: systemUrl, max: realtimeMax, application_name: 'ltcs-system-rt', statement_timeout: 5000,
    connectionTimeoutMillis: waitMs, ...common,
  });
  for (const [name, pool] of [['app', app], ['system', system], ['system-rt', systemRealtime]]) {
    // 待機中の接続のエラー（DB の再起動など）でプロセスを落とさない
    pool.on('error', (e) => console.error(`[db:${name}] 接続のエラー: ${e.message}`));
  }
  return {
    app,
    system,
    systemRealtime,
    async end() {
      await Promise.all([app.end(), system.end(), systemRealtime.end()]);
    },
  };
}

/**
 * CLI 用（ltcs_system。1 本だけ・文の時間制限なし）。
 * @param {string} systemUrl
 */
function createCliPool(systemUrl) {
  if (!systemUrl) throw new Error('DATABASE_SYSTEM_URL が要ります');
  assertDbUrl('DATABASE_SYSTEM_URL', systemUrl);
  const pool = new Pool({ connectionString: systemUrl, max: 1, application_name: 'ltcs-cli', options: '-c timezone=UTC' });
  pool.on('error', (e) => console.error(`[db:cli] 接続のエラー: ${e.message}`));
  return pool;
}

/** LISTEN 用の専用の接続（プールの外。src/services/busBridge.js の startListener に渡す）。 */
async function createListenClient(url) {
  const client = new Client({ connectionString: url, application_name: 'ltcs-listen' });
  await client.connect();
  return client;
}

module.exports = { createPools, createCliPool, createListenClient, assertDbUrl };
