'use strict';

// Socket: 会場コントロール（Stream Deck を含む）だけの操作。仕様: doc/v2/06_api_realtime.md §4.3・§4.4、
//   v1 の doc/02_design/room_order_memo_spec.md・deck_controller_spec.md（コントロールキーは廃止し event.operate で判定）
//   control:join {trackId}                          ctl:track:{id} へ入れ、応答でそのトラックの運用メモを返す
//   control:top-comments {programId, n}              リアクションの多い表示中のコメント（Stream Deck の「今の一番」）
//   control:projection {programId, kind, …}          投影（pin・list・none）。モデレーター画面の投影と同じ処理
//   control:flow {commentId}                         表示中のコメントを会場モニターへもう一度流す
//   programs:reorder {trackId, orderIds}             トラックの中の並び替え（結果は event:{id} の全員へ programs:order）
//   program:set-memo {programId, memo}               運用メモ（ctl:track:{id} だけへ program:memo）
//   運用メモは、大会を見る人向けの知らせ（program:update・track:on-air・大会ページの API）には決して載せない。

const { errors } = require('../http/errors');
const operate = require('../domain/operate');
const comments = require('../domain/comments');
const { setProjection } = require('../domain/projection');
const { rooms, send } = require('./rooms');

module.exports = function registerControl(ctx, socket) {
  const { handle, allow, need, inTenant, resolve, bus, notify, authorKey } = ctx;

  async function operateOn(promise) {
    const res = await need(promise);
    return { res, principal: allow(socket, 'event.operate', res) };
  }

  handle(socket, 'control:join', async (p) => {
    const { res, principal } = await operateOn(resolve.byTrackId(p.trackId));
    ctx.join(socket, 'control', rooms.control(res.track.id), {
      id: res.track.id, eventId: res.event.id, perm: 'event.operate', resource: res,
    });
    const memos = await inTenant(res.tenant.id, principal, (q) => operate.memosOf(q, res.track.id));
    return { trackId: res.track.id, memos };
  });

  handle(socket, 'control:top-comments', async (p) => {
    const { res, principal } = await operateOn(resolve.byProgramId(p.programId));
    const list = await inTenant(res.tenant.id, principal, (q) => comments.topComments(q, res.program.id, p.n));
    return { comments: list };
  });

  handle(socket, 'control:projection', async (p) => {
    const { res, principal } = await operateOn(resolve.byProgramId(p.programId));
    const projection = await inTenant(res.tenant.id, principal, (q) => setProjection(q, res.program.id, p));
    notify.projection(res.event.id, res.program.id, projection);
    return { projection };
  });

  handle(socket, 'control:flow', async (p) => {
    const { res, principal } = await operateOn(resolve.byCommentId(p.commentId));
    const comment = await inTenant(res.tenant.id, principal, async (q) => {
      const got = await comments.getComment(q, res.comment.id);
      if (!got) throw errors.notFound();
      if (got.row.status !== 'visible') throw errors.conflict('非表示のコメントは流せません');
      return comments.publicComment(got.row, got.reactions, authorKey);
    });
    notify.flow(comment);
    return {};
  });

  handle(socket, 'programs:reorder', async (p) => {
    const { res, principal } = await operateOn(resolve.byTrackId(p.trackId));
    const order = await inTenant(res.tenant.id, principal, (q) => operate.reorderPrograms(q, { trackId: res.track.id, orderIds: p.orderIds }));
    send(bus, rooms.event(res.event.id), 'programs:order', { trackId: res.track.id, order });
    return { trackId: res.track.id, order };
  });

  handle(socket, 'program:set-memo', async (p) => {
    const { res, principal } = await operateOn(resolve.byProgramId(p.programId));
    const row = await inTenant(res.tenant.id, principal, (q) => operate.setMemo(q, { programId: res.program.id, memo: p.memo }));
    send(bus, rooms.control(row.track_id), 'program:memo', { programId: row.id, memo: row.control_memo });
    return { programId: row.id, memo: row.control_memo };
  });
};
