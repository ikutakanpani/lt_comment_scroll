// ライブ視聴画面（画面共有の受信 + ニコニコ風に流れるコメント + 投稿欄）
// 2 つのモードを持つ:
//   部屋固定    /<slug>/live/<roomId>  … 単一の部屋のライブを視聴
//   ステージ    /<slug>/stage/live     … コントロール画面の演目切替に追従
import { api, connectSocket, applyTheme, ensureIdentity, setDisplayName, loadSiteSettings, errorMessage } from './common.js';
import { createDanmaku } from './danmaku.js';

// /<slug>/live/<roomId> または /<slug>/stage/live
const _segs = location.pathname.split('/').filter(Boolean);
const slug = _segs[0];
const stageMode = _segs[1] === 'stage';

const state = {
  socket: null,
  roomId: stageMode ? null : _segs[2],
  room: null,
  siteTitle: 'LT Comment Scroll',
  identity: ensureIdentity(),
  dmEnabled: true,
};

const frameImg = document.getElementById('l-frame');
const waitBox = document.getElementById('l-wait');
const liveBadge = document.getElementById('l-live');
const dmLayer = document.getElementById('l-dm');
const danmaku = createDanmaku(dmLayer);

function setLive(liveFlag) {
  liveBadge.textContent = liveFlag ? '● LIVE' : '配信待機中';
  liveBadge.classList.toggle('on', !!liveFlag);
  if (!liveFlag) {
    // 直前のスライドは残しつつ待機表示を重ねる（誤って真っ黒にしない）
    waitBox.classList.remove('hidden');
    waitBox.textContent = frameImg.src ? '配信は停止中です' : '配信開始をお待ちください';
  } else {
    waitBox.classList.add('hidden');
  }
}

function showFrame(frame) {
  if (!frame) return;
  frameImg.src = frame;
  frameImg.classList.remove('hidden');
  waitBox.classList.add('hidden');
}

function renderHead() {
  const composer = document.getElementById('l-composer');
  if (!state.room) {
    document.getElementById('l-title').textContent = stageMode ? '演目の開始をお待ちください' : '部屋が見つかりません';
    composer.classList.add('disabled');
    return;
  }
  document.getElementById('l-title').textContent = state.room.title;
  document.title = `${state.room.title} — ${state.siteTitle}`;
  composer.classList.toggle('disabled', state.room.status !== 'open');
}

// 配信画面・コメントを初期状態へ戻す（演目切替時）
function resetStage() {
  danmaku.clear();
  frameImg.removeAttribute('src');
  frameImg.classList.add('hidden');
  setLive(false);
  waitBox.textContent = stageMode && !state.roomId ? '演目の開始をお待ちください' : '配信開始をお待ちください';
}

// ===== 部屋の表示切替 =====
async function showRoom(roomId, room) {
  if (state.roomId && state.roomId !== roomId && state.socket) {
    state.socket.emit('room:leave', { roomId: state.roomId }, () => {});
  }
  state.roomId = roomId;
  state.room = room || null;
  resetStage();
  renderHead();
  if (!roomId) return; // ステージ待機状態

  if (!room) {
    try {
      const res = await api(`/api/events/${slug}/rooms/${roomId}`);
      if (state.roomId !== roomId) return; // 切替連打時は古い応答を破棄
      state.room = res.room;
    } catch (e) {
      if (state.roomId !== roomId) return;
      state.room = null;
    }
    renderHead();
    if (!state.room) return;
  }
  if (!state.socket) return;
  state.socket.emit('room:join', { roomId }, () => {
    // 現在の配信状態と最新スライドを取得（途中入室・切替直後の初期同期）
    state.socket.emit('stream:state', { roomId }, (res) => {
      if (!res || res.error || state.roomId !== roomId) return;
      setLive(res.live);
      if (res.frame) showFrame(res.frame);
    });
  });
}

// ===== コメント投稿（参加者画面と同じ contract: comment:create）=====
function sendComment() {
  const nameInput = document.getElementById('l-name');
  const bodyInput = document.getElementById('l-input');
  const displayName = nameInput.value.trim();
  const body = bodyInput.value.trim();
  if (!state.roomId) return;
  if (!displayName) { nameInput.focus(); return; }
  if (!body) { bodyInput.focus(); return; }
  setDisplayName(displayName);
  state.socket.emit('comment:create', {
    roomId: state.roomId,
    displayName,
    body,
    authorId: state.identity.authorId,
    authorSecret: state.identity.authorSecret,
  }, (res) => {
    if (res && res.error) { alert(errorMessage(res.error.code)); return; }
    bodyInput.value = '';
  });
}

// ===== Socket =====
function bindSocket() {
  const s = state.socket;
  s.on('stream:frame', (p) => { if (p.roomId === state.roomId) showFrame(p.frame); });
  s.on('stream:status', (p) => { if (p.roomId === state.roomId) setLive(p.live); });
  s.on('comment:new', (c) => {
    if (c.roomId !== state.roomId || !state.dmEnabled) return;
    danmaku.push(c.body);
  });
  s.on('room:update', (room) => {
    if (room.id !== state.roomId) return;
    state.room = room;
    renderHead();
  });
  s.on('room:closed-deleted', ({ roomId: rid }) => {
    if (rid !== state.roomId) return;
    if (stageMode) { showRoom(null); return; } // ステージは待機表示へ
    document.getElementById('l-title').textContent = 'この部屋は削除されました';
    setLive(false);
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
      s.emit('event:join', { slug }, (res) => {
        if (!res || res.error) return;
        if (res.activeRoomId !== state.roomId) showRoom(res.activeRoomId, res.room);
        else if (state.roomId) showRoom(state.roomId, state.room); // 再接続: join し直して配信状態を再同期
      });
    } else if (state.roomId) {
      showRoom(state.roomId, state.room);
    }
  });
}

function bindUi() {
  document.getElementById('l-send').addEventListener('click', sendComment);
  document.getElementById('l-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendComment(); }
  });
  document.getElementById('l-dm-toggle').addEventListener('click', (e) => {
    state.dmEnabled = !state.dmEnabled;
    if (!state.dmEnabled) danmaku.clear();
    e.currentTarget.style.opacity = state.dmEnabled ? '' : '0.4';
  });
  document.getElementById('l-full').addEventListener('click', () => {
    const root = document.getElementById('root');
    if (document.fullscreenElement) document.exitFullscreen();
    else root.requestFullscreen().catch(() => {});
  });
}

// ===== 起動 =====
async function main() {
  applyTheme();
  if (!slug || (!stageMode && !state.roomId)) {
    document.getElementById('l-title').textContent = '部屋が指定されていません';
    return;
  }
  bindUi();
  document.getElementById('l-name').value = state.identity.displayName;
  const site = await loadSiteSettings();
  state.siteTitle = site.siteTitle;
  document.title = `${site.siteTitle} — ライブ視聴`;
  renderHead();

  state.socket = connectSocket();
  bindSocket(); // 実際の部屋は connect ハンドラ（event:join / room:join）で決まる
}

main();
