'use strict';

// パスキー（WebAuthn）。仕様: doc/v2/03_accounts_auth.md §8
//   検証は @simplewebauthn/server に任せる（署名・CBOR・認証器データを自作しない）。
//   登録: residentKey required・userVerification required・attestation none・ES256/EdDSA/RS256。
//   ログイン: allowCredentials 空（ユーザ名なし）・userVerification required・チャレンジ 5 分。
//   署名回数: 新しい値が前回以下（どちらかが 0 でないとき）なら拒否して記録（複製の疑い）。
//     ライブラリの回数の検査は署名の検証より前に行われる（署名の無い偽の応答でも「複製の疑い」になる）ため、
//     ライブラリには 0 を渡して外し、署名を確かめた後でここで比べる。

const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} = require('@simplewebauthn/server');
const { ApiError } = require('../http/errors');

const ALGORITHMS = [-7, -8, -257]; // ES256・EdDSA・RS256
const LOGIN_TTL_SEC = 300;
const REGISTER_TTL_SEC = 600;
const TRANSPORTS = new Set(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']);
const CREDENTIAL_ID_RE = /^[A-Za-z0-9_-]{16,1366}$/;

// 既定の名前（AAGUID から。利用者が変えられる）
const KNOWN_AAGUIDS = Object.freeze({
  'fbfc3007-154e-4ecc-8c0b-6e020557d7bd': 'iCloud キーチェーン',
  'dd4ec289-e01d-41c9-bb89-70fa845d4bf2': 'iCloud キーチェーン',
  'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4': 'Google パスワードマネージャー',
  'adce0002-35bc-c60a-648b-0b25f1f05503': 'Chrome（Mac）',
  '08987058-cadc-4b81-b6e1-30de50dcbe96': 'Windows Hello',
  '9ddd1817-af5a-4672-a2b9-3e3dd95000a9': 'Windows Hello',
  '6028b017-b1d4-4c02-b4b3-afcdafc96bb2': 'Windows Hello',
  '771b48fd-d3d4-4f74-9232-fc157ab0507a': 'Microsoft パスワードマネージャー',
  '53414d53-554e-4700-0000-000000000000': 'Samsung Pass',
  'bada5566-a7aa-401f-bd96-45619a55120d': '1Password',
  'd548826e-79b4-db40-a3d8-11116f7e8349': 'Bitwarden',
  '531126d6-e717-415c-9320-3d9aa6981239': 'Dashlane',
  '50726f74-6f6e-5061-7373-50726f746f6e': 'Proton Pass',
  'fdb141b2-5d84-443e-8a35-4698c205a502': 'KeePassXC',
});

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

function uuidToBytes(uuid) {
  return Buffer.from(String(uuid).replace(/-/g, ''), 'hex');
}

/** 既定の名前。 */
function defaultLabel(aaguid, transports = []) {
  if (aaguid && KNOWN_AAGUIDS[aaguid]) return KNOWN_AAGUIDS[aaguid];
  if (transports.some((t) => t === 'usb' || t === 'nfc' || t === 'ble')) return 'セキュリティキー';
  return 'パスキー';
}

function cleanTransports(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter((t) => typeof t === 'string' && TRANSPORTS.has(t)))].slice(0, 8);
}

/** ブラウザから来た応答の最低限の形（中身の検証はライブラリ）。 */
function checkResponseShape(response) {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return false;
  if (typeof response.id !== 'string' || !CREDENTIAL_ID_RE.test(response.id)) return false;
  if (response.type !== 'public-key') return false;
  return !!response.response && typeof response.response === 'object';
}

const registerFailed = () => new ApiError(400, 'VALIDATION_ERROR', 'パスキーを登録できませんでした。もう一度お試しください', { passkey: 'invalid' });
const loginFailed = () => new ApiError(401, 'UNAUTHENTICATED', 'パスキーを確認できませんでした');

/**
 * 登録の options。
 * @param {{rpId: string, rpName: string}} cfg
 * @param {{userId: string, email: string, nickname: string, exclude?: {credential_id: Buffer, transports: string[]}[]}} user
 */
function registrationOptions(cfg, { userId, email, nickname, exclude = [] }) {
  return generateRegistrationOptions({
    rpName: cfg.rpName,
    rpID: cfg.rpId,
    userID: uuidToBytes(userId),
    userName: email,
    userDisplayName: nickname,
    timeout: REGISTER_TTL_SEC * 1000,
    attestationType: 'none',
    excludeCredentials: exclude.map((p) => ({ id: Buffer.from(p.credential_id).toString('base64url'), transports: p.transports })),
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
    supportedAlgorithmIDs: ALGORITHMS,
  });
}

/**
 * 登録の応答を確かめる。失敗は ApiError（400）。
 * @returns {Promise<{credentialId: Buffer, publicKey: Buffer, counter: number, transports: string[], aaguid: string|null,
 *                    backupEligible: boolean, backedUp: boolean}>}
 */
async function verifyRegistration(cfg, response, expectedChallenge) {
  if (!checkResponseShape(response)) throw registerFailed();
  let v;
  try {
    v = await verifyRegistrationResponse({
      response,
      expectedChallenge,
      expectedOrigin: cfg.publicOrigin,
      expectedRPID: cfg.rpId,
      requireUserVerification: true,
      supportedAlgorithmIDs: ALGORITHMS,
    });
  } catch {
    throw registerFailed();
  }
  if (!v.verified || !v.registrationInfo) throw registerFailed();
  const info = v.registrationInfo;
  const aaguid = info.aaguid && info.aaguid !== NIL_UUID ? info.aaguid : null;
  return {
    credentialId: Buffer.from(info.credential.id, 'base64url'),
    publicKey: Buffer.from(info.credential.publicKey),
    counter: info.credential.counter,
    transports: cleanTransports(info.credential.transports ?? response.response.transports),
    aaguid,
    backupEligible: info.credentialDeviceType === 'multiDevice',
    backedUp: !!info.credentialBackedUp,
  };
}

/** 登録できたパスキーを保存する。重複（同じ認証器の 2 度目）は CONFLICT。@returns {Promise<string>} passkey id */
async function insertPasskey(q, userId, reg, label) {
  try {
    const r = await q(
      `INSERT INTO passkeys (user_id, credential_id, public_key, sign_count, transports, aaguid, backup_eligible, backed_up, label)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [userId, reg.credentialId, reg.publicKey, reg.counter, reg.transports, reg.aaguid, reg.backupEligible, reg.backedUp,
        label || defaultLabel(reg.aaguid, reg.transports)],
    );
    return r.rows[0].id;
  } catch (e) {
    if (e.code === '23505') throw new ApiError(409, 'CONFLICT', 'このパスキーはすでに登録されています');
    throw e;
  }
}

/** ログインの options（ユーザ名なし）。本人確認（03 §11）は allow に本人のパスキーを渡す。 */
function authenticationOptions(cfg, allow = []) {
  return generateAuthenticationOptions({
    rpID: cfg.rpId,
    allowCredentials: allow.map((p) => ({
      id: Buffer.from(p.credential_id).toString('base64url'),
      ...(p.transports && p.transports.length ? { transports: p.transports } : {}),
    })),
    userVerification: 'required',
    timeout: LOGIN_TTL_SEC * 1000,
  });
}

/** ログインの応答の credential ID（形が違えば null）。 */
function credentialIdOf(response) {
  if (!checkResponseShape(response)) return null;
  return Buffer.from(response.id, 'base64url');
}

/**
 * ログインの応答を確かめる。署名・チャレンジ・origin・RP ID・UV の失敗は ApiError（401）。
 * @param {{user_id: string, credential_id: Buffer, public_key: Buffer, sign_count: string|number, transports: string[]}} passkey
 * @returns {Promise<{newCounter: number, regressed: boolean, backedUp: boolean}>}
 */
async function verifyAuthentication(cfg, response, expectedChallenge, passkey) {
  if (!checkResponseShape(response)) throw loginFailed();
  // 発見可能な資格情報なので userHandle が来る。来たら、そのパスキーの持ち主と一致すること
  const handle = response.response.userHandle;
  if (handle !== undefined && handle !== null && handle !== uuidToBytes(passkey.user_id).toString('base64url')) {
    throw loginFailed();
  }
  let v;
  try {
    v = await verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin: cfg.publicOrigin,
      expectedRPID: cfg.rpId,
      requireUserVerification: true,
      credential: {
        id: Buffer.from(passkey.credential_id).toString('base64url'),
        publicKey: new Uint8Array(passkey.public_key),
        counter: 0, // 回数は署名を確かめた後で比べる（上の説明）
        transports: passkey.transports,
      },
    });
  } catch {
    throw loginFailed();
  }
  if (!v.verified) throw loginFailed();
  const newCounter = v.authenticationInfo.newCounter;
  const stored = Number(passkey.sign_count);
  return {
    newCounter,
    regressed: (newCounter > 0 || stored > 0) && newCounter <= stored,
    backedUp: !!v.authenticationInfo.credentialBackedUp,
  };
}

module.exports = {
  registrationOptions, verifyRegistration, insertPasskey, authenticationOptions, verifyAuthentication,
  credentialIdOf, defaultLabel, uuidToBytes,
  ALGORITHMS, LOGIN_TTL_SEC, REGISTER_TTL_SEC,
};
