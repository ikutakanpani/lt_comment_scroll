'use strict';

// 乱数のトークン・ハッシュ・マスターキーによる暗号化。仕様: doc/v2/05_database.md §2
//   トークン: 32 バイトの乱数を base64url（43 文字）。DB には SHA-256 だけを置く（平文は保存しない）。
//   暗号化: LTCS_MASTER_KEY（32 バイト）から HKDF で用途ごとの鍵を作り、AES-256-GCM で包む。
//           形式 = 版（1 バイト）‖ IV（12）‖ 認証タグ（16）‖ 暗号文。
//           用途（purpose。例 'invite'）を AAD に入れ、別の用途の暗号文を流用できないようにする。
//   HMAC: 第 2 段階の回復コードなど（鍵はマスターキーから別に作る）。

const crypto = require('node:crypto');

const VERSION = 1;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** 32 バイトの乱数を base64url で（招待・ゲスト・回復リンク・セッションの Cookie）。 */
function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

/** SHA-256（32 バイトの Buffer）。 */
function sha256(value) {
  return crypto.createHash('sha256').update(value).digest();
}

/** randomToken() の形か。形が違う値では DB を引かない。 */
function isTokenShape(value) {
  return typeof value === 'string' && TOKEN_RE.test(value);
}

/** LTCS_MASTER_KEY を読む（base64・base64url・hex のどれか。32 バイトでなければ例外）。 */
function parseMasterKey(value) {
  const s = String(value ?? '').trim();
  let buf = null;
  if (/^[0-9a-fA-F]{64}$/.test(s)) buf = Buffer.from(s, 'hex');
  else if (/^[A-Za-z0-9+/_-]{43}=?$/.test(s)) buf = Buffer.from(s.replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_'), 'base64url');
  if (!buf || buf.length !== 32) {
    throw new Error('LTCS_MASTER_KEY は 32 バイトの乱数にしてください（例: openssl rand -base64 32）');
  }
  return buf;
}

/**
 * マスターキーから暗号化・HMAC の道具を作る。
 * @param {Buffer|string} masterKey
 */
function createCipher(masterKey) {
  const key = Buffer.isBuffer(masterKey) ? masterKey : parseMasterKey(masterKey);
  if (key.length !== 32) throw new Error('マスターキーは 32 バイトです');
  const derive = (info) => Buffer.from(crypto.hkdfSync('sha256', key, Buffer.alloc(0), info, 32));
  const encKey = derive('ltcs/aes-256-gcm/v1');
  const macKey = derive('ltcs/hmac-sha256/v1');
  const aad = (purpose) => {
    if (typeof purpose !== 'string' || !purpose) throw new TypeError('purpose が要ります');
    return Buffer.from(purpose, 'utf8');
  };

  return {
    /** @returns {Buffer} 版 ‖ IV ‖ タグ ‖ 暗号文 */
    encrypt(plaintext, purpose) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', encKey, iv);
      c.setAAD(aad(purpose));
      const data = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), 'utf8');
      const ct = Buffer.concat([c.update(data), c.final()]);
      return Buffer.concat([Buffer.from([VERSION]), iv, c.getAuthTag(), ct]);
    },
    /** 改ざん・鍵違い・用途違いは例外。 */
    decrypt(blob, purpose) {
      if (!Buffer.isBuffer(blob) || blob.length < 29 || blob[0] !== VERSION) throw new Error('暗号文の形式が違います');
      const d = crypto.createDecipheriv('aes-256-gcm', encKey, blob.subarray(1, 13));
      d.setAAD(aad(purpose));
      d.setAuthTag(blob.subarray(13, 29));
      return Buffer.concat([d.update(blob.subarray(29)), d.final()]);
    },
    decryptString(blob, purpose) {
      return this.decrypt(blob, purpose).toString('utf8');
    },
    /** 用途ごとに分けた HMAC-SHA256。 */
    hmac(purpose, data) {
      return crypto.createHmac('sha256', macKey).update(aad(purpose)).update('\0').update(data).digest();
    },
  };
}

module.exports = { randomToken, sha256, isTokenShape, parseMasterKey, createCipher };
