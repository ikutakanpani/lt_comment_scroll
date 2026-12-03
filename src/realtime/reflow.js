'use strict';

// リアクションでのコメントの再表示（会場モニターの流れるコメントへ、もう一度流す）。
// 仕様: v1 の詳細設計 8.8、doc/v2/06_api_realtime.md §4.1（間引きは v1 と同じ。主体の単位が利用者・ゲストになる）
//
// 参加者がリアクションを「付けた」とき（取消では流さない）、comment:reflow（cause: 'reaction'）を program:{id} へ配信する。
// 参加者の操作で会場の画面を動かす経路になるため、次の順で再表示を間引く（リアクションの記録・件数の配信は
// 呼び出し側で常に行い、ここで止めるのは再表示だけ）:
//   1. 同じ（コメント×主体×種類）は repeatTtlMs の間 1 回だけ（取消→付け直しの連打対策）
//   2. 接続（Socket）ごとのトークンバケット
//   3. 同じコメントは windowMs ごとにまとめる（1 件目はすぐ、窓の中の追加分は種類をまとめて 1 回）
//   4. 演目ごとのトークンバケット（使い切った分は捨てず 3 の保留へ戻し、次の窓で試す）
// v2 では主体がログイン・ゲストのセッションで決まるので、1 は v1（自己申告の authorId）より強く効く。
// モデレーター・会場コントロールの「流す」（cause: 'moderator'）は間引かない（realtime/notify.js）。
// 状態はメモリだけ（再起動で消えても、次のリアクションからふつうに動く）。

const { take } = require('./buckets');
const { rooms } = require('./rooms');
const { REACTION_TYPES } = require('../domain/comments');

const DEFAULTS = Object.freeze({
  enabled: true,
  windowMs: 5000,
  repeatTtlMs: 10 * 60 * 1000,
  socketBurst: 5,
  socketPerSec: 0.5,
  programBurst: 8,
  programPerSec: 2,
});

/**
 * @param {{ emit: (to: string, event: string, payload: object) => void,
 *           load: (tenantId: string, commentId: string) => Promise<object|null>,
 *           log?: Console, opts?: Partial<typeof DEFAULTS> }} deps
 *   emit: Socket.IO へ配信する。load: 表示中のコメントの画面へ送る形（リアクションの件数込み）。無い・非表示は null。
 */
function createReflow({ emit, load, log = console, opts = {} }) {
  const o = { ...DEFAULTS, ...opts };
  const seen = new Map(); //            `${commentId}|${actorKey}|${type}` → 最後に契機として採った時刻
  const windows = new Map(); //         commentId → { tenantId, programId, pending: Set<type>, timer }
  const programBuckets = new Map(); //  programId → { tokens, last }
  let stopped = false;

  const orderTypes = (set) => REACTION_TYPES.filter((t) => set.has(t)); // 表示の順を安定させる

  // 規則 4 を通して配信する。演目の上限に掛かったら false（呼び出し側が保留へ戻す）。
  function fire(comment, types) {
    const live = types.filter((t) => (comment.reactions[t] || 0) > 0); // 窓の間に取り消された種類は流さない
    if (!live.length) return true;
    const now = Date.now();
    let b = programBuckets.get(comment.programId);
    if (!b) {
      b = { tokens: o.programBurst, last: now };
      programBuckets.set(comment.programId, b);
    }
    if (!take(b, o.programBurst, o.programPerSec, now)) return false;
    emit(rooms.program(comment.programId), 'comment:reflow', { programId: comment.programId, cause: 'reaction', types: live, comment });
    return true;
  }

  function arm(commentId, entry) {
    if (stopped) return;
    entry.timer = setTimeout(() => {
      flush(commentId).catch((e) => {
        windows.delete(commentId);
        log.error(`[reflow] ${e.message}`);
      });
    }, o.windowMs);
    if (entry.timer.unref) entry.timer.unref();
  }

  // 集約の窓の終わり。窓の中で付いた分があればまとめて 1 回配信し、次の窓を開く。無ければ集約を終える。
  async function flush(commentId) {
    const entry = windows.get(commentId);
    if (!entry || stopped) return;
    if (!entry.pending.size) {
      windows.delete(commentId);
      return;
    }
    const comment = await load(entry.tenantId, commentId);
    if (!comment || stopped) {
      windows.delete(commentId);
      return;
    }
    const types = orderTypes(entry.pending);
    entry.pending.clear();
    if (!fire(comment, types)) types.forEach((t) => entry.pending.add(t));
    arm(commentId, entry);
  }

  function sweep(now) {
    if (seen.size > 2000) for (const [k, t] of seen) if (now - t > o.repeatTtlMs) seen.delete(k);
    if (programBuckets.size > 500) for (const [k, b] of programBuckets) if (now - b.last > 600000) programBuckets.delete(k);
  }

  /**
   * リアクションが「付いた」ときに呼ぶ。
   * @param {import('socket.io').Socket} socket
   * @param {{ tenantId: string, comment: object, actorKey: string, type: string }} e comment は画面へ送る形（件数込み）
   */
  function onReactionAdded(socket, { tenantId, comment, actorKey, type }) {
    if (!o.enabled || stopped || !comment || comment.status !== 'visible') return;
    const now = Date.now();
    sweep(now);
    // 規則 1: 同じ主体の同じリアクションは、一定時間、再表示の契機にしない
    const key = `${comment.id}|${actorKey}|${type}`;
    const last = seen.get(key);
    if (last !== undefined && now - last < o.repeatTtlMs) return;
    // 規則 2: 接続ごとの上限
    if (!socket.data.reflowBucket) socket.data.reflowBucket = { tokens: o.socketBurst, last: now };
    if (!take(socket.data.reflowBucket, o.socketBurst, o.socketPerSec, now)) return;
    seen.set(key, now);
    // 規則 3: まとめている最中なら保留に積むだけ
    const entry = windows.get(comment.id);
    if (entry) {
      entry.pending.add(type);
      return;
    }
    // 1 件目はすぐ流し、窓を開く（規則 4 に掛かったら保留へ）
    const fresh = { tenantId, programId: comment.programId, pending: new Set(), timer: null };
    windows.set(comment.id, fresh);
    if (!fire(comment, [type])) fresh.pending.add(type);
    arm(comment.id, fresh);
  }

  function stop() {
    stopped = true;
    for (const e of windows.values()) clearTimeout(e.timer);
    windows.clear();
  }

  return {
    onReactionAdded,
    stop,
    get pending() {
      return windows.size;
    },
  };
}

module.exports = { createReflow, DEFAULTS };
