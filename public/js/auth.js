// 入口の画面（ログイン・招待・ゲスト参加・回復）。仕様: doc/v2/09_portal_pwa.md §2.1〜§2.4、03_accounts_auth.md §3〜§7・§12
//   /login              パスキーでログイン（ユーザ名なし。対応ブラウザでは入力欄の自動入力も）・外部 SSO（Google・GitHub）
//   /invite/{token}     招待: ログインして参加（目立たせる）／新規登録（外部 SSO、またはメールアドレス・ニックネーム・規約 → パスキー）。
//                       SSO から戻ったら（?sso=signup）メールアドレス・ニックネーム・規約を確かめて登録（03 §3.2）
//   /g/{token}          ゲスト参加リンク: 入口はリンクごと（03 §7.1）。ゲスト参加（ニックネーム・規約 → 大会ページ）、
//                       ログイン、アカウントでの参加（新規登録・ログイン済みの人の参加。承認制なら承認待ち）
//   /recover/{token}    回復: 「あなたのアカウントですか」→ 新しいパスキーを登録
// 使えないリンクは理由を出さず「このリンクは使えません」だけ。メールは送らない（D-07）。
import { api, applyTheme, el, errorMessage, localPath, navigate, SITE_NAME } from './common.js';
import { passkeySupported, conditionalSupported, createPasskey, getPasskey, isCancel } from './webauthn.js';
import { initPwa } from './pwa.js';
import { listSsoProviders, ssoButton, ssoNote, standaloneIos, takeSsoNote } from './sso.js';

const titleEl = document.getElementById('a-title');
const body = document.getElementById('a-body');
const msgEl = document.getElementById('a-msg');
const parts = location.pathname.split('/').filter(Boolean);
const route = parts[0];
const token = parts[1] ? decodeURIComponent(parts[1]) : '';
const params = new URLSearchParams(location.search);

function show(title, ...children) {
  titleEl.textContent = title;
  document.title = `${title} — ${SITE_NAME}`;
  body.replaceChildren(...children.filter(Boolean));
}
function message(text, bad = true) {
  msgEl.textContent = text || '';
  msgEl.classList.toggle('hidden', !text);
  msgEl.classList.toggle('bad', !!bad);
}
const unusable = () => show('このリンクは使えません', el('p', { class: 'muted', text: '期限切れ・使用済み・取り消されたリンクです。発行した管理者にお問い合わせください。' }));
/** リンクを確かめられなかった: 使えないリンク（404）と、混雑（429）・通信の失敗を分ける（会場で一斉に開いたときに「使えない」と誤解させない） */
function linkFailed(e) {
  if (e && e.status === 404) { unusable(); return; }
  const again = button('再読み込み', () => location.reload());
  if (e && e.status === 429) {
    show('混み合っています', el('p', { class: 'muted', text: 'アクセスが集中しています。少し待ってから再読み込みしてください。' }), again);
    return;
  }
  show('つながりません', el('p', { class: 'muted', text: '通信に失敗しました。電波の良い場所で、少し待ってから再読み込みしてください。' }), again);
}
// 入力の誤りは「欄の名前: 理由」で出す。欄の名前が分からないもの（パスキーの検証・時間切れなど）はサーバの文を出す
const FIELD_NAMES = { email: 'メールアドレス', nickname: 'ニックネーム', acceptTerms: '同意' };
function failText(e) {
  if (e && e.name === 'InvalidStateError') return 'この端末（またはパスキーの同期先）には、すでにパスキーが登録されています。';
  const d = e && e.details;
  if (d && typeof d === 'object') {
    const lines = Object.entries(d).filter(([k]) => FIELD_NAMES[k]).map(([k, v]) => `${FIELD_NAMES[k]}: ${v}`);
    if (lines.length) return lines.join('\n');
  }
  return (e && e.message) || errorMessage(e && e.code);
}
const noPasskey = () => el('p', { class: 'notice', text: 'このブラウザはパスキーに対応していません。新しいブラウザ（Chrome・Edge・Safari・Firefox）でお試しください。' });
const button = (text, onClick, cls = 'btn') => el('button', { class: cls, text, attrs: { type: 'button' }, on: { click: onClick } });
const field = (label, input, note) => el('label', { class: 'field' }, [el('span', { text: label }), input, note ? el('small', { class: 'muted', text: note }) : null].filter(Boolean));
const busy = (btn, flag) => { btn.disabled = flag; };

// ===== ログイン =====
// サーバ（api()）の誤りか。ブラウザの DOMException にも数の code があるので、文字の code で見分ける
const serverError = (e) => !!e && typeof e.code === 'string';
const loginFailText = (e) => (serverError(e) ? (e.message || errorMessage(e.code)) : 'パスキーでログインできませんでした。');
async function passkeyLogin({ conditional = false, signal } = {}) {
  const { flowId, options } = await api('/api/auth/passkey/options', { method: 'POST', body: {} });
  const response = await getPasskey(options, { conditional, signal });
  const r = await api('/api/auth/passkey/verify', { method: 'POST', body: { flowId, response, returnTo: params.get('returnTo') || undefined } });
  navigate(localPath(r.next)); // 戻り先（returnTo）から決まる行き先。同じオリジンのパスだけへ移る（だめならポータル）
}

async function loginPage() {
  const help = el('div', { class: 'muted hidden' });
  const btn = button('パスキーでログイン', async () => {
    message('');
    if (conditionalAbort) conditionalAbort.abort();
    busy(btn, true);
    try {
      await passkeyLogin();
    } catch (e) {
      if (!isCancel(e)) message(loginFailText(e));
    } finally {
      busy(btn, false);
    }
  });
  const user = el('input', { attrs: { type: 'text', name: 'username', autocomplete: 'username webauthn', 'aria-label': 'パスキー（自動入力）', placeholder: 'パスキーを選ぶ' } });
  const note = takeSsoNote();
  const providers = await listSsoProviders();
  const ssoBox = providers.length ? el('div', { class: 'sso-list' }, [
    el('div', { class: 'or-sep', text: 'または' }),
    ...providers.map((p) => ssoButton(p, 'login', { returnTo: params.get('returnTo') || undefined }, (t) => message(t))),
    standaloneIos() ? el('p', { class: 'muted', text: 'ホーム画面から開いているときは、外部サービスでのログインがうまくいかないことがあります。そのときはブラウザで開くか、パスキーでログインしてください。' }) : null,
  ].filter(Boolean)) : null;
  show('ログイン',
    passkeySupported() ? null : noPasskey(),
    btn,
    user,
    ssoBox,
    el('p', {}, [
      button('パスキーを失くした', () => { help.textContent = 'テナントの管理者に「回復リンク」を依頼してください（メールでの回復はありません）。'; help.classList.remove('hidden'); }, 'linkish'),
      el('span', { text: ' ／ ' }),
      button('アカウントが無い', () => { help.textContent = 'アカウントは招待リンクから作ります。テナントの管理者に招待リンクを依頼してください。'; help.classList.remove('hidden'); }, 'linkish'),
    ]),
    help);
  if (note) {
    const n = ssoNote(note.code, note.idp);
    message(n.text, !n.ok);
  }
  // 入力欄の自動入力（対応ブラウザだけ。ボタンを押したら取りやめる）。選んだパスキーでサーバに断られたとき（画面を開いたまま
  // 5 分を過ぎた・削除したパスキーなど）は知らせて、少し待って自動入力をやり直す（要求は 1 回で使い切りのため。5 回まで）。
  // ブラウザがすぐ断る（自動入力が使えない環境）・通信の失敗・回数の上限ではやり直さない（2026-11-30: 間をあけずにやり直して
  // 要求が続き、同じ IP（会場の Wi-Fi）のログインの回数の上限を使い切っていた）
  let conditionalAbort = null;
  let restarts = 0;
  const startConditional = () => {
    conditionalAbort = new AbortController();
    const mine = conditionalAbort;
    passkeyLogin({ conditional: true, signal: mine.signal }).catch((e) => {
      if (isCancel(e) || mine.signal.aborted || conditionalAbort !== mine) return;
      if (!serverError(e)) return; // ブラウザ側の誤り: 自動入力はあきらめる（ボタンでは入れる）
      message(loginFailText(e));
      if (e.status === 0 || e.status === 429 || restarts >= 5) return;
      restarts += 1;
      setTimeout(() => { if (conditionalAbort === mine) startConditional(); }, 1500);
    });
  };
  if (passkeySupported() && await conditionalSupported()) startConditional();
}

// ===== 招待 =====
async function invitePage() {
  let info;
  try {
    info = await api(`/api/invites/${encodeURIComponent(token)}`);
  } catch (e) {
    linkFailed(e);
    return;
  }
  const head = el('p', { text: `「${info.tenant.name}」への招待です。${info.approval === 'manual' ? '管理者の承認の後に参加できます。' : ''}` });
  if (info.loggedIn) {
    // 共用の端末で別の人のアカウントのまま参加しないよう、ログイン中のアカウントを出す
    const who = info.account ? el('p', { class: 'muted', text: `ログイン中: ${info.account.nickname}（別の人なら、ログアウトしてから開き直してください）` }) : null;
    if (info.membership === 'active') {
      show('参加済みです', head, who, button('テナントのホームへ', () => navigate(`/t/${info.tenant.slug}`)));
      return;
    }
    if (info.membership === 'pending') {
      show('承認待ちです', head, who, el('p', { class: 'muted', text: 'すでに参加を申し込んでいます。管理者の承認をお待ちください。' }), button('ポータルへ', () => navigate('/portal')));
      return;
    }
    if (info.membership === 'banned') {
      show('参加できません', head, who, el('p', { class: 'muted', text: 'このテナントには参加できません。' }));
      return;
    }
    const join = button('このアカウントで参加する', async () => {
      busy(join, true);
      try {
        const r = await api(`/api/invites/${encodeURIComponent(token)}/accept`, { method: 'POST', body: {} });
        navigate(r.next);
      } catch (e) {
        message(failText(e));
        busy(join, false);
      }
    });
    show('招待', head, who, join);
    return;
  }
  // 外部 SSO から戻った（新規）: IdP の情報を初期値にして、確かめてから登録する（03 §3.2）
  const note = takeSsoNote();
  if (note && note.code === 'signup' && await ssoSignup(head)) return;
  if (note && note.code !== 'signup') {
    const n = ssoNote(note.code, note.idp);
    message(n.text, !n.ok);
  }
  const loginBtn = button('アカウントをお持ちの方: ログインして参加', () => navigate(`/login?returnTo=${encodeURIComponent(location.pathname)}`));
  show('招待',
    head,
    loginBtn,
    el('h2', { text: 'はじめての方: 新規登録' }),
    ...await signupForm({ invite: token }, (r) => navigate(r.next), 'すでにアカウントをお持ちの方は、上の「ログインして参加」から。'));
}

/**
 * 新規登録の欄（外部 SSO のボタン、またはメールアドレス・ニックネーム・規約 → パスキー）。招待とゲスト参加リンクで共通。
 * @param {{invite: string}|{guestLink: string}} ticket 登録の入口（サーバへそのまま渡す）
 * @param {(r: {next: string, membership: {status: string}}) => void} after 登録できた後
 * @param {string} [haveNote] 外部 SSO のボタンの下に出す、アカウントを持つ人への案内
 * @returns {Promise<Node[]>}
 */
async function signupForm(ticket, after, haveNote) {
  const providers = (await listSsoProviders()).filter((p) => p.signup);
  const email = el('input', { attrs: { type: 'email', autocomplete: 'email', required: '' } });
  const nick = el('input', { attrs: { type: 'text', autocomplete: 'nickname', maxlength: '32', required: '' } });
  const terms = el('input', { attrs: { type: 'checkbox' } });
  const signup = button('パスキーを作って登録', async () => {
    message('');
    if (!terms.checked) { message('利用規約とプライバシーポリシーへの同意が必要です。'); return; }
    busy(signup, true);
    try {
      const o = await api('/api/auth/signup/options', { method: 'POST', body: { ...ticket, email: email.value.trim(), nickname: nick.value.trim(), acceptTerms: true } });
      const response = await createPasskey(o.options);
      const r = await api('/api/auth/signup/complete', { method: 'POST', body: { flowId: o.flowId, response } });
      after(r);
    } catch (e) {
      if (!isCancel(e)) message(failText(e));
      busy(signup, false);
    }
  }, 'btn ghost');
  return [
    providers.length ? el('div', { class: 'sso-list' }, [
      ...providers.map((p) => ssoButton(p, 'signup', ticket, (t) => message(t))),
      haveNote ? el('p', { class: 'muted', text: haveNote }) : null,
      el('div', { class: 'or-sep', text: 'または、パスキーで登録' }),
    ].filter(Boolean)) : null,
    passkeySupported() ? null : noPasskey(),
    field('メールアドレス', email, '管理者に表示されます'),
    field('ニックネーム', nick, 'コメントに表示される名前'),
    consent(terms),
    signup,
  ].filter(Boolean);
}

/**
 * 外部 SSO で登録（IdP から戻った後）。初期値が取れなければ（時間切れ）false を返し、ふつうの招待の画面を出す。
 */
async function ssoSignup(head, title = '招待', after = (r) => navigate(r.next)) {
  let pre;
  try {
    pre = await api('/api/auth/sso/signup');
  } catch (e) {
    message('時間切れです。もう一度お試しください。');
    return false;
  }
  const email = el('input', { attrs: { type: 'email', autocomplete: 'email', required: '' } });
  email.value = pre.email || '';
  const nick = el('input', { attrs: { type: 'text', autocomplete: 'nickname', maxlength: '32', required: '' } });
  nick.value = pre.nickname || '';
  const terms = el('input', { attrs: { type: 'checkbox' } });
  const go = button('登録する', async () => {
    message('');
    if (!terms.checked) { message('利用規約とプライバシーポリシーへの同意が必要です。'); return; }
    busy(go, true);
    try {
      const r = await api('/api/auth/sso/signup/complete', { method: 'POST', body: { email: email.value.trim(), nickname: nick.value.trim(), acceptTerms: true } });
      after(r);
    } catch (e) {
      message(failText(e));
      busy(go, false);
    }
  });
  const emailNote = pre.emailVerified && pre.email
    ? `${pre.provider.name} で確認済みのアドレスです（変えると「確認済み」は外れます）`
    : '管理者に表示されます';
  show(title,
    head,
    el('p', { class: 'sso-who' }, [
      el('img', { class: `sso-badge ${pre.provider.kind}`, attrs: { src: `/icons/sso/${pre.provider.kind}.svg`, alt: '', width: '20', height: '20' } }),
      el('span', { text: `${pre.provider.name} のアカウントで登録します。メールアドレスとニックネームを確かめてください。` }),
    ]),
    field('メールアドレス', email, emailNote),
    field('ニックネーム', nick, 'コメントに表示される名前'),
    consent(terms),
    go,
    button('やめる', () => navigate(location.pathname), 'btn ghost'));
  return true;
}

/** 規約の同意の欄（利用規約・プライバシーポリシーは別のタブで開く。書きかけの入力を消さないため。W13） */
function consent(box) {
  const link = (href, text) => el('a', { text, attrs: { href, target: '_blank', rel: 'noopener' } });
  return el('label', { class: 'consent' }, [box, el('span', {}, [link('/terms', '利用規約'), 'と', link('/privacy', 'プライバシーポリシー'), 'に同意します'])]);
}

// ===== ゲスト参加リンク =====
//   入口はリンクごと（03 §7.1）: ゲスト参加（info.guest）と、アカウントでの参加（info.account: none・manual・auto）。
//   ログインは、どのリンクにも出す（メンバーはログインすれば大会ページへ進む）。
async function guestPage() {
  let info;
  try {
    info = await api(`/api/guest-links/${encodeURIComponent(token)}`);
  } catch (e) {
    linkFailed(e);
    return;
  }
  if (info.next) {
    navigate(info.next); // ログイン済みのメンバー・参加済みのゲスト（ゲスト参加だけのリンク）は大会ページへ
    return;
  }
  const account = info.account !== 'none';
  const head = el('p', { class: 'muted', text: `${info.tenant.name} の大会です。` });
  // 登録・参加の後: 有効なら大会ページへ。承認待ちなら、この画面に戻る（承認待ちの表示と、あればゲスト参加）
  const afterJoin = (r) => navigate((r.membership ? r.membership.status : r.status) === 'active' && r.next ? r.next : location.pathname);

  // 外部 SSO から戻った（新規）: IdP の情報を初期値にして、確かめてから登録する（03 §3.2）
  const note = takeSsoNote();
  if (note && note.code === 'signup' && account && !info.loggedIn && await ssoSignup(head, info.event.title, afterJoin)) return;
  if (note && note.code !== 'signup') {
    const n = ssoNote(note.code, note.idp);
    message(n.text, !n.ok);
  }

  const out = [
    head,
    info.event.ended ? el('p', { class: 'notice', text: 'この大会は終了しています（閲覧だけ）。' }) : null,
  ];
  const approvalNote = info.account === 'manual' ? el('p', { class: 'muted', text: 'アカウントでの参加は、管理者の承認の後になります。' }) : null;

  // ログイン済み（このテナントの有効なメンバーではない）
  if (info.loggedIn) {
    // 共用の端末で別の人のアカウントのまま参加しないよう、ログイン中のアカウントを出す
    out.push(info.me ? el('p', { class: 'muted', text: `ログイン中: ${info.me.nickname}（別の人なら、ログアウトしてから開き直してください）` }) : null);
    if (info.membership === 'pending') {
      out.push(el('p', { class: 'notice', text: '参加を申し込んでいます。管理者の承認をお待ちください。' }));
    } else if (info.membership === 'banned') {
      out.push(el('p', { class: 'notice', text: 'このアカウントでは、このテナントに参加できません。' }));
    } else if (account) {
      const accept = button('このアカウントで参加する', async () => {
        message('');
        busy(accept, true);
        try {
          afterJoin(await api(`/api/guest-links/${encodeURIComponent(token)}/accept`, { method: 'POST', body: {} }));
        } catch (e) {
          message(failText(e));
          busy(accept, false);
        }
      });
      out.push(approvalNote, accept);
    }
  }

  // ゲスト参加
  if (info.joined) {
    out.push(button('大会ページへ（ゲストのまま）', () => navigate(info.eventPath), info.loggedIn ? 'btn ghost' : 'btn'));
  } else if (info.guest) {
    const nick = el('input', { attrs: { type: 'text', autocomplete: 'nickname', maxlength: '32' } });
    const terms = el('input', { attrs: { type: 'checkbox' } });
    const join = button(info.membership === 'pending' ? '承認を待つ間、ゲストで参加する' : '参加する', async () => {
      message('');
      if (!terms.checked) { message('利用規約とプライバシーポリシーへの同意が必要です。'); return; }
      busy(join, true);
      try {
        const r = await api(`/api/guest-links/${encodeURIComponent(token)}/join`, { method: 'POST', body: { nickname: nick.value.trim(), acceptTerms: true } });
        navigate(r.next);
      } catch (e) {
        message(failText(e));
        busy(join, false);
      }
    }, info.loggedIn && account && info.membership !== 'pending' && info.membership !== 'banned' ? 'btn ghost' : 'btn');
    out.push(
      el('h2', {}, ['ゲストで参加', el('small', { text: '（この大会だけ）' })]),
      info.notice ? el('p', { class: 'notice', text: info.notice }) : null,
      field('ニックネーム', nick, 'コメントに表示される名前'),
      consent(terms),
      join,
    );
  } else if (info.loggedIn && (info.membership === 'pending' || info.membership === 'banned')) {
    out.push(button('ポータルへ', () => navigate('/portal'), 'btn ghost'));
  }

  // 未ログイン: ログインと、アカウントでの参加を受けるリンクなら新規登録
  if (!info.loggedIn) {
    const login = button('ログイン', () => navigate(`/login?returnTo=${encodeURIComponent(location.pathname)}`), 'btn ghost');
    if (account) {
      const body = el('div', { class: 'signup-body' }, await signupForm({ guestLink: token }, afterJoin));
      if (info.guest || info.joined) {
        // ゲスト参加もあるリンクでは、新規登録の欄は畳んでおく（画面を長くしない）。「アカウントを作る」で開く
        body.classList.add('hidden');
        const open = button('アカウントを作る', () => {
          open.setAttribute('aria-expanded', body.classList.toggle('hidden') ? 'false' : 'true');
        }, 'btn ghost');
        open.setAttribute('aria-expanded', 'false');
        out.push(el('h2', { text: 'アカウントで参加' }), approvalNote, el('div', { class: 'entrance-row' }, [login, open]), body);
      } else {
        out.push(el('h2', { text: 'アカウントで参加' }), approvalNote, login, el('h3', { text: 'はじめての方: アカウントを作る' }), body);
      }
    } else {
      out.push(el('h2', { text: 'アカウントをお持ちの方' }), login);
    }
  }
  show(info.event.title, ...out);
}

// ===== 回復 =====
async function recoverPage() {
  let o;
  try {
    o = await api('/api/auth/recovery/options', { method: 'POST', body: { token } });
  } catch (e) {
    linkFailed(e);
    return;
  }
  const go = button('新しいパスキーを登録', async () => {
    message('');
    busy(go, true);
    try {
      const response = await createPasskey(o.options);
      const r = await api('/api/auth/recovery/complete', { method: 'POST', body: { flowId: o.flowId, response } });
      navigate(r.next);
    } catch (e) {
      if (!isCancel(e)) message(failText(e));
      busy(go, false);
    }
  });
  show('アカウントの回復',
    el('p', { text: `「${o.account.nickname}」（${o.account.tenants.join('・') || 'テナント未所属'}）のアカウントですか？` }),
    el('p', { class: 'muted', text: '新しいパスキーを登録すると、ほかの端末のログインは解除されます。' }),
    passkeySupported() ? null : noPasskey(),
    go);
}

applyTheme();
initPwa();
({ login: loginPage, invite: invitePage, g: guestPage, recover: recoverPage }[route] || (() => show('見つかりません')))();
