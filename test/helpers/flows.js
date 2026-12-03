'use strict';

// 認証の結合テストでよく使う手順（登録・ログイン・準備のデータ）。

const assert = require('node:assert/strict');
const { ORIGIN } = require('./app');
const { createInvite } = require('../../src/auth/invites');

/** WebAuthn の user.id（base64url の 16 バイト）→ UUID */
function userIdFromOptions(options) {
  const hex = Buffer.from(options.user.id, 'base64url').toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function seedTenant(env, slug, name = slug.toUpperCase()) {
  const r = await env.su.query('INSERT INTO tenants (slug, name) VALUES ($1, $2) RETURNING id', [slug, name]);
  return r.rows[0].id;
}

/** @returns {Promise<{token: string, url: string, invite: object}>} */
function makeInvite(env, tenantId, opts = {}) {
  return createInvite(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId, approvalMode: 'auto', ...opts });
}

/** 招待リンクから登録する。@returns {Promise<{userId: string, res: object, options: object}>} */
async function signup(client, authn, { token, email = 'user@example.com', nickname = 'テスト', register = {} } = {}) {
  const o = await client.post('/api/auth/signup/options', { invite: token, email, nickname, acceptTerms: true });
  assert.equal(o.status, 200, JSON.stringify(o.body));
  const response = authn.register(o.body.options, { origin: ORIGIN, ...register });
  const res = await client.post('/api/auth/signup/complete', { flowId: o.body.flowId, response });
  return { userId: userIdFromOptions(o.body.options), res, options: o.body.options };
}

/** パスキーでログインする（ユーザ名なし）。 */
async function login(client, authn, { returnTo, ...assertion } = {}) {
  const o = await client.post('/api/auth/passkey/options', {});
  assert.equal(o.status, 200, JSON.stringify(o.body));
  const response = authn.login(o.body.options, { origin: ORIGIN, ...assertion });
  return client.post('/api/auth/passkey/verify', { flowId: o.body.flowId, response, returnTo });
}

/** 新しい利用者を 1 人作ってログイン済みのクライアントを返す。 */
async function newUser(env, authnFactory, { tenantId, email, nickname, approvalMode = 'auto' } = {}) {
  const { token } = await makeInvite(env, tenantId, { approvalMode });
  const client = env.client();
  const authn = authnFactory();
  const { userId, res } = await signup(client, authn, { token, email, nickname });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { client, authn, userId };
}

// 試験用の中継サーバ VM1 の API Secret（トークンの署名・Webhook の検証を試験で確かめる）
const MEDIA_SECRET = 'test-livekit-api-secret-0123456789';

/** 大会・トラック・演目を 1 つずつ作る（中継サーバ VM1 は env ごとに 1 つ作って使い回す。Secret は本物と同じく暗号化）。 */
async function seedEvent(env, tenantId, { slug, title = '大会', status = 'published', endsAt = null, settings = {} } = {}) {
  const one = async (text, params) => (await env.su.query(text, params)).rows[0].id;
  if (!env.mediaServerId) {
    env.mediaServerId = await one(
      `INSERT INTO media_servers (name, ws_url, api_url, api_key, api_secret_enc)
       VALUES ('VM1', 'wss://webrtc.example.test', 'https://webrtc.example.test', 'key-vm1', $1) RETURNING id`,
      [env.deps.cipher.encrypt(MEDIA_SECRET, 'media_server')],
    );
    if (env.media) await env.media.reload();
  }
  await env.su.query(
    `INSERT INTO tenant_media_servers (tenant_id, media_server_id, is_default) VALUES ($1, $2, true)
     ON CONFLICT DO NOTHING`, [tenantId, env.mediaServerId],
  );
  const s = slug || `ev${Math.random().toString(36).slice(2, 10)}`;
  const eventId = await one(
    'INSERT INTO events (tenant_id, slug, title, status, ends_at, settings) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
    [tenantId, s, title, status, endsAt, JSON.stringify(settings)],
  );
  const trackId = await one(
    "INSERT INTO tracks (tenant_id, event_id, slug, name) VALUES ($1, $2, 'main', 'メイン') RETURNING id",
    [tenantId, eventId],
  );
  const programId = await one(
    "INSERT INTO programs (tenant_id, event_id, track_id, title, media_server_id) VALUES ($1, $2, $3, '演目', $4) RETURNING id",
    [tenantId, eventId, trackId, env.mediaServerId],
  );
  return { eventId, trackId, programId, slug: s };
}

async function auditActions(env, filter = {}) {
  const r = await env.su.query(
    `SELECT action, tenant_id, actor_id, target_id, details FROM audit_logs
      WHERE ($1::uuid IS NULL OR actor_id = $1) ORDER BY id`,
    [filter.actorId || null],
  );
  return r.rows;
}

module.exports = { userIdFromOptions, seedTenant, seedEvent, makeInvite, signup, login, newUser, auditActions, MEDIA_SECRET };
