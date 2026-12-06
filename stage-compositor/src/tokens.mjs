// 試験用の中継サーバ（LiveKit）のトークン（HS256 の JWT。LT の src/media/tokens.js と同じ中身）。
import { createHmac } from 'node:crypto';

const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

/**
 * @param {{apiKey:string, apiSecret:string}} keys
 * @param {{identity:string, room:string, publish?:boolean, subscribe?:boolean, ttlSec?:number, name?:string}} o
 */
export function signToken(keys, { identity, room, publish = false, subscribe = false, ttlSec = 6 * 3600, name = undefined }) {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    iss: keys.apiKey, sub: identity, nbf: nowSec - 10, exp: nowSec + ttlSec, name,
    video: { room, roomJoin: true, canPublish: publish, canSubscribe: subscribe, canPublishData: false },
  };
  const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}`;
  return `${head}.${createHmac('sha256', keys.apiSecret).update(head).digest('base64url')}`;
}
