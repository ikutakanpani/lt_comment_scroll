'use strict';

// 認証の途中状態（チャレンジ・登録の途中の入力）。仕様: doc/v2/05_database.md auth_flows
//   画面には flowId（UUID）だけを渡す。完了の要求で 1 回だけ取り出して消す（同じチャレンジを 2 度使えない）。
//   期限切れは `ltcs purge` が消す（[05] §10）。

const { UUID_RE } = require('../db/context');

const KINDS = new Set(['passkey_login', 'passkey_register', 'signup', 'recovery', 'reauth', 'oidc']);

/** @returns {Promise<string>} flowId */
async function createFlow(q, kind, payload, ttlSec) {
  if (!KINDS.has(kind)) throw new Error(`未知の flow: ${kind}`);
  const r = await q(
    `INSERT INTO auth_flows (kind, payload, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3)) RETURNING id`,
    [kind, JSON.stringify(payload), ttlSec],
  );
  return r.rows[0].id;
}

/**
 * 取り出して消す。無い・種類違い・期限切れは null。
 * 検証に失敗しても戻さない（やり直しは options から）。q は自動コミットの接続（pool.query）で呼ぶ。
 */
async function consumeFlow(q, id, kind) {
  if (typeof id !== 'string' || !UUID_RE.test(id)) return null;
  const r = await q(
    `DELETE FROM auth_flows WHERE id = $1 AND kind = $2 RETURNING payload, expires_at > now() AS live`,
    [id, kind],
  );
  if (!r.rowCount || !r.rows[0].live) return null;
  return r.rows[0].payload;
}

/** 消さずに見る（外部 SSO の登録の途中: 招待の画面に初期値を出す。03 §3.2）。無い・期限切れは null。 */
async function peekFlow(q, id, kind) {
  if (typeof id !== 'string' || !UUID_RE.test(id)) return null;
  const r = await q('SELECT payload FROM auth_flows WHERE id = $1 AND kind = $2 AND expires_at > now()', [id, kind]);
  return r.rowCount ? r.rows[0].payload : null;
}

module.exports = { createFlow, consumeFlow, peekFlow };
