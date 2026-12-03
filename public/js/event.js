// 大会ページ（/t/{tenant}/{event}）。仕様: doc/v2/09_portal_pwa.md §2.7・§2.3（ゲスト）
//   大会名・日時・説明・注意書き、トラックのカード（オンエア中の演目・「視聴する」）とトラック別の演目一覧。
//   トラックが 1 つならトラックを意識させない。権限に応じて大会の管理・モデレーション・会場コントロールへの入口。
//   ゲストには「ゲストとして参加中（この大会だけ）」と退出。オンエア・演目の変化は Socket で追従する。
import { api, applyTheme, ask, connectSocket, el, fmtPeriod, loadEvent, loginUrl, makeThemeToggle, navigate, pageContext, SITE_NAME } from './common.js';
import { initPwa } from './pwa.js';

const ctx = pageContext();
const $ = (id) => document.getElementById(id);
// onAirSeq・onAirSeen: オンエアの知らせ（track:on-air）の通し番号と、トラックごとの最後の知らせ（トラック ID → { seq, programId }）。
// 中身（HTTP）を読む間に届いた知らせは、読んだ中身より新しいことがあるので優先する（refresh。2026-12-01）
const state = { detail: null, left: false, onAirTimer: null, onAirSeq: 0, onAirSeen: new Map() };
const AUTO_PREF = 'ltcs_auto_follow'; // 演目ページと同じ「自動切替」（端末に覚える。既定は ON。09 §2.9）
const autoFollow = () => {
  try { return localStorage.getItem(AUTO_PREF) !== '0'; } catch (e) { return true; }
};
const enc = encodeURIComponent;

function render() {
  const d = state.detail;
  $('e-title').textContent = d.event.title;
  document.title = `${d.event.title} — ${d.siteTitle || SITE_NAME}`;
  $('e-when').textContent = [fmtPeriod(d.event.startsAt, d.event.endsAt),
    d.event.status === 'archived' ? '（終了）' : d.event.status === 'draft' ? '（下書き）' : ''].filter(Boolean).join(' ');
  $('e-desc').textContent = d.event.description || '';
  $('e-notice').textContent = d.notice || '';
  $('e-notice').classList.toggle('hidden', !d.notice);
  const multi = d.tracks.length > 1;
  const byId = new Map(d.programs.map((p) => [p.id, p]));
  // トラックのカード: 状態（オンエア中・待機中）とオンエア中の演目、「視聴する」。演目は 1 行ずつ（09 §3.3。下線のリンクにしない）
  // 映像を公開しない設定のトラックでは、見られない人（運営でない一般の参加者）に「視聴する」を出さない（07 §17。2026-11-30）
  const operate = !!(d.can && d.can['event.operate']);
  $('e-tracks').replaceChildren(...d.tracks.map((t) => {
    const canWatch = t.viewerVideo !== false || operate;
    const onAir = t.onAirProgramId ? byId.get(t.onAirProgramId) : null;
    const rows = d.programs.filter((p) => p.trackId === t.id).map((p) => el('li', {}, [
      el('a', { class: 'list-row', attrs: { href: `${ctx.pageBase}/p/${enc(p.id)}` } }, [
        el('span', { class: 'lr-main' }, [
          el('span', { class: 'lr-title', text: p.title }),
          p.speakerLabel ? el('span', { class: 'lr-sub', text: p.speakerLabel }) : null,
          // 演目の説明（v1 は部屋の一覧に出していた。1 行で切り、全部は演目ページで。2026-12-01 の点検）
          p.description ? el('span', { class: 'lr-desc', text: p.description.replace(/\s+/g, ' ') }) : null,
        ].filter(Boolean)),
        p.id === t.onAirProgramId ? el('span', { class: 'live-badge on', text: 'オンエア中' }) : null,
        p.status === 'closed' ? el('span', { class: 'pill', text: '受付終了' }) : null,
        el('span', { class: 'lr-chev', text: '›', attrs: { 'aria-hidden': 'true' } }),
      ].filter(Boolean)),
    ]));
    return el('div', { class: 'room-card stack track-card', attrs: { 'data-track': t.slug } }, [
      el('div', { class: 'rc-head' }, [
        multi ? el('strong', { text: t.name }) : null,
        el('span', { class: onAir ? 'live-badge on' : 'pill', text: onAir ? 'オンエア中' : '待機中' }),
      ].filter(Boolean)),
      // オンエア中の演目は押せる（演目ページへ）
      onAir ? el('a', { class: 'tc-onair', text: onAir.title, attrs: { href: `${ctx.pageBase}/p/${enc(onAir.id)}` } }) : null,
      canWatch ? el('a', { class: 'btn', text: '視聴する', attrs: { href: `${ctx.pageBase}/tr/${enc(t.slug)}` } }) : null,
      rows.length ? el('ul', { class: 'list', attrs: { 'aria-label': multi ? `${t.name}の演目` : '演目' } }, rows) : null,
    ].filter(Boolean));
  }));
  // ゲスト
  const g = $('e-guest');
  g.classList.toggle('hidden', d.viewer.kind !== 'guest');
  if (d.viewer.kind === 'guest') {
    g.replaceChildren(
      el('span', { text: `ゲストとして参加中（この大会だけ）: ${d.viewer.nickname}` }),
      // ゲストには共通の枠が出ないので、テーマの切り替えをここに置く（v1 は参加者の画面の上にあった）
      makeThemeToggle(),
      // 名前を変える（これからのコメントに使う。03 §7・09 §2.3）
      el('button', {
        class: 'btn ghost small', text: '名前を変える', attrs: { type: 'button' },
        on: {
          click: async () => {
            const n = prompt('ニックネーム（1〜32 文字）', d.viewer.nickname);
            if (n === null || !n.trim()) return;
            try {
              await api('/api/guest/me', { method: 'PATCH', body: { nickname: n.trim() } });
              await refresh();
            } catch (e) { showMsg(e.message || '名前を変えられませんでした。'); }
          },
        },
      }),
      el('button', {
        class: 'btn ghost small', text: '退出', attrs: { type: 'button' },
        on: {
          click: async () => {
            if (!confirm('この大会から退出しますか？\nもう一度参加するには、会場の QR コードか参加のリンクが要ります。')) return;
            state.left = true;
            await api('/api/guest/leave', { method: 'POST' }).catch(() => {});
            guestEnded('退出しました');
          },
        },
      }),
    );
  }
}

// オンエアが替わった（v1 は部屋の一覧を見ている人も、オンエアの演目へ移していた。09 §2.7。2026-12-01 の点検）:
//   トラックが 1 つで「自動切替」が ON なら、その演目ページへ移る（演目ページは、以後もオンエアに付いていく）。
//   トラックが 2 つ以上・OFF のときは知らせを出す（［開く］）。運営の人（会場コントロールができる人）は移さない
function onAirChanged(track, programId, program) {
  const d = state.detail;
  if (!d || (d.can && d.can['event.operate'])) return;
  const p = program && program.title ? program : d.programs.find((x) => x.id === programId);
  const title = p ? p.title : '次の演目';
  const url = `${ctx.pageBase}/p/${enc(programId)}`;
  if (d.tracks.length === 1 && autoFollow()) { navigate(url); return; }
  const box = $('e-onair');
  clearTimeout(state.onAirTimer);
  box.replaceChildren(
    el('span', { text: d.tracks.length > 1 ? `${track.name}: 「${title}」がオンエアになりました` : `「${title}」がオンエアになりました` }),
    el('a', { class: 'btn small', text: '開く', attrs: { href: url } }),
    el('button', { class: 'btn ghost small', text: '閉じる', attrs: { type: 'button' }, on: { click: () => box.classList.add('hidden') } }),
  );
  box.classList.remove('hidden');
  state.onAirTimer = setTimeout(() => box.classList.add('hidden'), 10000);
}

function showMsg(text) {
  $('e-msg').textContent = text;
  $('e-msg').classList.remove('hidden');
}

/** ゲストの参加が終わった（退出・期限切れ）: パスキーのログイン画面へは送らず、参加し直す方法を出す */
function guestEnded(title) {
  document.querySelector('main').replaceChildren(el('section', { class: 'center-card' }, [
    el('h1', { text: title }),
    el('p', { text: 'もう一度参加するには、会場の QR コードを読み取るか、参加のリンクを開き直してください。' }),
  ]));
}

async function refresh() {
  const mark = state.onAirSeq;
  try {
    const detail = await loadEvent(ctx);
    // 読む間に届いたオンエアの知らせのほうが新しい（遅れて返った中身でオンエアを古い演目に戻さない）
    for (const t of detail.tracks) {
      const seen = state.onAirSeen.get(t.id);
      if (seen && seen.seq > mark) t.onAirProgramId = seen.programId;
    }
    state.detail = detail;
    render();
  } catch (e) {
    if (e.status === 401) navigate(`/login?returnTo=${enc(location.pathname)}`);
    else $('e-title').textContent = '見つかりません';
  }
}

async function main() {
  applyTheme();
  initPwa();
  // 接続を断られた（ログイン・ゲストの期限切れ）: メンバーはログインへ、ゲストは参加し直す方法を出す
  const socket = connectSocket({
    onUnauthenticated: () => {
      if (state.left) return;
      if (state.detail && state.detail.viewer.kind === 'guest') guestEnded('ゲストの参加が終わりました');
      else location.href = loginUrl();
    },
  });
  // つながり直したら中身を取り直してから入り直す（裏に回していた間のオンエアの切替・演目の変化を反映する。09 §3）
  let connectedOnce = false;
  socket.on('connect', async () => {
    if (connectedOnce) await refresh();
    connectedOnce = true;
    if (state.detail) await ask(socket, 'event:join', { eventId: state.detail.event.id });
  });
  for (const ev of ['event:changed', 'program:update', 'program:removed', 'programs:order']) socket.on(ev, () => refresh());
  socket.on('track:on-air', (p) => {
    if (!p) return;
    state.onAirSeq += 1;
    state.onAirSeen.set(p.trackId, { seq: state.onAirSeq, programId: p.programId || null });
    const t = state.detail && state.detail.tracks.find((x) => x.id === p.trackId);
    if (!t) return;
    const was = t.onAirProgramId;
    t.onAirProgramId = p.programId || null;
    render();
    if (p.programId && p.programId !== was) onAirChanged(t, p.programId, p.program);
  });
  socket.on('event:removed', () => showMsg('この大会は削除されました。'));
  await refresh();
  if (state.detail && socket.connected) await ask(socket, 'event:join', { eventId: state.detail.event.id });
}

main();
