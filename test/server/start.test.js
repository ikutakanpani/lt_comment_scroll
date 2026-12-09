'use strict';

// 起動（src/server.js・src/config.js）: 設定の検査、静的ファイルと画面の保護、API、Socket の接続時の認証、
// CLI からの知らせ（LISTEN/NOTIFY）、終了。仕様: doc/v2/02_architecture.md §5・§7、05 §5.1

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { io: connect } = require('socket.io-client');
const { Client } = require('pg');
const { startCluster, createDatabase } = require('../helpers/pg');
const { migrate } = require('../../src/db/migrate');
const { loadConfig } = require('../../src/config');
const { start } = require('../../src/server');
const { createMedia } = require('../../src/media');
const busBridge = require('../../src/services/busBridge');

const ORIGIN = 'https://lt.example.test';
let cluster;
let db;
let app;
let base;

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

test.before(async () => {
  cluster = await startCluster();
  db = await createDatabase(cluster.superUrl);
  await migrate(db.ownerUrl);
  app = await start({
    env: {
      DATABASE_URL: db.appUrl,
      DATABASE_SYSTEM_URL: db.systemUrl,
      LTCS_MASTER_KEY: crypto.randomBytes(32).toString('base64'),
      PUBLIC_ORIGIN: ORIGIN,
      PORT: '0',
    },
    log: quiet,
  });
  base = `http://127.0.0.1:${app.port}`;
});
test.after(async () => {
  if (app) await app.close();
  await cluster?.stop();
});

test('DB の版がコードと合わなければ起動しない（表が無い・未適用の版・コードが知らない版。05 §7）', async () => {
  const envOf = (d) => ({
    DATABASE_URL: d.appUrl, DATABASE_SYSTEM_URL: d.systemUrl, LTCS_MASTER_KEY: crypto.randomBytes(32).toString('base64'),
    PUBLIC_ORIGIN: ORIGIN, PORT: '0',
  });
  const empty = await createDatabase(cluster.superUrl);
  await assert.rejects(start({ env: envOf(empty), log: quiet }), /DB に表がありません。先に sudo ltcs migrate/);
  const old = await createDatabase(cluster.superUrl);
  await migrate(old.ownerUrl);
  const su = new Client({ connectionString: old.superUrl });
  await su.connect();
  try {
    await su.query('DELETE FROM schema_migrations WHERE version = (SELECT max(version) FROM schema_migrations)');
    await assert.rejects(start({ env: envOf(old), log: quiet }), /DB の版が古いままです（未適用: 0009_program_server_follows_track\.sql）/);
    await su.query("INSERT INTO schema_migrations (version, name, checksum) VALUES (9999, 'future', 'x')");
    await assert.rejects(start({ env: envOf(old), log: quiet }), /知らない版 9999/);
  } finally {
    await su.end();
  }
});

test('設定: 必須の環境変数が無ければ名前を挙げて止まる（値は出さない）。RP ID は既定でホスト名', () => {
  assert.throws(() => loadConfig({}), /DATABASE_URL・DATABASE_SYSTEM_URL・LTCS_MASTER_KEY・PUBLIC_ORIGIN/);
  const ok = { DATABASE_URL: 'postgres://a', DATABASE_SYSTEM_URL: 'postgres://b', LTCS_MASTER_KEY: 'k', PUBLIC_ORIGIN: 'https://lt.example.com/' };
  const c = loadConfig(ok);
  assert.equal(c.publicOrigin, 'https://lt.example.com');
  assert.equal(c.rpId, 'lt.example.com');
  assert.equal(c.port, 3000);
  assert.equal(c.trustProxy, 1);
  assert.equal(c.lcd.enabled, false);
  assert.equal(c.realtime.reflow.enabled, true);
  assert.deepEqual(c.overlay.cors, { any: true, origins: [] });
  assert.equal(loadConfig({ ...ok, WEBAUTHN_RP_ID: 'example.com' }).rpId, 'example.com');
  assert.throws(() => loadConfig({ ...ok, WEBAUTHN_RP_ID: 'evil.test' }), /WEBAUTHN_RP_ID/);
  assert.throws(() => loadConfig({ ...ok, PUBLIC_ORIGIN: 'lt.example.com' }), /PUBLIC_ORIGIN/);
  assert.throws(() => loadConfig({ ...ok, PUBLIC_ORIGIN: 'https://lt.example.com/sub' }), /PUBLIC_ORIGIN/);
  assert.equal(loadConfig({ ...ok, TRUST_PROXY: 'loopback', REACTION_REFLOW: 'off', IOT_SCREEN_TOKEN: 'x'.repeat(32) }).trustProxy, 'loopback');
  assert.equal(loadConfig({ ...ok, REACTION_REFLOW: 'off' }).realtime.reflow.enabled, false);
  // 発表者モニター: トークンと、送り先の URL の両方があるときだけ有効（URL に既定は無い。2026-12-03）
  const lcdOn = loadConfig({ ...ok, IOT_SCREEN_TOKEN: 'x'.repeat(32), IOT_SCREEN_URL: 'https://iot.example.test/' }).lcd;
  assert.deepEqual([lcdOn.enabled, lcdOn.url], [true, 'https://iot.example.test']);
  const lcdNoUrl = loadConfig({ ...ok, IOT_SCREEN_TOKEN: 'x'.repeat(32) }).lcd;
  assert.deepEqual([lcdNoUrl.enabled, lcdNoUrl.url], [false, '']);
  assert.equal(loadConfig({ ...ok, IOT_SCREEN_TOKEN: 'x'.repeat(32), IOT_SCREEN_URL: 'iot.example.test' }).lcd.enabled, false, 'http(s) の URL でない');
  assert.equal(loadConfig({ ...ok, IOT_SCREEN_URL: 'https://iot.example.test' }).lcd.enabled, false, 'トークンが無い');
  // 発表・NanoKVM の音声（既定は映像だけ）
  assert.equal(c.media.publishAudio, false);
  assert.equal(loadConfig({ ...ok, MEDIA_PUBLISH_AUDIO: 'true' }).media.publishAudio, true);
});

test('設定: 一括プレビューの縮小変換（PREVIEW_*。名前・既定・下限は v1 と同じ）を中継サーバの部品へ渡し、変換プログラムへ伝える', async () => {
  const ok = { DATABASE_URL: 'postgres://a', DATABASE_SYSTEM_URL: 'postgres://b', LTCS_MASTER_KEY: 'k', PUBLIC_ORIGIN: 'https://lt.example.com' };
  const def = loadConfig(ok).media;
  assert.deepEqual(def.previewVideo, { width: 480, height: 270, fps: 10, bitrate: 200000 });
  assert.deepEqual([def.previewPollMs, def.demandTtlMs], [2000, 30000]);
  const env = {
    ...ok, PREVIEW_WIDTH: '640', PREVIEW_HEIGHT: '360', PREVIEW_FPS: '15', PREVIEW_BITRATE: '300000', PREVIEW_POLL_MS: '3000', PREVIEW_DEMAND_TTL_MS: '60000',
  };
  const set = loadConfig(env).media;
  assert.deepEqual(set.previewVideo, { width: 640, height: 360, fps: 15, bitrate: 300000 });
  assert.deepEqual([set.previewPollMs, set.demandTtlMs], [3000, 60000]);
  // 下限・上限（v1 と同じ）。数でなければ既定
  const low = loadConfig({
    ...ok, PREVIEW_WIDTH: '10', PREVIEW_HEIGHT: '10', PREVIEW_FPS: '0', PREVIEW_BITRATE: '1', PREVIEW_POLL_MS: '1', PREVIEW_DEMAND_TTL_MS: '1',
  }).media;
  assert.deepEqual(low.previewVideo, { width: 160, height: 90, fps: 1, bitrate: 50000 });
  assert.deepEqual([low.previewPollMs, low.demandTtlMs], [500, 5000]);
  assert.equal(loadConfig({ ...ok, PREVIEW_FPS: '60' }).media.previewVideo.fps, 30);
  assert.equal(loadConfig({ ...ok, PREVIEW_WIDTH: 'abc' }).media.previewVideo.width, 480);
  // 変換プログラムへの応答（preview-jobs。見ている人がいなければ仕事は空）。起動（src/server.js）は config.media をそのまま渡す
  const media = createMedia({ pools: { system: { query: async () => ({ rows: [] }) } }, cipher: null, log: quiet, opts: set });
  assert.deepEqual(await media.previewJobs({ id: 'srv' }), { pollMs: 3000, video: { width: 640, height: 360, fps: 15, bitrate: 300000 }, jobs: [] });
  assert.deepEqual(await app.media.previewJobs({ id: 'srv' }), { pollMs: 2000, video: { width: 480, height: 270, fps: 10, bitrate: 200000 }, jobs: [] });
});

test('設定: Socket の回数の制限・接続の照合・ltcs_system のプール（2026-12-01 の点検。既定の値と下限）を起動で渡す', () => {
  const ok = { DATABASE_URL: 'postgres://a', DATABASE_SYSTEM_URL: 'postgres://b', LTCS_MASTER_KEY: 'k', PUBLIC_ORIGIN: 'https://lt.example.com' };
  const def = loadConfig(ok);
  const pick = ({ socketBurst, socketPerSec, socketMaxConcurrent, joinBurst, joinPerSec, maxPerPrincipal, recheckMs }) => (
    { socketBurst, socketPerSec, socketMaxConcurrent, joinBurst, joinPerSec, maxPerPrincipal, recheckMs }
  );
  assert.deepEqual(pick(def.realtime), {
    socketBurst: 40, socketPerSec: 20, socketMaxConcurrent: 8, joinBurst: 30, joinPerSec: 5, maxPerPrincipal: 30, recheckMs: 60000,
  });
  // 回数を超えて送り続ける接続を切る境目（1 秒の間に断った回数。既定 100・下限 10。数でなければ既定）
  assert.equal(def.realtime.socketKickRefusals, 100);
  assert.equal(loadConfig({ ...ok, SOCKET_KICK_REFUSALS: '300' }).realtime.socketKickRefusals, 300);
  assert.equal(loadConfig({ ...ok, SOCKET_KICK_REFUSALS: '0' }).realtime.socketKickRefusals, 10);
  assert.equal(loadConfig({ ...ok, SOCKET_KICK_REFUSALS: 'abc' }).realtime.socketKickRefusals, 100);
  assert.equal(app.config.realtime.socketKickRefusals, 100);
  assert.deepEqual(def.db, { systemMax: 4, realtimeMax: 4, waitMs: 5000 });
  const set = loadConfig({
    ...ok, SOCKET_RATE_BURST: '80', SOCKET_RATE_PER_SEC: '30', SOCKET_MAX_CONCURRENT: '4', JOIN_RATE_BURST: '10', JOIN_RATE_PER_SEC: '2',
    SOCKET_MAX_PER_PRINCIPAL: '10', SOCKET_RECHECK_SEC: '30', DB_SYSTEM_POOL_MAX: '6', DB_REALTIME_POOL_MAX: '2', DB_POOL_WAIT_MS: '3000',
  });
  assert.deepEqual(pick(set.realtime), {
    socketBurst: 80, socketPerSec: 30, socketMaxConcurrent: 4, joinBurst: 10, joinPerSec: 2, maxPerPrincipal: 10, recheckMs: 30000,
  });
  assert.deepEqual(set.db, { systemMax: 6, realtimeMax: 2, waitMs: 3000 });
  // 下限（止めてしまう値・0 は受けない）。数でなければ既定
  const low = loadConfig({
    ...ok, SOCKET_RATE_BURST: '0', SOCKET_RATE_PER_SEC: '0', SOCKET_MAX_CONCURRENT: '0', SOCKET_MAX_PER_PRINCIPAL: '0', SOCKET_RECHECK_SEC: '1',
    DB_SYSTEM_POOL_MAX: '0', DB_REALTIME_POOL_MAX: 'abc', DB_POOL_WAIT_MS: '1',
  });
  assert.deepEqual(pick(low.realtime), {
    socketBurst: 1, socketPerSec: 20, socketMaxConcurrent: 1, joinBurst: 30, joinPerSec: 5, maxPerPrincipal: 1, recheckMs: 5000,
  });
  assert.deepEqual(low.db, { systemMax: 1, realtimeMax: 4, waitMs: 100 });
  // 起動した本体（test.before の app）も既定の値
  assert.equal(app.config.realtime.recheckMs, 60000);
  assert.deepEqual(app.config.db, { systemMax: 4, realtimeMax: 4, waitMs: 5000 });
});

test('静的ファイルは出し、HTML は画面のルートの判定を通す', async () => {
  const css = await fetch(`${base}/css/style.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal((await fetch(`${base}/live.html`)).status, 404);
  assert.equal((await fetch(`${base}/index.html`)).status, 404);
  // URL のエスケープで書いた .html も静的には出さない（express.static はエスケープを戻して探すため）
  for (const p of ['/sys%2ehtml', '/sys%2Ehtml', '/sys.htm%6c', '/tenant-admin%2Ehtml', '/%73ys.html']) {
    const r = await fetch(`${base}${p}`);
    assert.equal(r.status, 404, p);
    assert.doesNotMatch(await r.text(), /id="s-settings-save"/, p);
  }
  const page = await fetch(`${base}/t/demo/lt1/tr/main/live`, { redirect: 'manual' });
  assert.equal(page.status, 302);
  assert.equal(page.headers.get('location'), `/login?returnTo=${encodeURIComponent('/t/demo/lt1/tr/main/live')}`);
  assert.equal((await fetch(`${base}/no/such/page`)).status, 404);
  const io = await fetch(`${base}/socket.io/socket.io.min.js`);
  assert.equal(io.status, 200);
});

test('API: 未ログインは 401、無い API は 404（JSON）', async () => {
  const me = await fetch(`${base}/api/me`);
  assert.equal(me.status, 401);
  assert.equal((await me.json()).error.code, 'UNAUTHENTICATED');
  const none = await fetch(`${base}/api/nothing`);
  assert.equal(none.status, 404);
  assert.equal((await none.json()).error.code, 'NOT_FOUND');
});

test('Socket: Cookie が無ければ接続させない', async () => {
  const s = connect(base, { transports: ['websocket'], extraHeaders: { origin: ORIGIN }, reconnection: false, forceNew: true });
  const err = await new Promise((resolve) => {
    s.once('connect', () => resolve(null));
    s.once('connect_error', (e) => resolve(e.message));
  });
  s.close();
  assert.equal(err, 'UNAUTHENTICATED');
});

test('CLI からの知らせ（NOTIFY）が Web のプロセスの bus に届く', async () => {
  await app.listenerReady;
  const got = new Promise((resolve) => app.bus.once('tenant.suspended', resolve));
  const c = new Client({ connectionString: db.systemUrl });
  await c.connect();
  try {
    await busBridge.publish((t, p) => c.query(t, p), 'tenant.suspended', { tenantId: '00000000-0000-4000-8000-000000000001' });
  } finally {
    await c.end();
  }
  assert.deepEqual(await got, { tenantId: '00000000-0000-4000-8000-000000000001' });
});

test('中継サーバ: Webhook の受け口（署名が無ければ 401）と、台帳の変更の知らせ（CLI の NOTIFY）での読み直し', async () => {
  const r = await fetch(`${base}/api/livekit/webhook`, { method: 'POST', headers: { 'content-type': 'application/webhook+json' }, body: '{}' });
  assert.equal(r.status, 401);
  await app.listenerReady;
  const c = new Client({ connectionString: db.systemUrl });
  await c.connect();
  let id;
  try {
    id = (await c.query(
      `INSERT INTO media_servers (name, ws_url, api_url, api_key, api_secret_enc)
       VALUES ('X', 'wss://x.example.test', 'https://x.example.test', 'key-x', '\\x01') RETURNING id`,
    )).rows[0].id;
    assert.equal(app.media.registry.get(id), null);
    await busBridge.publish((t, p) => c.query(t, p), 'media_servers.changed', {});
  } finally {
    await c.end();
  }
  for (let i = 0; i < 40 && !app.media.registry.get(id); i += 1) await new Promise((res) => setTimeout(res, 50));
  const s = app.media.registry.get(id);
  assert.ok(s, '読み直した');
  assert.equal(s.usable, false, 'Secret を復号できないサーバはトークンを出さない');
});

test('入口の画面: ログイン・リンクの画面はだれでも開け、ポータル・アカウントはログインへ。トップは未ログインならログイン', async () => {
  for (const p of ['/login', '/invite/abc', '/g/abc', '/recover/abc', '/kiosk']) {
    const r = await fetch(`${base}${p}`, { redirect: 'manual' });
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('content-type'), /text\/html/);
  }
  for (const p of ['/portal', '/account']) {
    const r = await fetch(`${base}${p}`, { redirect: 'manual' });
    assert.equal(r.status, 302, p);
    assert.equal(r.headers.get('location'), `/login?returnTo=${encodeURIComponent(p)}`);
  }
  const top = await fetch(`${base}/`, { redirect: 'manual' });
  assert.deepEqual([top.status, top.headers.get('location')], [302, '/login']);
});
