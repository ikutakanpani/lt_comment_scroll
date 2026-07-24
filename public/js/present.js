// 発表者画面（画面共有 → JPEG フレームを Socket.IO で送出）
//
// getDisplayMedia の映像を canvas に間引き描画し、JPEG data URL にして
// stream:frame で送る。画質（解像度・fps・圧縮率）は管理画面のサイト設定
// 「ライブ配信の画質」で選ばれたプリセットを配信開始時に取得して適用する。
// 内容が変わらないフレームは間引く（キーフレームのみ定期送信）。
// ※ getDisplayMedia は secure context（https または localhost）必須。
import { api, connectSocket, applyTheme, loadSiteSettings, streamQualityPreset, errorMessage } from './common.js';
import { createDanmaku } from './danmaku.js';

const KEYFRAME_INTERVAL_MS = 5000; // 無変化でも最低これごとに 1 枚送る

// /<slug>/present/<roomId>
const _segs = location.pathname.split('/').filter(Boolean);
const slug = _segs[0];
const roomId = _segs[2];

const state = {
  socket: null,
  media: null,       // MediaStream（画面共有）
  timer: null,       // キャプチャループ
  live: false,
  lastFrame: '',
  lastSentAt: 0,
  quality: streamQualityPreset('standard'), // 配信開始時にサイト設定から更新
};

const preview = document.getElementById('p-preview');
const waitBox = document.getElementById('p-wait');
const badge = document.getElementById('p-live');
const statBox = document.getElementById('p-stat');
const keyInput = document.getElementById('p-key');
const startBtn = document.getElementById('p-start');
const stopBtn = document.getElementById('p-stop');
const canvas = document.createElement('canvas');
const danmaku = createDanmaku(document.getElementById('p-dm'));

function setLive(liveFlag, note) {
  state.live = liveFlag;
  badge.textContent = liveFlag ? '● LIVE' : '停止中';
  badge.classList.toggle('on', !!liveFlag);
  startBtn.classList.toggle('hidden', liveFlag);
  stopBtn.classList.toggle('hidden', !liveFlag);
  keyInput.classList.toggle('hidden', liveFlag);
  statBox.textContent = note || '';
}

// ===== キャプチャ =====
function captureFrame() {
  if (!preview.videoWidth) return null;
  const scale = Math.min(1, state.quality.maxWidth / preview.videoWidth);
  canvas.width = Math.round(preview.videoWidth * scale);
  canvas.height = Math.round(preview.videoHeight * scale);
  canvas.getContext('2d').drawImage(preview, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', state.quality.jpegQuality);
}

function tick() {
  if (!state.live) return;
  const frame = captureFrame();
  if (!frame) return;
  const now = Date.now();
  // 内容が変わらない間はキーフレーム間隔でのみ送る（帯域節約）
  if (frame === state.lastFrame && now - state.lastSentAt < KEYFRAME_INTERVAL_MS) return;
  state.lastFrame = frame;
  state.lastSentAt = now;
  state.socket.emit('stream:frame', { roomId, frame }, (res) => {
    if (res && res.error) statBox.textContent = `送出エラー: ${res.error.code}`;
    else statBox.textContent = `送出中 [${state.quality.label}] ${canvas.width}×${canvas.height} / ${Math.round(frame.length / 1024)}KB`;
  });
}

// ===== 配信開始・停止 =====
async function start() {
  const presenterKey = keyInput.value.trim();
  if (!presenterKey) { keyInput.focus(); return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    alert('このブラウザは画面共有に対応していません（https でのアクセスが必要です）。');
    return;
  }
  // 管理画面で設定された画質プリセットを配信開始のたびに再取得して適用
  const site = await loadSiteSettings(true);
  state.quality = streamQualityPreset(site.streamQuality);
  let media;
  try {
    media = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: state.quality.fps, width: { ideal: 3840 } },
      audio: false,
    });
  } catch (e) {
    return; // ユーザーが共有選択をキャンセル
  }
  state.socket.emit('stream:start', { roomId, presenterKey }, (res) => {
    if (res && res.error) {
      media.getTracks().forEach((t) => t.stop());
      alert(res.error.code === 'FORBIDDEN' ? '配信キーが正しくありません。' : errorMessage(res.error.code));
      return;
    }
    state.media = media;
    preview.srcObject = media;
    waitBox.classList.add('hidden');
    setLive(true);
    state.lastFrame = '';
    state.timer = setInterval(tick, Math.round(1000 / state.quality.fps));
    // ブラウザ側の「共有を停止」ボタンにも追従する
    media.getVideoTracks()[0].addEventListener('ended', () => stop());
  });
}

function teardown(note) {
  clearInterval(state.timer);
  state.timer = null;
  if (state.media) state.media.getTracks().forEach((t) => t.stop());
  state.media = null;
  preview.srcObject = null;
  waitBox.classList.remove('hidden');
  setLive(false, note);
}

function stop() {
  if (state.live) state.socket.emit('stream:stop', { roomId }, () => {});
  teardown('配信を停止しました');
}

// ===== Socket =====
function bindSocket() {
  const s = state.socket;
  s.on('connect', () => {
    s.emit('room:join', { roomId }, () => {});
    // 回線断からの復帰: 共有が生きていれば配信を再開する
    if (state.media && state.media.active) {
      s.emit('stream:start', { roomId, presenterKey: keyInput.value.trim() }, (res) => {
        if (res && res.error) teardown('再接続に失敗しました');
      });
    }
  });
  // 別端末が同じ部屋の配信を開始した（引き継がれた）
  s.on('stream:taken-over', (p) => {
    if (p.roomId !== roomId) return;
    teardown('別の端末が配信を開始したため停止しました');
  });
  // 会場のコメントを発表者プレビューにも流す（視聴者と同じ見え方の確認用）
  s.on('comment:new', (c) => { if (c.roomId === roomId) danmaku.push(c.body); });
}

// ===== 起動 =====
async function main() {
  applyTheme();
  if (!slug || !roomId) { document.getElementById('p-title').textContent = '部屋が指定されていません'; return; }
  // 配信キーは発表者 URL のクエリ ?key=... から自動入力
  keyInput.value = new URLSearchParams(location.search).get('key') || '';
  startBtn.addEventListener('click', start);
  stopBtn.addEventListener('click', stop);

  const site = await loadSiteSettings();
  document.title = `${site.siteTitle} — 発表者`;
  try {
    const { room } = await api(`/api/events/${slug}/rooms/${roomId}`);
    document.getElementById('p-title').textContent = `${room.title}（発表者）`;
  } catch (e) {
    document.getElementById('p-title').textContent = '部屋が見つかりません';
    return;
  }
  state.socket = connectSocket();
  bindSocket();
}

main();
