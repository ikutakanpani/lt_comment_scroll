'use strict';

// /api/t/{tenant}/admin/*: テナント管理。仕様: doc/v2/06_api_realtime.md §2.4、04 §4.2
//   判定は authz.requirePermission（見えなければ 404・許されなければ 403）。処理は ltcs_app のテナント文脈（RLS）。
//   操作は同じトランザクションで監査ログへ。所属・ロール・リンクの変更は bus で知らせる（開いている画面の切断など）。
//   デバイス（/devices）は deviceRoutes.js（W8）。

const express = require('express');
const { asyncHandler, errors } = require('./errors');
const { withTenant, UUID_RE } = require('../db/context');
const { record, actors } = require('../services/audit');
const members = require('../domain/members');
const events = require('../domain/events');
const ngWords = require('../domain/ngWords');
const { settingsOf, mergeSettings } = require('../domain/tenants');
const { createInvite, listInvites, revokeInvite } = require('../auth/invites');
const { createGuestLink, updateGuestLink, listGuestLinks, revokeGuestLink } = require('../auth/guests');
const { issueFromAdmin } = require('../auth/recovery');
const { createNotify } = require('../realtime/notify');
const { createProgramMoves } = require('./programMoves');

const idParam = (value) => {
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw errors.notFound();
  return value;
};

function tenantAdminRoutes(deps) {
  const { pools, cfg, cipher, bus, authz } = deps;
  const router = express.Router({ mergeParams: true });
  const linkDeps = { cipher, publicOrigin: cfg.publicOrigin };
  const perm = (id) => authz.requirePermission(id);

  /** テナント文脈のトランザクション。fn(q, ctx) の ctx に tenantId・actor・audit を渡す。 */
  const inTenant = (req, fn) => {
    const tenantId = req.resource.tenant.id;
    const actor = actors.user(req.auth.user);
    return withTenant(pools.app, { tenantId, userId: req.auth.user.id }, (q) => fn(q, {
      tenantId,
      actor,
      audit: (action, extra = {}) => record(q, { tenantId, actor, action, ip: req.ip, ...extra }),
    }));
  };

  // ===== メンバー =====
  router.get('/members', perm('tenant.members'), asyncHandler(async (req, res) => {
    const status = req.query.status === undefined ? undefined : String(req.query.status);
    res.json({ members: await inTenant(req, (q) => members.listMembers(q, { status })) });
  }));

  router.patch('/members/:userId', perm('tenant.members'), asyncHandler(async (req, res) => {
    const userId = idParam(req.params.userId);
    const action = (req.body || {}).action;
    const r = await inTenant(req, async (q, c) => {
      const out = await members.decideMember(q, { tenantId: c.tenantId, actorId: req.auth.user.id, userId, action });
      await c.audit(`member.${action}`, { targetType: 'user', targetId: userId, details: out });
      return out;
    });
    bus.emit('membership.changed', { tenantId: req.resource.tenant.id, userId });
    res.json({ status: r.to });
  }));

  router.delete('/members/:userId', perm('tenant.members'), asyncHandler(async (req, res) => {
    const userId = idParam(req.params.userId);
    await inTenant(req, async (q, c) => {
      const out = await members.removeMember(q, { tenantId: c.tenantId, actorId: req.auth.user.id, userId });
      await c.audit('member.remove', { targetType: 'user', targetId: userId, details: out });
    });
    bus.emit('membership.changed', { tenantId: req.resource.tenant.id, userId });
    res.json({ ok: true });
  }));

  // 回復リンク（自テナントだけに所属する一般のメンバー。表示は 1 回）
  router.post('/members/:userId/recovery-link', perm('tenant.recovery'), asyncHandler(async (req, res) => {
    const link = await issueFromAdmin(pools, {
      via: 'tenant_admin', issuer: req.auth.user, userId: idParam(req.params.userId), tenantId: req.resource.tenant.id,
      publicOrigin: cfg.publicOrigin, ip: req.ip,
    });
    res.status(201).json({ url: link.url, expiresAt: link.expiresAt });
  }));

  // ===== ロール（テナント管理者・大会管理者）=====
  const roleBody = (req) => {
    const { userId, role, eventId = null } = req.body || {};
    if (typeof userId !== 'string' || !UUID_RE.test(userId)) throw errors.validation({ userId: 'ID' });
    if (eventId !== null && (typeof eventId !== 'string' || !UUID_RE.test(eventId))) throw errors.validation({ eventId: 'ID' });
    return { userId, role, eventId };
  };

  router.post('/roles', perm('tenant.roles'), asyncHandler(async (req, res) => {
    const b = roleBody(req);
    const granted = await inTenant(req, async (q, c) => {
      const ok = await members.grantRole(q, { tenantId: c.tenantId, ...b, grantedBy: req.auth.user.id });
      if (ok) await c.audit('role.grant', { targetType: 'user', targetId: b.userId, details: { role: b.role, eventId: b.eventId } });
      return ok;
    });
    if (granted) bus.emit('roles.changed', { tenantId: req.resource.tenant.id, userId: b.userId });
    res.status(granted ? 201 : 200).json({ granted });
  }));

  router.delete('/roles', perm('tenant.roles'), asyncHandler(async (req, res) => {
    const b = roleBody(req);
    const revoked = await inTenant(req, async (q, c) => {
      const ok = await members.revokeRole(q, { tenantId: c.tenantId, ...b });
      if (ok) await c.audit('role.revoke', { targetType: 'user', targetId: b.userId, details: { role: b.role, eventId: b.eventId } });
      return ok;
    });
    if (revoked) bus.emit('roles.changed', { tenantId: req.resource.tenant.id, userId: b.userId });
    res.json({ revoked });
  }));

  // ===== 招待リンク =====
  router.get('/invites', perm('tenant.invites'), asyncHandler(async (req, res) => {
    res.json({ invites: await inTenant(req, (q, c) => listInvites(q, linkDeps, c.tenantId)) });
  }));

  router.post('/invites', perm('tenant.invites'), asyncHandler(async (req, res) => {
    const b = req.body || {};
    const created = await inTenant(req, async (q, c) => {
      const r = await createInvite(q, linkDeps, {
        tenantId: c.tenantId, approvalMode: b.approvalMode, expiresAt: b.expiresAt, expiresInDays: b.expiresInDays,
        maxUses: b.maxUses, label: b.label, createdBy: req.auth.user.id,
      });
      await c.audit('invite.create', { targetType: 'invite', targetId: r.invite.id, details: { approvalMode: b.approvalMode, label: r.invite.label } });
      return r;
    });
    res.status(201).json({ invite: created.invite });
  }));

  router.delete('/invites/:id', perm('tenant.invites'), asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    await inTenant(req, async (q, c) => {
      if (!(await revokeInvite(q, c.tenantId, id))) throw errors.notFound();
      await c.audit('invite.revoke', { targetType: 'invite', targetId: id });
    });
    res.json({ ok: true });
  }));

  // ===== ゲスト参加リンク =====
  router.get('/guest-links', perm('tenant.guest_links'), asyncHandler(async (req, res) => {
    const eventId = req.query.eventId === undefined ? null : idParam(String(req.query.eventId));
    res.json({ guestLinks: await inTenant(req, (q, c) => listGuestLinks(q, linkDeps, c.tenantId, eventId)) });
  }));

  router.post('/guest-links', perm('tenant.guest_links'), asyncHandler(async (req, res) => {
    const b = req.body || {};
    if (typeof b.eventId !== 'string' || !UUID_RE.test(b.eventId)) throw errors.validation({ eventId: 'ID' });
    const created = await inTenant(req, async (q, c) => {
      const r = await createGuestLink(q, linkDeps, {
        tenantId: c.tenantId, eventId: b.eventId, expiresAt: b.expiresAt, expiresInDays: b.expiresInDays,
        maxUses: b.maxUses, label: b.label, guestEnabled: b.guestEnabled, accountMode: b.accountMode, createdBy: req.auth.user.id,
      });
      await c.audit('guest_link.create', {
        targetType: 'guest_link', targetId: r.link.id,
        details: { eventId: b.eventId, label: r.link.label, guestEnabled: r.link.guestEnabled, accountMode: r.link.accountMode },
      });
      return r;
    });
    res.status(201).json({ guestLink: created.link });
  }));

  // 入口の組み合わせを変える（ゲスト参加・アカウントでの参加。03 §7.1）。URL・期限・回数は変えない
  router.patch('/guest-links/:id', perm('tenant.guest_links'), asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    const b = req.body || {};
    const out = await inTenant(req, async (q, c) => {
      const r = await updateGuestLink(q, linkDeps, c.tenantId, id, { guestEnabled: b.guestEnabled, accountMode: b.accountMode });
      if (!r) throw errors.notFound();
      const { link, before } = r;
      if (before.guestEnabled !== link.guestEnabled || before.accountMode !== link.accountMode) {
        await c.audit('guest_link.update', {
          targetType: 'guest_link', targetId: id,
          details: { guestEnabled: link.guestEnabled, accountMode: link.accountMode, before },
        });
      }
      return link;
    });
    res.json({ guestLink: out });
  }));

  router.delete('/guest-links/:id', perm('tenant.guest_links'), asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    const out = await inTenant(req, async (q, c) => {
      const r = await revokeGuestLink(q, c.tenantId, id);
      if (!r) throw errors.notFound();
      await c.audit('guest_link.revoke', { targetType: 'guest_link', targetId: id, details: { guests: r.guestIds.length } });
      return r;
    });
    if (out.guestIds.length) bus.emit('guests.revoked', { guestIds: out.guestIds });
    res.json({ ok: true, guestsRevoked: out.guestIds.length });
  }));

  // ===== 大会（作成・公開・終了・削除）=====
  router.get('/events', perm('tenant.events'), asyncHandler(async (req, res) => {
    const rows = await inTenant(req, (q) => events.listEvents(q, { programCount: true }));
    // 一覧の行に演目の数も出す（v1 の大会の一覧の「部屋数」と同じ。2026-12-01）
    res.json({ events: rows.map((e) => ({ ...events.publicEvent(e), programCount: e.program_count })) });
  }));

  router.post('/events', perm('tenant.events'), asyncHandler(async (req, res) => {
    const b = req.body || {};
    const out = await inTenant(req, async (q, c) => {
      const r = await events.createEvent(q, {
        tenantId: c.tenantId, slug: b.slug, title: b.title, description: b.description, startsAt: b.startsAt, endsAt: b.endsAt,
        timezone: b.timezone,
      });
      await c.audit('event.create', { targetType: 'event', targetId: r.event.id, details: { slug: r.event.slug, title: r.event.title } });
      return r;
    });
    res.status(201).json({ event: events.publicEvent(out.event), track: { id: out.track.id, slug: out.track.slug, name: out.track.name } });
  }));

  router.patch('/events/:id', perm('tenant.events'), asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    const status = (req.body || {}).status;
    const ev = await inTenant(req, async (q, c) => {
      const r = await events.setEventStatus(q, id, status);
      await c.audit('event.status', { targetType: 'event', targetId: id, details: { status } });
      return r;
    });
    bus.emit('event.changed', { tenantId: req.resource.tenant.id, eventId: id });
    res.json({ event: ev });
  }));

  router.delete('/events/:id', perm('tenant.events'), asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    await inTenant(req, async (q, c) => {
      const r = await events.deleteEvent(q, id);
      await c.audit('event.delete', { targetType: 'event', targetId: id, details: { slug: r.slug, title: r.title } });
    });
    bus.emit('event.deleted', { tenantId: req.resource.tenant.id, eventId: id });
    res.json({ ok: true });
  }));

  // ===== 設定（注意書き・NG 語の方式・画質・振り分け・既定の中継サーバ）=====
  const loadSettings = async (q, tenantId) => {
    const t = (await q('SELECT name, settings FROM tenants WHERE id = $1', [tenantId])).rows[0];
    const servers = (await q(
      `SELECT ms.id, ms.name, ms.status, tm.is_default FROM tenant_media_servers tm JOIN media_servers ms ON ms.id = tm.media_server_id
        ORDER BY ms.name`,
    )).rows;
    // IoT 番号: サーバ管理者がこのテナントに許可した番号（発表者モニターの登録の選択肢。W9）
    const iot = (await q('SELECT iot_number FROM tenant_iot_numbers ORDER BY iot_number')).rows;
    return {
      name: t.name,
      settings: settingsOf(t.settings),
      mediaServers: servers.map((s) => ({ id: s.id, name: s.name, status: s.status, isDefault: s.is_default })),
      iotNumbers: iot.map((x) => x.iot_number),
    };
  };

  router.get('/settings', perm('tenant.settings'), asyncHandler(async (req, res) => {
    res.json(await inTenant(req, (q, c) => loadSettings(q, c.tenantId)));
  }));

  router.patch('/settings', perm('tenant.settings'), asyncHandler(async (req, res) => {
    const b = req.body || {};
    let movedRows = [];
    const out = await inTenant(req, async (q, c) => {
      const cur = (await q('SELECT settings FROM tenants WHERE id = $1 FOR UPDATE', [c.tenantId])).rows[0];
      const next = mergeSettings(cur.settings, b, { scope: 'tenant' });
      await q('UPDATE tenants SET settings = $2 WHERE id = $1', [c.tenantId, JSON.stringify(next)]);
      if ('defaultMediaServerId' in b) {
        const id = b.defaultMediaServerId;
        if (typeof id !== 'string' || !UUID_RE.test(id)) throw errors.validation({ defaultMediaServerId: 'ID' });
        const allowed = await q('SELECT 1 FROM tenant_media_servers WHERE media_server_id = $1', [id]);
        if (!allowed.rowCount) throw errors.validation({ defaultMediaServerId: 'このテナントで使えるサーバを選んでください' });
        await q('UPDATE tenant_media_servers SET is_default = false WHERE is_default AND media_server_id <> $1', [id]);
        await q('UPDATE tenant_media_servers SET is_default = true WHERE media_server_id = $1', [id]);
        // テナントの既定に従っているトラック（自分の中継サーバも、大会の既定も無い）の演目も、一緒に移る（07 §4）
        movedRows = await events.alignProgramServers(q, { tenantId: c.tenantId });
      }
      await c.audit('tenant.settings', { targetType: 'tenant', targetId: c.tenantId, details: { keys: Object.keys(b), ...(movedRows.length ? { movedPrograms: movedRows.length } : {}) } });
      // 一般参加者への映像の公開を変えた: テナントのトラックを見ている画面へ実効の値を知らせる（07 §17）
      return { settings: await loadSettings(q, c.tenantId), movedRows, video: 'viewerVideo' in b ? await events.viewerVideoOfTracks(q) : null };
    });
    const mv = createProgramMoves(deps).after(out.movedRows, { tenantId: req.resource.tenant.id });
    if (out.video) createNotify(bus).viewerVideo(out.video);
    res.json(mv.moved ? { ...out.settings, moved: mv.moved, cut: mv.cut } : out.settings);
  }));

  // ===== テナント共通の NG 語 =====
  router.get('/ng-words', perm('tenant.settings'), asyncHandler(async (req, res) => {
    res.json({ ngWords: await inTenant(req, (q) => ngWords.listNgWords(q, null)) });
  }));

  router.post('/ng-words', perm('tenant.settings'), asyncHandler(async (req, res) => {
    const r = await inTenant(req, async (q, c) => {
      const out = await ngWords.addNgWord(q, { tenantId: c.tenantId, word: (req.body || {}).word, createdBy: req.auth.user.id });
      if (out.created) await c.audit('ng_word.add', { targetType: 'ng_word', targetId: out.id, details: { scope: 'tenant' } });
      return out;
    });
    res.status(r.created ? 201 : 200).json({ ngWord: { id: r.id, word: r.word } });
  }));

  router.delete('/ng-words/:id', perm('tenant.settings'), asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    await inTenant(req, async (q, c) => {
      await ngWords.deleteNgWord(q, { id });
      await c.audit('ng_word.remove', { targetType: 'ng_word', targetId: id, details: { scope: 'tenant' } });
    });
    res.json({ ok: true });
  }));

  return router;
}

module.exports = tenantAdminRoutes;
