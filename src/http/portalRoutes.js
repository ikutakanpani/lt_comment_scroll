'use strict';

// /api/t/{tenant}: テナントのホーム（ポータル）。仕様: doc/v2/06_api_realtime.md §2.3、01 §4.12
//   GET /api/t/{tenant}              テナントと自分のロール・テナント単位の権限（テナント管理者には承認待ちの件数）
//   GET /api/t/{tenant}/events       見られる大会（開催中・今後・過去）。下書きは見られる人にだけ
//   GET /api/t/{tenant}/my-programs  自分が発表者の演目（発表ページへの導線）

const express = require('express');
const { asyncHandler } = require('./errors');
const { withTenant } = require('../db/context');
const { IDS, PERMISSIONS } = require('../authz/permissions');
const members = require('../domain/members');
const events = require('../domain/events');

function portalRoutes(deps) {
  const { pools, authz } = deps;
  const router = express.Router({ mergeParams: true });
  const perm = (id) => authz.requirePermission(id);
  const inTenant = (req, fn) => withTenant(pools.app, { tenantId: req.resource.tenant.id, userId: req.auth.user.id }, fn);

  router.get('/', perm('tenant.view'), asyncHandler(async (req, res) => {
    const t = req.resource.tenant;
    const p = req.principal;
    const permissions = IDS.filter((id) => PERMISSIONS[id].scope === 'tenant' && authz.can(p, id, req.resource));
    const roles = p.roles.filter((r) => r.tenantId === t.id).map((r) => ({ role: r.role, eventId: r.eventId, programId: r.programId }));
    const out = { tenant: { slug: t.slug, name: t.name }, roles, permissions };
    if (permissions.includes('tenant.members')) out.pendingCount = await inTenant(req, (q) => members.pendingCount(q));
    res.json(out);
  }));

  router.get('/events', perm('tenant.view'), asyncHandler(async (req, res) => {
    const t = req.resource.tenant;
    const rows = await inTenant(req, (q) => events.listEvents(q));
    const now = Date.now();
    const groups = { current: [], upcoming: [], past: [] };
    for (const e of rows) {
      if (!authz.can(req.principal, 'event.view', { tenant: t, event: { id: e.id, status: e.status } })) continue;
      const item = { ...events.publicEvent(e), url: `/t/${t.slug}/${e.slug}` };
      // 過去 = 終了にした大会と、終わりの日時を過ぎた大会（09 §2.6: 開催中は「公開中で開始〜終了の間、または日時未設定」）
      if (e.status === 'archived' || (e.ends_at && new Date(e.ends_at).getTime() <= now)) groups.past.push(item);
      else if (e.status === 'draft' || (e.starts_at && new Date(e.starts_at).getTime() > now)) groups.upcoming.push(item);
      else groups.current.push(item);
    }
    groups.upcoming.reverse(); // 近い順
    res.json(groups);
  }));

  router.get('/my-programs', perm('tenant.view'), asyncHandler(async (req, res) => {
    const t = req.resource.tenant;
    const rows = await inTenant(req, (q) => q(
      `SELECT p.id, p.title, p.status, p.scheduled_at, p.duration_min, e.slug AS event_slug, e.title AS event_title, e.status AS event_status,
              tr.slug AS track_slug, tr.name AS track_name, (tr.on_air_program_id = p.id) AS on_air,
              p.presenter_edit, e.settings AS event_settings, t.settings AS tenant_settings
         FROM role_assignments r JOIN programs p ON p.id = r.program_id JOIN events e ON e.id = p.event_id JOIN tracks tr ON tr.id = p.track_id
              JOIN tenants t ON t.id = p.tenant_id
        WHERE r.role = 'presenter' AND r.user_id = $1
          AND e.status <> 'archived' -- 終了した大会の演目は出さない（発表できず「待機」のまま残り続けるため）
        ORDER BY p.scheduled_at NULLS LAST, e.created_at DESC, p.sort_order`,
      [req.auth.user.id],
    ));
    res.json({
      programs: rows.rows.map((x) => ({
        id: x.id, title: x.title, status: x.status, scheduledAt: x.scheduled_at, durationMin: x.duration_min, onAir: !!x.on_air,
        event: { slug: x.event_slug, title: x.event_title, status: x.event_status },
        track: { slug: x.track_slug, name: x.track_name },
        presentUrl: `/t/${t.slug}/${x.event_slug}/p/${x.id}/present`,
        // 発表者が題名・説明を発表ページから編集できるか（設定の実効の値。終了した大会はここに出ない。04 §4.6）
        editable: events.effectivePresenterEdit(x.presenter_edit, x.event_settings, x.tenant_settings),
      })),
    });
  }));

  return router;
}

module.exports = portalRoutes;
