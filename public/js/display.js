// コメント表示（モニター。チャット型のスクロール＋参加 QR＋投影）。v1 の詳細設計 9.2 を v2 の URL・Socket へ。
//   トラック   /t/{tenant}/{event}/tr/{track}/display   … オンエア中の演目に追従（v1 のステージ表示）
//   演目指定   /t/{tenant}/{event}/p/{program}/display  … その演目だけ（v1 の部屋固定）
// 参加 QR はトラックごと（会場コントロール・Stream Deck で切替）。中身はサーバが決める URL（会場 QR 用の
// ゲスト参加リンク、無ければ大会ページ）。流れるコメント・投影はこの要素を避けない（重なりの回避はしない方針）。
import { applyTheme, badgeOf, connectSocket, el, getTheme, keepScreenOn, pageContext, REACTIONS, timeOf } from './common.js';
import { createProjection } from './projection.js';
import { followStage } from './stage-follow.js';
import qrcode from './qrcode.mjs';

const SPEED_LABEL = ['瞬間', '速い', '標準', 'ゆっくり'];
const SPEED_BEHAVIOR = ['auto', 'smooth', 'smooth', 'smooth'];

const ctx = pageContext();

const state = {
  follower: null,
  currentId: null,      // いま映している演目（切替の開始から。この演目のコメントだけ受ける）
  gotProjection: false, // 入室の応答より先に投影の知らせが届いたか（届いていれば応答の投影は古い）
  program: null,
  eventTitle: '',
  settings: loadSettings(),
  qr: { visible: false, url: null },
};

const feed = document.getElementById('d-feed');
const stage = document.getElementById('d-stage');
// 投影（固定表示=フィードの上にドック / 一覧=フィード全面に重ねる）
const projection = createProjection(stage, { prepend: true });

// ===== 参加 QR =====
let qrCanvas = null;
let qrFor = null;
function buildQr(url) {
  if (qrCanvas && qrFor === url) return;
  if (qrCanvas) { qrCanvas.remove(); qrCanvas = null; qrFor = null; }
  if (!url) return;
  const cv = document.createElement('canvas');
  cv.className = 'display-qr hidden';
  cv.setAttribute('aria-label', '参加用 QR コード');
  try {
    const qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    const n = qr.getModuleCount();
    const quiet = 2;
    const cell = 8;
    const size = (n + quiet * 2) * cell;
    cv.width = size;
    cv.height = size;
    const c2d = cv.getContext('2d');
    c2d.fillStyle = '#ffffff';
    c2d.fillRect(0, 0, size, size);
    c2d.fillStyle = '#000000';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) if (qr.isDark(r, c)) c2d.fillRect((c + quiet) * cell, (r + quiet) * cell, cell, cell);
    }
  } catch (e) { return; } // 生成に失敗したら QR は出さない
  stage.appendChild(cv);
  qrCanvas = cv;
  qrFor = url;
}
function applyQr(qr) {
  state.qr = { visible: !!(qr && qr.visible), url: (qr && qr.url) || null };
  if (state.qr.visible) buildQr(state.qr.url);
  const shown = !!(state.qr.visible && qrCanvas);
  if (qrCanvas) qrCanvas.classList.toggle('hidden', !shown);
  stage.classList.toggle('has-qr', shown);
}

// ===== 表示設定（文字サイズ等は端末ごと、テーマは共通 Cookie）=====
function loadSettings() {
  let s = {};
  try { s = JSON.parse(localStorage.getItem('ltcs.display') || '{}'); } catch (e) { /* ignore */ }
  return { font: s.font ?? 40, gap: s.gap ?? 18, speed: s.speed ?? 2 };
}
function saveSettings() {
  try { localStorage.setItem('ltcs.display', JSON.stringify(state.settings)); } catch (e) { /* ignore */ }
}
function applySettings() {
  const { font, gap } = state.settings;
  stage.style.setProperty('--d-font', font + 'px');
  stage.style.setProperty('--d-gap', gap + 'px');
  document.querySelectorAll('.d-name, .d-body').forEach((n) => { n.style.fontSize = font + 'px'; });
}

function bindPanel() {
  const panel = document.getElementById('panel');
  const cFont = document.getElementById('c-font');
  const cGap = document.getElementById('c-gap');
  const cSpeed = document.getElementById('c-speed');
  const cTheme = document.getElementById('c-theme');
  const vFont = document.getElementById('v-font');
  const vGap = document.getElementById('v-gap');
  const vSpeed = document.getElementById('v-speed');
  const sync = () => {
    cFont.value = state.settings.font; vFont.textContent = state.settings.font + 'px';
    cGap.value = state.settings.gap; vGap.textContent = state.settings.gap + 'px';
    cSpeed.value = state.settings.speed; vSpeed.textContent = SPEED_LABEL[state.settings.speed];
    cTheme.value = getTheme();
  };
  sync();
  cFont.addEventListener('input', () => { state.settings.font = +cFont.value; vFont.textContent = cFont.value + 'px'; applySettings(); saveSettings(); });
  cGap.addEventListener('input', () => { state.settings.gap = +cGap.value; vGap.textContent = cGap.value + 'px'; applySettings(); saveSettings(); });
  cSpeed.addEventListener('input', () => { state.settings.speed = +cSpeed.value; vSpeed.textContent = SPEED_LABEL[+cSpeed.value]; saveSettings(); });
  cTheme.addEventListener('change', () => { applyTheme(cTheme.value); });
  document.getElementById('d-gear').addEventListener('click', () => { panel.classList.toggle('hidden'); sync(); });
  document.getElementById('panel-close').addEventListener('click', () => panel.classList.add('hidden'));
}

// ===== メッセージ描画 =====
function buildReacts(reactions) {
  const parts = [];
  for (const r of REACTIONS) {
    const n = (reactions && reactions[r.type]) || 0;
    if (n > 0) parts.push(el('span', { class: 'd-react', text: `${r.emoji}${n}` }));
  }
  return parts.length ? el('span', { class: 'd-reacts', attrs: { 'data-reacts': '' } }, parts) : null;
}

function renderMessage(c) {
  const node = el('div', { class: 'd-msg', attrs: { 'data-id': c.id, 'data-t': String(timeOf(c.createdAt)) } }, [
    el('span', { class: 'd-name' }, [c.displayName, badgeOf(c), '：']),
    el('span', { class: 'd-body', text: c.body }),
  ]);
  const reacts = buildReacts(c.reactions);
  if (reacts) node.appendChild(reacts);
  return node;
}
function findMsg(id) { return feed.querySelector(`.d-msg[data-id="${CSS.escape(id)}"]`); }

function scrollToBottom() {
  const behavior = SPEED_BEHAVIOR[state.settings.speed] || 'smooth';
  feed.scrollTo({ top: feed.scrollHeight, behavior });
}

function append(c) {
  if (findMsg(c.id)) return;
  feed.appendChild(renderMessage(c));
  applySettings();
  scrollToBottom();
}

// 再表示（非表示を戻した）などで、持っていないコメントを時刻の順の位置に入れる
function insertInOrder(c) {
  const t = timeOf(c.createdAt);
  const node = renderMessage(c);
  const after = [...feed.children].find((n) => Number(n.dataset.t) > t);
  if (after) feed.insertBefore(node, after);
  else feed.appendChild(node);
  applySettings();
}

function renderHead() {
  const st = document.getElementById('d-status');
  const p = state.program;
  if (!p) {
    // 演目指定の画面は、入室が終わるまで「読み込み中」（見つからないときは onGone が理由を出す）
    document.getElementById('d-title').textContent = ctx && ctx.track ? '演目の開始をお待ちください' : '読み込み中…';
    st.className = 'badge';
    st.textContent = '';
    return;
  }
  document.getElementById('d-title').textContent = p.title;
  st.className = `badge ${p.status}`;
  st.textContent = p.status === 'open' ? '受付中' : '終了';
  document.title = `${p.title} — ${state.eventTitle || 'コメント表示'}`;
}

// 投影の反映。固定表示はフィードの上にドックするので、最新のコメントが隠れないよう下へ寄せ直す。
function setProjection(p) {
  projection.set(p);
  requestAnimationFrame(() => feed.scrollTo({ top: feed.scrollHeight, behavior: 'auto' }));
}

// ===== Socket（コメント）=====
function bindComments(s) {
  const mine = (programId) => !!state.currentId && programId === state.currentId;
  s.on('comment:new', (c) => { if (c && mine(c.programId)) append(c); });
  s.on('comment:update', (c) => {
    if (!c || !mine(c.programId)) return;
    projection.patchComment(c);
    const node = findMsg(c.id);
    if (node) node.querySelector('.d-body').textContent = c.body;
    else if (c.status === 'visible') insertInOrder(c); // 再表示
  });
  s.on('comment:remove', (p) => {
    if (!p || !mine(p.programId)) return;
    projection.removeComment(p.commentId);
    const n = findMsg(p.commentId);
    if (n) n.remove();
  });
  s.on('projection:update', (p) => {
    if (!p || !mine(p.programId)) return;
    state.gotProjection = true;
    setProjection(p.projection);
  });
  s.on('comment:reactions', (p) => {
    if (!p || !mine(p.programId)) return;
    projection.patchReactions(p.commentId, p.reactions);
    const node = findMsg(p.commentId);
    if (!node) return;
    const old = node.querySelector('[data-reacts]');
    if (old) old.remove();
    const reacts = buildReacts(p.reactions);
    if (reacts) node.appendChild(reacts);
    applySettings();
  });
}

// ===== 起動 =====
async function main() {
  applyTheme();
  if (!ctx || (!ctx.track && !ctx.program)) {
    document.getElementById('d-title').textContent = '演目が指定されていません';
    return;
  }
  bindPanel();
  applySettings();
  keepScreenOn(); // コメント表示は画面を消さない
  renderHead(); // 待機の表示（実際の演目は接続してから決まる）
  const socket = connectSocket();
  bindComments(socket);
  const follower = followStage(ctx, {
    onReady(detail) { state.eventTitle = detail.event.title; },
    onTrack(track) { applyQr(track.qr); },
    onQr(qr) { applyQr(qr); },
    onSwitch(programId) {
      state.currentId = programId;
      state.gotProjection = false;
      feed.replaceChildren();
      projection.clear();
      if (!programId) { state.program = null; renderHead(); }
    },
    onProgram(program, join) {
      state.program = program;
      renderHead();
      if (!program || !join) return;
      // 入室の応答の履歴と、応答より先に届いたコメントをまとめる（時刻の順）
      if (!feed.children.length) feed.replaceChildren(...join.comments.map(renderMessage));
      else for (const c of join.comments) if (!findMsg(c.id)) insertInOrder(c);
      applySettings();
      if (!state.gotProjection) setProjection(join.projection);
      else requestAnimationFrame(() => feed.scrollTo({ top: feed.scrollHeight, behavior: 'auto' }));
    },
    onProgramUpdate(program) { state.program = program; renderHead(); },
    onGone(message) {
      state.program = null;
      feed.replaceChildren();
      projection.clear();
      document.getElementById('d-title').textContent = message;
      document.getElementById('d-status').className = 'badge';
      document.getElementById('d-status').textContent = ''; // 「受付中」などの札を残さない
    },
  }, { socket });
  state.follower = follower;
  await follower.start();
}

main();
