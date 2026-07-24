// モニター表示画面ロジック（詳細設計 9.2）
// 2 つのモードを持つ:
//   部屋固定    /<slug>/display/<roomId>  … 従来どおり単一の部屋を表示
//   ステージ    /<slug>/stage/display     … コントロール画面の演目切替に追従
import { api, connectSocket, el, applyTheme, getTheme, loadSiteSettings, REACTIONS } from './common.js';

const SPEED_LABEL = ['瞬間', '速い', '標準', 'ゆっくり'];
const SPEED_BEHAVIOR = ['auto', 'smooth', 'smooth', 'smooth'];

// /<slug>/display/<roomId> または /<slug>/stage/display
const _segs = location.pathname.split('/').filter(Boolean);
const slug = _segs[0];
const stageMode = _segs[1] === 'stage';

const state = {
  socket: null,
  roomId: stageMode ? null : _segs[2],
  room: null,
  siteTitle: 'LT Comment Scroll',
  settings: loadSettings(),
};

const feed = document.getElementById('d-feed');
const root = document.getElementById('root');

// ===== 表示設定（文字サイズ等は端末ローカル保持、テーマは共通 Cookie）=====
function loadSettings() {
  let s = {};
  try { s = JSON.parse(localStorage.getItem('ltcs.display') || '{}'); } catch (e) { /* ignore */ }
  return { font: s.font ?? 40, gap: s.gap ?? 18, speed: s.speed ?? 2 };
}
function saveSettings() {
  localStorage.setItem('ltcs.display', JSON.stringify(state.settings));
}
function applySettings() {
  const { font, gap } = state.settings;
  feed.style.setProperty('--d-font', font + 'px');
  feed.style.setProperty('--d-gap', gap + 'px');
  document.querySelectorAll('.d-name, .d-body').forEach((n) => {
    n.style.fontSize = font + 'px';
  });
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
// reactions（種別→件数）から、件数>0 の絵文字バッジをまとめたコンテナを作る。無ければ null。
function buildReacts(reactions) {
  const parts = [];
  for (const r of REACTIONS) {
    const n = (reactions && reactions[r.type]) || 0;
    if (n > 0) parts.push(el('span', { class: 'd-react', text: `${r.emoji}${n}` }));
  }
  return parts.length ? el('span', { class: 'd-reacts', attrs: { 'data-reacts': '' } }, parts) : null;
}

function renderMessage(c) {
  const node = el('div', { class: 'd-msg', attrs: { 'data-id': c.id } }, [
    el('span', { class: 'd-name', text: c.displayName + '：' }),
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

function renderHead() {
  const st = document.getElementById('d-status');
  if (!state.room) {
    document.getElementById('d-title').textContent = stageMode ? '演目の開始をお待ちください' : '部屋が見つかりません';
    st.className = 'badge';
    st.textContent = '';
    return;
  }
  document.getElementById('d-title').textContent = state.room.title;
  st.className = `badge ${state.room.status}`;
  st.textContent = state.room.status === 'open' ? '受付中' : '終了';
  document.title = `${state.room.title} — ${state.siteTitle}`;
}

// ===== 部屋の表示切替（部屋固定モードの初期化・ステージ切替の両方から使う）=====
async function showRoom(roomId, room) {
  // 前の部屋の受信を止める
  if (state.roomId && state.roomId !== roomId && state.socket) {
    state.socket.emit('room:leave', { roomId: state.roomId }, () => {});
  }
  state.roomId = roomId;
  state.room = room || null;
  feed.replaceChildren();
  renderHead();
  if (!roomId) return; // ステージ待機状態

  try {
    const [roomRes, commentsRes] = await Promise.all([
      room ? Promise.resolve({ room }) : api(`/api/events/${slug}/rooms/${roomId}`),
      api(`/api/events/${slug}/rooms/${roomId}/comments`),
    ]);
    // 切替が連打された場合、古い応答は破棄する
    if (state.roomId !== roomId) return;
    state.room = roomRes.room;
    renderHead();
    feed.replaceChildren(...commentsRes.comments.map(renderMessage));
    applySettings();
    requestAnimationFrame(() => feed.scrollTo({ top: feed.scrollHeight, behavior: 'auto' }));
  } catch (e) {
    if (state.roomId !== roomId) return;
    state.room = null;
    renderHead();
    return;
  }
  if (state.socket) state.socket.emit('room:join', { roomId }, () => {});
}

// ===== Socket =====
function bindSocket() {
  const s = state.socket;
  s.on('comment:new', (c) => { if (c.roomId === state.roomId) append(c); });
  s.on('comment:update', (c) => {
    const node = findMsg(c.id);
    if (node) node.querySelector('.d-body').textContent = c.body;
  });
  s.on('comment:remove', ({ commentId }) => { const n = findMsg(commentId); if (n) n.remove(); });
  s.on('comment:reactions', ({ commentId, reactions }) => {
    const node = findMsg(commentId);
    if (!node) return;
    const old = node.querySelector('[data-reacts]');
    if (old) old.remove();
    const reacts = buildReacts(reactions);
    if (reacts) node.appendChild(reacts);
    applySettings();
  });
  s.on('room:update', (room) => { if (room.id === state.roomId) { state.room = room; renderHead(); } });
  s.on('room:closed-deleted', ({ roomId: rid }) => {
    if (rid !== state.roomId) return;
    if (stageMode) { showRoom(null); return; } // ステージは待機表示へ（通常は stage:update が先に届く）
    document.getElementById('d-title').textContent = 'この部屋は削除されました';
    document.getElementById('d-status').className = 'badge';
  });
  // ステージ: コントロール画面からの演目切替に追従
  if (stageMode) {
    s.on('stage:update', (p) => {
      if (p.slug !== slug || p.activeRoomId === state.roomId) return;
      showRoom(p.activeRoomId, p.room);
    });
  }
  s.on('connect', () => {
    if (stageMode) {
      // 再接続時も event:join で最新のステージ状態へ同期する
      s.emit('event:join', { slug }, (res) => {
        if (!res || res.error) return;
        if (res.activeRoomId !== state.roomId) showRoom(res.activeRoomId, res.room);
        else if (state.roomId) s.emit('room:join', { roomId: state.roomId }, () => {});
      });
    } else if (state.roomId) {
      s.emit('room:join', { roomId: state.roomId }, () => {});
    }
  });
}

// ===== 起動 =====
async function main() {
  applyTheme();
  if (!slug || (!stageMode && !state.roomId)) {
    document.getElementById('d-title').textContent = '部屋が指定されていません';
    return;
  }
  bindPanel();
  applySettings();
  const site = await loadSiteSettings();
  state.siteTitle = site.siteTitle;
  document.title = `${site.siteTitle} — モニター`;

  state.socket = connectSocket();
  bindSocket();

  if (!stageMode) {
    await showRoom(state.roomId);
    if (!state.room) document.getElementById('d-title').textContent = '部屋が見つかりません';
  } else {
    renderHead(); // 待機表示（実際の部屋は connect → event:join で決まる）
  }
}

main();
