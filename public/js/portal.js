// テナント選択（/portal）。仕様: doc/v2/09_portal_pwa.md §2.5、03 §8（2 つ目のパスキーの促し）
//   所属するテナントのカード（名前・自分のロール・状態）。前回のテナントを先頭に（サーバが並べる）。
//   承認待ち・参加禁止・停止中は状態を出して押せない。サーバ管理者にはサーバ管理への入口。
import { api, applyTheme, el, navigate } from './common.js';
import { initPwa, installPrompt } from './pwa.js';

const ROLE_NAMES = { tenant_admin: 'テナント管理者', event_admin: '大会管理者', presenter: '発表者', event_staff: '運営スタッフ' };
const STATUS_NAMES = { pending: '承認待ち', rejected: '参加できません', banned: '参加できません' };

function roleText(roles) {
  const names = [...new Set((roles || []).map((r) => ROLE_NAMES[r.role]).filter(Boolean))];
  return names.length ? names.join('・') : 'メンバー';
}

/** 2 つ目のパスキーの促し（ホーム・ポータル・アカウントで共通） */
export function passkeyNudge(me, box) {
  if (!box) return;
  box.classList.toggle('hidden', !me.suggestSecondPasskey);
  box.replaceChildren(
    // ログイン方法（パスキーと外部 SSO の連携の合計）が 1 つだけの人に（03 §8）
    el('span', {
      text: me.passkeyCount
        ? 'パスキーが 1 つだけです。失くすとログインできなくなるので、別の端末でもう 1 つ登録しておきましょう。'
        : '外部サービスでのログインだけです。そのサービスが使えなくなったときに備えて、パスキーも登録しておきましょう。',
    }),
    el('a', { class: 'btn small', text: me.passkeyCount ? 'もう 1 つ登録' : 'パスキーを登録', attrs: { href: '/account#passkeys' } }),
  );
}

async function main() {
  applyTheme();
  initPwa();
  installPrompt(document.getElementById('p-install'));
  let me;
  try {
    me = await api('/api/me');
  } catch (e) {
    if (e.status === 401) navigate(`/login?returnTo=${encodeURIComponent('/portal')}`);
    return;
  }
  passkeyNudge(me, document.getElementById('p-passkey'));
  const list = document.getElementById('p-tenants');
  const cards = me.memberships.map((m) => {
    const ok = m.status === 'active' && m.tenant.status === 'active';
    const state = m.tenant.status !== 'active' ? '停止中' : (STATUS_NAMES[m.status] || roleText(m.roles));
    const card = el(ok ? 'a' : 'div', { class: `room-card${ok ? '' : ' muted'}`, attrs: ok ? { href: `/t/${encodeURIComponent(m.tenant.slug)}` } : { 'aria-disabled': 'true' } }, [
      el('strong', { text: m.tenant.name }),
      el('span', { class: 'pill', text: state }),
    ]);
    return card;
  });
  list.replaceChildren(...cards);
  document.getElementById('p-empty').classList.toggle('hidden', cards.length > 0);
}

if (document.getElementById('p-tenants')) main();
