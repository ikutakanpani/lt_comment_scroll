'use strict';

// v2 の Express アプリの組み立て（依存は引数で受け取る。テストでも同じものを使う）。起動は src/server.js。
//   第 1 段階の作業ごとにルートを足していく（W2: 認証・アカウント・招待・ゲスト … W6: モデレーション・画面）。
//
// deps:
//   pools   … { app, system }（src/db/pool.js）
//   cfg     … { publicOrigin, rpId, rpName, trustProxy }
//   cipher  … services/crypto.createCipher(LTCS_MASTER_KEY)
//   limiter … auth/rateLimit.createRateLimiter()
//   bus     … EventEmitter（セッションの失効・所属の変更を、接続中の画面の切断（W3）へ知らせる。
//              画面への配信 'rt.send' も流す（realtime/rooms.js）
//   media   … 中継サーバ（src/media/index.js の createMedia。省略すると作る＝照合はしない。app.locals.media）
//   live    … 配信中の判定（省略すると media.live。試験で差し替えられる）
//   overlayImages … PIP の画像（services/overlayImages.js。省略すると作る。app.locals.overlayImages）
//   publicDir … 画面と静的ファイルの置き場所（省略すると API だけ。試験）
//   log     … console 互換（省略可）

const express = require('express');
const { securityHeaders } = require('./http/securityHeaders');
const { errorHandler } = require('./http/errors');
const { createCsrfGuard } = require('./auth/csrf');
const { createAuthContext } = require('./auth/middleware');
const { createAuthz } = require('./authz/http');
const authRoutes = require('./http/authRoutes');
const linkRoutes = require('./http/linkRoutes');
const meRoutes = require('./http/meRoutes');
const portalRoutes = require('./http/portalRoutes');
const tenantAdminRoutes = require('./http/tenantAdminRoutes');
const eventRoutes = require('./http/eventRoutes');
const moderationRoutes = require('./http/moderationRoutes');
const sysRoutes = require('./http/sysRoutes');
const { livekitRoutes, webhookHandler } = require('./http/livekitRoutes');
const { deviceRoutes } = require('./http/deviceRoutes');
const { kioskRoutes } = require('./http/kioskRoutes');
const { overlayRoutes } = require('./http/overlayRoutes');
const { pageRoutes } = require('./http/pages');
const { pwaRoutes } = require('./http/pwaRoutes');
const { healthz } = require('./http/healthz');
const { legacyRedirects } = require('./http/legacyRedirects');
const { legalRoutes } = require('./http/legalRoutes');
const { ssoApiRoutes, ssoCallbackRoutes } = require('./http/ssoRoutes');
const { createSso } = require('./auth/sso');
const { createOverlayImages } = require('./services/overlayImages');
const { createMedia } = require('./media');
const { createDeviceKeys } = require('./auth/deviceKeys');

const JSON_LIMIT = '32kb';
const SETTINGS_JSON_LIMIT = '256kb';

function createApp(deps) {
  const { cfg } = deps;
  for (const k of ['publicOrigin', 'rpId', 'rpName']) {
    if (!cfg || !cfg[k]) throw new Error(`cfg.${k} が要ります`);
  }
  const app = express();
  app.disable('x-powered-by');
  // 前段のリバースプロキシ（数またはアドレス）。req.ip（レート制限・監査ログ）に効く
  app.set('trust proxy', cfg.trustProxy ?? 1);
  app.use(securityHeaders());
  // 死活（ログイン・静的ファイルより前。DB に接続できるかだけ。W11）
  app.get('/healthz', healthz({ pools: deps.pools, log: deps.log || console }));

  // 静的ファイル（css・js・画像・vendor）。DB を引かないよう認証の文脈より前に置く。
  // HTML は静的には出さず、画面のルート（http/pages.js）の判定を必ず通す。
  if (deps.publicDir) {
    // PWA（manifest・Service Worker）。sw.js は public/sw.js に版を埋めて返すので、静的ファイルより先に置く
    app.use(pwaRoutes({ pools: deps.pools, publicDir: deps.publicDir, log: deps.log || console }));
    const assets = express.static(deps.publicDir, { index: false, redirect: false });
    // express.static は URL のエスケープを戻してから探すので、戻した形で .html かを見る（/sys%2ehtml などで画面の判定を抜けない）
    const isHtml = (p) => {
      try {
        return /\.html?$/i.test(decodeURIComponent(p));
      } catch {
        return true; // 戻せない形は静的に出さない（画面のルート・404 へ）
      }
    };
    app.use((req, res, next) => (
      (req.method === 'GET' || req.method === 'HEAD') && !isHtml(req.path) ? assets(req, res, next) : next()
    ));
  }

  const csrf = createCsrfGuard({ publicOrigin: cfg.publicOrigin });
  app.locals.csrf = csrf; // Socket.IO の Origin の検査（W3）でも使う
  app.use('/api', csrf.guard);
  // 中継サーバ（台帳・配信中の判定・照合）。Webhook は署名の検証に生の本文が要るので、JSON の読み取りより前に置く
  const media = deps.media || createMedia({ pools: deps.pools, cipher: deps.cipher, bus: deps.bus, log: deps.log });
  app.locals.media = media;
  const live = deps.live || media.live;
  app.post('/api/livekit/webhook', ...webhookHandler({ media, log: deps.log || console }));
  // サーバの設定だけは大きく受ける（利用規約・プライバシーポリシーは各 20,000 文字。日本語は 1 文字 3 バイトなので、
  // 2 つを 1 回で保存すると 32 KB を超える）。権限の判定はこの後のルートで行う
  app.use('/api/sys/settings', express.json({ limit: SETTINGS_JSON_LIMIT }));
  app.use(express.json({ limit: JSON_LIMIT }));
  // ログイン・ゲストの文脈（API とページの両方。静的ファイルは W6・W9 でこれより前に置き、DB を引かない）
  app.use(createAuthContext(deps));
  // 権限の判定（API・W9 のページが使う）
  const authz = createAuthz(deps);
  app.locals.authz = authz;
  // PIP の画像（メモリ）。Socket（realtime/index.js）と W8 の受け取りにも同じものを渡す
  const overlayImages = deps.overlayImages || createOverlayImages({ totalMaxBytes: cfg.overlay && cfg.overlay.totalMaxBytes });
  app.locals.overlayImages = overlayImages;
  if (media.compose) media.compose.setOverlayImages(overlayImages); // サーバ合成が外部 PIP の画像を渡す（16 §6.2）
  // テナントの削除（CLI は別のプロセスで行を消すので、知らせを受けてこのプロセスのメモリの画像を消す。
  // 2026-12-01 の点検の指摘: 消したテナントのデバイスの画像が、再起動まで残った）
  if (deps.bus) deps.bus.on('tenant.deleted', ({ tenantId } = {}) => { overlayImages.removeTenant(tenantId); });
  const routeDeps = { ...deps, authz, overlayImages, media, live, deviceKeys: createDeviceKeys(deps.pools) };

  // 外部 SSO（Google・GitHub。03 §9）。戻りは /api の外（CSRF の検査は state と結び付けの Cookie で代える）
  const ssoDeps = { ...deps, sso: deps.sso || createSso({ cipher: deps.cipher, publicOrigin: cfg.publicOrigin, log: deps.log || console }) };
  app.use('/api/auth/sso', ssoApiRoutes(ssoDeps));
  app.use('/auth/sso', ssoCallbackRoutes(ssoDeps));
  app.use('/api/auth', authRoutes(deps));
  app.use('/api/me', meRoutes(deps));
  app.use('/api', linkRoutes(deps));
  app.use('/api/sys', sysRoutes(routeDeps));
  app.use('/api/t/:tenant/admin/devices', deviceRoutes(routeDeps));
  app.use('/api/t/:tenant/admin', tenantAdminRoutes(routeDeps));
  app.use('/api/t/:tenant/e/:event', moderationRoutes(routeDeps));
  app.use('/api/t/:tenant/e/:event', eventRoutes(routeDeps));
  app.use('/api/t/:tenant', portalRoutes(routeDeps));
  app.use('/api/livekit', livekitRoutes(routeDeps));
  // 機器向け（デバイスキー。CSRF の対象外。v1 と同じパス）
  app.use('/api/kiosk', kioskRoutes(routeDeps));
  app.use('/api/overlay', overlayRoutes(routeDeps));
  app.use('/api/legal', legalRoutes(deps)); // 利用規約・プライバシーポリシー（ログイン不要。W13）
  // 試験・後の作業で足すルート（404 の処理より前に置く）
  if (typeof deps.extend === 'function') deps.extend(app, deps);

  app.use('/api', (req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: '見つかりません' } }));
  // 画面（HTML）。無いページは 404 ページ
  if (deps.publicDir) {
    app.use(pageRoutes({ authz, publicDir: deps.publicDir, pools: deps.pools, log: deps.log || console }));
    app.use(legacyRedirects({ authz })); // v1 の URL の転送（画面のルートの後。W12）
    app.use((req, res) => authz.notFoundPage(req, res));
  }
  app.use(errorHandler(deps.log || console));
  return app;
}

module.exports = { createApp };
