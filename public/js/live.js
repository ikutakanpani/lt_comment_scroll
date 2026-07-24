// ライブ視聴画面（画面共有の受信 + ニコニコ風に流れるコメント + 投稿欄）
import { api, connectSocket, applyTheme, ensureIdentity, setDisplayName, loadSiteSettings, errorMessage } from './common.js';
import { createDanmaku } from './danmaku.js';

// /<slug>/live/<roomId>
const _segs = location.pathname.split('/').filter(Boolean);
const slug = _segs[0];
const roomId = _segs[2];

const state = {
  socket: null,
  room: null,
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

// ===== コメント投稿（参加者画面と同じ contract: comment:create）=====
function sendComment() {
  const nameInput = document.getElementById('l-name');
  const bodyInput = document.getElementById('l-input');
  const displayName = nameInput.value.trim();
  const body = bodyInput.value.trim();
  if (!displayName) { nameInput.focus(); return; }
  if (!body) { bodyInput.focus(); return; }
  setDisplayName(displayName);
  state.socket.emit('comment:create', {
    roomId,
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
  s.on('connect', () => {
    s.emit('room:join', { roomId }, () => {
      // 途中入室・再接続でも現在の配信状態と最新スライドを取得する
      s.emit('stream:state', { roomId }, (res) => {
        if (!res || res.error) return;
        setLive(res.live);
        if (res.frame) showFrame(res.frame);
      });
    });
  });
  s.on('stream:frame', (p) => { if (p.roomId === roomId) showFrame(p.frame); });
  s.on('stream:status', (p) => { if (p.roomId === roomId) setLive(p.live); });
  s.on('comment:new', (c) => {
    if (c.roomId !== roomId || !state.dmEnabled) return;
    danmaku.push(c.body);
  });
  s.on('room:update', (room) => {
    if (room.id !== roomId) return;
    state.room = room;
    document.getElementById('l-title').textContent = room.title;
    document.getElementById('l-composer').classList.toggle('disabled', room.status !== 'open');
  });
  s.on('room:closed-deleted', ({ roomId: rid }) => {
    if (rid !== roomId) return;
    document.getElementById('l-title').textContent = 'この部屋は削除されました';
    setLive(false);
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
  if (!slug || !roomId) { document.getElementById('l-title').textContent = '部屋が指定されていません'; return; }
  bindUi();
  document.getElementById('l-name').value = state.identity.displayName;
  const site = await loadSiteSettings();
  document.title = `${site.siteTitle} — ライブ視聴`;
  try {
    const { room } = await api(`/api/events/${slug}/rooms/${roomId}`);
    state.room = room;
    document.getElementById('l-title').textContent = room.title;
    document.title = `${room.title} — ${site.siteTitle}`;
    document.getElementById('l-composer').classList.toggle('disabled', room.status !== 'open');
  } catch (e) {
    document.getElementById('l-title').textContent = '部屋が見つかりません';
    return;
  }
  state.socket = connectSocket();
  bindSocket();
}

main();
