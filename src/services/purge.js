'use strict';

// 期限切れのデータの削除（`ltcs purge`。タイマーで毎日）。仕様: doc/v2/05_database.md §10
//   ltcs_system で 1 つのトランザクションにまとめて行う（dryRun なら最後に取り消して件数だけ返す）。
//   監査ログは追記だけだが、掃除をする ltcs_system は消せる（DB のトリガ）。
//   申請中のまま 90 日たった所属は「却下」にする（[03] §5）。テナントごとに件数を監査ログへ残す。

const { record, actors } = require('./audit');

// [名前, SQL]。どれも消した（変えた）行の数を返す
const STEPS = [
  ['sessions', `DELETE FROM sessions
     WHERE expires_at < now() - interval '7 days' OR revoked_at < now() - interval '7 days'`],
  ['auth_flows', 'DELETE FROM auth_flows WHERE expires_at < now()'],
  ['recovery_tokens', `DELETE FROM recovery_tokens
     WHERE used_at < now() - interval '30 days' OR revoked_at < now() - interval '30 days'
        OR expires_at < now() - interval '30 days'`],
  ['device_sessions', `DELETE FROM device_sessions
     WHERE expires_at < now() - interval '1 day' OR revoked_at < now() - interval '1 day'`],
  ['memberships_rejected', `DELETE FROM tenant_memberships
     WHERE status = 'rejected' AND COALESCE(decided_at, requested_at) < now() - interval '90 days'`],
  ['invites', `DELETE FROM invites
     WHERE expires_at < now() - interval '180 days' OR revoked_at < now() - interval '180 days'`],
  ['guests', `DELETE FROM guests g USING events e
     WHERE e.id = g.event_id
       AND (g.expires_at < now() - interval '30 days' OR e.ends_at < now() - interval '30 days')`],
  ['guest_links', `DELETE FROM guest_links
     WHERE expires_at < now() - interval '180 days' OR revoked_at < now() - interval '180 days'`],
  ['audit_logs', "DELETE FROM audit_logs WHERE at < now() - interval '1 year'"],
  ['audit_logs_ip', "UPDATE audit_logs SET ip = NULL WHERE ip IS NOT NULL AND at < now() - interval '90 days'"],
  ['notifications', `DELETE FROM notifications
     WHERE read_at < now() - interval '90 days' OR created_at < now() - interval '180 days'`],
  ['push_subscriptions', `DELETE FROM push_subscriptions
     WHERE COALESCE(last_success_at, created_at) < now() - interval '180 days'`],
];

/**
 * @param {(text: string, params?: unknown[]) => Promise<import('pg').QueryResult>} q  トランザクションの中の q
 * @returns {Promise<Record<string, number>>} 項目ごとの件数
 */
async function purge(q) {
  const counts = {};
  // 申請中のまま 90 日 → 却下（先に行い、却下の 90 日の数え始めにする）
  const expired = await q(
    `UPDATE tenant_memberships SET status = 'rejected', decided_at = now(), decided_by = NULL
      WHERE status = 'pending' AND requested_at < now() - interval '90 days'
      RETURNING tenant_id`,
  );
  counts.memberships_expired = expired.rowCount;
  const perTenant = new Map();
  for (const r of expired.rows) perTenant.set(r.tenant_id, (perTenant.get(r.tenant_id) || 0) + 1);
  for (const [tenantId, n] of perTenant) {
    await record(q, { tenantId, actor: actors.system('purge'), action: 'member.auto_reject', details: { count: n } });
  }
  for (const [name, sql] of STEPS) {
    const r = await q(sql);
    counts[name] = r.rowCount;
  }
  await record(q, { actor: actors.system('purge'), action: 'system.purge', details: counts });
  return counts;
}

module.exports = { purge, STEPS };
