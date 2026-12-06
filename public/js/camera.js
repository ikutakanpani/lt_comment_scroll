// 演者映像のカメラ入力（ブラウザのカメラ → LiveKit へ送る）。/t/{tenant}/{event}/tr/{track}/camera
//
// 会場コントロールの「演者映像」の行から、小さい別のウィンドウで開く（別のウィンドウなので、会場コントロールや
// ほかの画面を前に出しても送り続ける）。PC につないだカメラ（UVC）を getUserMedia で取り、トラックの演者映像の部屋
// （lt-cam-<トラックID>）へ H.264 で送る。開けるのは、そのトラックの会場コントロールを開ける人（event.operate）。
// 仕様: doc/v2/14_presenter_camera.md §5.1・§10
//   送る画質: 1080p＋480p（既定。同じ映像を 2 層で送る。演者 PIP には 480p、割込みの全画面には 1080p が届く）／1080p だけ／480p だけ。
//     小さい層は、はじめ 720p だった。利用者が実機で見て「PIP を大きく表示する場面は少ない」ので 480p に置き換えた（2026-12-06）。
//   音声は送らない。1 つのトラックで送れるのは 1 つだけ（2 つ目が始めると、前の送出は外れる）。
//   切れたら（中継サーバの再起動・回線断）、止めるまで自動でつなぎ直す。選んだカメラと画質は、この PC に覚える。
//   送っている間は、カメラと画質は変えられない（止めてから変える）。
//   送っている間は、実際に出ている層（解像度とビットレート）を 2 秒ごとに読んで出す（2 層が本当に出ているか・帯域の確かめ）。
// ※ getUserMedia は secure context（https または localhost）必須。
import { api, applyTheme, ask, connectSocket, errorMessage, keepScreenOn, loadEvent, pageContext } from './common.js';
import { Room, RoomEvent, Track, DisconnectReason } from '/vendor/livekit-client.esm.mjs';

/** 送る画質（14 §5.1）。layers は一緒に送る小さい層（livekit-client の VideoPreset と同じ形） */
export const CAMERA_QUALITIES = Object.freeze([
  {
    value: 'dual', label: '1080p＋480p', width: 1920, height: 1080, fps: 30, maxBitrate: 3_000_000,
    layers: [{ width: 854, height: 480, encoding: { maxBitrate: 700_000, maxFramerate: 30 } }],
  },
  { value: '1080', label: '1080p だけ', width: 1920, height: 1080, fps: 30, maxBitrate: 3_000_000, layers: null },
  { value: '480', label: '480p だけ', width: 854, height: 480, fps: 30, maxBitrate: 700_000, layers: null },
]);
const qualityOf = (value) => CAMERA_QUALITIES.find((q) => q.value === value) || CAMERA_QUALITIES[0];

const K_DEVICE = 'ltcs.camera.device';
const K_QUALITY = 'ltcs.camera.quality';
const RETRY_MIN_MS = 3000;
const RETRY_MAX_MS = 30000;
const STATS_MS = 2000;
const pref = {
  get(key) { try { return localStorage.getItem(key) || ''; } catch (e) { return ''; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch (e) { /* 覚えられなくてもよい */ } },
};

const ctx = pageContext();
const $ = (id) => document.getElementById(id);
const preview = $('cam-preview');
const waitBox = $('cam-wait');
const badge = $('cam-live');
const statBox = $('cam-stat');
const startBtn = $('cam-start');
const stopBtn = $('cam-stop');
const deviceSel = $('cam-device');
const qualitySel = $('cam-quality');

const state = {
  socket: null,
  track: null,      // { id, slug, name }
  camera: null,     // トラックの演者映像の状態（track:join・camera:update）
  media: null,      // MediaStream（カメラ）
  room: null,       // LiveKit Room（送出中）
  live: false,
  want: false,      // 送っていたい（切れたらつなぎ直す）
  retryTimer: null,
  retryMs: 0,
  seq: 0,
  statsTimer: null,
  statsPrev: new Map(), // 層（ssrc）→ { bytes, at }（ビットレートの差分）
};

function setLive(liveFlag, note) {
  state.live = !!liveFlag;
  badge.textContent = liveFlag ? '● 送出中' : '停止中';
  badge.classList.toggle('on', !!liveFlag);
  if (note !== undefined) statBox.textContent = note || '';
  renderControls();
}

/** 送れる状態か（使うトラックで、入力がブラウザのカメラ） */
function usable() {
  const c = state.camera;
  return !!(c && c.enabled && c.source.kind === 'browser');
}
function blockedText() {
  const c = state.camera;
  if (!c) return '読み込み中…';
  if (!c.enabled) return 'このトラックでは演者映像を使いません（大会の管理のトラックの設定）。';
  if (c.source.kind !== 'browser') return 'このトラックの演者映像の入力は NanoKVM です（会場コントロールで「ブラウザのカメラ」に切り替えると、ここから送れます）。';
  return '';
}

function renderControls() {
  const sending = state.want;
  startBtn.classList.toggle('hidden', sending);
  stopBtn.classList.toggle('hidden', !sending);
  startBtn.disabled = !usable() || !state.media;
  // 送っている間は、カメラと画質は変えられない（止めてから変える）
  deviceSel.disabled = sending || !deviceSel.options.length;
  qualitySel.disabled = sending;
  const blocked = blockedText();
  if (blocked) {
    waitBox.textContent = blocked;
    waitBox.classList.remove('hidden');
  } else if (state.media) waitBox.classList.add('hidden');
}

// ===== カメラ =====
const cameraSupported = () => !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);

async function listCameras() {
  let cams = [];
  try {
    cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  } catch (e) { cams = []; }
  const current = state.media && state.media.getVideoTracks()[0] ? state.media.getVideoTracks()[0].getSettings().deviceId : '';
  const want = current || pref.get(K_DEVICE);
  deviceSel.replaceChildren(...cams.map((d, i) => {
    const o = document.createElement('option');
    o.value = d.deviceId;
    o.textContent = d.label || `カメラ ${i + 1}`;
    return o;
  }));
  if (want && cams.some((d) => d.deviceId === want)) deviceSel.value = want;
  renderControls();
  return cams;
}

function stopMedia() {
  if (state.media) state.media.getTracks().forEach((t) => t.stop());
  state.media = null;
  preview.srcObject = null;
}

/** 選んだカメラを、選んだ画質の大きさで開いて、確認の映像に出す */
async function openCamera() {
  if (!cameraSupported()) {
    waitBox.textContent = 'このブラウザはカメラを使えません（https でのアクセスが必要です）。';
    waitBox.classList.remove('hidden');
    return false;
  }
  const q = qualityOf(qualitySel.value);
  const deviceId = deviceSel.value || pref.get(K_DEVICE);
  const video = {
    width: { ideal: q.width }, height: { ideal: q.height }, frameRate: { ideal: q.fps },
    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
  };
  stopMedia();
  let media;
  try {
    media = await navigator.mediaDevices.getUserMedia({ video, audio: false });
  } catch (e) {
    // 覚えていたカメラが無い（別の PC・抜いた）: 指定なしで開き直す
    if (deviceId && e && (e.name === 'OverconstrainedError' || e.name === 'NotFoundError')) {
      try {
        media = await navigator.mediaDevices.getUserMedia({ video: { width: video.width, height: video.height, frameRate: video.frameRate }, audio: false });
      } catch (e2) { media = null; }
    }
    if (!media) {
      waitBox.textContent = e && e.name === 'NotAllowedError'
        ? 'カメラの使用が許可されていません（ブラウザのアドレス欄の左から許可してください）。'
        : 'カメラを開けません（つながっているか、ほかのアプリが使っていないかを確かめてください）。';
      waitBox.classList.remove('hidden');
      renderControls();
      return false;
    }
  }
  state.media = media;
  preview.srcObject = media;
  const track = media.getVideoTracks()[0];
  const s = track.getSettings ? track.getSettings() : {};
  if (s.deviceId) pref.set(K_DEVICE, s.deviceId);
  if (!state.live) statBox.textContent = s.width && s.height ? `カメラ ${s.width}×${s.height}` : '';
  // カメラが外れた（USB を抜いた）
  track.addEventListener('ended', () => {
    if (state.media !== media) return;
    teardown('カメラが外れました。');
    stopMedia();
    listCameras();
    waitBox.textContent = 'カメラが外れました。つなぎ直して、カメラを選んでください。';
    waitBox.classList.remove('hidden');
  });
  await listCameras(); // 許可の後は、カメラの名前が読める
  renderControls();
  return true;
}

// ===== 送っている層の読み取り（WebRTC の統計）=====
/**
 * 送出の統計から、層ごとの解像度とビットレートを取り出す（大きい層から）。映像を出していない層は入れない。
 * @param {Iterable<object>} report RTCStatsReport の値
 * @param {Map<string, {bytes:number, at:number}>} prev 前回の値（書き換える）
 * @returns {Array<{width:number, height:number, bps:number|null}>}
 */
export function sendLayers(report, prev) {
  const layers = [];
  for (const v of report) {
    if (!v || v.type !== 'outbound-rtp' || (v.kind || v.mediaType) !== 'video') continue;
    const key = String(v.ssrc ?? v.id);
    const before = prev.get(key);
    prev.set(key, { bytes: v.bytesSent || 0, at: v.timestamp || 0 });
    if (!v.frameWidth || !v.frameHeight) continue;
    const dt = before ? (v.timestamp - before.at) / 1000 : 0;
    const bps = dt > 0 ? Math.max(0, ((v.bytesSent - before.bytes) * 8) / dt) : null;
    if (bps === 0) continue; // この層は止まっている（帯域・負荷で落とされた）
    layers.push({ width: v.frameWidth, height: v.frameHeight, bps });
  }
  return layers.sort((a, b) => b.width * b.height - a.width * a.height);
}
const layerText = (l) => `${l.width}×${l.height}${l.bps === null ? '' : ` ${(l.bps / 1e6).toFixed(1)}Mbps`}`;

function stopStats() {
  clearInterval(state.statsTimer);
  state.statsTimer = null;
  state.statsPrev = new Map();
}
/** 送っている間、出ている層を読んで状態の行に出す */
function startStats(publication, label) {
  stopStats();
  const sender = publication && publication.track && publication.track.sender;
  if (!sender || typeof sender.getStats !== 'function') return;
  const room = state.room;
  const tick = async () => {
    if (state.room !== room || !state.live) return;
    try {
      const report = await sender.getStats();
      const values = [];
      report.forEach((v) => values.push(v));
      const layers = sendLayers(values, state.statsPrev);
      if (state.room === room && state.live && layers.length) statBox.textContent = `送出中 [${label}] ${layers.map(layerText).join(' ／ ')}`;
    } catch (e) { /* 読めなくても送出は続ける */ }
  };
  state.statsTimer = setInterval(tick, STATS_MS);
  tick();
}

// ===== 送出 =====
async function publish() {
  const my = ++state.seq;
  clearTimeout(state.retryTimer);
  if (!state.want) return;
  if (!state.media || !usable()) { teardown(blockedText() || 'カメラがありません。'); return; }
  let conn;
  try {
    conn = await api('/api/livekit/camera-token', { method: 'POST', body: { trackId: state.track.id } });
  } catch (e) {
    if (my !== state.seq) return;
    // 権限が無い・使わない設定に変わった: 止める。それ以外（通信・サーバの一時的な失敗）は、間をあけてやり直す
    if (e.code === 'FORBIDDEN' || e.code === 'CONFLICT' || e.code === 'NOT_FOUND' || e.code === 'UNAUTHENTICATED') {
      teardown(e.message || errorMessage(e.code));
      return;
    }
    scheduleRetry(e.code === 'MEDIA_SERVER_UNAVAILABLE' ? errorMessage(e.code) : 'サーバに接続できません。');
    return;
  }
  if (my !== state.seq || !state.want) return;
  const q = qualityOf(qualitySel.value);
  const room = new Room();
  room.on(RoomEvent.Disconnected, (reason) => {
    if (state.room !== room) return; // 自分で止めた・つなぎ直した
    state.room = null;
    if (reason === DisconnectReason.DUPLICATE_IDENTITY) {
      teardown('ほかのウィンドウ（端末）がこのトラックの送出を始めたため、停止しました。');
      return;
    }
    stopStats();
    setLive(false);
    scheduleRetry('中継サーバから切断されました。');
  });
  let publication = null;
  try {
    await room.connect(conn.url, conn.token);
    const videoTrack = state.media.getVideoTracks()[0];
    publication = await room.localParticipant.publishTrack(videoTrack, {
      name: 'camera',
      source: Track.Source.Camera,
      videoCodec: 'h264', // 会場のキオスクがハードウェアでデコードできるように（発表ページと同じ）
      videoEncoding: { maxBitrate: q.maxBitrate, maxFramerate: q.fps },
      simulcast: !!q.layers,
      ...(q.layers ? { videoSimulcastLayers: q.layers } : {}),
    });
  } catch (e) {
    try { await room.disconnect(); } catch (_) { /* ignore */ }
    if (my !== state.seq || !state.want) return;
    scheduleRetry('送出を始められません。');
    return;
  }
  if (my !== state.seq || !state.want) { try { await room.disconnect(); } catch (_) { /* ignore */ } return; }
  state.room = room;
  state.retryMs = 0;
  const s = state.media.getVideoTracks()[0].getSettings ? state.media.getVideoTracks()[0].getSettings() : {};
  setLive(true, `送出中 [${q.label}]${s.width && s.height ? ` カメラ ${s.width}×${s.height}` : ''}`);
  startStats(publication, q.label);
}

function scheduleRetry(note) {
  clearTimeout(state.retryTimer);
  if (!state.want) return;
  state.retryMs = Math.min(state.retryMs ? state.retryMs * 2 : RETRY_MIN_MS, RETRY_MAX_MS);
  setLive(false, `${note} つなぎ直します…`);
  state.retryTimer = setTimeout(publish, state.retryMs);
}

async function start() {
  if (state.want || !usable()) return;
  if (!state.media && !(await openCamera())) return;
  state.want = true;
  state.retryMs = 0;
  setLive(false, '接続中…');
  keepScreenOn(); // 送っている間に PC の画面を消さない
  await publish();
}

/** 送出を止める（カメラの確認の映像は残す） */
async function teardown(note) {
  state.want = false;
  state.seq += 1;
  clearTimeout(state.retryTimer);
  stopStats();
  const room = state.room;
  state.room = null;
  if (room) { try { await room.disconnect(); } catch (e) { /* ignore */ } }
  setLive(false, note);
}

// ===== トラックの状態 =====
function applyCamera(camera) {
  state.camera = camera;
  // 送っている間に、使わない設定・NanoKVM の入力に変わった: 止める
  if (state.want && !usable()) teardown(blockedText());
  renderControls();
}

async function join() {
  await ask(state.socket, 'event:join', { eventId: state.eventId });
  const t = await ask(state.socket, 'track:join', { trackId: state.track.id });
  if (t && !t.error) {
    applyCamera(t.track.camera || null);
    // サーバ合成のトラック（合成サーバを中継サーバにしたトラック）では、送る画質の既定を「1080p だけ」にする（小さい層は、端末が
    // 演者 PIP を軽く受けるためのもの。サーバで重ねるなら要らない。16 §7.2）。前に自分で選んだ画質があれば、そのまま。送出中は変えない
    if (t.track.compose && t.track.compose.server && !state.qualityChosen && !state.want) qualitySel.value = '1080';
  } else if (t && t.error && (t.error.code === 'FORBIDDEN' || t.error.code === 'NOT_FOUND')) {
    waitBox.textContent = 'このトラックは見られません。';
    waitBox.classList.remove('hidden');
  }
}

function guardUnload(e) {
  if (!state.want) return;
  e.preventDefault();
  e.returnValue = '';
}

async function main() {
  applyTheme();
  qualitySel.replaceChildren(...CAMERA_QUALITIES.map((q) => {
    const o = document.createElement('option');
    o.value = q.value;
    o.textContent = q.label;
    return o;
  }));
  qualitySel.value = qualityOf(pref.get(K_QUALITY)).value;
  state.qualityChosen = !!pref.get(K_QUALITY); // 前に自分で選んだ画質があるか（無ければ、トラックに合わせた既定にする）
  if (!ctx || !ctx.track) {
    waitBox.textContent = 'トラックが指定されていません（会場コントロールから開いてください）。';
    return;
  }
  let detail;
  try {
    detail = await loadEvent(ctx);
  } catch (e) {
    waitBox.textContent = e.status === 404 ? '大会が見つかりません。' : '大会を読み込めません。';
    return;
  }
  const track = (detail.tracks || []).find((t) => t.slug === ctx.track);
  if (!track) { waitBox.textContent = 'トラックが見つかりません。'; return; }
  state.track = track;
  state.eventId = detail.event.id;
  $('cam-title').textContent = `カメラ入力 — ${track.name}`;
  document.title = `カメラ入力 — ${track.name}`;

  startBtn.addEventListener('click', start);
  stopBtn.addEventListener('click', () => teardown('送出を停止しました。'));
  deviceSel.addEventListener('change', () => { pref.set(K_DEVICE, deviceSel.value); openCamera(); });
  // 自分で選んだ: 以後、入り直しても（つなぎ直しのたびに track:join する）合成トラックの既定「1080p だけ」へ戻さない（2026-12-06 の点検）
  qualitySel.addEventListener('change', () => { pref.set(K_QUALITY, qualitySel.value); state.qualityChosen = true; openCamera(); });
  window.addEventListener('beforeunload', guardUnload);
  if (cameraSupported() && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', () => { listCameras(); });
  }

  state.socket = connectSocket();
  state.socket.on('connect', join);
  state.socket.on('camera:update', (c) => { if (c && c.trackId === state.track.id) applyCamera(c); });
  if (state.socket.connected) join();

  await openCamera(); // 開いたら、まず確認の映像を出す（送るのは「開始」から）
}

main();
