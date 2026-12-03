'use strict';

// Socket: 演目のコメント（入室・投稿・本人の編集削除・リアクション）とモデレーター画面の入室。
// 仕様: doc/v2/06_api_realtime.md §4.3・§4.4、04_roles_permissions.md §4.3・§4.5
//   program:join {programId}            event.view。応答に演目・投影・直近のコメント・自分のリアクション・自分の投稿者の鍵（大会ごと）
//   program:leave {programId}
//   comment:create {programId, body}     event.participate（受付中の演目）。投稿者と名前はセッションから決める
//   comment:edit {commentId, body}       本人（event.participate。受付終了の演目でも可＝ v1 と同じ）
//   comment:delete {commentId}           本人（同上）
//   reaction:toggle {commentId, type}    event.participate（受付終了の演目でも可＝ v1 と同じ。大会が終了・下書きなら不可）
//   moderation:join {eventId}            event.moderate（mod:event:{id} へ）
//   投稿は主体ごとに v1 と同じ間引き（5 件まで続けて、以後 1 秒に 1 件）。リアクションは 1 秒に 10 回まで（連打の備え）。
//   自分のコメントの編集・削除（合わせて、投稿と同じ値）と program:join（30 回まで続けて、以後 1 秒に 5 回）も間引く。
//   間引きはどれも、DB を読む解決（resolve）より前に数える（ctx.throttle。主体は接続の最初の主体）。2026-12-01 の点検:
//   解決の後に数えていたので、無い ID・見られない ID を流し続ければ、間引きに当たらずに ltcs_system の接続を使い続けられた。
//   そのため、通らなかった操作（見つからない・受付終了など）も回数に入る。

const { ApiError, errors } = require('../http/errors');
const comments = require('../domain/comments');
const { publicProjection } = require('../domain/projection');
const { programView } = require('../domain/events');
const { effectiveCommentAuthorId } = require('../domain/tenants');
const { rooms } = require('./rooms');

/** 主体 → 投稿者 */
function actorOf(principal) {
  if (principal.kind === 'user') return { kind: 'user', userId: principal.userId };
  if (principal.kind === 'guest') return { kind: 'guest', guestId: principal.guestId };
  throw errors.forbidden();
}

/** 演目の受付状態を外したリソース（受付終了の演目でもよい操作の判定に使う）。 */
const withoutProgram = ({ tenant, event, track }) => ({ tenant, event, track });

const PROGRAM_CLOSED = () => new ApiError(403, 'PROGRAM_CLOSED', 'この演目のコメントの受付は終了しました');

module.exports = function registerComments(ctx, socket) {
  const { handle, allow, can, need, inTenant, authorKey, notify, resolve } = ctx;

  /** 投稿できる主体（受付終了なら PROGRAM_CLOSED）。 */
  function participant(res) {
    const d = ctx.can(socket, 'event.participate', res);
    if (d) return allow(socket, 'event.participate', res);
    if (res.program && res.program.status !== 'open' && can(socket, 'event.participate', withoutProgram(res))) throw PROGRAM_CLOSED();
    return allow(socket, 'event.participate', res); // 理由（404・403・大会の状態）をそのまま返す
  }

  /** 本人の鍵（受付終了の演目でもリアクション・編集できる主体）。無ければ null。 */
  function selfActor(res) {
    const d = ctx.can(socket, 'event.participate', withoutProgram(res))
      ? allow(socket, 'event.participate', withoutProgram(res))
      : null;
    return d ? actorOf(d) : null;
  }

  /** 投稿者の ID を視聴の一覧に出すか（大会の実効の値） */
  async function showAuthorIdOf(q, eventId) {
    const r = await q('SELECT e.settings AS es, t.settings AS ts FROM events e JOIN tenants t ON t.id = e.tenant_id WHERE e.id = $1', [eventId]);
    return r.rowCount ? effectiveCommentAuthorId(r.rows[0].es, r.rows[0].ts) : false;
  }

  handle(socket, 'program:join', async (p) => {
    ctx.throttle(socket, ctx.joinBuckets);
    const res = await need(resolve.byProgramId(p.programId));
    const viewer = allow(socket, 'event.view', res);
    ctx.join(socket, 'program', rooms.program(res.program.id), {
      id: res.program.id, eventId: res.event.id, perm: 'event.view', resource: res,
    });
    const self = selfActor(res);
    const selfKey = self ? comments.actorKeyOf(self) : null;
    const out = await inTenant(res.tenant.id, viewer, async (q) => {
      const row = (await q('SELECT * FROM programs WHERE id = $1', [res.program.id])).rows[0];
      if (!row) throw errors.notFound();
      const list = await comments.listComments(q, row.id, { limit: p.limit });
      return {
        program: programView(row, ctx.live),
        projection: await publicProjection(q, row.id, row.projection),
        comments: list.map((x) => comments.publicComment(x.row, x.reactions, authorKey)),
        myReactions: await comments.myReactions(q, list.map((x) => x.row.id), selfKey),
        // 投稿者の ID（大会ごとの短い ID）を、名前の横に出すか（大会 → テナントの設定。09 §7.14）
        showAuthorId: await showAuthorIdOf(q, res.event.id),
      };
    });
    // canPost: 投稿できるか（演目の受付が終了なら否）。canReact: リアクション・自分のコメントの編集削除ができるか
    // （受付が終了しても可。v1 と同じ。06 §4.3・04 §4.5。2026-12-01 の点検で、画面が canPost で判定していたのを分けた）
    return {
      ...out,
      me: {
        // 本人の鍵は、この演目の大会の鍵（コメントの author と同じ入力で作る。鍵は大会ごと。2026-12-01 の点検）
        author: selfKey ? authorKey(res.event.id, selfKey) : null,
        canPost: can(socket, 'event.participate', res),
        canReact: can(socket, 'event.participate', withoutProgram(res)),
      },
    };
  });

  handle(socket, 'program:leave', async (p) => ({ left: ctx.leave(socket, 'program', typeof p.programId === 'string' ? p.programId : null) }));

  handle(socket, 'comment:create', async (p) => {
    ctx.throttle(socket, ctx.postBuckets);
    const res = await need(resolve.byProgramId(p.programId));
    const principal = participant(res);
    const actor = actorOf(principal);
    const row = await inTenant(res.tenant.id, principal, (q) => comments.createComment(q, {
      tenantId: res.tenant.id, eventId: res.event.id, programId: res.program.id, actor, body: p.body,
    }));
    const comment = comments.publicComment(row, {}, authorKey);
    notify.commentNew(res.event.id, comment);
    return { comment };
  });

  /** 本人の操作（受付終了でも可）。投稿者が別の主体なら 403。 */
  async function asAuthor(commentId) {
    const res = await need(resolve.byCommentId(commentId));
    const principal = allow(socket, 'event.participate', withoutProgram(res), (pr) => (
      pr.kind === 'user' ? res.comment.authorUserId === pr.userId : res.comment.authorGuestId === pr.guestId
    ));
    return { res, principal, actor: actorOf(principal) };
  }

  handle(socket, 'comment:edit', async (p) => {
    ctx.throttle(socket, ctx.editBuckets);
    const { res, principal, actor } = await asAuthor(p.commentId);
    const out = await inTenant(res.tenant.id, principal, async (q) => {
      const row = await comments.editOwnComment(q, { commentId: res.comment.id, actor, body: p.body });
      const counts = (await comments.reactionCounts(q, [row.id])).get(row.id) || {};
      return comments.publicComment(row, counts, authorKey);
    });
    notify.commentUpdate(res.event.id, out);
    return { comment: out };
  });

  handle(socket, 'comment:delete', async (p) => {
    ctx.throttle(socket, ctx.editBuckets);
    const { res, principal, actor } = await asAuthor(p.commentId);
    const r = await inTenant(res.tenant.id, principal, (q) => comments.deleteOwnComment(q, { commentId: res.comment.id, actor }));
    notify.commentRemoved(res.event.id, res.program.id, res.comment.id);
    notify.projection(res.event.id, res.program.id, r.projection);
    return { commentId: res.comment.id };
  });

  handle(socket, 'reaction:toggle', async (p) => {
    ctx.throttle(socket, ctx.reactionBuckets);
    const res = await need(resolve.byCommentId(p.commentId));
    const principal = allow(socket, 'event.participate', withoutProgram(res));
    if (res.comment.status !== 'visible') throw errors.notFound();
    const actorKey = comments.actorKeyOf(actorOf(principal));
    const r = await inTenant(res.tenant.id, principal, (q) => comments.toggleReaction(q, {
      tenantId: res.tenant.id, commentId: res.comment.id, actorKey, type: p.type,
    }));
    notify.reactions(res.event.id, res.program.id, r.row.id, r.reactions);
    // 付けたときだけ、会場モニターへもう一度流す（間引きは reflow。間引かれてもリアクションは成立している）
    if (r.added) {
      ctx.reflow.onReactionAdded(socket, {
        tenantId: res.tenant.id, comment: comments.publicComment(r.row, r.reactions, authorKey), actorKey, type: r.type,
      });
    }
    return { added: r.added, type: r.type, reactions: r.reactions };
  });

  handle(socket, 'moderation:join', async (p) => {
    const res = await need(resolve.byEventId(p.eventId));
    allow(socket, 'event.moderate', res);
    ctx.join(socket, 'moderation', rooms.moderation(res.event.id), {
      id: res.event.id, eventId: res.event.id, perm: 'event.moderate', resource: res,
    });
    return { eventId: res.event.id };
  });
};
