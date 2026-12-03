'use strict';

// 中継サーバ（LiveKit）まわりの試験の小物。
//   claimsOf(token)        … トークン（JWT）の中身（署名は確かめない。確かめるときは verify）
//   verify(token, secret)  … HS256 の署名を確かめて中身を返す（違えば例外）
//   webhookAuth(...)       … LiveKit と同じ形の Webhook の署名（Authorization の値。本文の sha256 を入れる）
//   postWebhook(env, ...)  … Webhook を送る（既定は VM1 の鍵）
//   fakeLiveKit(...)       … 偽の LiveKit の RoomService（Twirp/JSON）。部屋と公開中のトラックを試験が決める
//   addMediaServer(env, …) … 中継サーバを足す（Secret は暗号化。テナントへの許可も）

const http = require('node:http');
const crypto = require('node:crypto');
const { MEDIA_SECRET } = require('./flows');

const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

function claimsOf(token) {
  return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
}

function verify(token, secret = MEDIA_SECRET) {
  const [h, p, sig] = String(token).split('.');
  const want = crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url');
  if (sig !== want) throw new Error('署名が違います');
  return claimsOf(token);
}

/** LiveKit の Webhook と同じ署名（HS256・iss=API Key・sha256=本文の SHA-256 の base64・exp） */
function webhookAuth(body, { apiKey = 'key-vm1', secret = MEDIA_SECRET, expSec = 600 } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const sha = crypto.createHash('sha256').update(body).digest('base64');
  const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ iss: apiKey, nbf: now - 5, exp: now + expSec, sha256: sha, video: {} })}`;
  return `${head}.${crypto.createHmac('sha256', secret).update(head).digest('base64url')}`;
}

/**
 * Webhook を送る。ev は {event, room: {name}, participant?: {identity}, track?: {sid, type}}。
 * @returns {Promise<number>} HTTP の状態
 */
async function postWebhook(env, ev, { apiKey = 'key-vm1', secret = MEDIA_SECRET, auth } = {}) {
  const body = JSON.stringify({ id: `EV_${crypto.randomBytes(4).toString('hex')}`, createdAt: String(Math.floor(Date.now() / 1000)), ...ev });
  const res = await fetch(`${env.base}/api/livekit/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/webhook+json', authorization: auth ?? webhookAuth(body, { apiKey, secret }) },
    body,
  });
  await res.arrayBuffer();
  return res.status;
}

/** 映像の公開・停止の Webhook */
const published = (room, identity, sid) => ({ event: 'track_published', room: { name: room }, participant: { identity }, track: { sid, type: 'VIDEO', source: 'SCREEN_SHARE' } });
const unpublished = (room, identity, sid) => ({ event: 'track_unpublished', room: { name: room }, participant: { identity }, track: { sid, type: 'VIDEO' } });

/**
 * 偽の LiveKit（RoomService の ListRooms・ListParticipants・GetParticipant・RemoveParticipant）。署名（iss＝API Key）を確かめる。
 *   state.rooms = { 部屋名: [{identity, metadata?, tracks: [{sid, type}]}] }。fail = true なら 503、hang = true なら応答しない（応答なしの試験）。
 *   GetParticipant は state.rooms に居る参加者を返す（居なければ本物と同じ 404 not_found）。RemoveParticipant は state.removed に
 *   覚えるだけで、state.rooms は変えない（試験が決める）。
 */
async function fakeLiveKit({ apiKey = 'key-vm1', secret = MEDIA_SECRET } = {}) {
  const state = { rooms: {}, fail: false, hang: false, calls: [], removed: [] };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (state.hang) return; // 応答しない（閉じるときに切る）
      const auth = String(req.headers.authorization || '').replace(/^Bearer /, '');
      let claims = null;
      try {
        claims = verify(auth, secret);
      } catch {
        claims = null;
      }
      const method = req.url.split('/').pop();
      state.calls.push(method);
      const send = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (state.fail) return send(503, { code: 'unavailable', msg: 'down' });
      if (!claims || claims.iss !== apiKey) return send(401, { code: 'unauthenticated', msg: 'invalid token' });
      const body = raw ? JSON.parse(raw) : {};
      if (method === 'ListRooms') {
        return send(200, { rooms: Object.entries(state.rooms).map(([name, parts]) => ({ name, numParticipants: parts.length })) });
      }
      if (method === 'ListParticipants') return send(200, { participants: state.rooms[body.room] || [] });
      if (method === 'GetParticipant') {
        const found = (state.rooms[body.room] || []).find((x) => x.identity === body.identity);
        return found ? send(200, found) : send(404, { code: 'not_found', msg: 'participant does not exist' });
      }
      if (method === 'RemoveParticipant') {
        state.removed.push([body.room, body.identity]);
        return send(200, {});
      }
      return send(404, { code: 'not_found', msg: method });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    state,
    close: () => new Promise((r) => {
      server.closeAllConnections();
      server.close(r);
    }),
  };
}

/**
 * 中継サーバを足す（Secret は暗号化）。tenantId を渡すとテナントに許可する。
 * @returns {Promise<string>} ID
 */
async function addMediaServer(env, { name, wsUrl, apiUrl, apiKey, secret = MEDIA_SECRET, status = 'active', tenantId = null, previewKey = null }) {
  const id = (await env.su.query(
    `INSERT INTO media_servers (name, ws_url, api_url, api_key, api_secret_enc, status, preview_key_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [name, wsUrl, apiUrl || wsUrl.replace(/^ws/, 'http'), apiKey, env.deps.cipher.encrypt(secret, 'media_server'), status,
      previewKey ? crypto.createHash('sha256').update(previewKey).digest() : null],
  )).rows[0].id;
  if (tenantId) await env.su.query('INSERT INTO tenant_media_servers (tenant_id, media_server_id) VALUES ($1, $2)', [tenantId, id]);
  await env.media.reload();
  return id;
}

module.exports = { claimsOf, verify, webhookAuth, postWebhook, published, unpublished, fakeLiveKit, addMediaServer };
