'use strict';

// 一括プレビューの「見ている人がいる」（トラックごと）。仕様: doc/v2/07_media_servers.md §9（v1 は大会ごと）
//   一括プレビューの画面が multiview-token を呼ぶたびに、そのトラックの期限を延ばす（画面は表示中 10 秒ごとに呼ぶ）。
//   期限内のトラックだけを変換の仕事として返すので、誰も見ていない間は中継サーバで変換が動かない。メモリだけ。

function createDemand({ ttlMs = 30000, now = Date.now } = {}) {
  const until = new Map(); // trackId -> 期限（ms）
  return {
    touch(trackId) {
      until.set(trackId, now() + ttlMs);
    },
    /** 期限内のトラックの ID（期限切れは掃除する） */
    active() {
      const t = now();
      const out = [];
      for (const [id, end] of until) {
        if (end > t) out.push(id);
        else until.delete(id);
      }
      return out;
    },
  };
}

module.exports = { createDemand };
