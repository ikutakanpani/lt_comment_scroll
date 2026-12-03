'use strict';

// トークンバケット（投稿の連投・再表示の間引き）。状態はメモリだけ（再起動で消えてよい。doc/v2/02_architecture.md §9）。

/** 1 つのバケットから 1 つ取る（取れたら true）。bucket は { tokens, last } を持つ。 */
function take(bucket, burst, perSec, now = Date.now()) {
  bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.last) / 1000) * perSec);
  bucket.last = now;
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}

/**
 * 鍵ごとのバケットの集まり。
 * @param {{ burst: number, perSec: number, idleMs?: number, sweepAt?: number }} opts
 */
function createBuckets({ burst, perSec, idleMs = 10 * 60 * 1000, sweepAt = 5000 }) {
  const map = new Map();
  return {
    take(key, now = Date.now()) {
      let b = map.get(key);
      if (!b) {
        b = { tokens: burst, last: now };
        map.set(key, b);
      }
      const ok = take(b, burst, perSec, now);
      if (map.size > sweepAt) {
        for (const [k, v] of map) if (now - v.last > idleMs) map.delete(k);
      }
      return ok;
    },
    reset() {
      map.clear();
    },
    get size() {
      return map.size;
    },
  };
}

module.exports = { take, createBuckets };
