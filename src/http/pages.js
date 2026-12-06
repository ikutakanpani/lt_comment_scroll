'use strict';

// 画面（HTML）の配信。仕様: doc/v2/02_architecture.md §5・§6、04 §7（ページの保護）、06 §1・§3
//   画面の HTML は静的なファイル（中身は画面の JS が API・Socket で取る）。ここは URL と権限の対応を持つ。
//   配るときに、タブの題名の既定の名前を、サーバの設定のサイト名に置き換える（site.js。2026-12-02。09 §7.11）。
//   見られないもの・無いものは 404 ページ。未ログインはログインへ（returnTo 付き）。承認待ちはポータルへ。
//   HTML は静的ファイルとしては出さない（app.js）。必ずここの判定を通る。
//   W6: ステージ・会場コントロール・一括プレビュー・プレビュー・オーバーレイ編集・発表・モデレーター。
//   W8: キオスク。W9: ログイン・招待・ゲスト・回復・ポータル・テナントのホーム・大会ページ・トラック視聴・管理画面。
//   W10: オフライン画面（manifest・sw.js は pwaRoutes.js）。
//   W12: v1 の URL（/{slug}/…）の転送。

const path = require('node:path');
const fs = require('node:fs/promises');
const express = require('express');
const { readSiteTitle, applySiteTitle } = require('./site');

/**
 * @param {{ authz: ReturnType<import('../authz/http').createAuthz>, publicDir: string, pools: { app: import('pg').Pool }, log?: object }} deps
 */
function pageRoutes({ authz, publicDir, pools, log = console }) {
  const router = express.Router();
  // ファイルは毎回読む（小さい。配置で差し替わる）。サイト名は設定を変えたらすぐ効くように、毎回引く（主キーの 1 行）
  const send = (file) => async (req, res, next) => {
    try {
      const [html, title] = await Promise.all([fs.readFile(path.join(publicDir, file), 'utf8'), readSiteTitle(pools, log)]);
      res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }).send(applySiteTitle(html, title));
    } catch (e) {
      next(e);
    }
  };
  const page = (permId) => authz.requirePagePermission(permId);
  const E = '/t/:tenant/:event';

  // 入口（ログイン不要。09 §2.1〜§2.4）。中身は画面の JS が API で確かめる（使えないリンクは理由を出さない）
  router.get('/login', send('auth.html'));
  router.get('/invite/:token', send('auth.html'));
  router.get('/g/:token', send('auth.html'));
  router.get('/recover/:token', send('auth.html'));
  // ログインが要る画面（09 §2.5・§2.11）。トップはログイン済みならポータル、まだならログインへ
  router.get('/portal', authz.requireLoginPage, send('portal.html'));
  router.get('/account', authz.requireLoginPage, send('account.html'));
  // Stream Deck の確認用の画面（WebHID だけでデッキを確かめる。サーバのデータには触れない）。ログインだけ要る
  //   （v1 は静的な /deck-probe.html・/deck-bringup.html。v2 は HTML を判定なしに出さないので経路を置く。JS は静的ファイル）
  router.get('/deck-probe', authz.requireLoginPage, send('deck-probe.html'));
  router.get('/deck-bringup', authz.requireLoginPage, send('deck-bringup.html'));
  router.get('/', (req, res) => res.redirect(302, req.auth ? '/portal' : '/login'));
  // 利用規約・プライバシーポリシー（ログイン不要。登録・ゲスト参加の前に読む。11 A-8。W13）
  router.get(['/terms', '/privacy'], send('legal.html'));
  // オフライン画面（ログイン不要。Service Worker が事前キャッシュし、つながらないときに返す。09 §4.7）
  router.get('/offline.html', send('offline.html'));
  // キオスク（ログイン不要。キーで解決し、デバイスのセッションで表示の画面を開く。08 §7。v1 と同じ URL）
  router.get('/kiosk', send('kiosk.html'));
  // 管理画面（09 §2.12）。サーバ管理はサーバ管理者だけ。テナント管理は大会のルート（/t/:tenant/:event）より先に置く
  //   （大会の slug に admin は使えない）。大会管理は大会管理者・テナント管理者
  router.get('/sys', page('sys.tenants'), send('sys.html'));
  router.get('/t/:tenant/admin', page('tenant.members'), send('tenant-admin.html'));
  // テナントのホーム・大会ページ（09 §2.6・§2.7。ゲストはテナントのホームを見られない）
  router.get('/t/:tenant', page('tenant.view'), send('home.html'));
  router.get(E, page('event.view'), send('event.html'));
  router.get(`${E}/manage`, page('event.manage'), send('event-manage.html'));
  // トラック視聴・演目ページ（09 §2.8・§2.9。同じ画面の JS がパスで切り替える）
  router.get(`${E}/tr/:track`, page('event.view'), send('watch.html'));
  router.get(`${E}/p/:program`, page('event.view'), send('watch.html'));
  // 大会
  router.get(`${E}/moderation`, page('event.moderate'), send('moderation.html'));
  // トラック（オンエアに追従する画面と、進行の画面）
  router.get(`${E}/tr/:track/live`, page('event.view'), send('live.html'));
  router.get(`${E}/tr/:track/display`, page('event.view'), send('display.html'));
  router.get(`${E}/tr/:track/control`, page('event.operate'), send('control.html'));
  router.get(`${E}/tr/:track/multiview`, page('event.operate'), send('multiview.html'));
  router.get(`${E}/tr/:track/preview`, page('event.operate'), send('preview.html'));
  router.get(`${E}/tr/:track/overlay-edit`, page('event.operate'), send('overlay-edit.html'));
  // 演者映像のカメラ入力（会場コントロールから小さい別のウィンドウで開く。カメラを使えるのはこの画面だけ。14 §5.1）
  router.get(`${E}/tr/:track/camera`, page('event.operate'), send('camera.html'));
  router.get(`${E}/tr/:track/camera-edit`, page('event.operate'), send('camera-edit.html')); // 演者 PIP の配置・切り抜き（14 §8.4）
  // 演目を指定した画面
  router.get(`${E}/p/:program/live`, page('event.view'), send('live.html'));
  router.get(`${E}/p/:program/display`, page('event.view'), send('display.html'));
  router.get(`${E}/p/:program/present`, page('program.present'), send('present.html'));

  return router;
}

module.exports = { pageRoutes };
