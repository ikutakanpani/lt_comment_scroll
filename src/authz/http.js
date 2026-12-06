'use strict';

// HTTP での判定の入口（API とページ）。仕様: doc/v2/04_roles_permissions.md §7、06_api_realtime.md §1
//   API: requirePermission(権限, 解決) … 見えなければ 404、許されなければ 403、未ログインは 401。
//   ページ: requirePagePermission(権限, 解決) … 未ログインはログインへ（returnTo 付き）、見られないものは 404 ページ、
//           承認待ちはポータルへ（申請の状態を見せる）。
//   主体は「ログイン中の利用者」「ゲスト」「キオスク（デバイスのセッション。W8）」を順に試す（ゲストのまま後からログインした人もいる）。

const { authorize } = require('./authorize');
const resolve = require('./resolve');
const { ApiError, asyncHandler, errors } = require('../http/errors');
const { sanitizeReturnTo } = require('../auth/validate');
const { readSiteTitle, applySiteTitle } = require('../http/site');

const MESSAGES = Object.freeze({
  UNAUTHENTICATED: 'ログインしてください',
  NOT_FOUND: '見つかりません',
  FORBIDDEN: 'この操作はできません',
  MEMBERSHIP_PENDING: 'テナント管理者の承認を待っています',
  TENANT_SUSPENDED: 'このテナントは停止中です',
});

const toApiError = (d) => new ApiError(d.status, d.code, MESSAGES[d.code] || MESSAGES.FORBIDDEN);

const loginUrl = (url) => `/login?returnTo=${encodeURIComponent(sanitizeReturnTo(url) || '/')}`;

// 見つからない・見る権限が無いページ（どちらかは明かさない）。スマホで縮小表示にならないよう viewport を付け、トップへの道を出す
const NOT_FOUND_HTML = [
  '<!doctype html><html lang="ja" data-theme="light"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<title>見つかりません — LT Comment Scroll</title><link rel="stylesheet" href="/css/style.css"></head>',
  '<body><main class="app"><section class="center-card"><h1>ページが見つかりません</h1>',
  '<p>URL が違うか、このページを見る権限がありません。</p><a class="btn" href="/">トップへ</a></section></main></body></html>',
].join('');
/** 題名の既定の名前は、サーバの設定のサイト名に置き換える（site.js。2026-12-02） */
const defaultNotFoundPage = (pools) => async (req, res) => {
  res.status(404).type('html').send(applySiteTitle(NOT_FOUND_HTML, await readSiteTitle(pools)));
};

/**
 * リソースの解決（ID・slug → テナント・大会・トラック・演目・コメント）を ltcs_system で引く関数の束。
 * REST（moderationRoutes）と Socket（realtime/）の解決はここを通す（ltcs_system を直接持たせない。05 §5.1）。
 * Socket の操作の解決（realtime: true）は、認証の照合と接続を取り合わないよう別のプールで引く
 * （pools.systemRealtime。2026-12-01 の点検。src/db/pool.js の説明）。無ければ（試験など）system を使う。
 * @param {{system: import('pg').Pool, systemRealtime?: import('pg').Pool}} pools
 * @param {{realtime?: boolean}} [opts]
 */
function createResolver(pools, { realtime = false } = {}) {
  const sq = (text, params) => ((realtime && pools.systemRealtime) || pools.system).query(text, params);
  return Object.freeze({
    byEventId: (id) => resolve.resolveByEventId(sq, id),
    byTrackId: (id) => resolve.resolveByTrackId(sq, id),
    byProgramId: (id) => resolve.resolveByProgramId(sq, id),
    byCommentId: (id) => resolve.resolveByCommentId(sq, id),
    program: (tenantSlug, eventSlug, programId) => resolve.resolveProgram(sq, tenantSlug, eventSlug, programId),
    comment: (tenantSlug, eventSlug, commentId) => resolve.resolveComment(sq, tenantSlug, eventSlug, commentId),
    /** オーバーレイ送出を PIP の送出元にしているトラック（テナント・大会の slug つき） */
    tracksUsingOverlay: (deviceId) => resolve.tracksUsingOverlay(sq, deviceId),
    /** NanoKVM（code）を演者映像の入力にしているトラックの ID（14 §10.3） */
    tracksUsingCameraDevice: (code) => resolve.tracksUsingCameraDevice(sq, code),
    /** v1 の大会の slug → 今の URL の部品（v1 の URL の転送。W12） */
    legacyEvent: (slug) => resolve.resolveLegacySlug(sq, slug),
  });
}

/**
 * @param {{ pools: {system: import('pg').Pool}, notFoundPage?: (req, res) => void }} deps
 */
function createAuthz({ pools, notFoundPage = defaultNotFoundPage(pools) }) {
  const sq = (text, params) => pools.system.query(text, params);
  const resolver = createResolver(pools);

  /** この要求の主体（利用者・ゲスト）。要求の中で 1 回だけ読む。 */
  async function principalsOf(req) {
    if (!req.principals) {
      const list = [];
      if (req.auth) list.push(await resolve.loadPrincipal(sq, req.auth.user));
      if (req.guest) list.push(resolve.guestPrincipal(req.guest));
      if (req.device) list.push(resolve.devicePrincipal(req.device));
      req.principals = list;
    }
    return req.principals;
  }

  /** 判定。どれかの主体で許されればそれを req.principal に置く。全部だめなら最初の主体の結果。 */
  async function decide(req, permId, resource, principals) {
    const list = principals || (await principalsOf(req));
    if (!list.length) return { ok: false, status: 401, code: 'UNAUTHENTICATED' };
    let first = null;
    for (const p of list) {
      const d = authorize(p, permId, resource);
      if (d.ok) {
        req.principal = p;
        return d;
      }
      first = first || d;
    }
    return first;
  }

  /** パスのパラメータ（tenant・event・track・program）からリソースを引く。 */
  function fromParams(req) {
    const { tenant, event, track, program } = req.params;
    if (program !== undefined) return resolve.resolveProgram(sq, tenant, event, program);
    if (track !== undefined) return resolve.resolveTrack(sq, tenant, event, track);
    if (event !== undefined) return resolve.resolveEvent(sq, tenant, event);
    if (tenant !== undefined) return resolve.resolveTenant(sq, tenant);
    return Promise.resolve({});
  }

  /** API の保護。 */
  function requirePermission(permId, resolver = fromParams) {
    return asyncHandler(async (req, res, next) => {
      const principals = await principalsOf(req);
      if (!principals.length) throw errors.unauthenticated();
      const resource = await resolver(req);
      if (!resource) throw errors.notFound();
      const d = await decide(req, permId, resource, principals);
      if (!d.ok) throw toApiError(d);
      req.resource = resource;
      next();
    });
  }

  /** ページの保護。allowGuest=false ならゲストは未ログインと同じ扱い。 */
  function requirePagePermission(permId, resolver = fromParams, { allowGuest = true } = {}) {
    return asyncHandler(async (req, res, next) => {
      const principals = (await principalsOf(req)).filter((p) => allowGuest || p.kind !== 'guest');
      if (!principals.length) return res.redirect(302, loginUrl(req.originalUrl));
      const resource = await resolver(req);
      if (!resource) return notFoundPage(req, res);
      const d = await decide(req, permId, resource, principals);
      if (d.ok) {
        req.resource = resource;
        return next();
      }
      if (d.code === 'MEMBERSHIP_PENDING') return res.redirect(302, '/portal');
      return notFoundPage(req, res);
    });
  }

  /** ログインだけ要るページ（ポータル・アカウント設定）。 */
  function requireLoginPage(req, res, next) {
    if (!req.auth) return res.redirect(302, loginUrl(req.originalUrl));
    return next();
  }

  /** 主体 1 つでの判定（画面の出し分け・一覧の絞り込み用）。 */
  const can = (principal, permId, resource) => authorize(principal, permId, resource).ok;

  return {
    principalsOf, decide, fromParams, requirePermission, requirePagePermission, requireLoginPage, toApiError, can, resolver, notFoundPage,
  };
}

module.exports = { createAuthz, createResolver, toApiError, loginUrl, MESSAGES };
