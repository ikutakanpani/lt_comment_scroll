// モニター表示画面ロジック（詳細設計 9.2）
import { api, connectSocket, el, applyTheme, getTheme, loadSiteSettings, REACTIONS } from './common.js';

const SPEED_LABEL = ['瞬間', '速い', '標準', 'ゆっくり'];
const SPEED_BEHAVIOR = ['auto', 'smooth', 'smooth', 'smooth'];

// /<slug>/display/<roomId>
const _segs = location.pathname.split('/').filter(Boolean);
const slug = _segs[0];
const roomId = _segs[2];

const state = {
  socket: null,
  room: null,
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

// ===== Socket =====
function bindSocket() {
  const s = state.socket;
  s.on('comment:new', (c) => { if (c.roomId === roomId) append(c); });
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
  s.on('room:update', (room) => { if (room.id === roomId) { state.room = room; renderHead(); } });
  s.on('room:closed-deleted', ({ roomId: rid }) => {
    if (rid === roomId) {
      document.getElementById('d-title').textContent = 'この部屋は削除されました';
      document.getElementById('d-status').className = 'badge';
    }
  });
  s.on('connect', () => { s.emit('room:join', { roomId }, () => {}); });
}

function renderHead() {
  document.getElementById('d-title').textContent = state.room.title;
  const st = document.getElementById('d-status');
  st.className = `badge ${state.room.status}`;
  st.textContent = state.room.status === 'open' ? '受付中' : '終了';
}

// ===== 起動 =====
async function main() {
  applyTheme();
  if (!slug || !roomId) { document.getElementById('d-title').textContent = '部屋が指定されていません'; return; }
  bindPanel();
  applySettings();
  const site = await loadSiteSettings();
  document.title = `${site.siteTitle} — モニター`;
  try {
    const [{ room }, { comments }] = await Promise.all([
      api(`/api/events/${slug}/rooms/${roomId}`),
      api(`/api/events/${slug}/rooms/${roomId}/comments`),
    ]);
    state.room = room;
    renderHead();
    document.title = `${room.title} — ${site.siteTitle}`;
    feed.replaceChildren(...comments.map(renderMessage));
    applySettings();
    requestAnimationFrame(() => feed.scrollTo({ top: feed.scrollHeight, behavior: 'auto' }));
  } catch (e) {
    document.getElementById('d-title').textContent = '部屋が見つかりません';
    return;
  }
  state.socket = connectSocket();
  bindSocket();
}

main();
