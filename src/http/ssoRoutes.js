'use strict';

// 外部 SSO（Google・GitHub）の API と戻り。仕様: doc/v2/03_accounts_auth.md §3.2・§4・§9・§11、06 §2.1
//   GET  /api/auth/sso/providers          使える IdP（ログイン・招待の画面のボタン）
//   POST /api/auth/sso/:idp/start         始める（intent: login・signup・link・reauth）→ {url} と結び付けの Cookie
//   GET  /auth/sso/:idp/callback          IdP からの戻り（/api の外。CSRF の検査は state と結び付けの Cookie で代える）→ 画面へ 303。
//                                         戻りは query だけで受ける（form_post の POST は受けない）
//   GET  /api/auth/sso/signup             登録の途中の初期値（招待の画面）
//   POST /api/auth/sso/signup/complete    登録する（アカウント・連携・所属・セッション）
//   連携・本人確認は、始めたときのセッション（の SHA-256）を途中状態に入れておき、戻りではそれが今も有効で同じ利用者かを
//   DB で確かめる（結び付けの Cookie が同じブラウザの証し。始めた後にログアウト・失効したら通さない）。

const crypto = require('node:crypto');
const express = require('express');
const { asyncHandler, errors, ApiError } = require('./errors');
const { withSystem } = require('../db/context');
const sso = require('../auth/sso');
const { createSession, revokeReplacedSession } = require('../auth/sessions');
const { findUsableInvite, findUsableInviteById, joinWithInvite } = require('../auth/invites');
const { nextAfterLogin } = require('../auth/account');
const { NAMES, parseCookies, setCookie, clearCookie } = require('../auth/cookies');
const { normalizeEmail, normalizeNickname, sanitizeReturnTo } = require('../auth/validate');
const { record, actors } = require('../services/audit');
const { REAUTH_MS, recentlyAuthed, reauthRequired } = require('../auth/reauth');

const INTENTS = new Set(['login', 'signup', 'link', 'reauth']);
const hex = (buf) => Buffer.from(buf).toString('hex');

const ssoCookie = (req) => parseCookies(req.headers.cookie)[NAMES.sso];

/** 画面のパスに ?sso=…&idp=… を付ける（戻り先は同じオリジンのパスだけ） */
function withNote(path, code, idp) {
  const u = new URL(path, 'https://ltcs.invalid');
  u.searchParams.set('sso', code);
  if (idp) u.searchParams.set('idp', idp);
  return u.pathname + u.search + u.hash;
}

/** 失敗のときに戻す画面（意図ごと） */
function failPath(flow, code, idp) {
  if (!flow) return withNote('/login', code, idp);
  if (flow.intent === 'signup' && flow.inviteToken) return withNote(`/invite/${encodeURIComponent(flow.inviteToken)}`, code, idp);
  if (flow.intent === 'link') return withNote('/account', code, idp);
  if (flow.intent === 'reauth') return withNote(sanitizeReturnTo(flow.returnTo) || '/account', code, idp);
  return withNote('/login', code, idp);
}

/** 始めたときのセッションが今も有効か（利用者と、本人確認の時刻） */
async function liveSession(q, sessionHash) {
  if (typeof sessionHash !== 'string' || !/^[0-9a-f]{64}$/.test(sessionHash)) return null;
  const r = await q(
    `SELECT s.user_id, s.authed_at, u.nickname FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.status = 'active'`,
    [Buffer.from(sessionHash, 'hex')],
  );
  return r.rows[0] || null;
}

/**
 * @param {{pools: object, cfg: object, limiter: object, bus: object, cipher: object, sso: ReturnType<typeof sso.createSso>, log?: object}} deps
 */
function ssoApiRoutes({ pools, limiter, bus, cipher, sso: svc, log = console }) {
  const router = express.Router();
  const sys = pools.system;
  const sq = (text, params) => sys.query(text, params);

  router.get('/providers', asyncHandler(async (req, res) => {
    const rows = await sso.listProviders(sq);
    res.json({
      providers: rows.filter((p) => p.enabled).map((p) => ({ slug: p.kind, kind: p.kind, name: p.display_name, signup: p.allow_signup })),
    });
  }));

  router.post('/:idp/start', limiter.middleware('ssoStart'), asyncHandler(async (req, res) => {
    const kind = req.params.idp;
    const { intent, invite: token, returnTo } = req.body || {};
    if (!INTENTS.has(intent)) throw errors.validation({ intent: 'login・signup・link・reauth のどれか' });
    const p = sso.KINDS.includes(kind) ? await sso.getProvider(sq, cipher, kind) : null;
    if (!p || !p.enabled) throw errors.notFound('このログイン方法は使えません');
    const o = { intent, returnTo: sanitizeReturnTo(returnTo) };
    if (req.auth) o.sessionHash = hex(req.auth.session.tokenHash); // ログイン・登録では、このブラウザの前のセッションを捨てる
    if (intent === 'signup') {
      if (!p.allowSignup) throw errors.forbidden(`${p.name} では新規登録できません`);
      const invite = await findUsableInvite(sq, token);
      if (!invite) throw errors.linkUnavailable();
      o.inviteId = invite.id;
      o.inviteToken = token;
    }
    if (intent === 'link' || intent === 'reauth') {
      if (!req.auth) throw errors.unauthenticated();
      if (intent === 'link' && !recentlyAuthed(req.auth)) throw reauthRequired();
      o.userId = req.auth.user.id;
    }
    let started;
    try {
      started = await svc.start(sq, p, o);
    } catch (e) {
      log.warn(`[sso] ${kind} を始められません: ${e.message}`.slice(0, 300));
      throw new ApiError(502, 'IDP_UNAVAILABLE', `${p.name} に接続できません。時間をおいてお試しください`);
    }
    setCookie(res, NAMES.sso, started.cookie, sso.FLOW_TTL_SEC);
    res.json({ url: started.url });
  }));

  // 登録の途中（IdP から戻った後の招待の画面）。消さずに見る
  router.get('/signup', asyncHandler(async (req, res) => {
    const flow = await svc.peekSignup(sq, ssoCookie(req));
    if (!flow) throw errors.notFound('時間切れです。もう一度お試しください');
    const p = await sq('SELECT display_name FROM identity_providers WHERE id = $1', [flow.providerId]);
    res.json({
      provider: { kind: flow.idp, name: p.rows[0] ? p.rows[0].display_name : flow.idp },
      email: flow.email || '',
      emailVerified: !!flow.emailVerified,
      nickname: flow.name ? [...flow.name.trim()].slice(0, 32).join('') : '',
    });
  }));

  router.post('/signup/complete', limiter.middleware('signup'), asyncHandler(async (req, res) => {
    const { email, nickname, acceptTerms } = req.body || {};
    const e = normalizeEmail(email);
    const n = normalizeNickname(nickname);
    const details = {};
    if (!e) details.email = 'メールアドレスの形式で、254 文字まで';
    if (!n) details.nickname = '1〜32 文字';
    if (acceptTerms !== true) details.acceptTerms = '利用規約への同意が要ります';
    if (Object.keys(details).length) throw errors.validation(details); // 入力の誤りでは途中状態を消さない（直して送り直せる）
    let flow;
    try {
      flow = await svc.takeFlow(sq, ssoCookie(req), { flowKind: 'signup' });
    } catch {
      throw new ApiError(400, 'VALIDATION_ERROR', '時間切れです。もう一度お試しください', { flowId: 'expired' });
    }
    const out = await withSystem(sys, async (q) => {
      const invite = await findUsableInviteById(q, flow.inviteId, { forUpdate: true });
      if (!invite) throw errors.linkUnavailable();
      if (await sso.findIdentity(q, flow.providerId, flow.subject)) {
        throw errors.conflict('このアカウントは、すでに登録されています。ログインしてください');
      }
      const userId = crypto.randomUUID();
      const idpEmail = flow.email ? normalizeEmail(flow.email) : null;
      await q(
        `INSERT INTO users (id, email, email_idp_verified, nickname, terms_accepted_at, last_login_at, last_tenant_id)
         VALUES ($1, lower($2), $3, $4, now(), now(), $5)`,
        [userId, e, !!(flow.emailVerified && idpEmail && idpEmail === e), n, invite.tenant_id],
      );
      await q(
        'INSERT INTO external_identities (user_id, provider_id, subject, email, last_used_at) VALUES ($1, $2, $3, $4, now())',
        [userId, flow.providerId, flow.subject, idpEmail],
      );
      const joined = await joinWithInvite(q, invite, userId);
      // このブラウザにあった前のセッションは捨て、開いている画面（Socket）もコミットの後で切る（2026-12-01 の点検）
      const replaced = req.auth ? await revokeReplacedSession(q, req.auth.session.tokenHash) : null;
      const s = await createSession(q, { userId, method: 'oidc', ip: req.ip, userAgent: req.get('user-agent') });
      const actor = actors.user({ id: userId, nickname: n });
      const base = { tenantId: invite.tenant_id, actor, targetType: 'user', targetId: userId, ip: req.ip };
      await record(q, { ...base, action: 'user.signup', details: { inviteId: invite.id, method: 'oidc', idp: flow.idp } });
      await record(q, { ...base, action: joined.status === 'active' ? 'member.join' : 'member.request', details: { inviteId: invite.id } });
      return { s, invite, joined, userId, replaced };
    });
    if (out.replaced) bus.emit('sessions.revoked', out.replaced);
    bus.emit('membership.changed', { tenantId: out.invite.tenant_id, userId: out.userId });
    clearCookie(res, NAMES.sso);
    setCookie(res, NAMES.session, out.s.token, out.s.maxAgeSec);
    res.status(201).json({
      next: out.joined.status === 'active' ? `/t/${out.invite.tenant_slug}` : '/portal',
      membership: { tenant: { slug: out.invite.tenant_slug, name: out.invite.tenant_name }, status: out.joined.status },
    });
  }));

  return router;
}

/**
 * IdP からの戻り（/auth/sso/:idp/callback）。
 */
function ssoCallbackRoutes({ pools, limiter, bus, cipher, sso: svc, log = console }) {
  const router = express.Router();
  const sys = pools.system;
  const sq = (text, params) => sys.query(text, params);

  const failed = (q, kind, reason, ip) => record(q, { actor: actors.system('sso'), action: 'sso.login_failed', details: { idp: kind, reason }, ip });

  /** ログインして next へ（連携済みの利用者）。前のセッション（このブラウザ）は捨てる */
  async function loginAs(req, res, ident, kind, flow, next) {
    const out = await withSystem(sys, async (q) => {
      await q('UPDATE external_identities SET last_used_at = now() WHERE id = $1', [ident.id]);
      await q('UPDATE users SET last_login_at = now() WHERE id = $1', [ident.user_id]);
      // 前のセッション（戻ったときのものと、始めたときに控えたもの。ふつうは同じ）を捨てる。そのセッションで開いている
      // 画面（Socket）も、コミットの後で切る（2026-12-01 の点検: 知らせを出しておらず、前の人のタブが残った）
      const replaced = [];
      if (req.auth) replaced.push(await revokeReplacedSession(q, req.auth.session.tokenHash));
      if (flow.sessionHash) replaced.push(await revokeReplacedSession(q, Buffer.from(flow.sessionHash, 'hex')));
      const s = await createSession(q, { userId: ident.user_id, method: 'oidc', ip: req.ip, userAgent: req.get('user-agent') });
      await record(q, { actor: actors.user({ id: ident.user_id, nickname: ident.nickname }), action: 'auth.login', details: { method: 'oidc', idp: kind }, ip: req.ip });
      // 戻り先は始めるときに確かめてあるが、使うときにもう一度確かめる（途中状態に残った古い値をそのまま使わない。2026-12-01 の点検）
      return { s, replaced, next: next || (await nextAfterLogin(q, ident.user_id, sanitizeReturnTo(flow.returnTo))) };
    });
    for (const r of out.replaced) if (r) bus.emit('sessions.revoked', r);
    clearCookie(res, NAMES.sso);
    setCookie(res, NAMES.session, out.s.token, out.s.maxAgeSec);
    return res.redirect(303, out.next);
  }

  const handler = asyncHandler(async (req, res) => {
    const kind = req.params.idp;
    const params = req.query || {};
    const pick = Object.fromEntries(['code', 'state', 'iss', 'error'].filter((k) => typeof params[k] === 'string').map((k) => [k, params[k]]));
    let flow = null;
    const fail = (code) => {
      clearCookie(res, NAMES.sso);
      return res.redirect(303, failPath(flow, code, sso.KINDS.includes(kind) ? kind : null));
    };
    if (!sso.KINDS.includes(kind)) return fail('failed');
    try {
      flow = await svc.takeFlow(sq, ssoCookie(req), { idp: kind });
    } catch {
      return fail('expired');
    }
    const p = await sso.getProvider(sq, cipher, kind);
    if (!p || !p.enabled || p.id !== flow.providerId) return fail('unavailable');
    let profile;
    try {
      profile = await svc.finish(p, flow, pick);
    } catch (e) {
      if (!(e instanceof sso.SsoError)) log.error(`[sso] ${kind} の戻りの処理に失敗しました: ${e.message}`.slice(0, 300));
      return fail(e instanceof sso.SsoError ? e.code : 'failed');
    }

    if (flow.intent === 'login' || flow.intent === 'signup') {
      const ident = await sso.findIdentity(sq, p.id, profile.subject);
      if (ident && ident.status !== 'active') {
        await failed(sq, kind, 'disabled', req.ip);
        return fail('disabled');
      }
      if (ident) {
        // 連携済み: そのアカウントでログイン（招待からなら招待の画面へ戻って「参加する」。03 §3.2）
        const next = flow.intent === 'signup' && flow.inviteToken ? `/invite/${encodeURIComponent(flow.inviteToken)}` : null;
        return loginAs(req, res, ident, kind, flow, next);
      }
      if (flow.intent === 'login') {
        await failed(sq, kind, 'unlinked', req.ip);
        return fail('unlinked');
      }
      // 新規: IdP の情報を途中状態に置いて、招待の画面で確かめてから作る
      const cookie = await svc.holdSignup(sq, flow, profile);
      setCookie(res, NAMES.sso, cookie, sso.FLOW_TTL_SEC);
      return res.redirect(303, withNote(`/invite/${encodeURIComponent(flow.inviteToken)}`, 'signup', kind));
    }

    // 連携・本人確認: 始めたときのセッションが今も有効で、同じ利用者であること
    const live = await liveSession(sq, flow.sessionHash);
    if (!live || live.user_id !== flow.userId) return fail('expired');
    const actor = actors.user({ id: live.user_id, nickname: live.nickname });
    if (flow.intent === 'reauth') {
      const ident = await sso.findIdentity(sq, p.id, profile.subject);
      if (!ident || ident.user_id !== live.user_id) return fail('mismatch');
      await withSystem(sys, async (q) => {
        await q('UPDATE sessions SET authed_at = now() WHERE token_hash = $1', [Buffer.from(flow.sessionHash, 'hex')]);
        await q('UPDATE external_identities SET last_used_at = now() WHERE id = $1', [ident.id]);
        await record(q, { actor, action: 'auth.reauth', details: { method: 'oidc', idp: kind }, ip: req.ip });
      });
      clearCookie(res, NAMES.sso);
      return res.redirect(303, withNote(sanitizeReturnTo(flow.returnTo) || '/account', 'reauthed', kind));
    }
    // link: 始めたときに本人確認から 10 分以内だった。IdP での操作の分を見て 20 分までは受ける
    if (Date.now() - new Date(live.authed_at).getTime() > 2 * REAUTH_MS) return fail('reauth');
    try {
      await withSystem(sys, async (q) => {
        await q('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [live.user_id]); // 同時の連携・解除をそろえる
        const other = await sso.findIdentity(q, p.id, profile.subject);
        if (other) throw new sso.SsoError(other.user_id === live.user_id ? 'already' : 'taken');
        const mine = await q('SELECT 1 FROM external_identities WHERE user_id = $1 AND provider_id = $2', [live.user_id, p.id]);
        if (mine.rowCount) throw new sso.SsoError('already');
        await q(
          'INSERT INTO external_identities (user_id, provider_id, subject, email, last_used_at) VALUES ($1, $2, $3, $4, now())',
          [live.user_id, p.id, profile.subject, profile.email ? normalizeEmail(profile.email) : null],
        );
        await record(q, { actor, action: 'sso.link', targetType: 'user', targetId: live.user_id, details: { idp: kind }, ip: req.ip });
      });
    } catch (e) {
      if (!(e instanceof sso.SsoError)) throw e;
      if (e.code === 'taken') await failed(sq, kind, 'taken', req.ip);
      return fail(e.code);
    }
    clearCookie(res, NAMES.sso);
    return res.redirect(303, withNote('/account', 'linked', kind));
  });

  router.get('/:idp/callback', limiter.middleware('ssoCallback'), handler);
  return router;
}

module.exports = { ssoApiRoutes, ssoCallbackRoutes };
