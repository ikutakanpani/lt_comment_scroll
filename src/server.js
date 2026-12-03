'use strict';

// v2 の起動。仕様: doc/v2/02_architecture.md §1・§2・§7
//   設定（config.js）→ DB の 2 系統の接続 → Express（app.js）→ HTTP → Socket.IO（接続時の認証 realtime/auth.js・
//   入室と操作 realtime/index.js）→ CLI からの知らせの受け口（services/busBridge.js の LISTEN）。
//   中継サーバ（台帳・配信中の判定・照合。src/media/）は W7。デバイス（キオスク・発表者モニター・オーバーレイの受け取り）は W8 で足す。
//   SIGTERM・SIGINT で受け付けをやめ、接続を閉じてから終わる（systemd の停止・再起動）。

const http = require('node:http');
const { EventEmitter } = require('node:events');
const { Server } = require('socket.io');
const { loadConfig } = require('./config');
const { createPools, createListenClient } = require('./db/pool');
const { assertSchemaCurrent } = require('./db/migrate');
const { createCipher } = require('./services/crypto');
const { createRateLimiter } = require('./auth/rateLimit');
const { createOverlayImages } = require('./services/overlayImages');
const { createApp } = require('./app');
const { attachSocketAuth } = require('./realtime/auth');
const { createRealtime } = require('./realtime/index');
const { createMedia } = require('./media');
const { createMetrics } = require('./services/metrics');
const { createPresenterLcd } = require('./services/presenterLcd');
const busBridge = require('./services/busBridge');

/**
 * @param {{ env?: Record<string, string|undefined>, log?: Console, listen?: boolean }} [opts]
 * @returns {Promise<{ server: http.Server, io: Server, close: () => Promise<void>, port: number }>}
 */
async function start({ env = process.env, log = console, listen = true } = {}) {
  const config = loadConfig(env);
  const cipher = createCipher(config.masterKey);
  const pools = createPools({ appUrl: config.databaseUrl, systemUrl: config.databaseSystemUrl, ...config.db });
  // DB の版がこのコードと合わなければ起動しない（自動で DDL は流さない。05 §7）
  try {
    await assertSchemaCurrent(pools.system);
  } catch (e) {
    await pools.end().catch(() => {});
    throw e;
  }
  const bus = new EventEmitter();
  bus.setMaxListeners(50);
  const overlayImages = createOverlayImages({ totalMaxBytes: config.overlay.totalMaxBytes });
  // 中継サーバ: 台帳（Secret の復号）・配信中の判定（Webhook と照合）。画面・API・Socket は media.live を使う
  const media = createMedia({ pools, cipher, bus, log, opts: config.media });
  const live = media.live;
  const cfg = {
    publicOrigin: config.publicOrigin, rpId: config.rpId, rpName: config.rpName, trustProxy: config.trustProxy, overlay: config.overlay,
  };
  // サーバの状態（メトリクス画面。07 §18）。Socket の接続の数は、Socket.IO を組み立てた後に差し込む
  let connectionCounts = () => ({ total: 0, user: 0, guest: 0, device: 0 });
  const metrics = createMetrics({
    registry: media.registry, health: media.sync.health, liveCount: media.liveState.liveCount, countRooms: media.countRooms,
    connections: () => connectionCounts(), log,
  });
  const deps = {
    pools, cfg, cipher, bus, overlayImages, media, live, metrics, log,
    limiter: createRateLimiter(),
    publicDir: config.publicDir,
  };

  const app = createApp(deps);
  const server = http.createServer(app);
  const io = new Server(server, { serveClient: true, maxHttpBufferSize: 64 * 1024 });
  // 接続時の認証・失効での切断・開いている接続の照合（recheckMs）・主体ごとの接続の数の上限（maxPerPrincipal）
  const socketAuth = attachSocketAuth(io, { pools, bus, csrf: app.locals.csrf, log, opts: config.realtime });
  const realtime = createRealtime({ ...deps, io, socketAuth, opts: config.realtime });
  connectionCounts = socketAuth.connectionCounts;
  // CLI（別のプロセス）からの知らせ: アカウントの停止・セッションの失効・テナントの停止などで画面を切る
  const listener = busBridge.startListener({ connect: () => createListenClient(config.databaseSystemUrl), bus, log });
  await media.start(); // 台帳を読み、起動の 1.5 秒後から照合する
  metrics.start(); // 10 秒ごとに採る（直近 1 時間ぶんをメモリに持つ）
  // 発表者モニター（IoT 液晶。IOT_SCREEN_TOKEN があるときだけ）。液晶はテナントをまたいで集めるので ltcs_system で読む
  const presenterLcd = createPresenterLcd({
    query: (t, p) => pools.system.query(t, p), bus, live, overlayImages, cfg: config.lcd, log,
  });
  presenterLcd.start();
  app.locals.presenterLcd = presenterLcd;

  if (listen) {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, () => {
        server.off('error', reject);
        resolve();
      });
    });
    log.info(`[ltcs] ${config.publicOrigin} で受け付けています（ポート ${server.address().port}）`);
  }

  let closing = null;
  async function close() {
    if (!closing) {
      closing = (async () => {
        presenterLcd.stop();
        metrics.stop();
        media.stop();
        realtime.close();
        socketAuth.detach();
        await new Promise((resolve) => io.close(() => resolve()));
        await new Promise((resolve) => server.close(() => resolve()));
        await listener.stop();
        await pools.end().catch(() => {});
      })();
    }
    return closing;
  }
  return { server, io, bus, media, close, port: listen ? server.address().port : 0, config, listenerReady: listener.ready };
}

module.exports = { start };

if (require.main === module) {
  start().then(({ close }) => {
    const stop = (sig) => {
      console.info(`[ltcs] ${sig} を受けました。終了します`);
      const t = setTimeout(() => process.exit(1), 10000);
      t.unref();
      close().then(() => process.exit(0), () => process.exit(1));
    };
    process.once('SIGTERM', () => stop('SIGTERM'));
    process.once('SIGINT', () => stop('SIGINT'));
  }).catch((e) => {
    console.error(`[ltcs] 起動できません: ${e.message}`);
    process.exit(1);
  });
}
