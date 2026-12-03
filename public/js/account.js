// アカウント設定（/account）。仕様: doc/v2/09_portal_pwa.md §2.11、03_accounts_auth.md §8・§10・§15
//   ニックネーム・メールアドレス（本人の申告）、パスキー（一覧・追加・名前・削除）、ログイン中の端末（個別・ほか全部のログアウト）、
//   所属テナント（脱退）、退会（ニックネームの入力で確かめる）、ログアウト。回復の直後は案内を出す。
//   外部 SSO の連携・解除（03 §9.2。連携・解除の前に本人確認。§11）と、画面の表示（明るい・暗い）。
import { api, applyTheme, el, errorMessage, fmtWhen, getTheme, navigate, toaster, toggleTheme } from './common.js';
import { createPasskey, isCancel, passkeySupported } from './webauthn.js';
import { passkeyNudge } from './portal.js';
import { initPwa, notifyLogout } from './pwa.js';
import { ssoNote, takeSsoNote, withReauth } from './sso.js';

const $ = (id) => document.getElementById(id);
const state = { me: null, identities: null };

// 結果の知らせは画面の下に重ねる（下の方の「脱退」「削除」の結果も見える）
const message = toaster($('ac-msg'));
const FIELD_NAMES = { nickname: 'ニックネーム', email: 'メールアドレス', label: 'パスキーの名前', confirm: 'ニックネームの確認' };
function failText(e) {
  if (e && e.name === 'InvalidStateError') return 'この端末（またはパスキーの同期先）には、すでにこのアカウントのパスキーがあります。別の端末で追加してください。';
  const d = e && e.details;
  if (d && typeof d === 'object') {
    const lines = Object.entries(d).filter(([k]) => FIELD_NAMES[k]).map(([k, v]) => `${FIELD_NAMES[k]}: ${v}`);
    if (lines.length) return lines.join('\n');
  }
  return (e && e.message) || errorMessage(e && e.code);
}
const btn = (text, onClick, cls = 'btn ghost small') => el('button', { class: cls, text, attrs: { type: 'button' }, on: { click: onClick } });

async function loadMe() {
  state.me = await api('/api/me');
  $('ac-nick').value = state.me.user.nickname;
  $('ac-email').value = state.me.user.email || '';
  passkeyNudge(state.me, $('ac-passkey-nudge'));
  $('ac-tenants').replaceChildren(...state.me.memberships.map((m) => el('li', { class: 'row' }, [
    el('span', { text: `${m.tenant.name}（${m.status === 'active' ? '参加中' : m.status === 'pending' ? '承認待ち' : '参加できません'}）` }),
    // 参加禁止は脱退できない（押すと 403 になるので出さない）。承認待ちは申し込みの取り下げ、却下は一覧から消す
    m.status === 'banned' ? null : btn({ pending: '申し込みを取り下げる', rejected: '一覧から消す' }[m.status] || '脱退', async () => {
      if (!confirm(`「${m.tenant.name}」から脱退しますか？`)) return;
      try {
        await api(`/api/me/tenants/${encodeURIComponent(m.tenant.slug)}/leave`, { method: 'POST' });
        message('脱退しました。', false);
        await loadMe();
      } catch (e) { message(failText(e)); }
    }),
  ].filter(Boolean))));
}

async function loadPasskeys() {
  const { passkeys } = await api('/api/me/passkeys');
  $('ac-passkeys').replaceChildren(...passkeys.map((p) => el('li', { class: 'row', attrs: { 'data-passkey': p.id } }, [
    el('span', { text: `${p.label || '名前なし'}${p.synced ? '（同期）' : ''}・登録 ${fmtWhen(p.createdAt)}${p.lastUsedAt ? `・最後に使った日 ${fmtWhen(p.lastUsedAt)}` : ''}` }),
    btn('名前', async () => {
      const label = prompt('パスキーの名前', p.label || '');
      if (label === null) return;
      try {
        await api(`/api/me/passkeys/${p.id}`, { method: 'PATCH', body: { label } });
        await loadPasskeys();
      } catch (e) { message(failText(e)); }
    }),
    btn('削除', async () => {
      if (!confirm('このパスキーを削除しますか？')) return;
      try {
        await api(`/api/me/passkeys/${p.id}`, { method: 'DELETE' });
        await Promise.all([loadPasskeys(), loadMe(), loadIdentities()]);
      } catch (e) { message(failText(e)); }
    }),
  ])));
}

async function addPasskey() {
  message('');
  if (!passkeySupported()) { message('このブラウザはパスキーに対応していません。'); return; }
  try {
    // 追加には本人確認が要る（10 分を過ぎていれば、前からのパスキーか連携済みの SSO で確かめてから。03 §11）
    const o = await withReauth(() => api('/api/me/passkeys/options', { method: 'POST' }), reauthOpts());
    if (!o) return; // SSO の本人確認へ移った（戻ったら、もう一度「追加」を押す）
    const response = await createPasskey(o.options);
    await api('/api/me/passkeys', { method: 'POST', body: { flowId: o.flowId, response, label: '' } });
    message('パスキーを追加しました。', false);
    await Promise.all([loadPasskeys(), loadMe()]);
  } catch (e) {
    if (!isCancel(e)) message(failText(e));
  }
}

// ===== 外部 SSO の連携 =====
// 本人確認はパスキーで。パスキーの無い人は、連携済みの SSO へ移って確かめる（戻ったら ?sso=reauthed）
const reauthOpts = () => ({
  ssoKinds: ((state.identities && state.identities.providers) || []).filter((p) => p.linked && p.enabled).map((p) => p.kind),
  returnTo: '/account#sso',
});

async function loadIdentities() {
  const r = await api('/api/me/identities');
  state.identities = r;
  $('sso').classList.toggle('hidden', !r.providers.length);
  $('ac-sso').replaceChildren(...r.providers.map((p) => el('li', { class: 'row', attrs: { 'data-idp': p.kind } }, [
    el('img', { class: `sso-badge ${p.kind}`, attrs: { src: `/icons/sso/${p.kind}.svg`, alt: '', width: '20', height: '20' } }),
    el('span', {
      class: 'grow',
      text: p.linked
        ? `${p.name}: 連携中${p.linked.email ? `（${p.linked.email}）` : ''}・最後に使った日 ${fmtWhen(p.linked.lastUsedAt || p.linked.createdAt)}`
        : `${p.name}: 連携していません${p.enabled ? '' : '（いまは使えません）'}`,
    }),
    p.linked ? btn('解除', () => unlink(p)) : p.enabled ? btn('連携する', () => link(p)) : null,
  ].filter(Boolean))));
}

async function link(p) {
  message('');
  try {
    // 本人確認が要るとき（10 分を過ぎた）は、確かめてから IdP へ
    const r = await withReauth(() => api(`/api/auth/sso/${p.kind}/start`, { method: 'POST', body: { intent: 'link' } }), reauthOpts());
    if (r && r.url) navigate(r.url);
  } catch (e) {
    if (!isCancel(e)) message(failText(e));
  }
}

async function unlink(p) {
  if (!confirm(`${p.name} の連携を解除しますか？`)) return;
  message('');
  try {
    const r = await withReauth(() => api(`/api/me/identities/${p.linked.id}`, { method: 'DELETE' }), reauthOpts());
    if (!r) return; // SSO の本人確認へ移った
    message('連携を解除しました。', false);
    await Promise.all([loadIdentities(), loadMe()]);
  } catch (e) {
    if (!isCancel(e)) message(failText(e));
  }
}

async function loadSessions() {
  const { sessions } = await api('/api/me/sessions');
  $('ac-sessions').replaceChildren(...sessions.map((s) => el('li', { class: 'row' }, [
    el('span', { text: [s.current ? 'この端末' : 'ほかの端末', s.browser, fmtWhen(s.lastSeenAt || s.createdAt), s.ip].filter(Boolean).join('・') }),
    s.current ? null : btn('ログアウト', async () => {
      try {
        await api(`/api/me/sessions/${encodeURIComponent(s.id)}`, { method: 'DELETE' });
        await loadSessions();
      } catch (e) { message(failText(e)); }
    }),
  ].filter(Boolean))));
}

async function main() {
  applyTheme();
  initPwa();
  if (new URLSearchParams(location.search).get('recovered')) $('ac-recovered').classList.remove('hidden');
  try {
    await loadMe();
  } catch (e) {
    if (e.status === 401) navigate(`/login?returnTo=${encodeURIComponent('/account')}`);
    return;
  }
  for (const load of [loadPasskeys, loadIdentities, loadSessions]) load().catch((e) => message(`一覧を読み込めませんでした: ${failText(e)}`));
  // 外部 SSO から戻った（連携・本人確認）
  const note = takeSsoNote();
  if (note) {
    const n = ssoNote(note.code, note.idp);
    message(n.text, !n.ok);
  }
  // 表示（明るい・暗い）
  const syncTheme = () => { $('ac-theme').textContent = getTheme() === 'light' ? '暗い表示にする' : '明るい表示にする'; };
  syncTheme();
  $('ac-theme').addEventListener('click', () => { toggleTheme(); syncTheme(); });
  $('ac-save').addEventListener('click', async () => {
    message('');
    try {
      await api('/api/me', { method: 'PATCH', body: { nickname: $('ac-nick').value.trim(), email: $('ac-email').value.trim() } });
      message('保存しました。', false);
      await loadMe();
    } catch (e) { message(failText(e)); }
  });
  $('ac-add').addEventListener('click', addPasskey);
  // 全端末からログアウト（この端末も。[03] §10）。1 つずつ外すときは一覧の「ログアウト」
  $('ac-signout-all').addEventListener('click', async () => {
    if (!confirm('この端末も含めて、すべての端末からログアウトします。よろしいですか？')) return;
    try {
      await api('/api/me/sessions', { method: 'DELETE' });
    } catch (e) {
      if (e.status !== 401) { message(failText(e)); return; }
    }
    notifyLogout();
    navigate('/login');
  });
  $('ac-logout').addEventListener('click', async () => {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch (e) { /* 失効済みでもログインへ */ }
    notifyLogout();
    navigate('/login');
  });
  $('ac-delete').addEventListener('click', async () => {
    if (!confirm('退会すると元に戻せません。退会しますか？')) return;
    try {
      await api('/api/me', { method: 'DELETE', body: { confirm: $('ac-confirm').value } });
      navigate('/login');
    } catch (e) { message(failText(e)); }
  });
}

main();
