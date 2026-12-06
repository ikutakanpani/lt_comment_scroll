'use strict';

// 中継サーバ（LiveKit）の台帳。仕様: doc/v2/07_media_servers.md §2・§3
//   Secret は LTCS_MASTER_KEY で暗号化して保存し、画面・CLI には出さない（書くだけ）。
//   ここは登録・一覧・テナントへの許可・疎通確認・変換キーの発行（DB の行）。メモリの台帳・トークンの署名・Webhook・照合は
//   src/media/（W7）。台帳を変えたら bus の media_servers.changed で Web のプロセスのメモリの台帳を読み直させる。

const { RoomServiceClient } = require('livekit-server-sdk');
const { randomToken, sha256 } = require('./crypto');
const { ApiError, errors } = require('../http/errors');
const { normalizeLabel } = require('../auth/validate');
const { UUID_RE } = require('../db/context');

const PURPOSE = 'media_server';
const PUBLIC_COLUMNS = 'id, name, ws_url, api_url, api_key, fallback_url, status, max_live_programs, note, created_at';

/** 接続 URL（wss://）から RoomService の URL（https://）を作る。 */
const apiUrlFrom = (wsUrl) => String(wsUrl).replace(/^ws(s?):\/\//, 'http$1://');

function isUrl(value, schemes) {
  if (typeof value !== 'string' || value.length > 200) return false;
  try {
    const u = new URL(value);
    return schemes.includes(u.protocol) && !!u.hostname && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** 入力を確かめて、DB の列の形にする。だめなら VALIDATION_ERROR。 */
function normalizeInput(input) {
  const details = {};
  const name = normalizeLabel(input.name, 40);
  if (!name) details.name = '1〜40 文字';
  const wsUrl = typeof input.wsUrl === 'string' ? input.wsUrl.trim().replace(/\/+$/, '') : '';
  if (!isUrl(wsUrl, ['wss:', 'ws:'])) details.wsUrl = 'wss:// で始まる URL';
  const apiUrl = input.apiUrl ? String(input.apiUrl).trim().replace(/\/+$/, '') : apiUrlFrom(wsUrl);
  if (!isUrl(apiUrl, ['https:', 'http:'])) details.apiUrl = 'https:// で始まる URL';
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  if (!/^[\x21-\x7e]{3,128}$/.test(apiKey)) details.apiKey = '3〜128 文字（空白なし）';
  const apiSecret = typeof input.apiSecret === 'string' ? input.apiSecret.trim() : '';
  if (!/^[\x21-\x7e]{16,256}$/.test(apiSecret)) details.apiSecret = '16〜256 文字（空白なし）';
  let fallbackUrl = null;
  if (input.fallbackUrl) {
    fallbackUrl = String(input.fallbackUrl).trim().replace(/\/+$/, '');
    if (!isUrl(fallbackUrl, ['wss:'])) details.fallbackUrl = 'wss:// で始まる URL';
  }
  let maxLivePrograms = null;
  if (input.maxLivePrograms !== undefined && input.maxLivePrograms !== null && input.maxLivePrograms !== '') {
    maxLivePrograms = Number(input.maxLivePrograms);
    if (!Number.isInteger(maxLivePrograms) || maxLivePrograms < 1 || maxLivePrograms > 1000) details.maxLivePrograms = '1〜1000 の整数';
  }
  const note = normalizeLabel(input.note, 200);
  if (note === null) details.note = '200 文字まで';
  if (Object.keys(details).length) throw errors.validation(details);
  return { name, wsUrl, apiUrl, apiKey, apiSecret, fallbackUrl, maxLivePrograms, note };
}

/** 登録する。名前・API Key の重複は CONFLICT。@returns {Promise<object>} 秘密を含まない行 */
async function addMediaServer(q, cipher, input) {
  const v = normalizeInput(input);
  try {
    const r = await q(
      `INSERT INTO media_servers (name, ws_url, api_url, api_key, api_secret_enc, fallback_url, max_live_programs, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${PUBLIC_COLUMNS}`,
      [v.name, v.wsUrl, v.apiUrl, v.apiKey, cipher.encrypt(v.apiSecret, PURPOSE), v.fallbackUrl, v.maxLivePrograms, v.note],
    );
    return r.rows[0];
  } catch (e) {
    if (e.code === '23505') throw new ApiError(409, 'CONFLICT', '同じ名前か API Key の中継サーバがすでにあります');
    throw e;
  }
}

/** 一覧（許可したテナントと、使っている演目の数つき。秘密は含まない）。 */
async function listMediaServers(q) {
  const r = await q(
    `SELECT ${PUBLIC_COLUMNS.split(', ').map((c) => `m.${c}`).join(', ')},
            COALESCE((SELECT json_agg(json_build_object('slug', t.slug, 'isDefault', tm.is_default) ORDER BY t.slug)
                        FROM tenant_media_servers tm JOIN tenants t ON t.id = tm.tenant_id
                       WHERE tm.media_server_id = m.id), '[]') AS tenants,
            (SELECT count(*)::int FROM programs p WHERE p.media_server_id = m.id) AS program_count,
            (m.preview_key_hash IS NOT NULL) AS has_preview_key,
            (m.compose_key_hash IS NOT NULL) AS has_compose_key
       FROM media_servers m ORDER BY m.name`,
  );
  return r.rows;
}

/** 名前か ID で引く（秘密の暗号文を含む）。 */
async function findMediaServer(q, ref) {
  const byId = typeof ref === 'string' && UUID_RE.test(ref);
  const r = await q(`SELECT * FROM media_servers WHERE ${byId ? 'id = $1' : 'name = $1'}`, [ref]);
  return r.rows[0] || null;
}

/** テナントが使えるようにする（isDefault なら、そのテナントの既定にする）。 */
async function allowMediaServer(q, { tenantId, mediaServerId, isDefault = false }) {
  if (isDefault) {
    await q('UPDATE tenant_media_servers SET is_default = false WHERE tenant_id = $1 AND is_default AND media_server_id <> $2', [tenantId, mediaServerId]);
  }
  await q(
    `INSERT INTO tenant_media_servers (tenant_id, media_server_id, is_default) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, media_server_id) DO UPDATE SET is_default = EXCLUDED.is_default OR tenant_media_servers.is_default`,
    [tenantId, mediaServerId, isDefault],
  );
}

/**
 * 変更（部分）。apiSecret を渡したときだけ入れ替える。status は active・draining・disabled。
 * @returns {Promise<object|null>} 秘密を含まない行（無ければ null）
 */
async function updateMediaServer(q, cipher, id, patch) {
  const cur = (await q('SELECT * FROM media_servers WHERE id = $1 FOR UPDATE', [id])).rows[0];
  if (!cur) return null;
  const secretGiven = typeof patch.apiSecret === 'string' && patch.apiSecret !== '';
  const v = normalizeInput({
    name: patch.name ?? cur.name,
    wsUrl: patch.wsUrl ?? cur.ws_url,
    apiUrl: patch.apiUrl ?? cur.api_url,
    apiKey: patch.apiKey ?? cur.api_key,
    apiSecret: secretGiven ? patch.apiSecret : 'x'.repeat(16), // 変えないときは検査だけ通す
    fallbackUrl: 'fallbackUrl' in patch ? patch.fallbackUrl : cur.fallback_url,
    maxLivePrograms: 'maxLivePrograms' in patch ? patch.maxLivePrograms : cur.max_live_programs,
    note: patch.note ?? cur.note,
  });
  const status = patch.status ?? cur.status;
  if (!['active', 'draining', 'disabled'].includes(status)) throw errors.validation({ status: 'active・draining・disabled' });
  try {
    const r = await q(
      `UPDATE media_servers SET name = $2, ws_url = $3, api_url = $4, api_key = $5, fallback_url = $6, max_live_programs = $7,
              note = $8, status = $9, api_secret_enc = COALESCE($10, api_secret_enc)
        WHERE id = $1 RETURNING ${PUBLIC_COLUMNS}`,
      [id, v.name, v.wsUrl, v.apiUrl, v.apiKey, v.fallbackUrl, v.maxLivePrograms, v.note, status,
        secretGiven ? cipher.encrypt(v.apiSecret, PURPOSE) : null],
    );
    return r.rows[0];
  } catch (e) {
    if (e.code === '23505') throw new ApiError(409, 'CONFLICT', '同じ名前か API Key の中継サーバがすでにあります');
    throw e;
  }
}

/** 消す（テナントに許可していれば外部キーで止まる）。@returns {Promise<boolean>} */
async function deleteMediaServer(q, id) {
  try {
    return (await q('DELETE FROM media_servers WHERE id = $1', [id])).rowCount > 0;
  } catch (e) {
    if (e.code === '23503') throw new ApiError(409, 'CONFLICT', 'テナントに許可しているサーバは消せません（先にテナントから外してください）');
    throw e;
  }
}

/**
 * 縮小変換のサービスキーを発行する（前のキーは無効になる）。平文は戻り値だけ（DB には SHA-256）。
 * @returns {Promise<{key: string, row: {id: string, name: string}}|null>}
 */
async function issuePreviewKey(q, id) {
  const key = randomToken(32);
  const r = await q('UPDATE media_servers SET preview_key_hash = $2 WHERE id = $1 RETURNING id, name', [id, sha256(key)]);
  return r.rowCount ? { key, row: r.rows[0] } : null;
}

/**
 * 合成プログラム（サーバ合成）のキーを発行する（前のキーは無効になる）。平文は戻り値だけ（DB には SHA-256）。16 §6.1
 * @returns {Promise<{key: string, row: {id: string, name: string}}|null>}
 */
async function issueComposeKey(q, id) {
  const key = randomToken(32);
  const r = await q('UPDATE media_servers SET compose_key_hash = $2 WHERE id = $1 RETURNING id, name', [id, sha256(key)]);
  return r.rowCount ? { key, row: r.rows[0] } : null;
}

/** 合成キーを消す（合成サーバでなくなる。トラックは端末合成に戻る）。@returns {Promise<{id: string, name: string}|null>} */
async function removeComposeKey(q, id) {
  const r = await q('UPDATE media_servers SET compose_key_hash = NULL WHERE id = $1 RETURNING id, name', [id]);
  return r.rows[0] || null;
}

function decryptSecret(cipher, row) {
  return cipher.decryptString(row.api_secret_enc, PURPOSE);
}

/**
 * 疎通確認（RoomService の部屋の一覧を取る）。
 * @returns {Promise<{ok: true, rooms: number, ms: number} | {ok: false, error: string, ms: number}>}
 */
async function testMediaServer(row, secret, { timeoutSec = 8 } = {}) {
  const started = Date.now();
  try {
    const svc = new RoomServiceClient(row.api_url, row.api_key, secret, { requestTimeout: timeoutSec, failover: false });
    const rooms = await svc.listRooms();
    return { ok: true, rooms: rooms.length, ms: Date.now() - started };
  } catch (e) {
    return { ok: false, error: e.message || String(e), ms: Date.now() - started };
  }
}

module.exports = {
  addMediaServer, updateMediaServer, deleteMediaServer, listMediaServers, findMediaServer, allowMediaServer, decryptSecret, testMediaServer,
  issuePreviewKey, issueComposeKey, removeComposeKey,
  normalizeInput, apiUrlFrom, PURPOSE,
};
