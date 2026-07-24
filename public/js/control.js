// 会場コントロール画面（ステージ演目のリアルタイム切替）
// オフライン会場のオペレーター向け。部屋一覧から演目を選ぶと、ステージ URL
// （/<slug>/stage/display・/<slug>/stage/live）を開いている全画面が追従する。
import { api, connectSocket, el, applyTheme, makeThemeToggle, loadSiteSettings, errorMessage } from './common.js';

// /<slug>/control?key=<controlKey>
const _segs = location.pathname.split('/').filter(Boolean);
const slug = _segs[0];

const state = {
  socket: null,
  controlKey: new URLSearchParams(location.search).get('key') || '',
  event: null,
  rooms: [],
  activeRoomId: null,
};

const authBox = document.getElementById('c-auth');
const mainBox = document.getElementById('c-main');
const msgBox = document.getElementById('c-msg');

function showMessage(text, isError = false) {
  msgBox.textContent = text;
  msgBox.style.color = isError ? 'var(--danger)' : '';
}

// ===== 表示 =====
function renderActive() {
  const room = state.rooms.find((r) => r.id === state.activeRoomId);
  document.getElementById('c-active').textContent = room ? `▶ ${room.title}` : '待機画面（演目未選択）';
}

function roomRow(room) {
  const isActive = room.id === state.activeRoomId;
  const titleCell = el('td', {}, [
    el('div', { text: (isActive ? '▶ ' : '') + room.title, attrs: { style: `font-weight:700;${isActive ? 'color:var(--accent);' : ''}` } }),
    room.description ? el('div', { class: 'muted', text: room.description }) : null,
  ]);
  const statusCell = el('td', {}, el('span', {
    class: `pill ${room.status === 'open' ? 'visible' : 'hidden'}`,
    text: room.status === 'open' ? '受付中' : '終了',
  }));
  const liveCell = el('td', {}, room.live
    ? el('span', { class: 'live-badge on', text: '● LIVE' })
    : el('span', { class: 'muted', text: '—' }));
  const actionCell = el('td', {}, el('button', {
    class: `btn small${isActive ? ' ghost' : ''}`,
    text: isActive ? '表示中' : 'この演目を表示',
    attrs: isActive ? { disabled: '' } : {},
    on: { click: () => setStage(room.id) },
  }));
  return el('tr', {}, [titleCell, statusCell, liveCell, actionCell]);
}

function renderRooms() {
  const tbody = document.getElementById('c-rooms');
  tbody.replaceChildren(...state.rooms.map(roomRow));
  if (!state.rooms.length) {
    tbody.appendChild(el('tr', {}, el('td', { attrs: { colspan: '4' }, text: 'まだ部屋がありません。管理画面で作成してください。' })));
  }
  renderActive();
}

async function refreshRooms() {
  try {
    const { rooms } = await api(`/api/events/${slug}/rooms`);
    state.rooms = rooms;
    renderRooms();
  } catch (e) {
    showMessage('部屋一覧の取得に失敗しました。', true);
  }
}

// ===== 切替 =====
function setStage(roomId) {
  state.socket.emit('stage:set', { slug, controlKey: state.controlKey, roomId }, (res) => {
    if (res && res.error) {
      if (res.error.code === 'FORBIDDEN') {
        showMessage('コントロールキーが正しくありません。', true);
        mainBox.classList.add('hidden');
        authBox.classList.remove('hidden');
      } else {
        showMessage(errorMessage(res.error.code), true);
      }
      return;
    }
    // stage:update でも反映されるが、体感を良くするため即時反映
    state.activeRoomId = res.activeRoomId;
    renderRooms();
    showMessage('切り替えました。');
  });
}

// ===== 接続 =====
function connect() {
  if (!state.controlKey) {
    authBox.classList.remove('hidden');
    return;
  }
  authBox.classList.add('hidden');
  mainBox.classList.remove('hidden');
  document.getElementById('c-url-display').textContent = `${location.origin}/${slug}/stage/display`;
  document.getElementById('c-url-live').textContent = `${location.origin}/${slug}/stage/live`;
  refreshRooms();
  state.socket.emit('event:join', { slug }, (res) => {
    if (!res || res.error) { showMessage('イベントが見つかりません。', true); return; }
    document.getElementById('c-title').textContent = `${res.event.title} — 会場コントロール`;
    state.activeRoomId = res.activeRoomId;
    renderActive();
    renderRooms();
  });
}

function bindSocket() {
  const s = state.socket;
  // 他のコントロール端末・管理操作による切替にも追従する
  s.on('stage:update', (p) => {
    if (p.slug !== slug) return;
    state.activeRoomId = p.activeRoomId;
    renderRooms();
  });
  s.on('connect', () => { if (state.controlKey) connect(); });
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); showMessage('コピーしました: ' + text); }
  catch (e) { window.prompt('コピーしてください', text); }
}

// ===== 起動 =====
async function main() {
  applyTheme();
  document.getElementById('theme-slot').appendChild(makeThemeToggle());
  if (!slug) { document.getElementById('c-title').textContent = 'イベントが指定されていません'; return; }

  const site = await loadSiteSettings();
  document.title = `${site.siteTitle} — 会場コントロール`;

  document.getElementById('c-standby').addEventListener('click', () => setStage(null));
  document.getElementById('c-refresh').addEventListener('click', refreshRooms);
  document.getElementById('c-connect').addEventListener('click', () => {
    state.controlKey = document.getElementById('c-key').value.trim();
    if (state.controlKey) connect();
  });
  document.getElementById('c-url-display').addEventListener('click', (e) => copyText(e.currentTarget.textContent));
  document.getElementById('c-url-live').addEventListener('click', (e) => copyText(e.currentTarget.textContent));

  state.socket = connectSocket();
  bindSocket();
  if (!state.controlKey) authBox.classList.remove('hidden');
}

main();
