'use strict';

// 認証まわりのレート制限（メモリ。再起動で消えてよい）。仕様: doc/v2/03_accounts_auth.md §13
//   固定の時間窓で数える。IPv6 は /64 ごとにまとめる（アドレスを替えながらの試行を 1 つに数える）。
//   コメントの投稿の制限（1 件/秒・瞬間 5 件）は v1 の services/rateLimiter.js のまま。

const net = require('node:net');
const { errors } = require('../http/errors');

// 会場の Wi-Fi では大勢が同じ IP から来る（IPv6 も /64 で 1 つに数える）ので、ログイン・登録・リンクの確認も緩めにする
// （2026-11-30 の点検。ログイン画面は開くだけで自動入力の options に 1 回、ログインで options・verify の 2 回を数える。
//   リンクのトークンは 32 バイトの乱数で、総当たりにはならない）
const RULES = Object.freeze({
  login: { limit: 300, windowMs: 60_000 }, // パスキーのログイン（options・verify）: IP ごと 300 回/分
  signup: { limit: 200, windowMs: 3_600_000 }, // 新規登録（招待リンクから）: IP ごと 200 回/時
  recovery: { limit: 10, windowMs: 3_600_000 }, // 回復リンク・回復コードの照合: IP ごと 10 回/時
  linkCheck: { limit: 300, windowMs: 60_000 }, // 招待リンク・ゲストリンクの確認: IP ごと 300 回/分
  guestJoin: { limit: 600, windowMs: 600_000 }, // ゲストの参加: IP ごと 600 回/10 分（会場の Wi-Fi）
  ssoStart: { limit: 60, windowMs: 60_000 }, // 外部 SSO の開始: IP ごと 60 回/分（03 §9.2）
  ssoCallback: { limit: 60, windowMs: 60_000 }, // 外部 SSO の戻り: IP ごと 60 回/分
  reauth: { limit: 60, windowMs: 60_000 }, // 本人確認（パスキー）: IP ごと 60 回/分（03 §11）
});

const MAX_KEYS = 100_000;

/** 数える単位の IP（IPv4 はそのまま、IPv6 は上位 64 ビット）。 */
function ipKey(ip) {
  if (typeof ip !== 'string' || !ip) return 'unknown';
  if (ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7))) return ip.slice(7);
  if (!net.isIPv6(ip)) return ip;
  const [head, tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return `${groups.slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16)).join(':')}::/64`;
}

/**
 * @param {{ rules?: Record<string, {limit: number, windowMs: number}>, now?: () => number }} [opts]
 */
function createRateLimiter({ rules = RULES, now = Date.now } = {}) {
  const buckets = new Map();

  function sweep(t) {
    for (const [k, b] of buckets) if (b.resetAt <= t) buckets.delete(k);
    // それでも多すぎるときは古いものから捨てる（メモリを守る）
    if (buckets.size > MAX_KEYS) {
      let drop = buckets.size - MAX_KEYS;
      for (const k of buckets.keys()) {
        if (drop-- <= 0) break;
        buckets.delete(k);
      }
    }
  }

  /** @returns {{ok: true} | {ok: false, retryAfterSec: number}} */
  function hit(name, id) {
    const rule = rules[name];
    if (!rule) throw new Error(`未知のレート制限: ${name}`);
    const t = now();
    const key = `${name}\0${id}`;
    let b = buckets.get(key);
    if (!b || b.resetAt <= t) {
      b = { count: 0, resetAt: t + rule.windowMs };
      buckets.set(key, b);
      if (buckets.size > MAX_KEYS) sweep(t);
    }
    b.count += 1;
    if (b.count <= rule.limit) return { ok: true };
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((b.resetAt - t) / 1000)) };
  }

  /** Express のミドルウェア（既定は IP ごと）。 */
  function middleware(name, keyOf = (req) => ipKey(req.ip)) {
    if (!rules[name]) throw new Error(`未知のレート制限: ${name}`);
    return (req, res, next) => {
      const r = hit(name, keyOf(req));
      if (r.ok) return next();
      return next(errors.rateLimited(r.retryAfterSec));
    };
  }

  return { hit, middleware, reset: () => buckets.clear(), size: () => buckets.size, rules };
}

module.exports = { createRateLimiter, ipKey, RULES };
