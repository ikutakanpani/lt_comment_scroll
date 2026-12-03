'use strict';

// v2 のアプリを使い捨ての PostgreSQL の上で立てる（API の結合テスト用）。
//   1 つのテストファイルにつき 1 クラスタ・1 DB。HTTP は 127.0.0.1 の空いたポート。
//   PUBLIC_ORIGIN は https://lt.example.test（Origin ヘッダは文字列として比べるだけなので、実際の待ち受けと違ってよい）。
//   trust proxy = 1 にして、X-Forwarded-For で送り元の IP を変えられるようにする（レート制限の試験）。

const http = require('node:http');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Client: PgClient } = require('pg');
const { startCluster, createDatabase } = require('./pg');
const { migrate } = require('../../src/db/migrate');
const { createPools } = require('../../src/db/pool');
const { createApp } = require('../../src/app');
const { createCipher } = require('../../src/services/crypto');
const { createRateLimiter } = require('../../src/auth/rateLimit');
const { Server: IoServer } = require('socket.io');
const { attachSocketAuth } = require('../../src/realtime/auth');
const { createRealtime } = require('../../src/realtime/index');
const { createOverlayImages } = require('../../src/services/overlayImages');
const { createMedia } = require('../../src/media');
const { createMetrics } = require('../../src/services/metrics');

const ORIGIN = 'https://lt.example.test';
const nodeFetch = globalThis.fetch; // 画面の試験（helpers/ui.js）が大域の fetch を差し替えても、こちらは本物を使う
const RP_ID = 'lt.example.test';

/**
 * @param {{ socket?: boolean, extend?: (app: import('express').Express, deps: object) => void, live?: object,
 *           realtimeOpts?: object, mediaOpts?: object, pages?: boolean }} [opts]
 *   socket: Socket.IO を付ける（接続時の認証と、入室・操作の処理 realtime/index.js）。
 *   extend: アプリに試験用のルートを足す（404 の処理より前）。live: 配信中の判定の差し替え（既定は中継サーバの liveState）。
 *   mediaOpts: 中継サーバの部品（src/media）の設定。照合は既定で止める（syncIntervalMs: 0。試験が syncOnce を呼ぶ）。
 *   pages: 画面（HTML）のルートも付ける（public/。ページの保護の試験）。
 *   ssoOverrides: 外部 SSO の各社の窓口を偽の IdP（helpers/fake-idp.js）へ差し替える（http を許す）。
 *   socketAuthOpts: Socket の接続時の認証の設定（realtime/auth.js の opts。開いている接続の照合の間隔 recheckMs・
 *     主体ごとの接続の数の上限 maxPerPrincipal）。
 *   overlayOpts: PIP の画像の置き場所の設定（services/overlayImages.js。保持する合計の上限 totalMaxBytes）。
 *   cfg: 設定（src/config.js の形）の上書き（例: { media: { kickWaitMs: 200 } }）。
 *   metricsOpts: サーバの状態の採取（services/metrics.js）の設定の上書き（os・now などの差し替え）。
 */
async function startTestApp({
  socket = false, extend, live, realtimeOpts = {}, mediaOpts = {}, pages = false, ssoOverrides = null, socketAuthOpts = {},
  overlayOpts = {}, cfg: cfgOpts = {}, metricsOpts = {},
} = {}) {
  const cluster = await startCluster();
  const db = await createDatabase(cluster.superUrl);
  await migrate(db.ownerUrl);
  const pools = createPools({ appUrl: db.appUrl, systemUrl: db.systemUrl });
  const cfg = { publicOrigin: ORIGIN, rpId: RP_ID, rpName: 'LT Test', trustProxy: 1, ...cfgOpts };
  const masterKey = crypto.randomBytes(32);
  const log = process.env.TEST_LOG ? console : { error: () => {}, warn: () => {}, info: () => {} };
  const cipher = createCipher(masterKey);
  const bus = new EventEmitter();
  const media = createMedia({ pools, cipher, bus, log, opts: { syncIntervalMs: 0, ...mediaOpts } });
  const deps = {
    pools,
    cfg,
    cipher,
    limiter: createRateLimiter(),
    bus,
    overlayImages: createOverlayImages(overlayOpts),
    media,
    live: live || media.live,
    log,
    ...(pages ? { publicDir: require('node:path').join(__dirname, '..', '..', 'public') } : {}),
    ...(ssoOverrides ? {
      sso: require('../../src/auth/sso').createSso({ cipher, publicOrigin: ORIGIN, overrides: ssoOverrides, insecure: true, log }),
    } : {}),
  };
  await media.start();
  // サーバの状態（メトリクス画面。07 §18）。自動では採らない（stepMs: 0。試験が env.metrics.sample() を呼ぶ）
  let connectionCounts = () => ({ total: 0, user: 0, guest: 0, device: 0 });
  deps.metrics = createMetrics({
    registry: media.registry, health: media.sync.health, liveCount: media.liveState.liveCount, countRooms: media.countRooms,
    connections: () => connectionCounts(), log, stepMs: 0, ...metricsOpts,
  });
  const app = createApp({ ...deps, extend });
  const server = http.createServer(app);
  let io = null;
  let socketAuth = null;
  let realtime = null;
  if (socket) {
    io = new IoServer(server);
    socketAuth = attachSocketAuth(io, { pools, bus: deps.bus, csrf: app.locals.csrf, log: deps.log, opts: socketAuthOpts });
    realtime = createRealtime({ ...deps, io, socketAuth, opts: realtimeOpts });
    connectionCounts = socketAuth.connectionCounts;
  }
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  // 検査・準備用のスーパーユーザの接続（RLS・権限を通らない）
  const su = new PgClient({ connectionString: db.superUrl });
  await su.connect();
  return {
    deps,
    db,
    masterKey: masterKey.toString('base64'),
    app,
    io,
    socketAuth,
    realtime,
    base,
    su,
    sys: (text, params) => pools.system.query(text, params),
    client: (opts) => new TestClient(base, opts),
    media,
    metrics: deps.metrics,
    async stop() {
      media.stop();
      if (realtime) realtime.close();
      if (socketAuth) socketAuth.detach(); // 開いている接続の照合（定期）も止める
      if (io) io.close();
      await su.end().catch(() => {});
      await new Promise((resolve) => server.close(resolve));
      await pools.end().catch(() => {});
      await cluster.stop();
    },
  };
}

/** Cookie を覚える小さな HTTP クライアント（状態を変える要求には自動で CSRF のヘッダを付ける）。 */
class TestClient {
  constructor(base, { origin = ORIGIN, ip = null, userAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15' } = {}) {
    this.base = base;
    this.origin = origin;
    this.ip = ip;
    this.userAgent = userAgent;
    /** @type {Map<string, string>} */
    this.jar = new Map();
  }

  cookie(name) {
    return this.jar.get(name);
  }

  /**
   * @param {string} method
   * @param {string} path
   * @param {unknown} [body]
   * @param {{ headers?: Record<string, string>, csrf?: boolean, raw?: string, contentType?: string }} [opts]
   */
  async req(method, path, body, { headers = {}, csrf = true, raw, contentType } = {}) {
    const h = { 'user-agent': this.userAgent };
    const unsafe = !['GET', 'HEAD'].includes(method);
    if (unsafe && csrf) {
      h['x-ltcs'] = '1';
      if (this.origin) h.origin = this.origin;
    }
    let payload;
    if (raw !== undefined) payload = raw;
    else if (body !== undefined) payload = JSON.stringify(body);
    else if (unsafe) payload = '{}';
    if (payload !== undefined) h['content-type'] = contentType || 'application/json';
    if (this.ip) h['x-forwarded-for'] = this.ip;
    if (this.jar.size) h.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    Object.assign(h, headers);
    const res = await nodeFetch(this.base + path, { method, headers: h, body: payload, redirect: 'manual' });
    for (const sc of res.headers.getSetCookie()) {
      const [pair, ...attrs] = sc.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      const maxAge = attrs.map((a) => a.trim()).find((a) => /^max-age=/i.test(a));
      if (!value || (maxAge && Number(maxAge.split('=')[1]) <= 0)) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, body: json, headers: res.headers, setCookies: res.headers.getSetCookie() };
  }

  get(path, opts) { return this.req('GET', path, undefined, opts); }
  post(path, body, opts) { return this.req('POST', path, body, opts); }
  patch(path, body, opts) { return this.req('PATCH', path, body, opts); }
  put(path, body, opts) { return this.req('PUT', path, body, opts); }
  delete(path, body, opts) { return this.req('DELETE', path, body, opts); }
}

module.exports = { startTestApp, TestClient, ORIGIN, RP_ID };
