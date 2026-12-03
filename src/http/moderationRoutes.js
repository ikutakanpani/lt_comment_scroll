'use strict';

// /api/t/{tenant}/e/{event}/*: コメントの閲覧・モデレーション・投影・もう一度流す・PIP の画像。
// 仕様: doc/v2/06_api_realtime.md §2.5、04 §4.3（モデレーション・進行はトラック単位で判定）
//   GET    /programs/{id}/comments          event.view（表示中だけ・直近 200 件。?limit= で 500 件まで）
//   GET    /programs/{id}/comments?all=1    event.moderate（非表示を含む直近 2000 件・投影の状態・投稿者の情報 authors）
//   GET    /comments/{id}/author            event.moderate（コメント 1 件の投稿者の情報。新着の分を画面が引く）
//     投稿者の情報: 種類（アカウント・ゲスト）とメールアドレス。メールは、テナント管理者（tenant.members）には全部、
//     大会管理者・スタッフには一部を伏せて返す（メンバーを選ぶ画面と同じ線引き。09 §7.14）
//   POST   /comments/{id}/hide・/unhide     event.moderate（記録）
//   DELETE /comments/{id}                   event.moderate（記録）
//   POST   /programs/{id}/projection        event.operate（{kind: pin|list|none, …}）
//   POST   /comments/{id}/flow              event.operate（会場モニターへもう一度流す）
//   GET    /tr/{track}/overlay.webp         event.view（トラックの PIP の画像。?v= は版。同じ版の再取得は 304）
//   画面への配信は realtime/notify.js（bus 経由）。

const express = require('express');
const { asyncHandler, errors } = require('./errors');
const { withTenant } = require('../db/context');
const { record, actors } = require('../services/audit');
const comments = require('../domain/comments');
const { setProjection, currentProjection } = require('../domain/projection');
const { createNotify } = require('../realtime/notify');
const { maskEmail } = require('../domain/members');

function moderationRoutes(deps) {
  const { pools, bus, authz, cipher, overlayImages } = deps;
  const router = express.Router({ mergeParams: true });
  const notify = createNotify(bus);
  const authorKey = comments.authorKeyFor(cipher);

  const byProgram = (req) => authz.resolver.program(req.params.tenant, req.params.event, req.params.programId);
  const byComment = (req) => authz.resolver.comment(req.params.tenant, req.params.event, req.params.commentId);
  const perm = (id, resolver) => authz.requirePermission(id, resolver);

  const inTenant = (req, fn) => {
    const tenantId = req.resource.tenant.id;
    const user = req.principal.kind === 'user' ? req.auth.user : null;
    return withTenant(pools.app, { tenantId, userId: user ? user.id : null }, (q) => fn(q, {
      tenantId,
      audit: (action, extra = {}) => record(q, { tenantId, actor: actors.user(user), action, ip: req.ip, ...extra }),
    }));
  };

  /** 投稿者の情報を、見る人の権限に合わせた形にする（Map → {鍵: {kind, email, emailVerified, emailMasked}}） */
  const authorsView = (req, map) => {
    const full = authz.can(req.principal, 'tenant.members', req.resource);
    return Object.fromEntries([...map].map(([key, a]) => [key, {
      kind: a.kind,
      email: a.email ? (full ? a.email : maskEmail(a.email)) : null,
      emailVerified: a.emailVerified,
      emailMasked: !!a.email && !full,
    }]));
  };

  const actorKeyOfPrincipal = (p) => (p.kind === 'user' ? `u:${p.userId}` : p.kind === 'guest' ? `g:${p.guestId}` : null);

  // ===== コメントの一覧 =====
  router.get('/programs/:programId/comments', (req, res, next) => {
    const all = req.query.all === '1' || req.query.all === 'true';
    return perm(all ? 'event.moderate' : 'event.view', byProgram)(req, res, next);
  }, asyncHandler(async (req, res) => {
    const all = req.query.all === '1' || req.query.all === 'true';
    const programId = req.resource.program.id;
    const selfKey = all ? null : actorKeyOfPrincipal(req.principal);
    const out = await inTenant(req, async (q) => {
      const list = await comments.listComments(q, programId, { all, limit: req.query.limit });
      return {
        comments: list.map((x) => comments.publicComment(x.row, x.reactions, authorKey)),
        projection: await currentProjection(q, programId),
        ...(all
          ? { authors: authorsView(req, await comments.commentAuthors(q, { programId }, authorKey)) }
          : { myReactions: await comments.myReactions(q, list.map((x) => x.row.id), selfKey) }),
      };
    });
    // 本人の鍵は、この大会の鍵（コメントの author・program:join の me.author と同じ入力。鍵は大会ごと。2026-12-01 の点検）
    if (!all) out.me = { author: selfKey ? authorKey(req.resource.event.id, selfKey) : null };
    res.json(out);
  }));

  router.get('/comments/:commentId/author', perm('event.moderate', byComment), asyncHandler(async (req, res) => {
    const map = await inTenant(req, (q) => comments.commentAuthors(q, { commentId: req.resource.comment.id }, authorKey));
    const [entry] = Object.entries(authorsView(req, map));
    res.json({ author: entry ? { key: entry[0], ...entry[1] } : null });
  }));

  // ===== モデレーション =====
  const setStatus = (status) => asyncHandler(async (req, res) => {
    const r = await inTenant(req, async (q, c) => {
      const out = await comments.setCommentStatus(q, { commentId: req.resource.comment.id, status });
      if (out.changed) {
        await c.audit(status === 'hidden' ? 'comment.hide' : 'comment.unhide', {
          targetType: 'comment', targetId: out.row.id, details: { programId: out.row.program_id },
        });
      }
      const counts = (await comments.reactionCounts(q, [out.row.id])).get(out.row.id) || {};
      return { ...out, comment: comments.publicComment(out.row, counts, authorKey) };
    });
    if (r.changed) {
      const eventId = req.resource.event.id;
      if (status === 'hidden') notify.commentHidden(eventId, r.comment);
      else notify.commentUpdate(eventId, r.comment);
      notify.projection(req.resource.event.id, r.comment.programId, r.projection);
    }
    res.json({ comment: r.comment, changed: r.changed });
  });
  router.post('/comments/:commentId/hide', perm('event.moderate', byComment), setStatus('hidden'));
  router.post('/comments/:commentId/unhide', perm('event.moderate', byComment), setStatus('visible'));

  router.delete('/comments/:commentId', perm('event.moderate', byComment), asyncHandler(async (req, res) => {
    const r = await inTenant(req, async (q, c) => {
      const out = await comments.removeComment(q, { commentId: req.resource.comment.id });
      await c.audit('comment.delete', {
        targetType: 'comment', targetId: out.row.id, details: { programId: out.row.program_id, status: out.row.status },
      });
      return out;
    });
    notify.commentRemoved(req.resource.event.id, r.row.program_id, r.row.id);
    notify.projection(req.resource.event.id, r.row.program_id, r.projection);
    res.json({ ok: true });
  }));

  // ===== 投影・もう一度流す =====
  router.post('/programs/:programId/projection', perm('event.operate', byProgram), asyncHandler(async (req, res) => {
    const projection = await inTenant(req, (q) => setProjection(q, req.resource.program.id, req.body || {}));
    notify.projection(req.resource.event.id, req.resource.program.id, projection);
    res.json({ projection });
  }));

  router.post('/comments/:commentId/flow', perm('event.operate', byComment), asyncHandler(async (req, res) => {
    const comment = await inTenant(req, async (q) => {
      const got = await comments.getComment(q, req.resource.comment.id);
      if (!got) throw errors.notFound();
      if (got.row.status !== 'visible') throw errors.conflict('非表示のコメントは流せません');
      return comments.publicComment(got.row, got.reactions, authorKey);
    });
    notify.flow(comment);
    res.json({ ok: true });
  }));

  // ===== PIP の画像 =====
  router.get('/tr/:track/overlay.webp', perm('event.view'), asyncHandler(async (req, res) => {
    // 送出元のデバイスが有効のときだけ出す（無効にしたデバイスの前の画像を配らない。2026-12-01 の点検の指摘）
    const t = await inTenant(req, async (q) => (await q(
      `SELECT tr.overlay_device_id FROM tracks tr
         JOIN devices d ON d.id = tr.overlay_device_id AND d.kind = 'overlay' AND d.status = 'active'
        WHERE tr.id = $1`,
      [req.resource.track.id],
    )).rows[0]);
    const image = t && t.overlay_device_id ? overlayImages.get(t.overlay_device_id) : null;
    if (!image) throw errors.notFound();
    res.type('image/webp');
    res.set('ETag', `"ov-${image.version}"`);
    res.set('Cache-Control', 'private, max-age=0');
    res.send(image.buf);
  }));

  return router;
}

module.exports = moderationRoutes;
