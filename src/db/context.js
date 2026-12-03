'use strict';

// テナント文脈のトランザクション。仕様: doc/v2/05_database.md §5.3
//   withTenant: set_config('ltcs.tenant_id' / 'ltcs.user_id', …, true) をトランザクションの中だけで設定する
//               （SET LOCAL 相当。プールの次の利用者に文脈が残らない）。
//               テナントが無いと app_tenant_id() が NULL になり、RLS で 0 行・書き込み失敗＝閉じる側に倒れる。
//   withSystem: テナントをまたぐ処理（ltcs_system の接続で。使ってよい場所は pool.js の説明のとおり）。

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function checkId(value, label) {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw new TypeError(`${label} は UUID でなければなりません`);
  return value;
}

/**
 * @template T
 * @param {import('pg').Pool} pool
 * @param {((client: import('pg').PoolClient) => Promise<unknown>) | null} setup
 * @param {(q: (text: string, params?: unknown[]) => Promise<import('pg').QueryResult>, client: import('pg').PoolClient) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function inTransaction(pool, setup, fn) {
  const client = await pool.connect();
  let broken = false;
  // 借りている間に接続が切れた（DB の再起動など）とき、'error' の受け手が無いとプロセスごと落ちる
  // （pg-pool は貸し出し中の接続には受け手を付けない）。受けて、その接続はプールへ戻さず捨てる
  const onError = () => { broken = true; };
  client.on('error', onError);
  try {
    await client.query('BEGIN');
    if (setup) await setup(client);
    const result = await fn((text, params) => client.query(text, params), client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => { broken = true; });
    throw e;
  } finally {
    client.removeListener('error', onError);
    // ROLLBACK もできない接続・途中で切れた接続はプールへ戻さず捨てる
    client.release(broken);
  }
}

/** テナント配下の処理（ltcs_app のプールで呼ぶ）。 */
function withTenant(pool, { tenantId, userId } = {}, fn) {
  const t = checkId(tenantId, 'tenantId');
  const u = checkId(userId, 'userId');
  return inTransaction(
    pool,
    (c) => c.query("SELECT set_config('ltcs.tenant_id', $1, true), set_config('ltcs.user_id', $2, true)", [t, u]),
    fn,
  );
}

/** テナントをまたぐ処理（ltcs_system のプールで呼ぶ）。 */
function withSystem(pool, fn) {
  return inTransaction(pool, null, fn);
}

module.exports = { withTenant, withSystem, UUID_RE };
