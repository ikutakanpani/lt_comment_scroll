'use strict';

const config = require('../config');

// author_id 単位のトークンバケット。投稿の連投・スパムを抑止する（NFR-05）。
const buckets = new Map();

function allow(authorId) {
  if (!authorId) return false;
  const now = Date.now();
  let b = buckets.get(authorId);
  if (!b) {
    b = { tokens: config.rateBurst, last: now };
    buckets.set(authorId, b);
  }
  const elapsedSec = (now - b.last) / 1000;
  b.tokens = Math.min(config.rateBurst, b.tokens + elapsedSec * config.ratePerSec);
  b.last = now;
  if (b.tokens >= 1) {
    b.tokens -= 1;
    return true;
  }
  return false;
}

// メモリ肥大の簡易抑制（イベント規模では十分）。
function sweep() {
  if (buckets.size < 5000) return;
  const now = Date.now();
  for (const [k, b] of buckets) {
    if (now - b.last > 600000) buckets.delete(k);
  }
}
setInterval(sweep, 300000).unref?.();

module.exports = { allow };
