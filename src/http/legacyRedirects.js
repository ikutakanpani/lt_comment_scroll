'use strict';

// v1 の URL の転送（/{slug}/… → /t/{tenant}/{slug}/…）。仕様: doc/v2/10_migration_cutover.md §7
//   v1 の大会の slug は legacy_event_slugs（移行ツールが入れる）で引く。知らない slug は次へ（404）。
//   参加者・モニター・発表は 301、ログインが要る運営の画面は 302。クエリ（v1 の key など）は引き継がない
//   （v1 の秘密を URL に残さない）。見られない人は、転送先でログイン・404 になる。/kiosk は転送しない（同じ URL のまま）。
//   画面のルート（pages.js）の後、404 の前に置く（v2 の URL を横取りしない）。

const express = require('express');
const { asyncHandler } = require('./errors');
const { UUID_RE } = require('../db/context');

const enc = encodeURIComponent;

/**
 * @param {{ authz: { resolver: { legacyEvent: (slug: string) => Promise<{tenantSlug: string, eventSlug: string, trackSlug: string}|null> } } }} deps
 */
function legacyRedirects({ authz }) {
  const router = express.Router();

  /** slug を引いて転送する。build(base, ev, params) が null を返せば次へ */
  const to = (status, build) => asyncHandler(async (req, res, next) => {
    const ev = await authz.resolver.legacyEvent(req.params.slug);
    if (!ev) return next();
    const base = `/t/${enc(ev.tenantSlug)}/${enc(ev.eventSlug)}`;
    const url = build(base, ev, req.params);
    if (!url) return next();
    res.set('Cache-Control', 'no-cache');
    return res.redirect(status, url);
  });
  const program = (page) => (base, ev, p) => (UUID_RE.test(p.roomId) ? `${base}/p/${enc(p.roomId)}${page ? `/${page}` : ''}` : null);
  const track = (page) => (base, ev) => `${base}/tr/${enc(ev.trackSlug)}/${page}`;

  // v1 の管理コンソール・モデレーター（パスコード）→ ポータル（ログイン）
  router.get(['/admin', '/admin/moderation'], (req, res) => res.redirect(302, '/portal'));
  // 参加者・モニター・発表（演目を指定）
  router.get('/:slug/room/:roomId', to(301, program('')));
  router.get('/:slug/display/:roomId', to(301, program('display')));
  router.get('/:slug/live/:roomId', to(301, program('live')));
  router.get('/:slug/present/:roomId', to(301, program('present')));
  // ステージ（オンエアに追従）→ 先頭のトラック（移行した大会は「メイン」）
  router.get('/:slug/stage/display', to(301, track('display')));
  router.get('/:slug/stage/live', to(301, track('live')));
  // 運営の画面（ログインが要る）。Stream Deck は v1 の時点で会場コントロールに統合済み
  router.get(['/:slug/control', '/:slug/deck'], to(302, track('control')));
  router.get('/:slug/multiview', to(302, track('multiview')));
  router.get('/:slug/preview', to(302, track('preview')));
  router.get('/:slug/overlay-edit', to(302, track('overlay-edit')));
  // 大会（参加者の部屋一覧）
  router.get('/:slug', to(301, (base) => base));

  return router;
}

module.exports = { legacyRedirects };
