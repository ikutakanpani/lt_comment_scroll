// サーバ管理の「外部 SSO」（Google・GitHub の鍵の設定）。仕様: doc/v2/03_accounts_auth.md §9.1、09 §2.12
//   秘密（クライアント シークレット）は書き込むだけ（設定済みかだけ出す）。変更・削除は本人確認（03 §11）。
//   リダイレクト URI を写して各社の設定に入れる。連携している人がいる IdP は削除できない（止めるだけ）。
import { api, el, errorMessage } from './common.js';
import { btn, checkbox, copyField, field, input, pill } from './admin-kit.js';
import { ssoNote, takeSsoNote, withReauth } from './sso.js';
import { isCancel } from './webauthn.js';

// 各社の登録の画面（入れる値の名前は各社の画面の言葉に合わせる）
const KINDS = {
  google: {
    id: 'クライアント ID', secret: 'クライアント シークレット',
    help: { href: 'https://console.cloud.google.com/auth/clients', text: 'Google Cloud のコンソール（OAuth クライアント）を開く' },
    note: '種類は「ウェブ アプリケーション」。「承認済みのリダイレクト URI」に上の URI を入れます。',
  },
  github: {
    id: 'Client ID', secret: 'Client secret',
    help: { href: 'https://github.com/settings/developers', text: 'GitHub の Developer settings（OAuth Apps）を開く' },
    note: '「Authorization callback URL」に上の URI を入れます。',
  },
};
const FIELD_NAMES = { clientId: 'ID', clientSecret: 'シークレット', enabled: '使う', allowSignup: '新規登録' };

function failText(e) {
  const d = e && e.details;
  if (d && typeof d === 'object') {
    const lines = Object.entries(d).map(([k, v]) => `${FIELD_NAMES[k] || k}: ${v}`);
    if (lines.length) return lines.join('\n');
  }
  return (e && e.message) || errorMessage(e && e.code);
}

/**
 * 外部 SSO の区分を描く。
 * @param {HTMLElement} box 区分の中身を入れる所
 * @param {(text: string, bad?: boolean) => void} say 知らせ
 */
export async function renderSso(box, say) {
  // 本人確認で SSO へ移って戻った（パスキーの無いサーバ管理者。?sso=reauthed）
  const note = takeSsoNote();
  if (note) {
    const n = ssoNote(note.code, note.idp);
    say(n.text, !n.ok);
  }
  let idps;
  try {
    ({ idps } = await api('/api/sys/idps'));
  } catch (e) {
    box.replaceChildren(el('p', { class: 'muted', text: `読み込めませんでした: ${failText(e)}` }));
    return;
  }
  box.replaceChildren(
    el('p', { class: 'muted', text: '各社で登録した OAuth アプリの値を入れます。秘密の値は、保存した後は表示しません。' }),
    ...idps.map((x) => card(x, () => renderSso(box, say), say)),
  );
}

function card(x, reload, say) {
  const k = KINDS[x.kind];
  const plain = { autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off' };
  const clientId = input(x.clientId || '', { ...plain, 'data-field': 'clientId' });
  const secret = input('', { type: 'password', autocomplete: 'new-password', 'data-field': 'clientSecret', placeholder: x.configured ? '（設定済み）' : '' });
  const enabled = checkbox('使う（ログイン・連携のボタンを出す）', x.configured ? x.enabled : true);
  const signup = checkbox('招待リンクからの新規登録にも使う', x.allowSignup);
  const save = btn('保存', async () => {
    say('');
    if (x.configured && x.enabled && !enabled.box.checked && x.linked
      && !confirm(`${x.name} を止めると、連携している ${x.linked} 人は ${x.name} でログインできなくなります（パスキーなど、ほかの方法があればログインできます）。止めますか？`)) return;
    const body = { clientId: clientId.value.trim(), enabled: enabled.box.checked, allowSignup: signup.box.checked };
    if (secret.value.trim()) body.clientSecret = secret.value.trim();
    save.disabled = true;
    try {
      const r = await withReauth(() => api(`/api/sys/idps/${x.kind}`, { method: 'PUT', body }), { returnTo: '/sys#sso' });
      if (r) {
        say(`${x.name} を保存しました。`, false);
        await reload();
      }
    } catch (e) {
      if (!isCancel(e)) say(failText(e));
    } finally {
      save.disabled = false;
    }
  }, 'btn small', { 'data-save': x.kind });
  const del = x.configured ? btn('設定を消す', async () => {
    if (!confirm(`${x.name} の設定を消しますか？`)) return;
    say('');
    try {
      const r = await withReauth(() => api(`/api/sys/idps/${x.kind}`, { method: 'DELETE' }), { returnTo: '/sys#sso' });
      if (r) {
        say(`${x.name} の設定を消しました。`, false);
        await reload();
      }
    } catch (e) {
      if (!isCancel(e)) say(failText(e));
    }
  }, 'btn ghost small') : null;
  const state = !x.configured ? pill('未設定', 'off') : x.enabled ? pill('使用中', 'visible') : pill('止めています', 'off');
  return el('div', { class: 'card', attrs: { 'data-idp': x.kind } }, [
    el('h3', {}, [
      el('img', { class: `sso-badge ${x.kind}`, attrs: { src: `/icons/sso/${x.kind}.svg`, alt: '', width: '20', height: '20' } }),
      el('span', { text: x.name }),
      state,
      x.linked ? el('span', { class: 'muted', text: `連携 ${x.linked} 人` }) : null,
    ].filter(Boolean)),
    field('リダイレクト URI（先方の設定に写します）', copyField(x.redirectUri)),
    el('p', { class: 'muted' }, [el('a', { text: k.help.text, attrs: { href: k.help.href, target: '_blank', rel: 'noopener' } }), ` ${k.note}`]),
    el('div', { class: 'form-grid' }, [field(k.id, clientId), field(k.secret, secret)]),
    el('div', { class: 'row' }, [enabled.node, signup.node]),
    el('div', { class: 'row' }, [save, del].filter(Boolean)),
  ].filter(Boolean));
}
