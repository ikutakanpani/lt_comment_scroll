// トラック視聴（…/tr/{track}）と演目ページ（…/p/{program}）。仕様: doc/v2/09_portal_pwa.md §2.8・§2.9、06 §4
//   トラック: 上に映像（オンエア中の演目の実効ソース）と、その上に PIP・投影・流れるコメント（会場モニターと同じ）。
//             下にその演目のコメント一覧と投稿欄。オンエアに追従し、替わったら「次の演目『…』に切り替わりました」と出す
//             （6 秒で消える。「前の演目に戻る」で演目ページへ）。待機中は直前の演目へコメント・拍手を送れる（v1 と同じ）。
//   演目: v1 の部屋ページと同じ（コメント・投稿・リアクション・自分のコメントの編集削除）。受付終了の演目は投稿だけ止める
//         （リアクションと自分のコメントの編集削除はできる。06 §4.3）。オンエアに付いていく（自動切替の ON/OFF。09 §2.9）。
//   どちらも投稿欄の 👏 で「👏8888」をすぐ投稿する。Enter で送信・Shift+Enter で改行（v1 と同じ）。
//   一覧は差分で更新する（全件を描き直すのは入室・入り直し・演目の切替のときだけ。v1 と同じ。2026-12-01 の点検）。
//   自分のコメントは、サーバが返す投稿者の鍵（me.author）と比べて見分ける（利用者・ゲストの ID は画面に届かない。06 §2.10）。
//   設定が「出す」のときは、名前の横に、投稿者の鍵から作る短い ID（大会ごと。ID:a1b2c3d4）を出す（09 §7.14）。
import {
  applyTheme, ask, authorIdTag, badgeOf, connectSocket, el, errorMessage, fetchViewToken, fmtStamp, isEnterKey, keepScreenOn, loginUrl,
  makeThemeToggle, moreButton, navigate, pageContext, REACTIONS, SITE_NAME,
} from './common.js';
import { createStageVideo } from './livekitView.js';
import { cameraKey, createCameraPip, cutActive } from './camera-view.js';
import { createDanmaku, pushReflow } from './danmaku.js';
import { createOverlay } from './overlay-view.js';
import { createProjection } from './projection.js';
import { followStage } from './stage-follow.js';
import { initPwa } from './pwa.js';

const ctx = pageContext();
const $ = (id) => document.getElementById(id);
const state = {
  socket: null, currentId: null, program: null, me: { author: null, canPost: false, canReact: false },
  comments: new Map(), mine: new Map(),
  videoKey: null, seq: 0, switched: false, videoLive: false,
  // 演者映像（14。トラック視聴だけ）: camera＝状態（track:join・camera:update）、cameraRoomId＝割込みでつないだ部屋
  camera: null, cameraRoomId: null, trackId: null,
  // サーバ合成（16 §7.1。会場モニター live.js と同じ）: stageRoomId＝完成映像の部屋、underKey＝表に出した端末合成の絵、
  // composeCheck・composeSeq＝入り直しで「サーバ合成でない」と言われたときの、少し後の確かめ直し
  stageRoomId: null, underKey: null, composeCheck: null, composeSeq: 0,
  // 止めた絵（09 §7.17。会場モニターと同じ）: shownContent＝表に出ている（止めた絵を含む）絵の内容、asked＝いま頼んでいる入れ替え。
  // videoLive は、止めた絵を出している間は届いていた時のまま true（実際に流れているかは playing()）
  shownContent: null, asked: null,
  follow: true, // コメント欄の一番下を見ている（新着に追従する。v1 と同じ）
  // 一般参加者への映像の公開（07 §17）: trackVideo＝トラックの実効の値、canOperate＝運営（OFF でも見られる）、
  // videoOpen＝この人が映像を見られるか（大会の中身を読むまでは映像の枠を出さない）、userHidden＝「映像を隠す」
  trackVideo: true, canOperate: false, videoOpen: false, userHidden: false,
  dmOn: true, // 流れるコメント（トラック視聴。端末に覚える）
  autoFollow: true, // 演目ページのオンエアへの自動切替（端末に覚える。v1 と同じく既定は ON）
  switchTimer: null, quietSwitch: false, prompting: false,
  standby: false, standbyFrom: null, // トラック視聴の待機中（直前の演目のルームに入り直している）
  reacting: new Map(), // 応答待ちのリアクションの数（コメント ID:種類 → 数）
  reactChain: new Map(), // 同じ札の押下を押した順に送る（コメント ID:種類 → Promise）
  guest: false, siteTitle: null, gotProjection: false,
  showAuthorId: false, // 投稿者の ID を名前の横に出すか（大会の設定。入室の応答で受ける。09 §7.14）
  // 入り直し（program:join）の応答を待つ間に届いた変化（openJoinWindow・applyJoin）
  pending: null,
};
// 自動で切り替わった知らせを出しておく時間（09 §2.8・§2.9。試験は window.__switchNoticeMs で短くする）
const SWITCH_NOTICE_MS = (typeof window !== 'undefined' && Number(window.__switchNoticeMs)) || 6000;
const DM_PREF = 'ltcs_watch_dm';
const AUTO_PREF = 'ltcs_auto_follow';
// 端末に覚える設定（保存できない環境でも動く）
const pref = (key, def) => {
  try { const v = localStorage.getItem(key); return v === null ? def : v === '1'; } catch (e) { return def; }
};
const setPref = (key, on) => {
  try { localStorage.setItem(key, on ? '1' : '0'); } catch (e) { /* 覚えられなくてもよい */ }
};
const danmaku = ctx && ctx.track ? createDanmaku($('w-dm')) : null;
/** 流れるコメントに出すか（映像を見ていて、ON のとき） */
const dmVisible = () => !!danmaku && state.dmOn && state.videoOpen && !state.userHidden;
const video = ctx && ctx.track ? createStageVideo($('w-stage'), {
  onLive: (on) => {
    state.videoLive = !!on;
    $('w-wait').classList.toggle('hidden', !!on);
  },
  // 表示中の映像が切れた（中継サーバの再起動・回線断）: 少し待って取り直す
  onDisconnected: () => scheduleVideoRetry(),
  // 表に出している部屋が替わった: PIP を重ねるかを、表の絵に合わせる
  onShown: (roomId) => onVideoShown(roomId),
  // 映像が途切れた（異常）とき、待機の表示にせず、最後の絵を残す（2026-12-07。09 §7.17。会場モニターと同じ）
  freeze: true,
  shouldHold: (roomId) => shouldHold(roomId),
}) : null;
// 演者 PIP（演者のカメラの映像を小さく重ねる。外部 PIP の下。会場モニターと同じ。14 §6）
const cameraPip = ctx && ctx.track
  ? createCameraPip($('w-stage'), { fetchToken: () => fetchViewToken({ trackId: state.trackId, kind: 'camera' }) }) : null;
// PIP（外部のオーバーレイ画像）と投影（固定表示・一覧）。会場モニターと同じ重ね方（live.js。2026-12-01 の点検で足した）
const overlay = ctx && ctx.track ? createOverlay($('w-stage')) : null;
const projection = ctx && ctx.track ? createProjection($('w-stage')) : null;

function message(text) {
  $('w-msg').textContent = text || '';
  $('w-msg').classList.toggle('hidden', !text);
}

/** リアクション・自分のコメントの編集削除ができるか（受付終了でもできる。大会が終了・下書きなどではできない） */
const canAct = () => !!(state.me.canReact ?? state.me.canPost);

// ===== コメントの手元の控え =====
// 入り直し（program:join）の応答の一覧は、要求を受けたときにサーバが読んだもの。応答を待つ間に届いた新着・自分の投稿・
// 削除（非表示）・リアクションは、その一覧に入っていないことがある。丸ごと置き換えると、送ったばかりのコメントや演目の
// 終わりの拍手が手元の一覧から消え、消されたコメントが戻る。待つ間の変化を覚えておき、応答の一覧の上に重ねる
// （2026-12-01。待機に入った直後に送った拍手が消えることを、lt の上の試験で見つけた）
/** 入り直しの要求を送る直前に呼ぶ（この時点からの変化を覚える）。戻り値は applyJoin に渡す */
function openJoinWindow() {
  state.pending = { changed: new Map(), removed: new Set(), reactions: new Map(), mine: new Set() };
  return state.pending;
}
/** コメントを控えに入れる（新着・更新・自分の投稿・編集） */
function keepComment(c) {
  state.comments.set(c.id, c);
  if (state.pending) { state.pending.changed.set(c.id, c); state.pending.removed.delete(c.id); }
}
/** コメントを控えから外す（削除・非表示） */
function dropComment(id) {
  state.comments.delete(id);
  if (state.pending) { state.pending.removed.add(id); state.pending.changed.delete(id); }
}
/**
 * リアクションの数・自分の札が変わった（その場で書き換えた）。待つ間に届いたコメントは同じものを書き換えているので、
 * それ以外の分だけ数を覚える（応答の一覧にあるときだけ当てる。消されたコメントを戻さない）
 */
function noteReactions(id, reactions, { mine = false } = {}) {
  if (!state.pending) return;
  if (reactions && !state.pending.changed.has(id)) state.pending.reactions.set(id, reactions);
  if (mine) state.pending.mine.add(id);
}
/** 入り直しの応答を当てる（一覧で置き換え、待つ間の変化を重ねる）。w が古い（その後に入り直した）ときは当てない */
function applyJoin(join, w) {
  if (state.pending !== w) return false;
  state.pending = null;
  const comments = new Map((join.comments || []).map((c) => [c.id, c]));
  const mine = new Map(Object.entries(join.myReactions || {}));
  if (w) {
    for (const id of w.removed) comments.delete(id);
    for (const [id, r] of w.reactions) { const c = comments.get(id); if (c && !w.changed.has(id)) c.reactions = r; }
    for (const [id, c] of w.changed) comments.set(id, c);
    for (const id of w.mine) { if (state.mine.has(id)) mine.set(id, state.mine.get(id)); else mine.delete(id); }
  }
  state.comments = comments;
  state.mine = mine;
  return true;
}

function renderComment(c) {
  const own = !!state.me.author && c.author === state.me.author;
  const reacted = state.mine.get(c.id) || [];
  const act = canAct(); // できないときは閲覧だけ（押すと断られるボタンを出さない）
  const node = el('div', { class: `msg${own ? ' own' : ''}`, attrs: { 'data-id': c.id } }, [
    el('div', { class: 'meta' }, [el('span', { class: 'name', text: c.displayName }), badgeOf(c), state.showAuthorId ? authorIdTag(c) : null, el('span', { text: fmtStamp(c.createdAt) }),
      c.edited ? el('span', { class: 'edited', text: '（編集済み）' }) : null].filter(Boolean)),
    el('div', { class: 'bubble', text: c.body }),
    // 簡易リアクション: v1 と同じく全種類をいつも並べ、1 回押せば付く（もう一度押すと外れる）。数は 1 以上のときだけ出す。
    // 読み取りだけのときは数のあるものだけ、押せない札で出す。自分のコメントの編集・削除は「…」の中（09 §3.3）
    el('div', { class: 'row2' }, [
      ...REACTIONS.filter((r) => act || (c.reactions && c.reactions[r.type] > 0)).map((r) => {
        const n = (c.reactions && c.reactions[r.type]) || 0;
        return el('button', {
          class: `react-chip${reacted.includes(r.type) ? ' on' : ''}${n ? '' : ' zero'}`, text: n ? `${r.emoji} ${n}` : r.emoji,
          attrs: {
            type: 'button', 'aria-label': `${r.label} ${n}`, 'aria-pressed': reacted.includes(r.type) ? 'true' : 'false', title: r.label,
            'data-type': r.type, ...(act ? {} : { disabled: '' }),
          },
          on: { click: () => react(c.id, r.type) },
        });
      }),
      own && act ? moreButton(() => [
        { label: '編集', onClick: () => edit(c) },
        { label: '削除', danger: true, onClick: () => remove(c) },
      ], 'このコメントの操作') : null,
    ].filter(Boolean)),
  ]);
  return node;
}

// ===== コメント一覧 =====
// 追従（v1 の参加者画面と同じ）: 一番下を見ている間は新着に追従する。上を読んでいる間に新着が来たら
// 「新しいコメント ↓」を出す（押すと一番下へ）。開いたとき・演目が替わったとき・自分が投稿したときは一番下へ
const nearBottom = (n) => n.scrollHeight - n.scrollTop - n.clientHeight < 80;
function scrollFeedToEnd() {
  const f = $('w-feed');
  // .feed は scroll-behavior: smooth。動いている間の scroll で追従が切れないよう、ここは即座に動かす
  if (typeof f.scrollTo === 'function') f.scrollTo({ top: f.scrollHeight, behavior: 'instant' });
  else f.scrollTop = f.scrollHeight;
  state.follow = true;
  $('w-jump').classList.add('hidden');
}

const nodes = new Map(); // コメント ID → 一覧の要素（差分で更新する）
const keyOf = (c) => [Date.parse(c.createdAt) || 0, c.id];
const cmp = (a, b) => (a[0] - b[0]) || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);

/** 全件を描き直す（入室・入り直し・演目の切替のときだけ） */
function renderFeed({ toEnd = false } = {}) {
  const f = $('w-feed');
  const stick = toEnd || state.follow || nearBottom(f);
  const before = f.childElementCount;
  const list = [...state.comments.values()].sort((a, b) => cmp(keyOf(a), keyOf(b)));
  nodes.clear();
  f.replaceChildren(...list.map((c) => {
    const n = renderComment(c);
    nodes.set(c.id, n);
    return n;
  }));
  if (stick) scrollFeedToEnd();
  else if (list.length > before) $('w-jump').classList.remove('hidden');
}

/**
 * 1 件を足す・書き換える（新着は並びの位置へ。たいていは末尾）。
 * quiet: 再表示で戻すとき（新着ではないので、末尾へ動かさない・「新しいコメント ↓」を出さない）
 */
function upsertComment(c, { toEnd = false, quiet = false } = {}) {
  const f = $('w-feed');
  const stick = !quiet && (toEnd || state.follow || nearBottom(f));
  const node = renderComment(c);
  const old = nodes.get(c.id);
  nodes.set(c.id, node);
  if (old && old.parentNode === f) { old.replaceWith(node); return; }
  const key = keyOf(c);
  let ref = null;
  for (let n = f.lastElementChild; n; n = n.previousElementSibling) {
    const other = state.comments.get(n.getAttribute('data-id'));
    if (!other || cmp(keyOf(other), key) <= 0) break;
    ref = n;
  }
  f.insertBefore(node, ref);
  if (stick) scrollFeedToEnd();
  else if (!quiet) $('w-jump').classList.remove('hidden');
}

/** 1 件を描き直す（リアクション・本文） */
function patchComment(id) {
  const c = state.comments.get(id);
  const old = nodes.get(id);
  if (!c || !old) return;
  const node = renderComment(c);
  nodes.set(id, node);
  old.replaceWith(node);
}

function removeCommentNode(id) {
  const n = nodes.get(id);
  if (n) n.remove();
  nodes.delete(id);
}

// ===== 演目の表示 =====
function renderProgram() {
  // 待機中（トラック視聴）は直前の演目へ送れる（v1 と同じ）
  const p = state.program || (state.standby ? state.lastProgram : null);
  $('w-title').textContent = state.program ? state.program.title : '待機中';
  document.title = `${state.program ? state.program.title : '待機中'} — ${state.siteTitle || SITE_NAME}`;
  // 演目の説明（v1 は部屋の一覧に出していた。発表者も編集できる。04 §4.6）。長ければ 3 行で畳み、押すと開く
  const desc = $('w-desc');
  const text = state.program && state.program.description ? state.program.description : '';
  if (desc.textContent !== text) desc.classList.remove('open');
  desc.textContent = text;
  desc.classList.toggle('hidden', !text);
  const closed = !!p && p.status === 'closed';
  const readOnly = !!p && state.joined && !canAct(); // 大会が終了・下書きなど（投稿もリアクションもできない）
  const note = $('w-closed');
  if (readOnly) note.textContent = 'この大会では、いまはコメントもリアクションもできません（閲覧だけ）。';
  else if (closed) note.textContent = 'この演目のコメントの受付は終了しました（リアクションはできます）。';
  else if (!state.program && state.standby && p) note.textContent = `いまは待機中です。直前の演目「${p.title}」にコメント・拍手を送れます。`;
  note.classList.toggle('hidden', !(readOnly || closed || (!state.program && state.standby && p)));
  const canPost = !!p && state.me.canPost && !closed;
  $('w-input').disabled = !canPost;
  $('w-send').disabled = !canPost;
  $('w-clap').disabled = !canPost;
}

// ===== 演目が切り替わった知らせ（自動で切り替えたときは 6 秒で消す。09 §2.8・§2.9）=====
function showSwitchNotice(children, { autoHide = true, prompt = false } = {}) {
  const box = $('w-switched');
  clearTimeout(state.switchTimer);
  box.replaceChildren(...children);
  box.classList.remove('hidden');
  state.prompting = prompt;
  if (autoHide) state.switchTimer = setTimeout(() => box.classList.add('hidden'), SWITCH_NOTICE_MS);
}
function hideSwitchNotice() {
  clearTimeout(state.switchTimer);
  state.prompting = false;
  $('w-switched').classList.add('hidden');
}

// ===== 流れるコメント（トラック視聴の映像の上。09 §2.8）=====
function renderDm() {
  if (!danmaku) return;
  const b = $('w-dm-toggle');
  b.setAttribute('aria-pressed', state.dmOn ? 'true' : 'false');
  b.setAttribute('aria-label', state.dmOn ? '流れるコメントを隠す' : '流れるコメントを出す');
  $('w-dm').classList.toggle('hidden', !state.dmOn);
  if (!state.dmOn) $('w-dm').replaceChildren(); // 流れている途中のものも消す
}

// ===== 演目ページのオンエアへの自動切替（09 §2.9）=====
function renderAuto() {
  const b = $('w-auto');
  b.textContent = state.autoFollow ? '🔄 自動切替' : '⏸ 自動切替';
  b.setAttribute('aria-pressed', state.autoFollow ? 'true' : 'false');
  b.title = state.autoFollow ? '演目の自動切替: ON' : '演目の自動切替: OFF（替わったら確かめる）';
}

// ===== 投稿欄 =====
/** 投稿欄の高さを中身に合わせる（v1 と同じ。上限は CSS の max-height） */
function autosize() {
  const ta = $('w-input');
  ta.style.height = 'auto';
  if (ta.scrollHeight) ta.style.height = `${ta.scrollHeight}px`;
}

// 送信中は「送信」を止める（二重押しで同じコメントが 2 件にならないように）。切れている間は送らない
// （つながり直したときに後から流れると、会場の流れとずれる。書いたコメントは入力欄に残す。09 §4.7）
/** 投稿する（送信・拍手）。clear: 投稿欄を空にするか */
async function post(body, { clear = false } = {}) {
  if (!body || !state.currentId || state.sending) return;
  if (!state.socket.connected) { message('接続が切れています。つながってから送ってください（書いたコメントは残しています）。'); return; }
  message('');
  state.sending = true;
  $('w-send').disabled = true;
  $('w-clap').disabled = true;
  try {
    const r = await ask(state.socket, 'comment:create', { programId: state.currentId, body });
    if (r.error) { message(errorMessage(r.error.code)); return; }
    if (clear) { $('w-input').value = ''; autosize(); }
    keepComment(r.comment);
    upsertComment(r.comment, { toEnd: true });
  } finally {
    state.sending = false;
    // 投稿できるか（renderProgram が決めた状態）に戻す
    $('w-send').disabled = $('w-input').disabled;
    $('w-clap').disabled = $('w-input').disabled;
  }
}

function send() {
  return post($('w-input').value.trim(), { clear: true });
}

/** 拍手: 「👏」と 4〜8 個の「8」をすぐ投稿する（v1 と同じ。「888…」は LT の定番。09 §2.9） */
function clapBody() {
  return `👏${'8'.repeat(4 + Math.floor(Math.random() * 5))}`;
}
function sendClap() {
  return post(clapBody());
}

/** 自分の札を 1 つ付け外しした形にする（数も合わせる） */
function flipMine(commentId, type) {
  const cur = state.mine.get(commentId) || [];
  const on = !cur.includes(type);
  state.mine.set(commentId, on ? [...cur, type] : cur.filter((t) => t !== type));
  const c = state.comments.get(commentId);
  if (c) c.reactions = { ...(c.reactions || {}), [type]: Math.max(0, ((c.reactions || {})[type] || 0) + (on ? 1 : -1)) };
  noteReactions(commentId, c && c.reactions, { mine: true });
}

// リアクション: 押した瞬間に表示を変え（v1 と同じ）、同じ札の押下は押した順に送る（続けて押しても、付けて外すが崩れない）。
// 最後の応答で確かめ、断られたらその押下の分を元に戻す（2026-12-01 の点検）
function react(commentId, type) {
  const key = `${commentId}:${type}`;
  flipMine(commentId, type);
  patchComment(commentId);
  state.reacting.set(key, (state.reacting.get(key) || 0) + 1);
  const prev = state.reactChain.get(key) || Promise.resolve();
  const next = prev.then(() => ask(state.socket, 'reaction:toggle', { commentId, type })).then((r) => {
    const left = (state.reacting.get(key) || 1) - 1;
    if (left > 0) state.reacting.set(key, left); else state.reacting.delete(key);
    if (r.error) {
      flipMine(commentId, type); // この押下の分を戻す
      message(errorMessage(r.error.code));
    } else if (left === 0) {
      // 続けて押していなければ、サーバの答えに合わせる
      const mine = new Set(state.mine.get(commentId) || []);
      if (r.added) mine.add(type); else mine.delete(type);
      state.mine.set(commentId, [...mine]);
      const c = state.comments.get(commentId);
      if (c) c.reactions = r.reactions;
      noteReactions(commentId, r.reactions, { mine: true });
    }
    patchComment(commentId);
  });
  state.reactChain.set(key, next.catch(() => {}));
}

async function edit(c) {
  const body = prompt('コメントを直す', c.body);
  if (body === null || !body.trim()) return;
  const r = await ask(state.socket, 'comment:edit', { commentId: c.id, body: body.trim() });
  if (r.error) { message(errorMessage(r.error.code)); return; }
  keepComment(r.comment);
  patchComment(c.id);
}

async function remove(c) {
  if (!confirm('このコメントを削除しますか？')) return;
  const r = await ask(state.socket, 'comment:delete', { commentId: c.id });
  if (r.error) { message(errorMessage(r.error.code)); return; }
  dropComment(c.id);
  removeCommentNode(c.id);
}

// ===== 映像 =====
// force: 同じ演目・同じソースでも視聴のトークンを取り直す（配信が始まったのに映像が無いとき。中継サーバが付け替えられて
// いれば新しいサーバへつなぎ直す。同じ部屋ならつなぎ直さない。07 §4。会場モニター live.js と同じ）
// カメラ割込み（14 §7）: 割込み中は、演目の映像の代わりに演者映像を出す（会場モニターと同じ。映像が届くまでは今の映像のまま）
const cutOn = () => !!(ctx && ctx.track) && cutActive(state.camera);
const cameraShown = () => !!video && !!state.cameraRoomId && video.currentId() === state.cameraRoomId
  && !cameraGone();
// カメラ入力で「停止」を押して、演者映像が外れた（14 §7.1）: 部屋は表に残っていても、演者映像は出ていない扱い（下の演目の映像を出す）
const cameraGone = () => !!(state.camera && state.camera.stopped && !state.camera.live) && !state.videoLive;
const programKey = (p) => (p ? `${p.id}:${p.sourceKind}:${p.sourceDeviceId || ''}` : null);
// サーバ合成のトラックでは、外部 PIP も演者 PIP も端末では重ねない（完成映像に入っている。演目がまだ決まっていない間も、先につなぎに行かない）。
// ただし、端末合成の絵が表に出ている間（完成映像へ移る途中）は残し、完成映像が表に出てから消す（2026-12-06 の点検。live.js と同じ）
const stageShown = () => !!video && !!state.stageRoomId && video.currentId() === state.stageRoomId;
const stageOnly = () => !!(ctx && ctx.track) && !!state.compose && (stageShown() || !video || !video.currentId());
function applyStageSuppress() {
  if (overlay) overlay.setSuppressed(stageOnly());
  if (cameraPip && state.videoOpen) cameraPip.setSuppressed(cutOn() || stageOnly());
}

// ---- 映像が途切れたとき（異常）は、最後の絵を残す（2026-12-07。09 §7.17。会場モニター live.js と同じ決まり）----
// いま出している内容（オンエアの演目・その入力ソース・カメラ割込みの入り切り。null＝映すものが無い）。これが変わっていないのに
// 映像が届かなくなったら「異常」。運営・発表者の操作で内容が変わったときは、今までどおりの入れ替え・待機の表示にする
const contentKey = () => (state.program || cutOn() ? `${programKey(state.program) || ''}|${cutOn() ? 'cut' : ''}` : null);
// 映像が実際に流れているか（止めた絵を出している間は、流れていない）
const playing = () => state.videoLive && !(video && video.frozen());
// 発表者が自分で配信を止めた演目か（画面共有の映像のこと。入力ソースが NanoKVM の間は関係ない）
const presenterStopped = () => !!(state.program && state.program.stopped && state.program.sourceKind === 'screen');
// カメラ入力のウィンドウで「停止」を押した（2026-12-08。14 §7.1）: 割込み中でも、演者映像の最後の絵を残さず、演目の映像に戻す
const cameraStopped = () => !!(state.camera && state.camera.stopped);
// その部屋の絵は、演目の映像か（完成映像・割込みの演者映像ではない）
const programRoom = (roomId) => roomId !== state.stageRoomId && roomId !== state.cameraRoomId;
// 途切れた瞬間に聞かれる（livekitView.js）: その部屋の絵を残すか。映像を見られない・映すものが無い・発表者が自分で止めた
// 演目の映像、は残さない
function shouldHold(roomId) {
  if (!state.videoOpen || contentKey() === null) return false;
  if (cameraStopped() && roomId === state.cameraRoomId) return false; // カメラ入力を自分で止めた（14 §7.1）
  return !(presenterStopped() && programRoom(roomId));
}
// いまの絵（映っている・止めている）と同じ内容を、映そうとしているか（取り直し・つなぎ直し・端末合成 ⇔ サーバ合成）
const sameContent = () => state.shownContent !== null && state.shownContent === contentKey() && (playing() || !!video.frozen());
// 入れ替えを頼む（表に出たとき、その絵の内容が分かるように覚えておく）
function showAs(roomId, url, token, opts) {
  state.asked = { roomId, content: contentKey() };
  return video.show(roomId, url, token, opts);
}
// 発表者が自分で止めたと分かった: その演目の止めた絵を出していたら、消す（今までどおり、待機の表示）
function applyStopped() {
  const room = video ? video.frozen() : null;
  if (room && presenterStopped() && programRoom(room)) video.drop();
}
// カメラ入力を自分で止めたと分かった（14 §7.1）: 割込みの演者映像の止めた絵を出していたら捨てて、演目の映像を出し直す
// （割込み中でも、演者映像が届くまでは演目の映像。14 §7）。まだ演者映像が流れているなら何もしない（外れたら shouldHold が残さず、
// 送出が止まった知らせ（live: false）でここへ来る）
function applyCameraStopped() {
  if (!cameraStopped() || !cutOn() || !state.cameraRoomId) return;
  if (video && video.frozen() === state.cameraRoomId) { video.drop(); showVideo(state.program, { force: true }); return; }
  // 演者映像が外れた後（出している部屋は空・映像は流れていない）: 演目の映像を出し直す（演者映像が戻るのは、つなぎ直しが待つ）
  if (state.camera && !state.camera.live && !playing()) showVideo(state.program, { force: true });
}
// 映す部屋は同じまま、内容が替わった（完成映像・割込み中の演者映像は、演目が替わっても同じ部屋）: 映像が流れていれば、
// その絵がいまの内容。止めた絵を出していたら、前の内容の絵なので残さない
function sameRoomContent() {
  if (playing()) { if (stageShown() || cameraShown()) state.shownContent = contentKey(); }
  else if (video.frozen() && state.shownContent !== contentKey()) video.drop();
}

function onVideoShown(roomId) {
  if (roomId && state.asked && state.asked.roomId === roomId) state.shownContent = state.asked.content;
  else if (!roomId && !video.frozen()) state.shownContent = null;
  applyStageSuppress();
  if (!stageShown()) return;
  state.cameraRoomId = null;
  if (state.compose) state.videoKey = `stage:${state.trackId}|`; // 完成映像が表に出た（以後、演目が替わっても映像は取り直さない）
}
// 入り直しで「サーバ合成でない」と言われたが、完成映像は流れている（LT の起動の直後など）: すぐには外さず、少し後に確かめる
// （完成映像の視聴が通ればそのまま、断られたら端末合成へ戻る。live.js と同じ。16 §7.1）
const STAGE_RECHECK_MS = 3000;
function recheckStage() {
  clearTimeout(state.composeCheck);
  const my = ++state.composeSeq;
  state.composeCheck = setTimeout(async () => {
    if (my !== state.composeSeq || !state.compose) return;
    try {
      await fetchViewToken({ trackId: state.trackId, kind: 'stage' });
    } catch (e) {
      if (my !== state.composeSeq || !state.compose) return;
      if (['CONFLICT', 'VIDEO_CLOSED', 'FORBIDDEN', 'NOT_FOUND'].includes(e.code)) {
        state.compose = false;
        showVideo(state.program, { force: true });
      } else recheckStage(); // 一時的な失敗: もう一度確かめる
    }
  }, STAGE_RECHECK_MS);
}
function setCompose(active) {
  clearTimeout(state.composeCheck);
  state.composeSeq++;
  state.compose = active;
}
// サーバ合成で映すか（トラックの視聴ページだけ。映すものがあるとき。16 §7.1）
const composedFor = (program) => !!(ctx && ctx.track) && !!state.compose && !!state.trackId && (!!program || cutOn());
async function showVideo(program, { force = false } = {}) {
  if (!video || !state.videoOpen) return;
  const stage = composedFor(program);
  applyStageSuppress();
  if (stage) {
    // 完成映像（＋まだ表に出ていなければ、その下の端末合成の絵）
    const key = `stage:${state.trackId}|${stageShown() ? '' : (programKey(program) || '')}`;
    if (key === state.videoKey && !force) { sameRoomContent(); return; }
    state.videoKey = key;
    const my = ++state.seq;
    clearTimeout(state.videoRetry);
    const same = sameContent(); // 内容は変わっていない: 止めた絵を出していたら、取り直しの間も残す（09 §7.17）
    $('w-wait').textContent = '配信開始をお待ちください';
    try {
      // 端末合成の絵を出したまま完成映像を待っている間に、演目・入力ソースが替わった: 下の絵も合わせる
      const under = programKey(program);
      if (program && video.currentId() && !stageShown() && state.underKey !== under && !(cutOn() && cameraShown())) {
        const p = await fetchViewToken({ programId: program.id });
        if (my !== state.seq) return;
        await showAs(`${p.url}|${p.room}`, p.url, p.token);
        if (my !== state.seq) return;
        state.underKey = under;
      }
      const t = await fetchViewToken({ trackId: state.trackId, kind: 'stage' });
      if (my !== state.seq) return;
      state.stageRoomId = `${t.url}|${t.room}`;
      // 完成映像が届くまでは、今の絵のまま（hold）。つなげなくても、今の絵は外さない（keep）。表に出たら onVideoShown が PIP を消す
      const ok = await showAs(state.stageRoomId, t.url, t.token, { hold: true, keep: true });
      if (my !== state.seq) return;
      if (ok === false) { scheduleVideoRetry(); return; }
      state.videoRetryMs = 0;
    } catch (e) {
      if (my !== state.seq) return;
      if (e.code === 'CONFLICT') { setCompose(false); showVideo(program, { force: true }); return; } // 条件が欠けた: 端末合成で取り直す
      if (e.code === 'VIDEO_CLOSED') { state.trackVideo = false; applyVideoAccess(); return; }
      if (holdThrough(e, same)) return;
      $('w-wait').textContent = errorMessage(e.code);
      if (e.code !== 'FORBIDDEN' && e.code !== 'NOT_FOUND') scheduleVideoRetry();
    }
    return;
  }
  const cut = cutOn();
  if (cameraPip) cameraPip.setSuppressed(cut || stageOnly()); // 割込み中は演者 PIP を出さない（サーバ合成のトラックでも出さない）
  // 割込み中は「演者映像（＋まだ出ていなければ、その下の演目の映像）」
  const key = cut ? `${cameraKey(state.camera)}|${cameraShown() ? '' : (programKey(program) || '')}` : programKey(program);
  if (key === state.videoKey && !force) { if (key !== null) sameRoomContent(); return; }
  state.videoKey = key;
  const my = ++state.seq;
  clearTimeout(state.videoRetry);
  // 内容は変わっていない（取り直し・つなぎ直し・サーバ合成から端末合成へ戻る）: 新しい映像が届くまで、いまの絵（止めた絵）を残す。
  // つなげなくても外さない（09 §7.17）。内容が替わったときは、今までどおり（届かなければ待機の表示）
  const same = sameContent();
  if (cut && (cameraShown() || !program)) $('w-wait').textContent = 'カメラの映像を待っています';
  else $('w-wait').textContent = program ? '配信開始をお待ちください' : '演目の開始をお待ちください';
  if (!program && !cut) { state.videoRetryMs = 0; state.cameraRoomId = null; state.underKey = null; await video.clear(); return; }
  try {
    // （割込み中の絵を残している間は、下の映像へは替えない。演者映像が戻るのを待つ）
    if (program && (!cut || !cameraShown()) && !(cut && same)) {
      const { url, token, room } = await fetchViewToken({ programId: program.id });
      if (my !== state.seq) return;
      const ok = await showAs(`${url}|${room}`, url, token, same ? { hold: true, keep: true } : {});
      if (my !== state.seq) return;
      if (ok === false && !cut) { scheduleVideoRetry(); return; } // つなげなかった: 間をあけて取り直す
      if (ok !== false) state.underKey = programKey(program);
    }
    if (cut) {
      const { url, token, room } = await fetchViewToken({ trackId: state.trackId, kind: 'camera' });
      if (my !== state.seq) return;
      state.cameraRoomId = `${url}|${room}`;
      const ok = await showAs(state.cameraRoomId, url, token, { hold: true, keep: same });
      if (my !== state.seq) return;
      if (ok === false) { scheduleVideoRetry(); return; }
      state.videoKey = `${cameraKey(state.camera)}|`; // 演者映像が表に出た（以後、演目が替わっても映像は取り直さない）
      $('w-wait').textContent = 'カメラの映像を待っています';
    } else state.cameraRoomId = null;
    state.videoRetryMs = 0;
  } catch (e) {
    if (my !== state.seq) return;
    // 一般参加者への映像の公開が OFF（設定の知らせより先に断られた）: 映像の枠を閉じる
    if (e.code === 'VIDEO_CLOSED') { state.trackVideo = false; applyVideoAccess(); return; }
    if (holdThrough(e, same)) return;
    $('w-wait').textContent = errorMessage(e.code);
    if (e.code !== 'FORBIDDEN' && e.code !== 'NOT_FOUND') scheduleVideoRetry();
  }
}
// 視聴のトークンを取れなかった。止めた絵を出している間（異常）は、案内を出さずに取り直しを続ける（会場の回線断では LT にも
// 届かない。09 §7.17）。見られなくなった（権限・削除）ときは、止めた絵を消して今までどおり。@returns {boolean} 残して取り直すか
function holdThrough(e, same) {
  const final = e.code === 'FORBIDDEN' || e.code === 'NOT_FOUND';
  if (same && video.frozen() && !final) { scheduleVideoRetry(); return true; }
  video.drop();
  return false;
}

// 映像を見られるか（一般参加者への映像の公開。OFF なら運営だけ。07 §17）で、映像の枠と案内を出し分ける。
// OFF にされたら映像をすぐ止め（中継サーバの負荷を下げる）、ON に戻ったら映像を取り直す
function applyVideoAccess() {
  if (!ctx || !ctx.track || !video) return;
  const open = state.trackVideo || state.canOperate;
  const was = state.videoOpen;
  state.videoOpen = open;
  const note = $('w-novideo');
  if (!open) {
    $('w-stage').classList.add('hidden');
    $('w-video-toggle').classList.add('hidden');
    note.textContent = '映像は会場でご覧ください。コメントはこのまま送れます。';
    note.classList.remove('hidden');
    clearTimeout(state.videoRetry);
    state.videoKey = null;
    state.cameraRoomId = null;
    state.underKey = null;
    state.seq++; // 取り直しの途中の応答を捨てる
    video.clear();
    if (cameraPip) cameraPip.setSuppressed(true); // 演者 PIP もつながない
    $('w-dm').replaceChildren(); // 流れるコメントも止める
    return;
  }
  // 運営として見ている（一般参加者には公開していない）ときは、その旨を添える
  note.textContent = '一般参加者には映像を公開していません（運営として表示しています）。';
  note.classList.toggle('hidden', state.trackVideo);
  $('w-video-toggle').classList.remove('hidden');
  $('w-stage').classList.toggle('hidden', state.userHidden);
  if (!was) {
    if (cameraPip) { cameraPip.setSuppressed(cutOn() || stageOnly()); cameraPip.refresh(); }
    if (state.program || cutOn()) showVideo(state.program, { force: true });
  }
}

// 映像の取り直し（2 秒から倍にして最長 30 秒おき。演目が替わったら止める）
function scheduleVideoRetry() {
  clearTimeout(state.videoRetry);
  if (!state.program && !cutOn()) return;
  state.videoRetryMs = Math.min(state.videoRetryMs ? state.videoRetryMs * 2 : 2000, 30000);
  const id = state.program ? state.program.id : null;
  state.videoRetry = setTimeout(() => {
    if ((state.program ? state.program.id : null) === id) showVideo(state.program, { force: true });
  }, state.videoRetryMs);
}

async function refreshMe(programId) {
  const r = await ask(state.socket, 'program:join', { programId });
  if (!r || r.error || state.currentId !== programId) return;
  state.me = r.me || state.me;
  state.showAuthorId = r.showAuthorId === true;
  renderProgram();
  renderFeed(); // 札を押せる・押せないを描き直す
}

/** 待機中（トラック視聴）: 直前の演目のルームに入り直して、新しいコメントを受け、送れるようにする（v1 と同じ） */
async function holdLast(programId) {
  state.standbyFrom = programId;
  // 投稿欄は待機に入った時点で開く（演目の終わりの拍手をすぐ送れる）。応答を待つ間に送った・届いたものは applyJoin で重ねる
  const w = openJoinWindow();
  const r = await ask(state.socket, 'program:join', { programId });
  if (!r || r.error || !state.standby || state.currentId !== programId) {
    if (state.pending === w) state.pending = null;
    return;
  }
  if (!applyJoin(r, w)) return; // その後にもう一度入り直した（その応答で当てる）
  state.joined = true;
  state.me = r.me || state.me;
  state.showAuthorId = r.showAuthorId === true;
  renderProgram();
  renderFeed();
}

function bindComments(s) {
  const mine = (programId) => !!state.currentId && programId === state.currentId;
  s.on('comment:new', (c) => {
    if (!c || !mine(c.programId)) return;
    keepComment(c);
    upsertComment(c);
    if (dmVisible() && !state.standby) danmaku.push(c.body);
  });
  // リアクション・モデレーターで「もう一度流す」コメント（流れるコメントだけ。会場モニターと同じ強調）
  s.on('comment:reflow', (p) => { if (p && mine(p.programId) && dmVisible() && !state.standby) pushReflow(danmaku, p); });
  s.on('comment:update', (c) => {
    if (!c || !mine(c.programId)) return;
    keepComment(c);
    // 一覧にあればその場で書き換える（本人の編集）。無ければ、非表示から戻ったコメント（再表示）なので、
    // 時刻の順の位置に入れ直す（前は書き換えしかせず、読み直すまで戻らなかった。2026-12-03）。流れるコメントには流さない
    if (nodes.has(c.id)) patchComment(c.id);
    else if (c.status !== 'hidden') upsertComment(c, { quiet: true });
    if (projection) projection.patchComment(c);
  });
  s.on('comment:remove', (p) => {
    if (!p || !mine(p.programId)) return;
    dropComment(p.commentId);
    removeCommentNode(p.commentId);
    if (projection) projection.removeComment(p.commentId);
  });
  s.on('comment:reactions', (p) => {
    if (!p || !mine(p.programId)) return;
    const c = state.comments.get(p.commentId);
    // 自分が押して応答を待っている札は、応答で確かめる（ここで書き換えると押した表示が戻ってしまう）
    if (![...state.reacting.keys()].some((k) => k.startsWith(`${p.commentId}:`))) {
      if (c) { c.reactions = p.reactions; patchComment(p.commentId); }
      noteReactions(p.commentId, p.reactions); // 入り直しの応答を待つ間なら、一覧の数より新しい
    }
    if (projection) projection.patchReactions(p.commentId, p.reactions);
  });
  // 投影（固定表示・一覧）。トラック視聴の映像の上（会場モニターと同じ）
  s.on('projection:update', (p) => {
    if (!projection || !p || !mine(p.programId) || state.standby) return;
    state.gotProjection = true;
    projection.set(p.projection);
  });
}

/** ゲストの参加が終わった（期限切れ・退出）: ログイン画面へは送らず、参加し直す方法を出す（大会ページと同じ） */
function guestEnded() {
  document.querySelector('main').replaceChildren(el('section', { class: 'center-card' }, [
    el('h1', { text: 'ゲストの参加が終わりました' }),
    el('p', { text: 'もう一度参加するには、会場の QR コードを読み取るか、参加のリンクを開き直してください。' }),
  ]));
}

function main() {
  applyTheme();
  initPwa({ live: !!(ctx && ctx.track) }); // トラック視聴は「見終わってから更新」
  if (!ctx || (!ctx.track && !ctx.program)) { $('w-title').textContent = '見つかりません'; return; }
  $('w-back').setAttribute('href', ctx.pageBase);
  if (ctx.track) {
    keepScreenOn(); // 視聴の画面は消灯を防ぐ（09 §3）
    // 映像の枠は、大会の中身（映像を見られるか）を読んでから出す（applyVideoAccess）
    const t = $('w-video-toggle');
    t.addEventListener('click', () => {
      state.userHidden = !state.userHidden;
      $('w-stage').classList.toggle('hidden', state.userHidden);
      t.textContent = state.userHidden ? '映像を出す' : '映像を隠す';
      if (state.userHidden) $('w-dm').replaceChildren();
    });
    // 流れるコメントの ON/OFF（端末に覚える）
    state.dmOn = pref(DM_PREF, true);
    renderDm();
    $('w-dm-toggle').addEventListener('click', () => {
      state.dmOn = !state.dmOn;
      setPref(DM_PREF, state.dmOn);
      renderDm();
    });
  } else {
    // 演目ページ: オンエアへの自動切替の ON/OFF（端末に覚える。v1 の 🔄/⏸）
    state.autoFollow = pref(AUTO_PREF, true);
    const a = $('w-auto');
    a.classList.remove('hidden');
    renderAuto();
    a.addEventListener('click', () => {
      state.autoFollow = !state.autoFollow;
      setPref(AUTO_PREF, state.autoFollow);
      renderAuto();
      showSwitchNotice([el('span', { text: state.autoFollow ? '演目の自動切替: ON（オンエアが替わったら次の演目へ移ります）' : '演目の自動切替: OFF（替わったら確かめます）' })]);
    });
  }
  $('w-desc').addEventListener('click', () => $('w-desc').classList.toggle('open'));
  $('w-send').addEventListener('click', send);
  $('w-clap').addEventListener('click', sendClap);
  $('w-feed').addEventListener('scroll', () => {
    state.follow = nearBottom($('w-feed'));
    if (state.follow) $('w-jump').classList.add('hidden');
  });
  $('w-jump').addEventListener('click', scrollFeedToEnd);
  // Enter で送信・Shift+Enter で改行（v1 と同じ。日本語入力の変換を確定する Enter では送らない）
  $('w-input').addEventListener('keydown', (e) => {
    if (!isEnterKey(e) || e.shiftKey) return;
    e.preventDefault();
    send();
  });
  $('w-input').addEventListener('input', autosize);
  state.socket = connectSocket({
    onUnauthenticated: () => {
      if (state.guest) guestEnded();
      else navigate(loginUrl());
    },
  });
  bindComments(state.socket);
  const follower = followStage(ctx, {
    onReady(detail) {
      state.guest = !!(detail.viewer && detail.viewer.kind === 'guest');
      state.siteTitle = detail.siteTitle || null;
      // ゲストには共通の枠が出ないので、テーマの切り替えを上に置く（v1 は参加者の画面の上にあった）
      if (state.guest) document.querySelector('.topbar').appendChild(makeThemeToggle());
      if (!ctx.track) return;
      state.canOperate = !!(detail.can && detail.can['event.operate']);
      const t = detail.tracks.find((x) => x.slug === ctx.track);
      state.trackVideo = !t || t.viewerVideo !== false;
      applyVideoAccess();
    },
    onTrack(track) {
      if (!ctx.track) return;
      if (overlay) overlay.update(track.overlay);
      state.trackId = track.id;
      state.camera = track.camera || null;
      const active = !!(track.compose && track.compose.active);
      // 入り直しで「サーバ合成でない」と言われても、完成映像が流れている間はすぐ外さない（少し後に確かめる）
      if (!active && state.compose && stageShown() && playing()) recheckStage();
      else setCompose(active);
      applyStageSuppress();
      if (cameraPip) cameraPip.update(state.camera);
      if (typeof track.viewerVideo === 'boolean') {
        state.trackVideo = track.viewerVideo;
        applyVideoAccess();
      }
      if (state.program || cutOn() || state.cameraRoomId) showVideo(state.program); // 入り直したとき、割込みの状態に合わせる
    },
    // サーバ合成の入り切り（16 §7.1）
    onCompose(active) {
      if (!ctx.track) return;
      setCompose(active);
      if (state.program || cutOn() || state.cameraRoomId || state.videoKey) showVideo(state.program);
    },
    onOverlay(ov) { if (overlay) overlay.update(ov); },
    onOverlayVisible(visible) { if (overlay) overlay.setRoomVisible(visible); },
    // 演者映像（14）: 設定・入力・位置・切り抜き・割込みが変わった
    onCamera(camera) {
      if (!ctx.track) return;
      state.camera = camera;
      if (cameraPip) cameraPip.update(camera);
      showVideo(state.program);
    },
    onCameraLive(liveFlag, stoppedFlag) {
      if (!state.camera) return;
      state.camera = { ...state.camera, live: liveFlag, stopped: stoppedFlag };
      applyCameraStopped();
    },
    onCameraPipVisible(visible) { if (cameraPip) cameraPip.setRoomVisible(visible); },
    onViewerVideo(viewerVideo) {
      if (!ctx.track) return;
      state.trackVideo = viewerVideo;
      applyVideoAccess();
    },
    onSwitch(programId) {
      const prev = state.currentId;
      state.gotProjection = false;
      if (projection) projection.clear();
      if (programId === null) return; // 待機: 直前の演目のコメントはそのまま見られ、送れる（holdLast）
      // 待機の間に入り直していた直前の演目から出る（次の演目が別のとき）
      if (state.standbyFrom && state.standbyFrom !== programId) ask(state.socket, 'program:leave', { programId: state.standbyFrom });
      state.standbyFrom = null;
      if (programId !== prev) { state.comments.clear(); state.mine.clear(); }
      state.currentId = programId;
      openJoinWindow(); // この後に program:join を送る。応答を待つ間に届いたコメントは onProgram で重ねる
    },
    onProgram(program, join) {
      if (!program) {
        // 待機（トラック視聴）: 直前の演目へ送れるようにする（v1 と同じ。演目の終わりの拍手を送れるように）
        state.program = null;
        hideSwitchNotice(); // 待機になったら「切り替わりました」は古いので消す
        if (overlay) overlay.setRoomVisible(false);
        if (cameraPip) cameraPip.setRoomVisible(false);
        state.standby = !!ctx.track && !!state.currentId;
        renderProgram();
        showVideo(null);
        if (state.standby) holdLast(state.currentId);
        return;
      }
      state.standby = false;
      // 直前に見ていた演目（待機を挟んでも比べる）
      const prev = state.program || state.lastProgram;
      const switched = !!prev && prev.id !== program.id;
      state.program = program;
      state.lastProgram = program;
      if (join) {
        // 入り直したとき（再接続を含む）は応答で置き換える: 切れている間に非表示・削除されたコメントを残さない。
        // 応答を待つ間に届いた新着・削除は重ねる（applyJoin）
        state.joined = true;
        state.me = join.me || state.me;
        state.showAuthorId = join.showAuthorId === true;
        applyJoin(join, state.pending);
        if (projection && !state.gotProjection) projection.set(join.projection);
      } else state.pending = null;
      if (overlay) overlay.setRoomVisible(program.overlayVisible);
      if (cameraPip) cameraPip.setRoomVisible(program.cameraPipVisible);
      if (!ctx.track) {
        // 演目ページ: 移った演目の URL にする（読み直しても、その演目のまま）
        const url = `${ctx.pageBase}/p/${encodeURIComponent(program.id)}`;
        if (location.pathname !== url) { try { history.replaceState(null, '', url); } catch (e) { /* 試験など */ } }
      }
      if (switched && !state.quietSwitch) {
        // 前の演目に戻る: トラック視聴はその演目ページへ。演目ページは画面のまま戻す（次にオンエアが替われば、また移る）
        const back = ctx.track
          ? () => navigate(`${ctx.pageBase}/p/${encodeURIComponent(prev.id)}`)
          : () => { hideSwitchNotice(); state.quietSwitch = true; follower.switchTo(prev); };
        showSwitchNotice([
          el('span', { text: `次の演目「${program.title}」に切り替わりました（前の演目:「${prev.title}」）` }),
          el('button', { class: 'btn ghost small', text: '前の演目に戻る', attrs: { type: 'button' }, on: { click: back } }),
          el('button', { class: 'btn ghost small', text: '閉じる', attrs: { type: 'button' }, on: { click: hideSwitchNotice } }),
        ]);
      }
      state.quietSwitch = false;
      renderProgram();
      renderFeed({ toEnd: true });
      showVideo(ctx.track ? program : null);
    },
    onProgramUpdate(program) {
      const prev = state.program;
      state.program = program;
      state.standby = false;
      renderProgram();
      if (overlay) overlay.setRoomVisible(program.overlayVisible);
      if (cameraPip) cameraPip.setRoomVisible(program.cameraPipVisible);
      // 受付を開け直した: 入ったときの「投稿できるか」は受付終了で否になっているので、入り直して取り直す
      if (prev && prev.id === program.id && prev.status === 'closed' && program.status === 'open' && !state.me.canPost) refreshMe(program.id);
      applyStopped();
      if (ctx.track) showVideo(program);
    },
    // 演目の配信状態（画面共有のときだけ）。始まったのに映像が無ければ、視聴のトークンを取り直す
    // 発表者が自分で止めた（stopped。09 §7.17）→ 覚えておき、止めた絵を出していたら消す（待機の表示）
    onLive(x) {
      if (state.program && typeof x.stopped === 'boolean') {
        state.program = { ...state.program, stopped: x.stopped };
        applyStopped();
      }
      if (!ctx.track || !state.program || state.program.sourceKind !== 'screen') return;
      if (x.live && !playing() && !(cutOn() && cameraShown())) showVideo(state.program, { force: true });
    },
    // 演目ページ: トラックのオンエアがほかの演目に替わった（09 §2.9。v1 と同じく、開いている演目に関わらず移る）
    onOnAir(program) {
      if (ctx.track) return;
      // 待機に替わった・開いている演目に戻った: 移らない。確かめる知らせが出ていれば消す（v1 と同じ）
      if (!program || program.id === state.currentId) {
        if (state.prompting) hideSwitchNotice();
        return;
      }
      if (state.autoFollow) { follower.switchTo(program); return; }
      // 自動切替が OFF: 確かめる（押すまで残す）
      showSwitchNotice([
        el('span', { text: `演目が「${program.title || '次の演目'}」に切り替わりました。切り替えますか？` }),
        el('button', { class: 'btn small', text: '切り替える', attrs: { type: 'button' }, on: { click: () => { hideSwitchNotice(); follower.switchTo(program); } } }),
        el('button', { class: 'btn ghost small', text: 'あとで', attrs: { type: 'button' }, on: { click: hideSwitchNotice } }),
      ], { autoHide: false, prompt: true });
    },
    onGone(text) {
      clearTimeout(state.composeCheck);
      state.composeSeq++;
      $('w-title').textContent = text;
      $('w-input').disabled = true;
      $('w-send').disabled = true;
      $('w-clap').disabled = true;
      if (projection) projection.clear();
      if (overlay) overlay.clear();
      if (cameraPip) cameraPip.clear();
    },
  }, { socket: state.socket });
  follower.start();
}

main();
