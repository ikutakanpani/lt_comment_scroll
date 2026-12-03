// パスキー（WebAuthn）のブラウザ側。仕様: doc/v2/03_accounts_auth.md §3・§8
// サーバが返す options（JSON。@simplewebauthn/server の形）を navigator.credentials に渡せる形に直し、結果を JSON で返す。
// 新しいブラウザは PublicKeyCredential.parse…FromJSON と credential.toJSON() を使い、無ければ自前で変換する。

const b64uToBuf = (s) => {
  const str = String(s).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(str + '='.repeat((4 - (str.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out.buffer;
};
const bufToB64u = (buf) => {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** このブラウザでパスキーを使えるか */
export function passkeySupported() {
  return typeof window.PublicKeyCredential !== 'undefined' && !!navigator.credentials;
}

/** 入力欄の自動入力（Conditional UI）に対応しているか */
export async function conditionalSupported() {
  try {
    return !!(window.PublicKeyCredential && PublicKeyCredential.isConditionalMediationAvailable
      && await PublicKeyCredential.isConditionalMediationAvailable());
  } catch (e) {
    return false;
  }
}

function toJSON(cred) {
  if (cred && typeof cred.toJSON === 'function') return cred.toJSON();
  const r = cred.response;
  const base = {
    id: cred.id,
    rawId: bufToB64u(cred.rawId),
    type: cred.type,
    clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
    authenticatorAttachment: cred.authenticatorAttachment || undefined,
  };
  if (r.attestationObject) {
    return {
      ...base,
      response: {
        clientDataJSON: bufToB64u(r.clientDataJSON),
        attestationObject: bufToB64u(r.attestationObject),
        transports: r.getTransports ? r.getTransports() : [],
      },
    };
  }
  return {
    ...base,
    response: {
      clientDataJSON: bufToB64u(r.clientDataJSON),
      authenticatorData: bufToB64u(r.authenticatorData),
      signature: bufToB64u(r.signature),
      userHandle: r.userHandle ? bufToB64u(r.userHandle) : undefined,
    },
  };
}

/** 登録（新規登録・回復・パスキーの追加） */
export async function createPasskey(options) {
  const P = window.PublicKeyCredential;
  const publicKey = P && P.parseCreationOptionsFromJSON ? P.parseCreationOptionsFromJSON(options) : {
    ...options,
    challenge: b64uToBuf(options.challenge),
    user: { ...options.user, id: b64uToBuf(options.user.id) },
    excludeCredentials: (options.excludeCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) })),
  };
  return toJSON(await navigator.credentials.create({ publicKey }));
}

/** ログイン（conditional: 入力欄の自動入力から。signal で取りやめられる） */
export async function getPasskey(options, { conditional = false, signal } = {}) {
  const P = window.PublicKeyCredential;
  const publicKey = P && P.parseRequestOptionsFromJSON ? P.parseRequestOptionsFromJSON(options) : {
    ...options,
    challenge: b64uToBuf(options.challenge),
    allowCredentials: (options.allowCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) })),
  };
  const req = { publicKey };
  if (conditional) req.mediation = 'conditional';
  if (signal) req.signal = signal;
  return toJSON(await navigator.credentials.get(req));
}

/** 取りやめ（ユーザが閉じた）か */
export const isCancel = (e) => !!e && (e.name === 'NotAllowedError' || e.name === 'AbortError');
