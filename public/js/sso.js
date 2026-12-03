// 外部 SSO（Google・GitHub）と本人確認の画面の部品。仕様: doc/v2/03_accounts_auth.md §9・§11、09 §2.1・§2.2・§2.11
//   ボタンは各社の決まりに合わせる（Google は白地に G のロゴ、GitHub は黒地にロゴ）。
//   始めるのは CSRF の守りのある API（POST /api/auth/sso/{idp}/start）で、返った IdP の URL へ移る。
import { api, el, errorMessage, navigate } from './common.js';
import { getPasskey } from './webauthn.js';

export const SSO_NAMES = { google: 'Google', github: 'GitHub' };
const LABELS = {
  login: { google: 'Google でログイン', github: 'GitHub でログイン' },
  signup: { google: 'Google で登録', github: 'GitHub で登録' },
};

/** 戻り（?sso=…&idp=…）の文言。ok は成功の知らせか */
export function ssoNote(code, idp) {
  const n = SSO_NAMES[idp] || '外部サービス';
  const notes = {
    unlinked: [`この ${n} のアカウントは、まだ連携されていません。招待リンクから登録するか、パスキーでログインしてからアカウント設定で連携してください。`, false],
    expired: ['時間切れです。もう一度お試しください。', false],
    failed: [`${n} でのログインに失敗しました。もう一度お試しください。`, false],
    cancelled: [`${n} でのログインを取りやめました。`, false],
    disabled: ['このアカウントは停止されています。', false],
    unavailable: [`${n} でのログインは、いまは使えません。`, false],
    linked: [`${n} を連携しました。次からは ${n} でもログインできます。`, true],
    already: [`この ${n} のアカウントは、すでに連携しています。`, false],
    taken: [`この ${n} のアカウントは、別のアカウントに連携されています。`, false],
    reauth: ['本人確認から時間がたちました。もう一度お試しください。', false],
    reauthed: ['本人確認できました。続けて操作してください。', true],
    mismatch: [`この ${n} のアカウントは、ログイン中のアカウントに連携されていません。`, false],
  };
  const [text, ok] = notes[code] || ['外部サービスでのログインに失敗しました。もう一度お試しください。', false];
  return { text, ok };
}

/** 戻りの印（?sso=・?idp=）を URL から消す（再読み込みで同じ知らせを出さない）。読んだ値を返す */
export function takeSsoNote() {
  const q = new URLSearchParams(location.search);
  const code = q.get('sso');
  if (!code) return null;
  const idp = q.get('idp');
  q.delete('sso');
  q.delete('idp');
  try { history.replaceState(null, '', `${location.pathname}${q.toString() ? `?${q}` : ''}${location.hash}`); } catch (e) { /* 試験など */ }
  return { code, idp };
}

/** 使える IdP（ログイン不要）。取れなければ空 */
export async function listSsoProviders() {
  try {
    return (await api('/api/auth/sso/providers')).providers || [];
  } catch (e) {
    return [];
  }
}

// ホーム画面に追加して開いた iPhone・iPad の判定は common.js の standaloneIos（発表ページでも使う）
export { standaloneIos } from './common.js';

/** IdP へ移る（失敗は onError へ） */
export async function startSso(kind, intent, extra = {}) {
  const r = await api(`/api/auth/sso/${encodeURIComponent(kind)}/start`, { method: 'POST', body: { intent, ...extra } });
  navigate(r.url);
}

/**
 * 各社のボタン（ロゴと文言）。
 * @param {{kind: string, name: string}} p
 * @param {'login'|'signup'} intent
 */
export function ssoButton(p, intent, extra = {}, onError = null) {
  const b = el('button', { class: `btn sso ${p.kind}`, attrs: { type: 'button', 'data-idp': p.kind } }, [
    el('img', { attrs: { src: `/icons/sso/${p.kind}.svg`, alt: '', width: '20', height: '20' } }),
    el('span', { text: (LABELS[intent] || LABELS.login)[p.kind] || p.name }),
  ]);
  b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      await startSso(p.kind, intent, extra);
    } catch (e) {
      b.disabled = false;
      if (onError) onError(e.message || errorMessage(e.code));
    }
  });
  return b;
}

/**
 * 本人確認（03 §11）: パスキー。パスキーの無い人は、連携済みの SSO へ移る（戻ったら ?sso=reauthed）。
 * @returns {Promise<boolean|null>} 確かめられたら true、SSO へ移るときは null
 */
export async function reauthenticate({ ssoKinds = [], returnTo = location.pathname } = {}) {
  let o;
  try {
    o = await api('/api/auth/reauth/options', { method: 'POST', body: {} });
  } catch (e) {
    if (e.code === 'NO_PASSKEY' && ssoKinds.length) {
      await startSso(ssoKinds[0], 'reauth', { returnTo });
      return null;
    }
    throw e;
  }
  const response = await getPasskey(o.options);
  await api('/api/auth/reauth/verify', { method: 'POST', body: { flowId: o.flowId, response } });
  return true;
}

/** fn を実行し、本人確認が要ると言われたら（REAUTH_REQUIRED）確かめてからもう一度。SSO へ移ったときは null */
export async function withReauth(fn, opts) {
  try {
    return await fn();
  } catch (e) {
    if (e.code !== 'REAUTH_REQUIRED') throw e;
    const ok = await reauthenticate(opts);
    if (!ok) return null;
    return fn();
  }
}
