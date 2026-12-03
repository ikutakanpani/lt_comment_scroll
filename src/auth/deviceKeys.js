'use strict';

// デバイスキー（X-Device-Key）の照合と、キオスクのデバイスのセッション。仕様: doc/v2/08_devices.md §6・§7・§11、03 §10
//   キーは 24 バイトの乱数の base64url（v1 と同じ形・32 文字。移行したキーもそのまま効く）。DB には SHA-256 だけ。
//   照合はシステム用の接続で行い（テナントが分かる前なので）、見つかったデバイスのテナントで以後の処理をする。
//   テナントが停止中・デバイスが無効なら、キーもセッションも効かない（呼び出し側で 403）。
//   キオスクは解決（POST /api/kiosk/resolve）でデバイスのセッション（Cookie __Host-ltcs_did・24 時間）を受け取り、
//   表示の画面（会場モニター・コメント表示）は、そのセッションで割り当てられたトラック・演目だけを見る。
//   最終接続（last_seen_at）は 1 分に 1 回まで書く。キーはログにも出さない。
//   キーの世代（keyGeneration）: NanoKVM のトークン（6 時間有効）に入れておき、キーを発行し直した後に、前のキーで得た
//   トークンでのつなぎ直しを中継サーバの入室の知らせで見分けて外す（src/media/index.js。2026-12-01 の点検の指摘）。

const crypto = require('node:crypto');
const { randomToken, sha256, isTokenShape } = require('../services/crypto');

const KEY_RE = /^[\x21-\x7e]{16,256}$/;
const SESSION_SEC = 24 * 3600;

/** 新しいキー（平文と SHA-256） */
function newDeviceKey() {
  const key = crypto.randomBytes(24).toString('base64url');
  return { key, hash: sha256(key) };
}

/**
 * キーの世代（キーのハッシュから作る短い値。12 文字）。キーを発行し直すと変わる。
 * トークンに入り、同じ部屋の参加者からも見えるので、キーそのもの・ハッシュそのものは使わない（ハッシュをもう一度ハッシュして切り詰める。
 * ここからキーもハッシュも戻せない）。
 * @param {Buffer|null|undefined} keyHash devices.key_hash（SHA-256）
 * @returns {string|null} 未発行なら null
 */
function keyGeneration(keyHash) {
  if (!Buffer.isBuffer(keyHash) || !keyHash.length) return null;
  return crypto.createHash('sha256').update('ltcs/device-key-generation/v1\0').update(keyHash).digest().subarray(0, 9).toString('base64url');
}

/**
 * @param {{system: import('pg').Pool}} pools
 */
function createDeviceKeys(pools) {
  const sq = (text, params) => pools.system.query(text, params);
  return {
    /**
     * キーでデバイスを引く（形が違う・無いなら null）。
     * @returns {Promise<{id, tenantId, tenantSlug, tenantStatus, code, kind, ioClass, name, status, mediaServerId, settings, keyGeneration}|null>}
     */
    async findByKey(key) {
      if (typeof key !== 'string' || !KEY_RE.test(key)) return null;
      const hash = sha256(key);
      const r = await sq(
        `SELECT d.id, d.tenant_id, d.code, d.kind, d.io_class, d.name, d.status, d.media_server_id, d.settings,
                t.slug AS tenant_slug, t.status AS tenant_status
           FROM devices d JOIN tenants t ON t.id = d.tenant_id
          WHERE d.key_hash = $1`,
        [hash],
      );
      const d = r.rows[0];
      if (!d) return null;
      return {
        id: d.id, tenantId: d.tenant_id, tenantSlug: d.tenant_slug, tenantStatus: d.tenant_status, code: d.code, kind: d.kind,
        ioClass: d.io_class, name: d.name, status: d.status, mediaServerId: d.media_server_id, settings: d.settings || {},
        keyGeneration: keyGeneration(hash),
      };
    },
    /** 使えるか（デバイスが有効・テナントが有効） */
    usable: (d) => !!d && d.status === 'active' && d.tenantStatus === 'active',
    /** 最終接続（1 分に 1 回まで） */
    async touch(deviceId) {
      await sq(
        "UPDATE devices SET last_seen_at = now() WHERE id = $1 AND (last_seen_at IS NULL OR last_seen_at < now() - interval '1 minute')",
        [deviceId],
      );
    },
    /** キオスクのセッションを作る。@returns {Promise<{token: string, maxAgeSec: number}>} */
    async createSession({ deviceId, tenantId }) {
      const token = randomToken(32);
      await sq(
        "INSERT INTO device_sessions (token_hash, device_id, tenant_id, expires_at) VALUES ($1, $2, $3, now() + make_interval(secs => $4))",
        [sha256(token), deviceId, tenantId, SESSION_SEC],
      );
      return { token, maxAgeSec: SESSION_SEC };
    },
    /** そのデバイスのセッションを全部失効（キーの再発行・無効化・削除） */
    async revokeSessions(deviceId) {
      await sq('UPDATE device_sessions SET revoked_at = now() WHERE device_id = $1 AND revoked_at IS NULL', [deviceId]);
    },
  };
}

/**
 * デバイスのセッション（Cookie の値）を引く。無い・期限切れ・失効・デバイスが無効・テナントが停止中なら null。
 * @param {import('pg').Pool} systemPool
 * @returns {Promise<{tokenHash: Buffer, expiresAt: Date, deviceId: string, tenantId: string, tenantSlug: string, code: string,
 *          kind: string, name: string, settings: object, assignment: null | {eventId, trackId, programId, mode, displayMode}}|null>}
 */
async function findDeviceSession(systemPool, token) {
  if (!isTokenShape(token)) return null;
  const r = await systemPool.query(
    `SELECT s.token_hash, s.expires_at, d.id, d.tenant_id, d.code, d.kind, d.name, d.status, d.settings,
            t.slug AS tenant_slug, t.status AS tenant_status,
            a.event_id, a.track_id, a.program_id, a.mode, a.display_mode
       FROM device_sessions s JOIN devices d ON d.id = s.device_id JOIN tenants t ON t.id = d.tenant_id
       LEFT JOIN device_output_assignments a ON a.device_id = d.id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`,
    [sha256(token)],
  );
  const x = r.rows[0];
  if (!x || x.status !== 'active' || x.tenant_status !== 'active' || x.kind !== 'kiosk') return null;
  return {
    tokenHash: x.token_hash,
    expiresAt: x.expires_at,
    deviceId: x.id,
    tenantId: x.tenant_id,
    tenantSlug: x.tenant_slug,
    code: x.code,
    kind: x.kind,
    name: x.name,
    settings: x.settings || {},
    assignment: x.event_id ? { eventId: x.event_id, trackId: x.track_id, programId: x.program_id, mode: x.mode, displayMode: x.display_mode } : null,
  };
}

module.exports = { createDeviceKeys, findDeviceSession, newDeviceKey, keyGeneration, SESSION_SEC };
