'use strict';

// 監査ログの記録（追記だけ）。仕様: doc/v2/01_requirements.md §4.15、05_database.md audit_logs
//   操作と同じトランザクションの q で書く（操作が取り消されたら記録も残らない）。
//   actor_label は記録時点のニックネームなど。メールアドレスは載せない。
//   action は「対象.動作」（例 member.approve）。details に秘密・メールアドレスを入れない。

const { cleanIp } = require('../auth/validate');

const ACTION_RE = /^[a-z_]+(\.[a-z_]+)+$/;

const actors = Object.freeze({
  user: (user) => ({ kind: 'user', id: user.id, label: user.nickname || '' }),
  guest: (guest) => ({ kind: 'guest', id: guest.id, label: guest.nickname || '' }),
  device: (device) => ({ kind: 'device', id: device.id, label: device.name || '' }),
  cli: (operator) => ({ kind: 'cli', id: null, label: operator || process.env.SUDO_USER || process.env.USER || 'cli' }),
  system: (label = 'system') => ({ kind: 'system', id: null, label }),
});

/**
 * @param {(text: string, params?: unknown[]) => Promise<unknown>} q
 * @param {{ tenantId?: string|null, actor: {kind: string, id?: string|null, label?: string},
 *           action: string, targetType?: string|null, targetId?: string|null, details?: object, ip?: string|null }} entry
 */
async function record(q, entry) {
  const { tenantId = null, actor, action, targetType = null, targetId = null, details = {}, ip = null } = entry;
  if (!ACTION_RE.test(action)) throw new Error(`監査ログの action の形が違います: ${action}`);
  const label = [...String(actor.label || '')].slice(0, 100).join('');
  await q(
    `INSERT INTO audit_logs (tenant_id, actor_kind, actor_id, actor_label, action, target_type, target_id, details, ip)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [tenantId, actor.kind, actor.id || null, label, action, targetType, targetId == null ? null : String(targetId),
      JSON.stringify(details), cleanIp(ip)],
  );
}

module.exports = { record, actors };
