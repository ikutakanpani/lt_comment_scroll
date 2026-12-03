'use strict';

// /api/auth/*: ログイン・新規登録・回復リンク・ログアウト。仕様: doc/v2/06_api_realtime.md §2.1、03_accounts_auth.md
//   すべて ltcs_system（src/auth/ の部品）で行う。状態を変える要求は CSRF の検査を通ったもの（app.js）。
//   flow（認証の途中状態）は自動コミットで取り出して消し、検証に失敗しても戻さない（同じチャレンジを 2 度使えない）。

const crypto = require('node:crypto');
const express = require('express');
const { asyncHandler, errors, ApiError } = require('./errors');
const { withSystem } = require('../db/context');
const { createFlow, consumeFlow } = require('../auth/flows');
const passkeys = require('../auth/passkeys');
const { createSession, revokeSession, revokeReplacedSession, revokeUserSessions } = require('../auth/sessions');
const { findUsableInvite, findUsableInviteById, joinWithInvite } = require('../auth/invites');
const {
  findUsableRecovery, findUsableRecoveryById, markRecoveryUsed, recoveryDenial, rejectRecovery,
} = require('../auth/recovery');
const { nextAfterLogin } = require('../auth/account');
const { NAMES, setCookie, clearCookie } = require('../auth/cookies');
const { normalizeEmail, normalizeNickname, sanitizeReturnTo } = require('../auth/validate');
const { record, actors } = require('../services/audit');
const { requireUser } = require('../auth/middleware');

const flowExpired = () => new ApiError(400, 'VALIDATION_ERROR', '時間切れです。もう一度お試しください', { flowId: 'expired' });
const hex = (buf) => Buffer.from(buf).toString('hex');

/**
 * @param {{pools: {system: import('pg').Pool}, cfg: {publicOrigin: string, rpId: string, rpName: string},
 *          limiter: ReturnType<import('../auth/rateLimit').createRateLimiter>, bus: import('node:events').EventEmitter}} deps
 */
function authRoutes({ pools, cfg, limiter, bus }) {
  const router = express.Router();
  const sys = pools.system;
  const sq = (text, params) => sys.query(text, params);
  const ua = (req) => req.get('user-agent');

  // ===== ログイン（[03] §4）=====
  router.post('/passkey/options', limiter.middleware('login'), asyncHandler(async (req, res) => {
    const options = await passkeys.authenticationOptions(cfg);
    const flowId = await createFlow(sq, 'passkey_login', { challenge: options.challenge }, passkeys.LOGIN_TTL_SEC);
    res.json({ flowId, options });
  }));

  router.post('/passkey/verify', limiter.middleware('login'), asyncHandler(async (req, res) => {
    const { flowId, response, returnTo } = req.body || {};
    const flow = await consumeFlow(sq, flowId, 'passkey_login');
    if (!flow) throw flowExpired();
    const credentialId = passkeys.credentialIdOf(response);
    if (!credentialId) throw errors.unauthenticated('パスキーを確認できませんでした');
    const found = await sys.query(
      `SELECT p.id, p.user_id, p.credential_id, p.public_key, p.sign_count, p.transports, u.status, u.nickname
         FROM passkeys p JOIN users u ON u.id = p.user_id WHERE p.credential_id = $1`,
      [credentialId],
    );
    // 登録されていないパスキー（削除済み・別のサイトのもの）
    if (!found.rowCount) throw errors.unauthenticated('このパスキーは登録されていません');
    const pk = found.rows[0];
    const result = await passkeys.verifyAuthentication(cfg, response, flow.challenge, pk);
    const actor = actors.user({ id: pk.user_id, nickname: pk.nickname });
    if (result.regressed) {
      // 複製の疑い。拒否して記録する（[03] §8）
      await record(sq, {
        actor, action: 'passkey.counter_regressed', targetType: 'passkey', targetId: pk.id,
        details: { stored: Number(pk.sign_count), received: result.newCounter }, ip: req.ip,
      });
      throw errors.unauthenticated('このパスキーは使えません。管理者に連絡してください');
    }
    if (pk.status !== 'active') throw errors.forbidden('このアカウントは停止されています');

    const out = await withSystem(sys, async (q) => {
      await q(
        'UPDATE passkeys SET sign_count = GREATEST(sign_count, $2), backed_up = $3, last_used_at = now() WHERE id = $1',
        [pk.id, result.newCounter, result.backedUp],
      );
      await q('UPDATE users SET last_login_at = now() WHERE id = $1', [pk.user_id]);
      // 古いトークンは捨てる。そのセッションで開いている画面（Socket）も、コミットの後で切る（2026-12-01 の点検:
      // 共用の PC で、前の人のタブが前の人の権限のまま残った。登録・回復・外部 SSO も同じ）
      const replaced = req.auth ? await revokeReplacedSession(q, req.auth.session.tokenHash) : null;
      const s = await createSession(q, { userId: pk.user_id, method: 'passkey', ip: req.ip, userAgent: ua(req) });
      await record(q, { actor, action: 'auth.login', details: { method: 'passkey' }, ip: req.ip });
      const next = await nextAfterLogin(q, pk.user_id, sanitizeReturnTo(returnTo));
      return { s, next, replaced };
    });
    if (out.replaced) bus.emit('sessions.revoked', out.replaced);
    setCookie(res, NAMES.session, out.s.token, out.s.maxAgeSec);
    res.json({ next: out.next });
  }));

  // ===== 新規登録（招待リンクから。[03] §3.1）=====
  router.post('/signup/options', limiter.middleware('signup'), asyncHandler(async (req, res) => {
    const { invite: token, email, nickname, acceptTerms } = req.body || {};
    const e = normalizeEmail(email);
    const n = normalizeNickname(nickname);
    const details = {};
    if (!e) details.email = 'メールアドレスの形式で、254 文字まで';
    if (!n) details.nickname = '1〜32 文字';
    if (acceptTerms !== true) details.acceptTerms = '利用規約への同意が要ります';
    if (Object.keys(details).length) throw errors.validation(details);
    const invite = await findUsableInvite(sq, token);
    if (!invite) throw errors.linkUnavailable();
    const userId = crypto.randomUUID();
    const options = await passkeys.registrationOptions(cfg, { userId, email: e, nickname: n });
    const flowId = await createFlow(
      sq, 'signup',
      { userId, email: e, nickname: n, inviteId: invite.id, challenge: options.challenge },
      passkeys.REGISTER_TTL_SEC,
    );
    res.json({ flowId, options });
  }));

  router.post('/signup/complete', asyncHandler(async (req, res) => {
    const { flowId, response } = req.body || {};
    const flow = await consumeFlow(sq, flowId, 'signup');
    if (!flow) throw flowExpired();
    const reg = await passkeys.verifyRegistration(cfg, response, flow.challenge);
    const out = await withSystem(sys, async (q) => {
      // 開いてから完了までの間に失効・使い切られていないか、行を押さえて確かめ直す
      const invite = await findUsableInviteById(q, flow.inviteId, { forUpdate: true });
      if (!invite) throw errors.linkUnavailable();
      await q(
        `INSERT INTO users (id, email, nickname, terms_accepted_at, last_login_at, last_tenant_id)
         VALUES ($1, lower($2), $3, now(), now(), $4)`,
        [flow.userId, flow.email, flow.nickname, invite.tenant_id],
      );
      await passkeys.insertPasskey(q, flow.userId, reg);
      const joined = await joinWithInvite(q, invite, flow.userId);
      const replaced = req.auth ? await revokeReplacedSession(q, req.auth.session.tokenHash) : null;
      const s = await createSession(q, { userId: flow.userId, method: 'passkey', ip: req.ip, userAgent: ua(req) });
      const actor = actors.user({ id: flow.userId, nickname: flow.nickname });
      const base = { tenantId: invite.tenant_id, actor, targetType: 'user', targetId: flow.userId, ip: req.ip };
      await record(q, { ...base, action: 'user.signup', details: { inviteId: invite.id } });
      await record(q, { ...base, action: joined.status === 'active' ? 'member.join' : 'member.request', details: { inviteId: invite.id } });
      return { s, invite, joined, replaced };
    });
    if (out.replaced) bus.emit('sessions.revoked', out.replaced); // このブラウザにあった前のセッションの画面を切る
    bus.emit('membership.changed', { tenantId: out.invite.tenant_id, userId: flow.userId });
    setCookie(res, NAMES.session, out.s.token, out.s.maxAgeSec);
    res.status(201).json({
      next: out.joined.status === 'active' ? `/t/${out.invite.tenant_slug}` : '/portal',
      membership: { tenant: { slug: out.invite.tenant_slug, name: out.invite.tenant_name }, status: out.joined.status },
    });
  }));

  // ===== 回復リンク（[03] §12.2）=====
  router.post('/recovery/options', limiter.middleware('recovery'), asyncHandler(async (req, res) => {
    const rec = await findUsableRecovery(sq, (req.body || {}).token);
    if (!rec) throw errors.linkUnavailable();
    // 発行のときの条件を、使うときにも確かめ直す（2026-12-01 の点検。src/auth/recovery.js の説明）。
    // 外れていたら失効させて監査ログに残し、理由は出さずに「使えないリンク」と答える
    const why = await recoveryDenial(sq, rec);
    if (why) {
      await withSystem(sys, (q) => rejectRecovery(q, rec, { reason: why, step: 'options', ip: req.ip }));
      throw errors.linkUnavailable();
    }
    const tenants = await sys.query(
      `SELECT t.name FROM tenant_memberships m JOIN tenants t ON t.id = m.tenant_id
        WHERE m.user_id = $1 AND m.status = 'active' ORDER BY t.name`,
      [rec.user_id],
    );
    const exclude = await sys.query('SELECT credential_id, transports FROM passkeys WHERE user_id = $1', [rec.user_id]);
    const options = await passkeys.registrationOptions(cfg, {
      userId: rec.user_id, email: rec.email, nickname: rec.nickname, exclude: exclude.rows,
    });
    const flowId = await createFlow(
      sq, 'recovery', { userId: rec.user_id, recoveryId: rec.id, challenge: options.challenge }, passkeys.REGISTER_TTL_SEC,
    );
    // 確認の画面に出す（本人のアカウントか）。メールアドレスは出さない
    res.json({ flowId, options, account: { nickname: rec.nickname, tenants: tenants.rows.map((t) => t.name) } });
  }));

  router.post('/recovery/complete', limiter.middleware('recovery'), asyncHandler(async (req, res) => {
    const { flowId, response } = req.body || {};
    const flow = await consumeFlow(sq, flowId, 'recovery');
    if (!flow) throw flowExpired();
    const reg = await passkeys.verifyRegistration(cfg, response, flow.challenge);
    const out = await withSystem(sys, async (q) => {
      // 対象の利用者の行を押さえてから（発行と同じ順: 利用者 → リンク）、リンクを引き直す。所属の追加・サーバ管理者への
      // 昇格は利用者の行で待つので、下の確かめ直しの後・使い終わる前には起きない。ロールの付与は待たない
      // （所属の行を参照するため。同時なら、付与の直前に使ったのと同じ扱い）
      await q('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [flow.userId]);
      const rec = await findUsableRecoveryById(q, flow.recoveryId, { forUpdate: true });
      if (!rec || rec.user_id !== flow.userId) throw errors.linkUnavailable();
      // 画面を開いた後に条件が外れていないか、ここでも確かめ直す（2026-12-01 の点検）。断るときは失効と監査ログを
      // 残したいので、例外で巻き戻さずに抜けて、外で「使えないリンク」と答える
      const why = await recoveryDenial(q, rec);
      if (why) {
        await rejectRecovery(q, rec, { reason: why, step: 'complete', ip: req.ip });
        return { denied: true };
      }
      await markRecoveryUsed(q, rec.id);
      await passkeys.insertPasskey(q, rec.user_id, reg);
      // ほかのセッションはすべて失効（この端末の別の人のセッションも含めて捨てる）
      const revoked = await revokeUserSessions(q, rec.user_id);
      const replaced = req.auth && req.auth.user.id !== rec.user_id
        ? await revokeReplacedSession(q, req.auth.session.tokenHash)
        : null;
      const s = await createSession(q, { userId: rec.user_id, method: 'recovery', ip: req.ip, userAgent: ua(req) });
      await q('UPDATE users SET last_login_at = now() WHERE id = $1', [rec.user_id]);
      await record(q, {
        tenantId: rec.tenant_id, actor: actors.user({ id: rec.user_id, nickname: rec.nickname }),
        action: 'recovery.use', targetType: 'user', targetId: rec.user_id,
        details: { recoveryId: rec.id, issuedVia: rec.issued_via, revokedSessions: revoked.length }, ip: req.ip,
      });
      return { s, revoked, userId: rec.user_id, replaced };
    });
    if (out.denied) throw errors.linkUnavailable();
    if (out.revoked.length) bus.emit('sessions.revoked', { userId: out.userId, tokenHashes: out.revoked });
    if (out.replaced) bus.emit('sessions.revoked', out.replaced); // この端末にあった別の人のセッションの画面も切る
    setCookie(res, NAMES.session, out.s.token, out.s.maxAgeSec);
    res.status(201).json({ next: '/account?recovered=1' });
  }));

  // ===== ログアウト（この端末）=====
  router.post('/logout', asyncHandler(async (req, res) => {
    if (req.auth) {
      const { session, user } = req.auth;
      await withSystem(sys, async (q) => {
        await revokeSession(q, session.tokenHash);
        await record(q, { actor: actors.user(user), action: 'auth.logout', ip: req.ip });
      });
      bus.emit('sessions.revoked', { userId: user.id, tokenHashes: [session.tokenHash] });
    }
    clearCookie(res, NAMES.session);
    res.json({ ok: true });
  }));

  // ===== 本人確認（パスキー。03 §11。2026-11-30）=====
  //   自分のパスキーだけを受け、このセッションの本人確認の時刻（authed_at）を今にする。パスキーの無い人（SSO だけ）は
  //   連携済みの SSO で確かめる（POST /api/auth/sso/{idp}/start の intent: 'reauth'）
  //   盗んだセッションで足したパスキーで本人確認を通されないよう、パスキーの追加そのものに本人確認を求める
  //   （meRoutes.js の POST /api/me/passkeys/options・/passkeys。2026-12-01 の点検と利用者の判断）
  router.post('/reauth/options', requireUser, limiter.middleware('reauth'), asyncHandler(async (req, res) => {
    const user = req.auth.user;
    const own = await sq('SELECT credential_id, transports FROM passkeys WHERE user_id = $1', [user.id]);
    if (!own.rowCount) {
      throw new ApiError(409, 'NO_PASSKEY', 'パスキーが登録されていません。連携している外部サービスで本人確認してください');
    }
    const options = await passkeys.authenticationOptions(cfg, own.rows);
    const flowId = await createFlow(
      sq, 'reauth', { challenge: options.challenge, userId: user.id, sessionHash: hex(req.auth.session.tokenHash) }, passkeys.LOGIN_TTL_SEC,
    );
    res.json({ flowId, options });
  }));

  router.post('/reauth/verify', requireUser, limiter.middleware('reauth'), asyncHandler(async (req, res) => {
    const { flowId, response } = req.body || {};
    const user = req.auth.user;
    const flow = await consumeFlow(sq, flowId, 'reauth');
    if (!flow || flow.userId !== user.id || flow.sessionHash !== hex(req.auth.session.tokenHash)) throw flowExpired();
    const credentialId = passkeys.credentialIdOf(response);
    if (!credentialId) throw errors.unauthenticated('パスキーを確認できませんでした');
    const found = await sys.query(
      'SELECT id, user_id, credential_id, public_key, sign_count, transports FROM passkeys WHERE credential_id = $1 AND user_id = $2',
      [credentialId, user.id],
    );
    if (!found.rowCount) throw errors.unauthenticated('このアカウントのパスキーではありません');
    const pk = found.rows[0];
    const result = await passkeys.verifyAuthentication(cfg, response, flow.challenge, pk);
    const actor = actors.user(user);
    if (result.regressed) {
      await record(sq, {
        actor, action: 'passkey.counter_regressed', targetType: 'passkey', targetId: pk.id,
        details: { stored: Number(pk.sign_count), received: result.newCounter }, ip: req.ip,
      });
      throw errors.unauthenticated('このパスキーは使えません。管理者に連絡してください');
    }
    await withSystem(sys, async (q) => {
      await q(
        'UPDATE passkeys SET sign_count = GREATEST(sign_count, $2), backed_up = $3, last_used_at = now() WHERE id = $1',
        [pk.id, result.newCounter, result.backedUp],
      );
      await q('UPDATE sessions SET authed_at = now() WHERE token_hash = $1', [req.auth.session.tokenHash]);
      await record(q, { actor, action: 'auth.reauth', details: { method: 'passkey' }, ip: req.ip });
    });
    res.json({ ok: true });
  }));

  return router;
}

module.exports = authRoutes;
