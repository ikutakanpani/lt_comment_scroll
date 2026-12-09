'use strict';

// 画面への知らせ（コメント・リアクション・投影・演目）。HTTP のルートと Socket の処理の両方から使う。
// 仕様: doc/v2/06_api_realtime.md §4.4
//   program:{id}       … コメントを見る人。非表示にしたコメントは comment:remove（見えなくなる）
//   mod:event:{id}     … モデレーター画面。非表示にしたコメントは comment:update（status: 'hidden'）で届く
//   再表示（非表示を戻す）は、両方へ comment:update（status: 'visible'）。持っていない画面は時刻の順に入れ直す。
//   comment:new は新しい投稿だけ（流れるコメントは comment:new と comment:reflow だけを流す）。
//   projection:update は演目のルームとモデレーター画面の両方へ（モデレーター画面は演目のルームに入らない。
//   入ると、非表示の comment:remove と comment:update の両方が届いて食い違うため）。

const { rooms, send } = require('./rooms');

/** @param {import('node:events').EventEmitter} bus */
function createNotify(bus) {
  const both = (eventId, programId) => [rooms.program(programId), rooms.moderation(eventId)];
  return {
    commentNew(eventId, comment) {
      send(bus, both(eventId, comment.programId), 'comment:new', comment);
    },
    /** 表示中のコメントの変化（本人の編集・再表示） */
    commentUpdate(eventId, comment) {
      send(bus, both(eventId, comment.programId), 'comment:update', comment);
    },
    commentHidden(eventId, comment) {
      send(bus, rooms.program(comment.programId), 'comment:remove', { commentId: comment.id, programId: comment.programId });
      send(bus, rooms.moderation(eventId), 'comment:update', comment);
    },
    commentRemoved(eventId, programId, commentId) {
      send(bus, both(eventId, programId), 'comment:remove', { commentId, programId });
    },
    reactions(eventId, programId, commentId, reactions) {
      send(bus, both(eventId, programId), 'comment:reactions', { commentId, programId, reactions });
    },
    /** 投影の変化（undefined なら変わっていないので送らない）。モデレーター画面にも送る（演目のルームには入らないため） */
    projection(eventId, programId, projection) {
      if (projection !== undefined) send(bus, both(eventId, programId), 'projection:update', { programId, projection });
    },
    /** モデレーター・会場コントロールの「流す」（間引かない） */
    flow(comment) {
      send(bus, rooms.program(comment.programId), 'comment:reflow', { programId: comment.programId, cause: 'moderator', types: [], comment });
    },
    /** 演目の状態（入力ソース・PIP の表示・受付・配信中など）の変化 */
    programUpdate(eventId, program) {
      send(bus, rooms.event(eventId), 'program:update', program);
    },
    programRemoved(eventId, programId) {
      send(bus, [rooms.event(eventId), rooms.program(programId)], 'program:removed', { programId });
    },
    /**
     * 一般参加者への映像の公開（実効の値）が変わった（テナント・大会・トラックの設定）。トラックを見ている画面へ。
     * 画面は視聴のトークンを取り直す（OFF なら一般参加者は断られて映像を止める。運営・機器はそのまま）
     * @param {Map<string, boolean>} byTrack トラックの ID → 実効の値
     */
    viewerVideo(byTrack) {
      for (const [trackId, viewerVideo] of byTrack) send(bus, rooms.track(trackId), 'track:viewer-video', { trackId, viewerVideo });
    },
    /** 演者映像の状態（domain/camera.js の cameraView）が変わった。トラックを見ている画面へ（14 §12） */
    camera(view) {
      send(bus, rooms.track(view.trackId), 'camera:update', view);
    },
    /** 演者映像の配信の状態だけが変わった（映像が届き始めた・止まった）。stopped: カメラ入力を自分で止めた（14 §7.1） */
    cameraLive(trackId, live, stopped = false) {
      send(bus, rooms.track(trackId), 'camera:live', { trackId, live: !!live, stopped: !!stopped });
    },
  };
}

module.exports = { createNotify };
