'use strict';

// 招待リンク・ゲスト参加リンク・ゲスト本人の操作。仕様: doc/v2/06_api_realtime.md §2.2、03_accounts_auth.md §3.3・§5・§7
//   GET  /api/invites/{token}              テナント名・承認方式・使えるか（使えなければ 404「このリンクは使えません」）
//   POST /api/invites/{token}/accept       ログイン済みの人の参加申請（自動承認なら即メンバー）
//   GET  /api/guest-links/{token}          大会名・テナント名・注意書き・入口の組み合わせ（ゲスト参加・アカウントでの参加）
//   POST /api/guest-links/{token}/join     ニックネーム → ゲスト Cookie（ゲスト参加を受けるリンクだけ）
//   POST /api/guest-links/{token}/accept   ログイン済みの人が、このリンクからテナントに参加する（アカウントでの参加を受けるリンクだけ。
//                                          自動承認なら即メンバー。03 §7.1）
//   PATCH /api/guest/me・POST /api/guest/leave
//   リンクの種類・状態は区別して返さない（失効・期限切れ・使い切り・下書きの大会は、すべて同じ 404）。

const express = require('express');
const { asyncHandler, errors } = require('./errors');
const { withSystem } = require('../db/context');
const { findUsableInvite, joinWithInvite } = require('../auth/invites');
const {
  findUsableGuestLink, joinAsGuest, joinWithGuestLink, eventPathOf, renameGuest, revokeGuest, posterNotice,
} = require('../auth/guests');
const { requireUser, requireGuest } = require('../auth/middleware');
const { NAMES, setCookie, clearCookie } = require('../auth/cookies');
const { normalizeNickname } = require('../auth/validate');
const { record, actors } = require('../services/audit');

function linkRoutes({ pools, limiter, bus }) {
  const router = express.Router();
  const sys = pools.system;
  const sq = (text, params) => sys.query(text, params);

  const membershipOf = async (q, tenantId, userId) => {
    const r = await q('SELECT status FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId]);
    return r.rows[0] ? r.rows[0].status : null;
  };

  // ===== 招待リンク =====
  router.get('/invites/:token', limiter.middleware('linkCheck'), asyncHandler(async (req, res) => {
    const inv = await findUsableInvite(sq, req.params.token);
    if (!inv) throw errors.linkUnavailable();
    const membership = req.auth ? await membershipOf(sq, inv.tenant_id, req.auth.user.id) : null;
    res.json({
      kind: 'member',
      tenant: { slug: inv.tenant_slug, name: inv.tenant_name },
      approval: inv.approval_mode,
      loggedIn: !!req.auth,
      membership, // ログイン済みのときの、そのテナントでの状態（無ければ null）
      // ログイン中のアカウント（本人にだけ返す。共用の端末で別の人のまま参加しないよう、画面に出す）
      account: req.auth ? { nickname: req.auth.user.nickname } : null,
    });
  }));

  router.post('/invites/:token/accept', requireUser, limiter.middleware('linkCheck'), asyncHandler(async (req, res) => {
    const user = req.auth.user;
    const out = await withSystem(sys, async (q) => {
      const inv = await findUsableInvite(q, req.params.token, { forUpdate: true });
      if (!inv) throw errors.linkUnavailable();
      const joined = await joinWithInvite(q, inv, user.id);
      if (joined.changed) {
        await record(q, {
          tenantId: inv.tenant_id, actor: actors.user(user), action: joined.status === 'active' ? 'member.join' : 'member.request',
          targetType: 'user', targetId: user.id, details: { inviteId: inv.id }, ip: req.ip,
        });
      }
      if (joined.status === 'active') await q('UPDATE users SET last_tenant_id = $2 WHERE id = $1', [user.id, inv.tenant_id]);
      return { inv, joined };
    });
    if (out.joined.changed) bus.emit('membership.changed', { tenantId: out.inv.tenant_id, userId: user.id });
    const tenant = { slug: out.inv.tenant_slug, name: out.inv.tenant_name };
    res.json({ status: out.joined.status, tenant, next: out.joined.status === 'active' ? `/t/${tenant.slug}` : '/portal' });
  }));

  // ===== ゲスト参加リンク =====
  router.get('/guest-links/:token', limiter.middleware('linkCheck'), asyncHandler(async (req, res) => {
    const link = await findUsableGuestLink(sq, req.params.token);
    if (!link) throw errors.linkUnavailable();
    const eventPath = eventPathOf(link);
    const membership = req.auth ? await membershipOf(sq, link.tenant_id, req.auth.user.id) : null;
    const member = membership === 'active';
    const joined = !!req.guest && req.guest.eventId === link.event_id;
    res.json({
      tenant: { name: link.tenant_name },
      event: { title: link.event_title, ended: link.event_status === 'archived' },
      notice: await posterNotice(sq, link),
      // 入口の組み合わせ（リンクごと。03 §7.1）: ゲスト参加を受けるか、アカウントでの参加（none・manual・auto）
      guest: link.guest_enabled,
      account: link.account_mode,
      loggedIn: !!req.auth,
      membership, // ログイン済みのときの、そのテナントでの状態（無ければ null）
      // ログイン中のアカウント（本人にだけ返す。共用の端末で別の人のまま参加しないよう、画面に出す）
      me: req.auth ? { nickname: req.auth.user.nickname } : null,
      member, // ログイン済みのメンバーはゲストにせず大会ページへ
      joined, // このブラウザはすでにこの大会のゲスト
      // 行き先: メンバーは大会ページ。参加済みのゲストも大会ページ（アカウントでの参加を受けるリンクでは、ゲストのまま
      // 登録・ログインへ進めるよう、画面に残す）
      next: member || (joined && link.account_mode === 'none') ? eventPath : null,
      eventPath: joined ? eventPath : null,
    });
  }));

  router.post('/guest-links/:token/accept', requireUser, limiter.middleware('linkCheck'), asyncHandler(async (req, res) => {
    const user = req.auth.user;
    const out = await withSystem(sys, async (q) => {
      const link = await findUsableGuestLink(q, req.params.token, { forUpdate: true });
      if (!link) throw errors.linkUnavailable();
      const joined = await joinWithGuestLink(q, link, user.id);
      if (joined.changed) {
        await record(q, {
          tenantId: link.tenant_id, actor: actors.user(user), action: joined.status === 'active' ? 'member.join' : 'member.request',
          targetType: 'user', targetId: user.id, details: { guestLinkId: link.id }, ip: req.ip,
        });
      }
      if (joined.status === 'active') await q('UPDATE users SET last_tenant_id = $2 WHERE id = $1', [user.id, link.tenant_id]);
      return { link, joined };
    });
    if (out.joined.changed) bus.emit('membership.changed', { tenantId: out.link.tenant_id, userId: user.id });
    // 有効なら大会ページへ。申請中は画面に残る（ゲスト参加を受けるリンクなら、承認を待つ間はゲストで入れる）
    res.json({ status: out.joined.status, next: out.joined.status === 'active' ? eventPathOf(out.link) : null });
  }));

  router.post('/guest-links/:token/join', limiter.middleware('guestJoin'), asyncHandler(async (req, res) => {
    const { nickname, acceptTerms } = req.body || {};
    const out = await withSystem(sys, async (q) => {
      const link = await findUsableGuestLink(q, req.params.token, { forUpdate: true });
      if (!link) throw errors.linkUnavailable();
      const next = eventPathOf(link);
      if (req.auth && (await membershipOf(q, link.tenant_id, req.auth.user.id)) === 'active') return { next, member: true };
      if (req.guest && req.guest.eventId === link.event_id) {
        return { next, guest: { id: req.guest.id, nickname: req.guest.nickname } };
      }
      if (!link.guest_enabled) throw errors.forbidden('このリンクからは、ゲストとして参加できません');
      const n = normalizeNickname(nickname);
      const details = {};
      if (!n) details.nickname = '1〜32 文字';
      if (acceptTerms !== true) details.acceptTerms = '利用規約への同意が要ります';
      if (Object.keys(details).length) throw errors.validation(details);
      // 1 つのブラウザは 1 人のゲスト。別の大会のゲストだったら、そちらは終わらせる
      if (req.guest) await revokeGuest(q, req.guest.id);
      const g = await joinAsGuest(q, link, { nickname: n, ip: req.ip });
      return { next, guest: { id: g.guestId, nickname: n }, token: g.token, expiresAt: g.expiresAt };
    });
    if (out.token) {
      if (req.guest) bus.emit('guests.revoked', { guestIds: [req.guest.id] });
      setCookie(res, NAMES.guest, out.token, (new Date(out.expiresAt).getTime() - Date.now()) / 1000);
    }
    res.status(out.token ? 201 : 200).json({ next: out.next, member: !!out.member, guest: out.guest || null });
  }));

  // ===== ゲスト本人 =====
  router.patch('/guest/me', requireGuest, asyncHandler(async (req, res) => {
    const n = normalizeNickname((req.body || {}).nickname);
    if (!n) throw errors.validation({ nickname: '1〜32 文字' });
    await renameGuest(sq, req.guest.id, n);
    res.json({ guest: { id: req.guest.id, nickname: n } });
  }));

  router.post('/guest/leave', asyncHandler(async (req, res) => {
    if (req.guest) {
      await revokeGuest(sq, req.guest.id);
      bus.emit('guests.revoked', { guestIds: [req.guest.id] });
    }
    clearCookie(res, NAMES.guest);
    res.json({ ok: true });
  }));

  return router;
}

module.exports = linkRoutes;
