// テナントのホーム（/t/{tenant}）。仕様: doc/v2/09_portal_pwa.md §2.6
//   開催中・今後・過去の大会（見られるものだけ。サーバが分ける）、あなたの発表（オンエア中／待機と「発表ページへ」）、
//   テナント管理への入口（承認待ちの件数）、2 つ目のパスキーの促し。前回のテナントとして覚える（ポータルの先頭）。
import { api, applyTheme, el, fmtPeriod, fmtWhen, navigate, SITE_NAME } from './common.js';
import { passkeyNudge } from './portal.js';
import { initPwa } from './pwa.js';

const $ = (id) => document.getElementById(id);
const tenantSlug = location.pathname.split('/').filter(Boolean)[1];

function eventCard(e) {
  const when = fmtPeriod(e.startsAt, e.endsAt);
  return el('a', { class: 'room-card', attrs: { href: e.url } }, [
    el('strong', { text: e.title }),
    el('span', { class: 'muted', text: [when, e.status === 'draft' ? '下書き' : ''].filter(Boolean).join('・') }),
  ]);
}

function fillList(id, items, empty) {
  $(id).replaceChildren(...(items.length ? items : [el('p', { class: 'muted', text: empty })]));
}

async function main() {
  applyTheme();
  initPwa();
  const base = `/api/t/${encodeURIComponent(tenantSlug)}`;
  let t;
  try {
    t = await api(base);
  } catch (e) {
    if (e.status === 401) navigate(`/login?returnTo=${encodeURIComponent(location.pathname)}`);
    else $('h-name').textContent = '見つかりません';
    return;
  }
  $('h-name').textContent = t.tenant.name;
  document.title = `${t.tenant.name} — ${SITE_NAME}`;
  const [groups, mine, me] = await Promise.all([
    api(`${base}/events`),
    api(`${base}/my-programs`).catch(() => ({ programs: [] })),
    api('/api/me').catch(() => null),
  ]);
  fillList('h-current', groups.current.map(eventCard), '開催中の大会はありません。');
  fillList('h-upcoming', groups.upcoming.map(eventCard), '予定の大会はありません。');
  fillList('h-past', groups.past.map(eventCard), '過去の大会はありません。');
  $('h-mine-box').classList.toggle('hidden', !mine.programs.length);
  $('h-mine').replaceChildren(...mine.programs.map((p) => el('div', { class: 'room-card stack' }, [
    el('strong', { text: `${p.event.title}「${p.title}」` }),
    el('span', { class: 'muted', text: [p.track.name, p.scheduledAt ? fmtWhen(p.scheduledAt) : '', p.onAir ? 'オンエア中' : '待機'].filter(Boolean).join('・') }),
    // 発表者による編集ができる演目（04 §4.6。2026-11-30 利用者の依頼）
    p.editable ? el('span', { class: 'muted mine-edit', text: '題名・説明は発表ページから編集できます' }) : null,
    el('a', { class: 'btn small', text: '発表ページへ', attrs: { href: p.presentUrl } }),
  ].filter(Boolean))));
  // 発表のタブ（演目が 2 つ以上）・発表ページの「←」は #h-mine-box へ来る。読み込むまで隠れていてブラウザが動かせないので、ここで動かす
  const box = $('h-mine-box');
  if (location.hash === '#h-mine-box' && mine.programs.length && typeof box.scrollIntoView === 'function') box.scrollIntoView({ block: 'start' });
  if (me) {
    passkeyNudge(me, $('h-passkey'));
    // 前回のテナント（ポータルの先頭・ログインの後の行き先）
    if (me.lastTenant !== tenantSlug) api('/api/me', { method: 'PATCH', body: { lastTenant: tenantSlug } }).catch(() => {});
  }
}

main();
