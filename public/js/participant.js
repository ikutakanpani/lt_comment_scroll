// 参加者画面ロジック（詳細設計 9.1）
import {
  ensureIdentity, getDisplayName, setDisplayName, api, connectSocket,
  fmtTime, el, errorMessage, applyTheme, makeThemeToggle,
} from './common.js';

const REACTION_TYPE = 'like';

const state = {
  slug: '',              // イベントのランダム識別子（URL 先頭セグメント）
  event: null,           // イベント情報
  identity: ensureIdentity(),
  socket: null,
  room: null,            // 入室中の部屋
  myReactions: new Set(), // この端末がリアクション済みの commentId（楽観表示用）
  autoScroll: true,
};

const views = {
  name: document.getElementById('view-name'),
  rooms: document.getElementById('view-rooms'),
  chat: document.getElementById('view-chat'),
};

function show(view) {
  for (const [k, node] of Object.entries(views)) {
    node.classList.toggle('hidden', k !== view);
  }
}

// ---- トースト ----
let toastTimer = null;
function toast(message) {
  let t = document.querySelector('.toast');
  if (!t) { t = el('div', { class: 'toast' }); document.body.appendChild(t); }
  t.textContent = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove(), 2600);
}

// ===== 表示名 =====
function submitName() {
  const input = document.getElementById('name-input');
  const name = input.value.trim().slice(0, 32);
  if (!name) { input.focus(); return; }
  setDisplayName(name);
  state.identity.displayName = name;
  routeAfterName();
}

function bindNameHandlers() {
  const input = document.getElementById('name-input');
  document.getElementById('name-submit').addEventListener('click', submitName);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitName(); });
}

function showNameView() {
  const input = document.getElementById('name-input');
  input.value = getDisplayName();
  show('name');
  input.focus();
}

function renderMeButton() {
  const btn = document.getElementById('rooms-me');
  btn.textContent = `${state.identity.displayName} ✎`;
  btn.onclick = () => { showNameView(); };
}

// ===== 部屋一覧 =====
async function showRooms() {
  show('rooms');
  renderMeButton();
  if (state.event) document.getElementById('rooms-title').textContent = state.event.title;
  const list = document.getElementById('rooms-list');
  list.replaceChildren(el('div', { class: 'empty', text: '読み込み中…' }));
  try {
    const { rooms } = await api(`/api/events/${state.slug}/rooms`);
    if (!rooms.length) {
      list.replaceChildren(el('div', { class: 'empty', text: 'まだ部屋がありません。企画者の作成を待ちましょう。' }));
      return;
    }
    list.replaceChildren(...rooms.map(roomCard));
  } catch (e) {
    list.replaceChildren(el('div', { class: 'empty', text: '部屋の取得に失敗しました。' }));
  }
}

function roomCard(room) {
  const badge = el('span', { class: `badge ${room.status}`, text: room.status === 'open' ? '受付中' : '終了' });
  const head = el('div', { class: 'rc-head' }, [
    el('span', { class: 'rc-title', text: room.title }), badge,
  ]);
  const children = [head];
  if (room.description) children.push(el('div', { class: 'rc-desc', text: room.description }));
  return el('div', { class: 'room-card', on: { click: () => enterRoom(room.id) } }, children);
}

// ===== チャット =====
async function enterRoom(roomId) {
  try {
    const [{ room }, { comments }] = await Promise.all([
      api(`/api/events/${state.slug}/rooms/${roomId}`),
      api(`/api/events/${state.slug}/rooms/${roomId}/comments`),
    ]);
    state.room = room;
    history.pushState({}, '', `/${state.slug}/room/${roomId}`);
    renderChatHeader();
    const feed = document.getElementById('feed');
    feed.replaceChildren(...comments.map(renderMessage));
    show('chat');
    state.autoScroll = true;
    scrollToBottom(true);
    state.socket.emit('room:join', { roomId }, (res) => {
      if (res && res.error) toast(errorMessage(res.error.code));
    });
  } catch (e) {
    toast('入室に失敗しました。');
    showRooms();
  }
}

function renderChatHeader() {
  document.getElementById('chat-title').textContent = state.room.title;
  const status = document.getElementById('chat-status');
  const closed = state.room.status === 'closed';
  status.className = `badge ${state.room.status}`;
  status.textContent = closed ? '終了' : '受付中';
  const composer = document.getElementById('composer');
  const input = document.getElementById('msg-input');
  const send = document.getElementById('msg-send');
  composer.classList.toggle('disabled', closed);
  input.disabled = closed;
  send.disabled = closed;
  input.placeholder = closed ? 'この部屋は受付を終了しました' : 'コメントを入力…';
}

function renderMessage(c) {
  const own = c.authorId === state.identity.authorId;
  const wrap = el('div', { class: `msg ${own ? 'own' : ''}`, attrs: { 'data-id': c.id } });

  const meta = el('div', { class: 'meta' }, [
    el('span', { class: 'name', text: c.displayName }),
    el('span', { text: fmtTime(c.createdAt) }),
  ]);
  if (c.edited) meta.appendChild(el('span', { class: 'edited', text: '(編集済み)' }));
  wrap.appendChild(meta);

  wrap.appendChild(el('div', { class: 'bubble', text: c.body }));

  const likeCount = (c.reactions && c.reactions[REACTION_TYPE]) || 0;
  const reacted = state.myReactions.has(c.id);
  const row2 = el('div', { class: 'row2' });
  const reactBtn = el('button', {
    class: `react-btn ${reacted ? 'active' : ''}`,
    on: { click: () => toggleReaction(c.id) },
  }, [`👍 `, el('span', { class: 'cnt', text: String(likeCount) })]);
  row2.appendChild(reactBtn);

  if (own) {
    row2.appendChild(el('button', { class: 'act-btn', text: '編集', on: { click: () => editMessage(c.id) } }));
    row2.appendChild(el('button', { class: 'act-btn', text: '削除', on: { click: () => deleteMessage(c.id) } }));
  }
  wrap.appendChild(row2);
  return wrap;
}

function findMsg(id) { return document.querySelector(`.msg[data-id="${CSS.escape(id)}"]`); }

// 送信
function sendComment() {
  const input = document.getElementById('msg-input');
  const body = input.value.trim();
  if (!body || !state.room) return;
  state.socket.emit('comment:create', {
    roomId: state.room.id,
    authorId: state.identity.authorId,
    authorSecret: state.identity.authorSecret,
    displayName: state.identity.displayName,
    body,
  }, (res) => {
    if (res && res.error) { toast(errorMessage(res.error.code)); return; }
    input.value = '';
    autosize(input);
  });
}

function editMessage(id) {
  const node = findMsg(id);
  const current = node ? node.querySelector('.bubble').textContent : '';
  const next = window.prompt('コメントを編集', current);
  if (next == null) return;
  const body = next.trim();
  if (!body) return;
  state.socket.emit('comment:edit', { commentId: id, authorSecret: state.identity.authorSecret, body }, (res) => {
    if (res && res.error) toast(errorMessage(res.error.code));
  });
}

function deleteMessage(id) {
  if (!window.confirm('このコメントを削除しますか？')) return;
  state.socket.emit('comment:delete', { commentId: id, authorSecret: state.identity.authorSecret }, (res) => {
    if (res && res.error) toast(errorMessage(res.error.code));
  });
}

function toggleReaction(id) {
  // 楽観更新
  if (state.myReactions.has(id)) state.myReactions.delete(id);
  else state.myReactions.add(id);
  const node = findMsg(id);
  if (node) node.querySelector('.react-btn').classList.toggle('active', state.myReactions.has(id));
  state.socket.emit('reaction:toggle', { commentId: id, authorId: state.identity.authorId, type: REACTION_TYPE }, (res) => {
    if (res && res.error) toast(errorMessage(res.error.code));
  });
}

// ===== Socket 受信 =====
function bindSocket() {
  const s = state.socket;
  s.on('comment:new', (c) => {
    if (!state.room || c.roomId !== state.room.id) return;
    if (findMsg(c.id)) return;
    const feed = document.getElementById('feed');
    const atBottom = isNearBottom(feed);
    feed.appendChild(renderMessage(c));
    if (state.autoScroll || atBottom) scrollToBottom();
    else showJump(true);
  });
  s.on('comment:update', (c) => {
    const node = findMsg(c.id);
    if (!node) return;
    node.querySelector('.bubble').textContent = c.body;
    const meta = node.querySelector('.meta');
    if (c.edited && !meta.querySelector('.edited')) meta.appendChild(el('span', { class: 'edited', text: '(編集済み)' }));
  });
  s.on('comment:remove', ({ commentId }) => {
    const node = findMsg(commentId);
    if (node) node.remove();
  });
  s.on('comment:reactions', ({ commentId, reactions }) => {
    const node = findMsg(commentId);
    if (!node) return;
    node.querySelector('.react-btn .cnt').textContent = String((reactions && reactions[REACTION_TYPE]) || 0);
  });
  s.on('room:update', (room) => {
    if (!state.room || room.id !== state.room.id) return;
    state.room = room;
    renderChatHeader();
  });
  s.on('room:closed-deleted', ({ roomId }) => {
    if (state.room && state.room.id === roomId) {
      toast('この部屋は削除されました。');
      goRooms();
    }
  });
}

// ===== スクロール制御 =====
function isNearBottom(node, threshold = 80) {
  return node.scrollHeight - node.scrollTop - node.clientHeight < threshold;
}
function scrollToBottom(instant = false) {
  const feed = document.getElementById('feed');
  feed.scrollTo({ top: feed.scrollHeight, behavior: instant ? 'auto' : 'smooth' });
  state.autoScroll = true;
  showJump(false);
}
function showJump(v) { document.getElementById('jump-latest').classList.toggle('hidden', !v); }

function bindFeedScroll() {
  const feed = document.getElementById('feed');
  feed.addEventListener('scroll', () => {
    if (isNearBottom(feed)) { state.autoScroll = true; showJump(false); }
    else state.autoScroll = false;
  });
  document.getElementById('jump-latest').addEventListener('click', () => scrollToBottom());
}

// ===== textarea 自動リサイズ =====
function autosize(ta) {
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 120) + 'px';
}

// ===== ナビ =====
function goRooms() {
  state.room = null;
  history.pushState({}, '', `/${state.slug}/`);
  showRooms();
}

function routeAfterName() {
  const segs = location.pathname.split('/').filter(Boolean); // [slug] / [slug,'room',roomId]
  if (segs[1] === 'room' && segs[2]) enterRoom(segs[2]);
  else showRooms();
}

// 致命的エラー時の表示（イベント未存在など）
function showFatal(msg) {
  document.querySelector('.app').replaceChildren(
    el('div', { class: 'center-card', attrs: { style: 'margin:auto' } }, [
      el('h1', { text: 'LT Comment Scroll' }),
      el('p', { text: msg }),
    ]),
  );
}

// ===== 起動 =====
async function main() {
  state.slug = location.pathname.split('/').filter(Boolean)[0] || '';
  applyTheme();
  document.getElementById('rooms-theme').appendChild(makeThemeToggle());
  document.getElementById('chat-theme').appendChild(makeThemeToggle());

  state.socket = connectSocket();
  bindSocket();
  bindFeedScroll();

  document.getElementById('chat-back').addEventListener('click', goRooms);
  document.getElementById('msg-send').addEventListener('click', sendComment);
  const input = document.getElementById('msg-input');
  input.addEventListener('input', () => autosize(input));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendComment(); }
  });

  // 再接続時、入室中の部屋へ自動で join し直す
  state.socket.on('connect', () => {
    if (state.room) state.socket.emit('room:join', { roomId: state.room.id }, () => {});
  });

  window.addEventListener('popstate', () => {
    if (!state.identity.displayName) return;
    routeAfterName();
  });

  // イベント存在確認
  try {
    const { event } = await api(`/api/events/${state.slug}`);
    state.event = event;
    document.title = `${event.title} — LT Comment Scroll`;
  } catch (e) {
    showFatal('イベントが見つかりません。URL をご確認ください。');
    return;
  }

  bindNameHandlers();
  if (state.identity.displayName) routeAfterName();
  else showNameView();
}

main();
