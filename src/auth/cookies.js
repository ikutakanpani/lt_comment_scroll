'use strict';

// Cookie。仕様: doc/v2/03_accounts_auth.md §10
//   すべて __Host- 接頭辞（Secure・Path=/・Domain なし）・HttpOnly・SameSite=Lax。
//   外部 SSO の結び付け（sso）も Lax（Google・GitHub の戻りはトップレベルの GET の移動なので届く。03 §9.2）。
//   値は randomToken()（base64url）なのでエスケープは要らない。

const NAMES = Object.freeze({
  session: '__Host-ltcs_sid',
  guest: '__Host-ltcs_gid',
  device: '__Host-ltcs_did',
  sso: '__Host-ltcs_sso',
});

/** Cookie ヘッダを読む（同じ名前が複数あれば最初のもの）。 */
function parseCookies(header) {
  const out = Object.create(null);
  if (typeof header !== 'string' || !header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const name = part.slice(0, i).trim();
    if (!name || name in out) continue;
    out[name] = part.slice(i + 1).trim();
  }
  return out;
}

function serialize(name, value, maxAgeSec) {
  return `${name}=${value}; Path=/; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}; Secure; HttpOnly; SameSite=Lax`;
}

function setCookie(res, name, value, maxAgeSec) {
  res.append('Set-Cookie', serialize(name, value, maxAgeSec));
}

function clearCookie(res, name) {
  res.append('Set-Cookie', serialize(name, '', 0));
}

module.exports = { NAMES, parseCookies, setCookie, clearCookie };
