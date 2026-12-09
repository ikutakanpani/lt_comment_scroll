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
import { Room, RoomEvent, Track, DisconnectReason, supportsAV1, supportsVP9 } from '/vendor/livekit-client.esm.mjs';
// 送出コーデック（サーバ合成のトラックのときだけ選べる。発表ページと同じ。09 §2.10）
import {
  CODEC_OPTIONS, codecPublishOptions, decideCodec, encoderText, parseChoice, pickText, probeEncoder, readEncoder,
} from './publish-codec.js';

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
const K_CODEC = 'ltcs.camera.codec'; // 送出コーデック（発表ページの選択とは分けて、この PC のカメラ入力に覚える）
const RETRY_MIN_MS = 3000;
const RETRY_MAX_MS = 30000;
const STATS_MS = 2000;
const DIAG_EVERY = 3; // 統計 3 回（6 秒）ごとに、送出の状態を LT サーバへ送る（14 §5.1.1）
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
const codecWrap = $('cam-codec-wrap');
const codecSel = $('cam-codec-sel');
// 送出コーデック（サーバ合成のトラックのときだけ選べる。09 §2.10）。決め方は発表ページと同じ（publish-codec.js）。
// 選んだ値は、カメラ・画質と同じく、このウィンドウ用に PC に覚える（発表ページの選択とは別）
const codec = { want: null, composed: false, pick: null };

// ===== 送出コーデック（サーバ合成のトラックのときだけ。自動の優先順＋プルダウン。09 §2.10）=====
const codecBox = $('cam-codec');
function codecSay(text) {
  if (!codecBox) return;
  codecBox.textContent = text || '';
  codecBox.classList.toggle('hidden', !text);
}
function buildCodecSelect() {
  if (!codecSel || !codecWrap) return;
  codecSel.replaceChildren(...CODEC_OPTIONS.map((o) => {
    const opt = document.createElement('option');
    opt.value = o.key;
    opt.textContent = o.label;
    return opt;
  }));
  codecSel.value = codec.want
    ? (CODEC_OPTIONS.find((o) => o.codec === codec.want.codec && o.hw === codec.want.hw) || {}).key || 'auto'
    : 'auto';
}
/** 合成かどうかで、プルダウンの出し入れをする（発表ページと同じ。合成でなければ H.264 に固定） */
function applyComposed(composed) {
  codec.composed = !!composed;
  if (codecWrap) codecWrap.classList.toggle('hidden', !codec.composed);
  if (!codec.composed) { codec.want = null; return; }
  if (!codecSel) return;
  if (!state.codecChoiceLoaded) {
    state.codecChoiceLoaded = true;
    codec.want = parseChoice(pref.get(K_CODEC) || 'auto');
    buildCodecSelect();
    codecSel.addEventListener('change', () => {
      pref.set(K_CODEC, codecSel.value);
      codec.want = parseChoice(codecSel.value);
      codec.pick = null;
      showCodecProbe();
    });
  }
}
const canPublish = (c) => (c === 'av1' ? supportsAV1() : c === 'vp9' ? supportsVP9() : true);
async function probeOne(c, quality) {
  if (!canPublish(c)) return { supported: false, smooth: null, hw: null };
  return probeEncoder(c, quality);
}
/** 送るコーデックを決める（配信の前。publish-codec.js の decideCodec。合成でなければ H.264 に固定）。選んだ画質の大きさで聞く */
const decide = () => decideCodec({ composed: codec.composed, want: codec.want, probe: probeOne, quality: qualityOf(qualitySel.value) });
/** 配信の前: 何で送るかを出す */
async function showCodecProbe() {
  if (!codec.composed) { codecSay(''); return; }
  if (state.want) return; // 送出中（つなぎ直しの間も）は、実際の符号化器の表示を上書きしない
  const picked = await decide();
  if (state.want) return;
  codecSay(pickText(picked));
}
/** 配信中: 実際に使われている符号化器を、数秒ごとに出す */
function watchEncoder(publication) {
  clearInterval(state.encoderTimer);
  if (!codec.composed || !publication || !publication.track || typeof publication.track.getRTCStatsReport !== 'function') return;
  const tick = async () => {
    try {
      const info = readEncoder(await publication.track.getRTCStatsReport());
      if (state.live) codecSay(encoderText(info, codec.pick ? codec.pick.probe : null));
    } catch (e) { /* 次の回で */ }
  };
  state.encoderTimer = setInterval(tick, 3000);
  tick();
}
function stopWatchEncoder() {
  clearInterval(state.encoderTimer);
  state.encoderTimer = null;
  if (codec.composed) showCodecProbe(); // 配信の前の表示に戻す（前は消えたままだった）
  else codecSay('');
}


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
  encoderTimer: null,   // 配信中に符号化器を読む定期（合成のときだけ）
  codecChoiceLoaded: false, // プルダウンの初期値を読んだか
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
  // 送っている間は、カメラと画質は変えられない（止めてから変える）。コーデックも同じ
  deviceSel.disabled = sending || !deviceSel.options.length;
  qualitySel.disabled = sending;
  codecSel.disabled = sending;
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
  diagEnd();
}

// ===== 送出の状態の記録（14 §5.1.1）=====
// 利用者の報告「送っている最中に、カメラ入力のウィンドウが突然固まる（RDP 先の PC。ブラウザ全体は固まらない）」の切り分けのため、
// 送っている間 6 秒ごとに、取り込み・符号化・確認の映像の描画のコマ数、ウィンドウの処理の遅れ、隠れ扱いかを LT サーバへ送る。
// サーバは、異常が起きた・戻った瞬間と 1 分ごとの要約をログに残す（src/media/cameraDiag.js）。画面には何も出さない。
/** 送出の統計から、取り込み（media-source）と符号化・送出（outbound-rtp）の数字を取り出す */
export function diagOf(report) {
  const o = { capFrames: null, capFps: null, encFrames: null, sentFps: null, limit: null, encoder: null, width: null, height: null };
  let top = null;
  for (const v of report) {
    if (!v) continue;
    if (v.type === 'media-source' && v.kind === 'video') {
      if (typeof v.frames === 'number') o.capFrames = v.frames;
      if (typeof v.framesPerSecond === 'number') o.capFps = v.framesPerSecond;
    } else if (v.type === 'outbound-rtp' && (v.kind || v.mediaType) === 'video') {
      if (typeof v.framesEncoded === 'number') o.encFrames = (o.encFrames || 0) + v.framesEncoded;
      if (typeof v.framesPerSecond === 'number') o.sentFps = Math.max(o.sentFps || 0, v.framesPerSecond);
      if (!top || (v.frameWidth || 0) * (v.frameHeight || 0) > (top.frameWidth || 0) * (top.frameHeight || 0)) top = v;
    }
  }
  if (top) {
    o.limit = typeof top.qualityLimitationReason === 'string' ? top.qualityLimitationReason : null;
    o.encoder = typeof top.encoderImplementation === 'string' ? top.encoderImplementation : null;
    o.width = top.frameWidth || null;
    o.height = top.frameHeight || null;
  }
  return o;
}
const diag = { on: false, tick: 0, start: false, lagTimer: null, lagAt: 0, lagMax: 0, paints: 0, paintsAt: 0, rvfc: null };
const clock = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
function diagBegin() {
  diagEnd();
  Object.assign(diag, { on: true, tick: 0, start: true, lagAt: clock(), lagMax: 0, paints: 0, paintsAt: clock() });
  // ウィンドウの処理の遅れ: 0.5 秒ごとのタイマーが、どれだけ遅れて動いたか（JS が止まっていた長さ）
  diag.lagTimer = setInterval(() => {
    const t = clock();
    diag.lagMax = Math.max(diag.lagMax, t - diag.lagAt - 500);
    diag.lagAt = t;
  }, 500);
  // 確認の映像が実際に描かれたコマ数（隠れ扱い・描画が止まると増えない）。使えないブラウザでは数えない（null）
  if (typeof preview.requestVideoFrameCallback === 'function') {
    const onPaint = () => { diag.paints += 1; diag.rvfc = preview.requestVideoFrameCallback(onPaint); };
    diag.rvfc = preview.requestVideoFrameCallback(onPaint);
  }
}
function diagEnd() {
  clearInterval(diag.lagTimer);
  diag.lagTimer = null;
  if (diag.rvfc !== null && typeof preview.cancelVideoFrameCallback === 'function') preview.cancelVideoFrameCallback(diag.rvfc);
  diag.rvfc = null;
  diag.on = false;
}
/** 統計を読んだついでに、DIAG_EVERY 回に 1 回だけ送る（失敗しても送出には関係ない） */
function diagSend(report) {
  if (!diag.on || !state.track || diag.tick++ % DIAG_EVERY !== 0) return;
  const t = clock();
  const vt = state.media && state.media.getVideoTracks()[0];
  const paintFps = diag.rvfc === null ? null : (diag.paints * 1000) / Math.max(1, t - diag.paintsAt);
  const body = {
    trackId: state.track.id,
    start: diag.start,
    codec: codec.pick ? codec.pick.codec : 'h264',
    quality: qualitySel.value,
    vis: document.visibilityState,
    focus: typeof document.hasFocus === 'function' ? document.hasFocus() : null,
    ...diagOf(report),
    paintFps: diag.start ? null : paintFps, // 最初の回は数え始めたばかり
    lagMs: Math.max(0, Math.round(diag.lagMax)),
    trackState: vt ? vt.readyState : null,
    muted: vt ? !!vt.muted : null,
  };
  diag.start = false;
  diag.paints = 0;
  diag.paintsAt = t;
  diag.lagMax = 0;
  api('/api/livekit/camera-diag', { method: 'POST', body }).catch(() => { /* 記録は付録。送れなくても送出は続ける */ });
}
/** 送っている間、出ている層を読んで状態の行に出す */
function startStats(publication, label) {
  stopStats();
  const sender = publication && publication.track && publication.track.sender;
  if (!sender || typeof sender.getStats !== 'function') return;
  const room = state.room;
  diagBegin();
  const tick = async () => {
    if (state.room !== room || !state.live) return;
    try {
      const report = await sender.getStats();
      const values = [];
      report.forEach((v) => values.push(v));
      const layers = sendLayers(values, state.statsPrev);
      if (state.room === room && state.live && layers.length) statBox.textContent = `送出中 [${label}] ${layers.map(layerText).join(' ／ ')}`;
      if (state.room === room && state.live) diagSend(values);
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
    const encoding = { maxBitrate: q.maxBitrate, maxFramerate: q.fps };
    publication = await room.localParticipant.publishTrack(videoTrack, {
      name: 'camera',
      source: Track.Source.Camera,
      // 送出コーデック: サーバ合成のトラックのときだけ選べる（合成でなければ H.264。会場のキオスクがハードウェアで
      // デコードできるように）。VP9・AV1 は時間方向だけの階層（L1T3）にして、選んだ画質（1080p だけ・1080p＋480p）の
      // とおりに送る（指定しないと空間 3 層の SVC になる）。合成のときは予備を付けない。publish-codec.js
      ...codecPublishOptions(codec.pick ? codec.pick.codec : 'h264', { composed: codec.composed }),
      videoEncoding: encoding,
      simulcast: !!q.layers,
      ...(q.layers ? { videoSimulcastLayers: q.layers } : {}),
    });
    if (codec.composed) watchEncoder(publication);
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
  // 送るコーデックを決める（合成のときは自動の優先順か固定、合成でなければ H.264）。つなぎ直しでも同じものを使う
  const my = state.seq;
  codec.pick = await decide();
  if (my !== state.seq || !state.want) return; // 聞いている間に止めた
  if (codec.composed) codecSay(pickText(codec.pick));
  await publish();
}

/** 「停止」を押した: 切る前に、自分で止めたことを LT へ知らせる（14 §7.1。発表ページの publish-stopped と同じ）。
 *  割込み中でも、会場の画面と合成プログラムは演者映像の最後の絵を残さず、演目の映像に戻す。知らせが遅いときは待ちすぎない */
const STOP_NOTICE_WAIT_MS = 1500;
let stopping = false;
async function stopByUser() {
  if (stopping) return;
  if (state.want && state.track) {
    stopping = true;
    const told = api('/api/livekit/camera-stopped', { method: 'POST', body: { trackId: state.track.id } }).catch(() => {});
    await Promise.race([told, new Promise((r) => setTimeout(r, STOP_NOTICE_WAIT_MS))]);
    stopping = false;
  }
  teardown('送出を停止しました。');
}

/** 送出を止める（カメラの確認の映像は残す） */
async function teardown(note) {
  const wasSending = diag.on;
  state.want = false;
  state.seq += 1;
  clearTimeout(state.retryTimer);
  stopStats();
  if (wasSending && state.track) api('/api/livekit/camera-diag', { method: 'POST', body: { trackId: state.track.id, stop: true } }).catch(() => {});
  stopWatchEncoder();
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
    // 送出コーデック: 合成のトラックのときだけ選べる（発表ページと同じ。09 §2.10）
    applyComposed(!!(t.track.compose && t.track.compose.server));
    if (codec.composed && !state.want) showCodecProbe();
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
  stopBtn.addEventListener('click', stopByUser);
  deviceSel.addEventListener('change', () => { pref.set(K_DEVICE, deviceSel.value); openCamera(); });
  // 自分で選んだ: 以後、入り直しても（つなぎ直しのたびに track:join する）合成トラックの既定「1080p だけ」へ戻さない（2026-12-06 の点検）
  qualitySel.addEventListener('change', () => { pref.set(K_QUALITY, qualitySel.value); state.qualityChosen = true; openCamera(); showCodecProbe(); });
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
