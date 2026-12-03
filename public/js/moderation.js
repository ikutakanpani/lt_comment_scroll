// モデレーター画面（大会ごと）。/t/{tenant}/{event}/moderation（v1 の詳細設計 9.3a を v2 へ）
//
// - コメントの確認（非表示を含む）・非表示・再表示・削除、大会の NG 語
// - リアクションでの並べ替え・絞り込み
// - 投影画面への表示: 固定表示（pin）/ もう一度流す（flow）/ 一覧（list）
// v1 の管理パスコードは廃止。ログインした大会管理者（第 2 段階は運営スタッフ）だけが開ける（event.moderate）。
// コメントの変化は mod:event:{id}（moderation:join）で受ける。演目のルームには入らない（非表示が
// comment:remove と comment:update の両方で届いて食い違うため）。仕様: doc/v2/06_api_realtime.md §2.5・§4
// 並べ方（09 §3.2）: PC は左にコメントの一覧、右に絞り込み・投影・NG 語。コメントの操作は 1 行で、削除は「…」の中。
// 今の画面で開く（共通の枠を出す。別のウィンドウにはしない。2026-12-01 利用者の判断。09 §3.1）。
import {
  api, applyTheme, ask, authorIdOf, authorIdTag, badgeOf, connectSocket, el, errorMessage, fmtStamp, isEnterKey, loadEvent, loginUrl, moreButton,
  pageContext, reactionEntries, REACTIONS, reactionTotal, timeOf,
} from './common.js';

const ctx = pageContext();

const state = {
  socket: null,
  eventId: null,
  tracks: [],              // [{ id, name, onAirProgramId }]
  programs: [],            // 大会の演目（トラックの順・演目の順）
  programId: null,         // モデレーションする演目
  comments: new Map(),     // id → コメント（非表示を含む。status 付き）
  authors: new Map(),      // 投稿者の鍵 → { kind, email, emailVerified, emailMasked }（09 §7.14。知らない鍵は 1 件ずつ引く）
  authorWait: new Set(),   // 引いている途中の鍵
  projection: { kind: 'none' },
  hovering: false,         // 一覧の上にポインタがあるか（行の位置が動く更新を保留する）
  dirty: false,            // 保留中の「位置が動く更新」（追加・削除・並び替え）があるか
  pendingNew: 0,           // 保留中の新着件数（通知バー用）
  touched: new Set(),      // 行の位置を変えずにその場で描き直すコメント ID
  loadSeq: 0,              // 演目の切替・再取得が重なったとき古い応答を捨てる
  loading: 0,              // 取得中の件数（取得中に届いた知らせは取得後に再取得して拾う）
  stale: false,
  gen: 0,                  // 入室の世代（入り直すたびに進める。古い接続・古い試みの応答は捨てる）
  retryTimer: null,        // 応答なし（TIMEOUT）のときの入り直し
  resync: false,           // 次に入れたとき、演目の一覧（オンエアの ▶・案内）も取り直す（切断・応答なしの後）
  // オンエアの知らせ（track:on-air）の通し番号と、トラックごとの最後の知らせ。演目の一覧（HTTP）を読む間に届いた知らせは、
  // 読んだ一覧より新しいことがあるので優先する（loadPrograms）
  onAirSeq: 0,
  onAirSeen: new Map(),    // トラック ID → { seq, programId }
};

const $ = (id) => document.getElementById(id);
const fatalView = $('mod-fatal');
const mainView = $('mod-main');
const programSel = $('mod-room');
const fSort = $('f-sort');
const fReact = $('f-react');
const fStatus = $('f-status');
const fQ = $('f-q');
const lpTitle = $('lp-title');
const lpN = $('lp-n');
const listBox = $('mod-list');
const pendingBar = $('mod-pending');

// ===== 表示切替・メッセージ =====
function showOnly(view) {
  for (const v of [fatalView, mainView]) v.classList.toggle('hidden', v !== view);
}
function showFatal(message) {
  $('mod-fatal-msg').textContent = message;
  showOnly(fatalView);
}

let msgTimer = null;
function flash(text, isError = false) {
  const box = $('mod-msg');
  box.textContent = text;
  box.classList.toggle('error', !!isError);
  box.classList.remove('hidden');
  clearTimeout(msgTimer);
  msgTimer = setTimeout(() => box.classList.add('hidden'), isError ? 6000 : 2500);
}

// 401 はログインへ、それ以外は知らせを出す共通の扱い（サーバの日本語の文言があればそれ。例「非表示のコメントは投影できません」）
function guarded(fn) {
  return fn().catch((e) => {
    if (e.status === 401) { location.href = loginUrl(); return; }
    flash(e.message && e.code !== 'INTERNAL' ? e.message : errorMessage(e.code), true);
  });
}

// ===== 並べ替え・絞り込み（すべて画面の側）=====
function currentFilter() {
  return { sort: fSort.value, react: fReact.value, status: fStatus.value, q: fQ.value.trim().toLowerCase() };
}
const typedReaction = (f) => REACTIONS.find((r) => r.type === f.react) || null;

function matches(c, f) {
  if (f.status !== 'all' && c.status !== f.status) return false;
  if (f.react === 'any' && reactionTotal(c.reactions) === 0) return false;
  if (typedReaction(f) && !((c.reactions && c.reactions[f.react]) > 0)) return false;
  // 検索は、名前・本文に加えて、投稿者の ID とメールアドレス（見えている形）にも当てる
  if (f.q && !`${c.displayName}\n${c.body}\n${authorIdOf(c) || ''}\n${(state.authors.get(c.author) || {}).email || ''}`.toLowerCase().includes(f.q)) return false;
  return true;
}
// 「リアクションが多い順」の基準。種別を指定しているときはその種別の件数、それ以外は合計。
function score(c, f) {
  return typedReaction(f) ? ((c.reactions && c.reactions[f.react]) || 0) : reactionTotal(c.reactions);
}
const byNew = (a, b) => timeOf(b.createdAt) - timeOf(a.createdAt) || (a.id < b.id ? 1 : -1);
const byOld = (a, b) => timeOf(a.createdAt) - timeOf(b.createdAt) || (a.id < b.id ? -1 : 1);

function visibleRows() {
  const f = currentFilter();
  const rows = [...state.comments.values()].filter((c) => matches(c, f));
  if (f.sort === 'old') rows.sort(byOld);
  else if (f.sort === 'react') rows.sort((a, b) => score(b, f) - score(a, f) || byNew(a, b));
  else rows.sort(byNew);
  return rows;
}

// 一覧を投影するときの見出しの自動生成（並び順・絞り込みから）
function autoTitle() {
  const f = currentFilter();
  const typed = typedReaction(f);
  if (f.sort === 'react') return typed ? `${typed.emoji} の多いコメント` : 'リアクションの多いコメント';
  if (typed) return `${typed.emoji} が付いたコメント`;
  if (f.react === 'any') return 'リアクションが付いたコメント';
  if (f.sort === 'new') return '新着コメント';
  return 'ピックアップコメント';
}

// ===== 投影状態 =====
function normalizeProjection(p) {
  if (p && p.kind === 'pin' && p.comment && p.comment.id) return { kind: 'pin', comment: { ...p.comment } };
  if (p && p.kind === 'list' && Array.isArray(p.items) && p.items.length) {
    return { kind: 'list', title: typeof p.title === 'string' ? p.title : '', items: p.items.map((c) => ({ ...c })) };
  }
  return { kind: 'none' };
}
function projectedIds(p) {
  if (p.kind === 'pin') return [p.comment.id];
  if (p.kind === 'list') return p.items.map((c) => c.id);
  return [];
}
// 投影状態を差し替える。投影中の印が変わる行（変更前後の対象）をその場で描き直す。
function setProjection(next) {
  const before = projectedIds(state.projection);
  state.projection = normalizeProjection(next);
  for (const id of [...before, ...projectedIds(state.projection)]) state.touched.add(id);
  scheduleSync();
}
function projectedComments() {
  const p = state.projection;
  if (p.kind === 'pin') return [p.comment];
  if (p.kind === 'list') return p.items;
  return [];
}

function excerpt(c, max = 44) {
  const text = `${c.displayName}：${c.body}`.replace(/\s+/g, ' ');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function renderStatus() {
  const box = $('mod-proj');
  const p = state.projection;
  const clearBtn = () => el('button', { class: 'btn ghost small', text: '投影を解除', on: { click: clearProjection } });
  box.classList.toggle('on', p.kind !== 'none');
  if (p.kind === 'pin') {
    box.replaceChildren(
      el('span', { class: 'mod-proj-label', text: '📌 固定表示中' }),
      el('span', { class: 'mod-proj-text', text: excerpt(p.comment) }),
      clearBtn(),
    );
  } else if (p.kind === 'list') {
    box.replaceChildren(
      el('span', { class: 'mod-proj-label', text: '📋 一覧を投影中' }),
      el('span', { class: 'mod-proj-text', text: `${p.title ? `「${p.title}」` : '（見出しなし）'} ${p.items.length} 件` }),
      clearBtn(),
    );
  } else {
    box.replaceChildren(el('span', { class: 'muted', text: '投影中のコメントはありません。' }));
  }
}

// ===== 投稿者の情報（ID・メールアドレス。09 §7.14）=====
/** 行に出す投稿者の情報: ID は常に。アカウントの人はメールアドレス（権限により一部を伏せた形）、ゲストは「ゲスト」 */
function authorInfo(c) {
  const a = c.author ? state.authors.get(c.author) : null;
  return [
    authorIdTag(c),
    a && a.email ? el('span', { class: 'mod-email', text: a.email, attrs: a.emailVerified ? { title: 'Google・GitHub で確かめられたアドレス' } : {} }) : null,
    a && a.email && a.emailVerified ? el('span', { class: 'mod-email-ok', text: '✓', attrs: { 'aria-label': '確認済み' } }) : null,
    a && a.kind === 'guest' && c.badge !== 'guest' ? el('span', { class: 'mod-email', text: 'ゲスト' }) : null,
  ];
}
/** 新着の投稿者（まだ知らない鍵）を 1 件引いて、その人のコメントの行を描き直す */
async function fetchAuthor(c) {
  const key = c && c.author;
  if (!key || state.authors.has(key) || state.authorWait.has(key)) return;
  state.authorWait.add(key);
  try {
    const r = await api(`${ctx.apiBase}/comments/${encodeURIComponent(c.id)}/author`);
    if (r.author && r.author.key) state.authors.set(r.author.key, r.author);
    for (const x of state.comments.values()) if (x.author === key) state.touched.add(x.id);
    scheduleSync();
  } catch (e) {
    /* 引けなければ ID だけ（次の再取得で入る） */
  } finally {
    state.authorWait.delete(key);
  }
}

// ===== 一覧の描画 =====
function renderRow(c) {
  const p = state.projection;
  const pinned = p.kind === 'pin' && p.comment.id === c.id;
  const listIdx = p.kind === 'list' ? p.items.findIndex((x) => x.id === c.id) : -1;
  const off = c.status !== 'visible';
  const total = reactionTotal(c.reactions);

  const reacts = reactionEntries(c.reactions).map((e) => el('span', {
    class: 'mod-react', text: `${e.emoji} ${e.count}`, attrs: { title: e.label },
  }));
  if (total > 0) reacts.push(el('span', { class: 'mod-react total', text: `計 ${total}` }));

  const head = el('div', { class: 'mod-head' }, [
    el('span', { class: 'mod-name', text: c.displayName }),
    badgeOf(c),
    ...authorInfo(c),
    el('span', { class: 'muted', text: fmtStamp(c.createdAt) }),
    // ※ 状態の class に "hidden" は使わない（共通の .hidden{display:none} と衝突するため）
    el('span', { class: `pill ${off ? 'off' : 'visible'}`, text: off ? '非表示' : '表示中' }),
    c.edited ? el('span', { class: 'muted', text: '編集済み' }) : null,
    pinned ? el('span', { class: 'mod-tag', text: '📌 固定表示中' }) : null,
    listIdx >= 0 ? el('span', { class: 'mod-tag', text: `📋 一覧の ${listIdx + 1} 番目` }) : null,
    reacts.length ? el('span', { class: 'mod-reacts' }, reacts) : null,
  ]);

  // 操作は 1 行（PC は行の右上）。削除は取り返しがつかないので、赤い塗りのボタンで並べず「…」の中（確かめる。09 §3.3）
  const actions = el('div', { class: 'mod-actions' }, [
    // 投影・流すは会場の進行の操作（event.operate）。終了した大会などでは出さない（押すと断られる）
    off || !state.canOperate ? null : el('button', {
      class: `btn small ${pinned ? 'on' : 'ghost'}`,
      text: pinned ? '📌 投影を解除' : '📌 投影（固定）',
      attrs: { type: 'button', title: pinned ? '固定表示をやめる' : '解除するまで投影画面に固定表示する' },
      on: { click: () => (pinned ? clearProjection() : pinComment(c.id)) },
    }),
    off || !state.canOperate ? null : el('button', {
      class: 'btn ghost small', text: '▶ 流す',
      attrs: { type: 'button', title: '会場モニターに強調表示でもう一度だけ流す' },
      on: { click: (e) => flowComment(c.id, e.currentTarget) },
    }),
    off
      ? el('button', { class: 'btn ghost small', text: '再表示', attrs: { type: 'button' }, on: { click: () => setHidden(c.id, false) } })
      : el('button', { class: 'btn ghost small', text: '非表示', attrs: { type: 'button' }, on: { click: () => setHidden(c.id, true) } }),
    moreButton([{ label: '削除', danger: true, onClick: () => deleteComment(c.id) }], 'このコメントの操作'),
  ]);

  // 並びは 見出し → 本文 → 操作（読み上げ・キーボードの順）。一覧の幅があれば、CSS（ops.css）で操作を右上へ置く
  return el('div', {
    class: `mod-row${pinned ? ' pinned' : ''}${off ? ' off' : ''}`,
    attrs: { 'data-id': c.id },
  }, [head, el('div', { class: 'mod-body', text: c.body }), actions]);
}

function findRow(id) { return listBox.querySelector(`.mod-row[data-id="${CSS.escape(id)}"]`); }

// 削除されたコメントの行。位置は保ったまま操作できない状態にする（次の全体描画で消える）。
function markGone(node) {
  node.classList.add('gone');
  node.removeAttribute('data-id');
  const actions = node.querySelector('.mod-actions');
  if (actions) actions.replaceChildren(el('span', { class: 'muted', text: '削除されました' }));
}

function renderCount(shown) {
  const total = state.comments.size;
  $('mod-count').textContent = state.programId
    ? `全 ${total} 件中 ${shown} 件を表示`
    : '演目がありません。大会管理で演目を作成してください。';
}

// 一覧全体を現在の並び順・絞り込みで描き直す（行の位置が動く）。
function renderList() {
  state.dirty = false;
  state.pendingNew = 0;
  state.touched.clear();
  pendingBar.classList.remove('show');
  const rows = visibleRows();
  if (rows.length) listBox.replaceChildren(...rows.map(renderRow));
  else {
    listBox.replaceChildren(el('p', { class: 'muted', text: state.comments.size ? '条件に合うコメントがありません。' : 'コメントがありません。' }));
  }
  renderCount(rows.length);
  lpTitle.placeholder = autoTitle();
  renderFilterSum();
}

// 畳んだ「絞り込み・並び」（狭い画面）の横に出す、いまの条件（例「新しい順・非表示・「質問」」）。
// 絞り込んでいるときは枠を強調する（畳んだままでも、一覧が絞られていると分かるように）
function renderFilterSum() {
  const f = currentFilter();
  const typed = typedReaction(f);
  const parts = [fSort.options[fSort.selectedIndex] ? fSort.options[fSort.selectedIndex].text : ''];
  if (f.react !== 'all') parts.push(typed ? typed.emoji : 'リアクションあり');
  if (f.status !== 'all') parts.push(f.status === 'hidden' ? '非表示' : '表示中');
  if (f.q) parts.push(`「${fQ.value.trim()}」`);
  $('mod-filter-sum').textContent = parts.filter(Boolean).join('・');
  $('mod-filter-toggle').classList.toggle('active', f.react !== 'all' || f.status !== 'all' || !!f.q);
}

function showPending() {
  pendingBar.textContent = state.pendingNew > 0
    ? `新着 ${state.pendingNew} 件（押すと反映）`
    : '更新あり（押すと反映）';
  pendingBar.classList.add('show'); // 見出しの行の件数の場所に重ねるので、出しても一覧は動かない
}

// 変更の反映。件数・本文・状態・投影中の印は行の位置を変えずにその場で更新し、
// 追加・削除・並び替え（位置が動く更新）は、一覧の上にポインタがある間は保留する
// （押そうとしたボタンの下で行が入れ替わる誤操作を防ぐ）。
let syncTimer = null;
function scheduleSync() {
  if (syncTimer) return;
  syncTimer = setTimeout(sync, 150);
}
function sync() {
  syncTimer = null;
  for (const id of state.touched) {
    const node = findRow(id);
    if (!node) continue;
    const c = state.comments.get(id);
    if (c) node.replaceWith(renderRow(c));
    else markGone(node);
  }
  state.touched.clear();
  if (state.dirty) {
    if (state.hovering) showPending();
    else renderList();
  }
  renderStatus();
}

// ===== データ取得 =====
// structural=true: 一覧を丸ごと描き直す（演目の切替・再読込）。
// structural=false: 差分だけ反映する（ほかの人の操作・切断中の変化を拾う再取得。行の位置は保留の規則に従う）。
async function loadComments({ structural = true } = {}) {
  const programId = state.programId;
  if (!programId) return;
  const seq = ++state.loadSeq;
  state.loading++;
  try {
    const res = await api(`${ctx.apiBase}/programs/${encodeURIComponent(programId)}/comments?all=1`);
    if (seq !== state.loadSeq || programId !== state.programId) return; // 古い応答
    const next = new Map(res.comments.map((c) => [c.id, c]));
    for (const [key, a] of Object.entries(res.authors || {})) state.authors.set(key, a);
    if (structural) {
      state.comments = next;
      state.projection = normalizeProjection(res.projection);
      renderList();
      renderStatus();
      return;
    }
    for (const [id, old] of state.comments) {
      const cur = next.get(id);
      if (!cur) { state.touched.add(id); state.dirty = true; continue; }
      if (cur.status !== old.status || cur.body !== old.body
        || JSON.stringify(cur.reactions) !== JSON.stringify(old.reactions)) state.touched.add(id);
      if (cur.status !== old.status && fStatus.value !== 'all') state.dirty = true;
    }
    const f = currentFilter();
    for (const [id, c] of next) {
      if (state.comments.has(id)) continue;
      state.dirty = true;
      if (matches(c, f)) state.pendingNew++;
    }
    state.comments = next;
    setProjection(res.projection);
  } finally {
    state.loading--;
    // 取得中に届いた知らせは取りこぼしている可能性があるので、もう一度だけ差分取得する
    if (!state.loading && state.stale) { state.stale = false; scheduleRefetch(); }
  }
}

let refetchTimer = null;
function scheduleRefetch() {
  clearTimeout(refetchTimer);
  refetchTimer = setTimeout(() => guarded(() => loadComments({ structural: false })), 300);
}
function noteEvent() { if (state.loading) state.stale = true; }

// 大会の演目（トラックの順 → 演目の順）を取り直す
async function loadPrograms() {
  const mark = state.onAirSeq;
  const detail = await loadEvent(ctx);
  state.eventId = detail.event.id;
  state.canOperate = !!(detail.can && detail.can['event.operate']);
  $('lp-bar').classList.toggle('hidden', !state.canOperate);
  state.tracks = detail.tracks.slice().sort((a, b) => a.sortOrder - b.sortOrder);
  // 読む間に届いたオンエアの知らせのほうが新しい（遅れて返った一覧で ▶ を古い演目に戻さない。2026-12-01）。
  // その後の変化は知らせで届き、切れている間の変化はつなぎ直したときに読み直す
  for (const t of state.tracks) {
    const seen = state.onAirSeen.get(t.id);
    if (seen && seen.seq > mark) t.onAirProgramId = seen.programId;
  }
  const order = new Map(state.tracks.map((t, i) => [t.id, i]));
  state.programs = detail.programs.slice().sort((a, b) => (order.get(a.trackId) - order.get(b.trackId)) || (a.sortOrder - b.sortOrder));
  return detail;
}

const isOnAir = (p) => state.tracks.some((t) => t.onAirProgramId === p.id);
const trackOf = (p) => state.tracks.find((t) => t.id === p.trackId) || null;

function renderProgramSelect() {
  const option = (p) => el('option', {
    text: `${isOnAir(p) ? '▶ ' : ''}${p.title}${p.status === 'closed' ? '（受付終了）' : ''}`,
    attrs: { value: p.id },
  });
  if (state.tracks.length > 1) {
    programSel.replaceChildren(...state.tracks.map((t) => el('optgroup', { attrs: { label: t.name } },
      state.programs.filter((p) => p.trackId === t.id).map(option))));
  } else {
    programSel.replaceChildren(...state.programs.map(option));
  }
  if (state.programId && state.programs.some((p) => p.id === state.programId)) programSel.value = state.programId;
}

// 見ている演目のトラックで、オンエア中の演目が別のときだけ案内を出す（自動では切り替えない）
function renderStageNote() {
  const box = $('mod-stage-note'); // 領域は常に確保してある（中身だけ出し入れする）
  const cur = state.programs.find((p) => p.id === state.programId);
  const t = cur ? trackOf(cur) : state.tracks[0];
  const onAir = t && state.programs.find((p) => p.id === t.onAirProgramId);
  if (!onAir || onAir.id === state.programId) { box.replaceChildren(); return; }
  box.replaceChildren(
    el('span', { text: `${state.tracks.length > 1 ? `${t.name}で` : ''}オンエア中の演目は「${onAir.title}」です。` }),
    el('button', { class: 'btn ghost small', text: 'この演目へ移動', on: { click: () => selectProgram(onAir.id) } }),
  );
}

// 演目の一覧（オンエアを含む）を取り直して描き直す（大会の変更・つなぎ直し）。見ていた演目が無くなっていたら先頭へ移る
// （そのときはコメントの一覧も読み直す）。@returns {Promise<boolean>} 演目を移ったか
async function reloadPrograms() {
  await loadPrograms();
  renderProgramSelect();
  renderStageNote();
  if (!state.programId || state.programs.some((p) => p.id === state.programId)) return false;
  await selectProgram(state.programs.length ? state.programs[0].id : null);
  return true;
}

async function selectProgram(programId) {
  state.programId = programId || null;
  state.comments = new Map();
  state.projection = { kind: 'none' };
  if (state.programId) programSel.value = state.programId;
  renderList();
  renderStatus();
  renderStageNote();
  if (!state.programId) return;
  // モデレーターのルーム（大会の全演目）には接続のたびに入っているので、ここでは一覧を読むだけ。
  // 読み込み中に届いた知らせは stale 経由で再取得して拾う。
  await guarded(() => loadComments());
}

// ===== 操作 =====
const projectionUrl = () => `${ctx.apiBase}/programs/${encodeURIComponent(state.programId)}/projection`;
const commentUrl = (id, action = '') => `${ctx.apiBase}/comments/${encodeURIComponent(id)}${action ? `/${action}` : ''}`;

function postProjection(body, doneMessage) {
  return guarded(async () => {
    const { projection } = await api(projectionUrl(), { method: 'POST', body });
    setProjection(projection); // Socket の projection:update でも届くが、操作した画面はすぐに反映する
    if (doneMessage) flash(doneMessage);
  });
}
function pinComment(id) {
  postProjection({ kind: 'pin', commentId: id }, '投影画面に固定表示しました。');
}
function clearProjection() {
  postProjection({ kind: 'none' }, '投影を解除しました。');
}
function projectList() {
  if (!state.programId) return;
  const n = parseInt(lpN.value, 10) || 5;
  // 画面に見えている並びをそのまま使う（表示中のコメントのみ・上から N 件）
  const ids = [...listBox.querySelectorAll('.mod-row[data-id]')]
    .map((node) => node.getAttribute('data-id'))
    .filter((id) => { const c = state.comments.get(id); return c && c.status === 'visible'; })
    .slice(0, n);
  if (!ids.length) { flash('投影できるコメントがありません（表示中のコメントが対象です）。', true); return; }
  const title = lpTitle.value.trim() || autoTitle();
  postProjection({ kind: 'list', title, commentIds: ids }, `一覧（${ids.length} 件）を投影しました。`);
}
function flowComment(id, btn) {
  if (btn) { btn.disabled = true; setTimeout(() => { btn.disabled = false; }, 1200); } // 連打防止
  guarded(async () => {
    await api(commentUrl(id, 'flow'), { method: 'POST' });
    flash('会場モニターに流しました。');
  });
}
function setHidden(id, hidden) {
  guarded(async () => {
    const { comment } = await api(commentUrl(id, hidden ? 'hide' : 'unhide'), { method: 'POST' });
    const c = state.comments.get(id);
    if (c) { c.status = comment.status; state.touched.add(id); if (fStatus.value !== 'all') state.dirty = true; scheduleSync(); }
  });
}
function deleteComment(id) {
  if (!window.confirm('このコメントを削除しますか？')) return;
  guarded(async () => {
    await api(commentUrl(id), { method: 'DELETE' });
    if (state.comments.delete(id)) { state.touched.add(id); state.dirty = true; scheduleSync(); }
  });
}

// ===== NG 語（この大会だけ。テナント共通の NG 語はテナント管理で）=====
function refreshNgWords() {
  return guarded(async () => {
    const { ngWords } = await api(`${ctx.apiBase}/ng-words`);
    renderNgWords(ngWords);
  });
}
function renderNgWords(words) {
  const box = $('ng-list');
  if (!words.length) { box.replaceChildren(el('span', { class: 'muted', text: 'NG 語は未登録です。' })); return; }
  box.replaceChildren(...words.map((w) => el('span', { class: 'tag' }, [
    w.word, el('button', { text: '×', attrs: { title: '削除', 'aria-label': `${w.word} を削除` }, on: { click: () => removeNgWord(w.id) } }),
  ])));
}
function addNgWord() {
  const input = $('ng-input');
  const word = input.value.trim();
  if (!word) return;
  guarded(async () => {
    await api(`${ctx.apiBase}/ng-words`, { method: 'POST', body: { word } });
    input.value = '';
    await refreshNgWords();
  });
}
function removeNgWord(id) {
  guarded(async () => {
    await api(`${ctx.apiBase}/ng-words/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await refreshNgWords();
  });
}

// ===== Socket =====
function setConn(connected) {
  const node = $('mod-conn');
  node.textContent = connected ? '接続中' : '切断（再接続中…）';
  node.className = `pill ${connected ? 'visible' : 'off'}`;
}

// 入る（モデレーターのルーム → 大会のルーム）。Socket のルームは接続ごとなので、接続のたびに入り直す。
// - 応答なし（TIMEOUT。切断で応答が消えた・サーバが重い）は一時的なものとして扱い、つながっていれば 3 秒後に入り直す
//   （切れていれば、つながり直したときに入る）。「できません」にするのは、いまの接続で断られたとき（FORBIDDEN・NOT_FOUND など）だけ。
// - 入れたら、切断中の変化を取り直す。つなぎ直し（2 回目以降の接続）・応答なしの後は、オンエア（▶・案内）と演目の一覧も
//   （大会の変更 event:changed と同じ。v1 もつなぎ直しでステージの状態を取り直していた）。初めての接続はコメントの差分だけ。
// - 「できません」を出していても（room:left の後など）、入り直せたら戻す。
// 一時的な失敗（応答なし・サーバの内部の誤り・回数の上限など）。確定的な拒否（権限・削除など）でなければ入り直す（stage-follow.js と同じ）
const FINAL = new Set(['FORBIDDEN', 'NOT_FOUND', 'UNAUTHENTICATED', 'MEMBERSHIP_PENDING', 'TENANT_SUSPENDED', 'VALIDATION_ERROR']);
const isTimeout = (r) => !!(r && r.error && (r.error.code === 'TIMEOUT' || !FINAL.has(r.error.code)));

async function join() {
  const s = state.socket;
  const gen = ++state.gen;
  clearTimeout(state.retryTimer);
  const m = await ask(s, 'moderation:join', { eventId: state.eventId });
  if (gen !== state.gen) return; // 古い接続・古い試みの応答
  if (isTimeout(m)) { retryLater(gen); return; }
  if (m.error) { showFatal('この大会のモデレーションはできません（権限・大会の状態が変わりました）。'); return; }
  // 大会のルーム（オンエア・演目の変化）。断られてもモデレーションは続けられる（▶・案内が追従しないだけ）
  const e = await ask(s, 'event:join', { eventId: state.eventId });
  if (gen !== state.gen) return;
  if (isTimeout(e)) { retryLater(gen); return; }
  showOnly(mainView);
  if (state.resync) {
    state.resync = false;
    await guarded(async () => {
      // 見ていた演目が残っていればコメントの差分を取る（無くなっていれば、移った先の一覧を読み直している）
      if (!(await reloadPrograms()) && state.programId) scheduleRefetch();
    });
  } else if (state.programId) scheduleRefetch();
}

function retryLater(gen) {
  state.resync = true;
  if (state.socket.connected) flash('サーバの応答がありません。少し待って入り直します。', true);
  clearTimeout(state.retryTimer);
  state.retryTimer = setTimeout(() => {
    if (gen === state.gen && state.socket.connected) join();
  }, 3000);
}

function bindSocket() {
  const s = state.socket;
  s.on('connect', () => {
    setConn(true);
    join();
  });
  s.on('disconnect', () => {
    setConn(false);
    state.resync = true; // つながり直したら、切れている間のオンエア・演目の変化も取り直す
  });

  const mine = (programId) => programId === state.programId;
  s.on('comment:new', (c) => {
    if (!c || !mine(c.programId) || state.comments.has(c.id)) return;
    state.comments.set(c.id, { ...c, status: c.status || 'visible' });
    fetchAuthor(c);
    if (matches(c, currentFilter())) state.pendingNew++;
    state.dirty = true;
    noteEvent();
    scheduleSync();
  });
  // 本文の編集と、非表示・再表示（status 付き）
  s.on('comment:update', (c) => {
    if (!c || !mine(c.programId)) return;
    const cur = state.comments.get(c.id);
    if (!cur) { noteEvent(); scheduleRefetch(); return; }
    if (cur.status !== c.status && fStatus.value !== 'all') state.dirty = true;
    Object.assign(cur, { body: c.body, edited: c.edited, status: c.status, reactions: c.reactions || cur.reactions });
    for (const x of projectedComments()) if (x.id === c.id) x.body = c.body;
    state.touched.add(c.id);
    if (fQ.value.trim()) state.dirty = true; // 本文の絞り込みの結果が変わり得る
    noteEvent();
    scheduleSync();
  });
  s.on('comment:reactions', (p) => {
    const cur = p && mine(p.programId) && state.comments.get(p.commentId);
    if (!cur) return;
    cur.reactions = p.reactions || {};
    state.touched.add(p.commentId);
    if (fSort.value === 'react' || fReact.value !== 'all') state.dirty = true; // 順位・絞り込みが変わり得る
    noteEvent();
    scheduleSync();
  });
  // モデレーターのルームへの comment:remove は削除だけ（非表示は comment:update で届く）
  s.on('comment:remove', (p) => {
    if (!p || !mine(p.programId) || !state.comments.delete(p.commentId)) return;
    state.touched.add(p.commentId);
    state.dirty = true;
    noteEvent();
    scheduleSync();
  });
  s.on('projection:update', (p) => { if (p && mine(p.programId)) setProjection(p.projection); });
  s.on('track:on-air', (x) => {
    if (!x) return;
    state.onAirSeq += 1;
    state.onAirSeen.set(x.trackId, { seq: state.onAirSeq, programId: x.programId });
    const t = state.tracks.find((tr) => tr.id === x.trackId);
    if (!t) return;
    t.onAirProgramId = x.programId;
    renderProgramSelect();
    renderStageNote();
  });
  s.on('program:update', (p) => {
    const cur = state.programs.find((x) => x.id === p.id);
    if (!cur) return;
    const moved = cur.trackId !== p.trackId;
    Object.assign(cur, p);
    if (moved) guarded(async () => { await loadPrograms(); renderProgramSelect(); renderStageNote(); });
    else { renderProgramSelect(); renderStageNote(); }
  });
  s.on('program:removed', ({ programId }) => {
    if (!state.programs.some((p) => p.id === programId)) return;
    guarded(async () => {
      await loadPrograms();
      renderProgramSelect();
      if (programId === state.programId) {
        flash('この演目は削除されました。', true);
        await selectProgram(state.programs.length ? state.programs[0].id : null);
      } else renderStageNote();
    });
  });
  s.on('event:changed', () => guarded(reloadPrograms));
  s.on('room:left', () => lostAccess('この大会のモデレーションはできなくなりました（権限・大会の状態が変わりました）。'));
  s.on('event:removed', () => lostAccess('この大会は削除されました。'));
}

// 見られなくなった（room:left・event:removed）。途中の入室の応答・入り直しは捨てる（つながり直して入れたら戻す）
function lostAccess(message) {
  state.gen += 1;
  clearTimeout(state.retryTimer);
  showFatal(message);
}

// ===== 起動 =====
async function main() {
  applyTheme();
  if (!ctx) { showFatal('大会が指定されていません。'); return; }

  fReact.replaceChildren(
    el('option', { text: 'すべて', attrs: { value: 'all' } }),
    el('option', { text: '付いているもののみ', attrs: { value: 'any' } }),
    ...REACTIONS.map((r) => el('option', { text: `${r.emoji} ${r.label} が付いたもの`, attrs: { value: r.type } })),
  );

  let detail;
  try {
    detail = await loadPrograms();
  } catch (e) {
    if (e.status === 401) { location.href = loginUrl(); return; }
    showFatal(e.status === 404 ? '大会が見つかりません。' : '読み込みに失敗しました。時間をおいて開き直してください。');
    return;
  }
  $('mod-title').textContent = `「${detail.event.title}」モデレーション`;
  document.title = `${detail.event.title} — モデレーション`;
  showOnly(mainView);

  programSel.addEventListener('change', () => selectProgram(programSel.value));
  $('mod-reload').addEventListener('click', () => guarded(async () => {
    await loadPrograms();
    renderProgramSelect();
    renderStageNote();
    // 見ていた演目が無くなっていたら先頭へ移る。残っていれば一覧を取り直す。
    if (!state.programs.some((p) => p.id === state.programId)) await selectProgram(state.programs.length ? state.programs[0].id : null);
    else await loadComments();
  }));
  // 並べ替え・絞り込みの変更は利用者自身の操作なので、保留せずすぐに描き直す
  for (const node of [fSort, fReact, fStatus]) node.addEventListener('change', renderList);
  fQ.addEventListener('input', renderList);
  // 狭い画面: 絞り込み・並びの開け閉め（PC では常に出ている。畳むのは CSS が狭い画面のときだけ）
  $('mod-filter-toggle').addEventListener('click', (e) => {
    const open = !$('mod-filter-box').classList.contains('open');
    $('mod-filter-box').classList.toggle('open', open);
    e.currentTarget.setAttribute('aria-expanded', open ? 'true' : 'false');
  });
  $('lp-go').addEventListener('click', projectList);
  pendingBar.addEventListener('click', renderList);
  listBox.addEventListener('mouseenter', () => { state.hovering = true; });
  listBox.addEventListener('mouseleave', () => {
    state.hovering = false;
    if (state.dirty) renderList();
  });
  $('ng-add').addEventListener('click', addNgWord);
  $('ng-input').addEventListener('keydown', (e) => { if (isEnterKey(e)) addNgWord(); });

  renderStatus();
  renderProgramSelect();
  refreshNgWords();
  state.socket = connectSocket();
  bindSocket();
  // 初期表示はオンエア中の演目（無ければ先頭）
  const initial = state.programs.find(isOnAir) || state.programs[0];
  await selectProgram(initial ? initial.id : null);
}

main();
