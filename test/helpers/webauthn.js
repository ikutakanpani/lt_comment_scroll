'use strict';

// テスト用のソフトウェア認証器（doc/v2/12_implementation_plan.md §5「パスキー」）。
//   Node の crypto で ES256（P-256）の鍵を作り、WebAuthn の登録（attestation: none）とログイン（assertion）の
//   応答を、ブラウザ（@simplewebauthn/browser）が返すのと同じ JSON の形で組み立てる。
//   フラグ・署名回数・origin・RP ID・userHandle を変えて、サーバ側の検査を確かめられる。

const crypto = require('node:crypto');

// ---------- CBOR（必要な型だけ）----------
function head(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 0x100) return Buffer.from([(major << 5) | 24, n]);
  if (n < 0x10000) {
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(n, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(n, 1);
  return b;
}

function cbor(value) {
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw new Error('整数だけ');
    return value >= 0 ? head(0, value) : head(1, -1 - value);
  }
  if (typeof value === 'string') {
    const b = Buffer.from(value, 'utf8');
    return Buffer.concat([head(3, b.length), b]);
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return Buffer.concat([head(2, value.length), Buffer.from(value)]);
  }
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  if (value instanceof Map) {
    const parts = [head(5, value.size)];
    for (const [k, v] of value) parts.push(cbor(k), cbor(v));
    return Buffer.concat(parts);
  }
  if (value && typeof value === 'object') return cbor(new Map(Object.entries(value)));
  throw new Error(`CBOR にできない値: ${value}`);
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (data) => crypto.createHash('sha256').update(data).digest();

const FLAG = { UP: 0x01, UV: 0x04, BE: 0x08, BS: 0x10, AT: 0x40 };

function uuidBytes(uuid) {
  return Buffer.from(String(uuid).replace(/-/g, ''), 'hex');
}

class SoftAuthenticator {
  /**
   * @param {{ aaguid?: string, backupEligible?: boolean, backedUp?: boolean }} [opts]
   */
  constructor({ aaguid = '00000000-0000-0000-0000-000000000000', backupEligible = false, backedUp = false } = {}) {
    this.aaguid = aaguid;
    this.backupEligible = backupEligible;
    this.backedUp = backedUp;
    /** @type {Map<string, {privateKey: crypto.KeyObject, rpId: string, userHandle: Buffer, signCount: number}>} */
    this.credentials = new Map();
  }

  flags({ up = true, uv = true, at = false } = {}) {
    let f = 0;
    if (up) f |= FLAG.UP;
    if (uv) f |= FLAG.UV;
    if (this.backupEligible) f |= FLAG.BE;
    if (this.backedUp) f |= FLAG.BS;
    if (at) f |= FLAG.AT;
    return f;
  }

  /**
   * navigator.credentials.create() の代わり。
   * @param {object} options サーバの登録の options（JSON）
   * @param {{ origin: string, rpId?: string, uv?: boolean, up?: boolean, signCount?: number, challenge?: string, type?: string }} o
   */
  register(options, { origin, rpId = options.rp.id, uv = true, up = true, signCount = 0, challenge = options.challenge, type = 'webauthn.create' }) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const cose = cbor(new Map([
      [1, 2], // kty: EC2
      [3, -7], // alg: ES256
      [-1, 1], // crv: P-256
      [-2, Buffer.from(jwk.x, 'base64url')],
      [-3, Buffer.from(jwk.y, 'base64url')],
    ]));
    const credentialId = crypto.randomBytes(32);
    const count = Buffer.alloc(4);
    count.writeUInt32BE(signCount, 0);
    const idLen = Buffer.alloc(2);
    idLen.writeUInt16BE(credentialId.length, 0);
    const authData = Buffer.concat([
      sha256(rpId), Buffer.from([this.flags({ up, uv, at: true })]), count,
      uuidBytes(this.aaguid), idLen, credentialId, cose,
    ]);
    const clientDataJSON = Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
    const attestationObject = cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    const userHandle = Buffer.from(options.user.id, 'base64url');
    this.credentials.set(b64u(credentialId), { privateKey, rpId, userHandle, signCount });
    return {
      id: b64u(credentialId),
      rawId: b64u(credentialId),
      type: 'public-key',
      response: {
        clientDataJSON: b64u(clientDataJSON),
        attestationObject: b64u(attestationObject),
        transports: ['internal', 'hybrid'],
      },
      clientExtensionResults: {},
      authenticatorAttachment: 'platform',
    };
  }

  /**
   * navigator.credentials.get() の代わり（ユーザ名なし。credentialId を省くと最後に作ったもの）。
   * @param {object} options サーバのログインの options（JSON）
   * @param {{ origin: string, credentialId?: string, rpId?: string, uv?: boolean, up?: boolean,
   *           signCount?: number, userHandle?: string|null, challenge?: string, type?: string }} o
   */
  login(options, { origin, credentialId, rpId, uv = true, up = true, signCount, userHandle, challenge = options.challenge, type = 'webauthn.get' }) {
    const id = credentialId || [...this.credentials.keys()].at(-1);
    const cred = this.credentials.get(id);
    if (!cred) throw new Error('この認証器には資格情報がありません');
    cred.signCount = signCount !== undefined ? signCount : cred.signCount + 1;
    const count = Buffer.alloc(4);
    count.writeUInt32BE(cred.signCount >>> 0, 0);
    const authData = Buffer.concat([sha256(rpId || options.rpId || cred.rpId), Buffer.from([this.flags({ up, uv })]), count]);
    const clientDataJSON = Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
    const signature = crypto.sign('sha256', Buffer.concat([authData, sha256(clientDataJSON)]), cred.privateKey);
    const response = {
      clientDataJSON: b64u(clientDataJSON),
      authenticatorData: b64u(authData),
      signature: b64u(signature),
    };
    if (userHandle !== null) response.userHandle = userHandle !== undefined ? userHandle : b64u(cred.userHandle);
    return {
      id, rawId: id, type: 'public-key', response, clientExtensionResults: {}, authenticatorAttachment: 'platform',
    };
  }
}

module.exports = { SoftAuthenticator, cbor, uuidBytes };
