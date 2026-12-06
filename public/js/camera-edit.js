// 演者 PIP の配置と切り抜きの編集（会場コントロールから起動）。/t/{tenant}/{event}/tr/{track}/camera-edit
// 仕様: doc/v2/14_presenter_camera.md §8.4
//   配置  : オンエア中の演目の映像の上に、演者 PIP を実際の見え方で重ね、枠を動かす・大きさ（幅）を変える。
//           高さは切り抜きの縦横比から決まる（映像をゆがめない）。確定で track:camera-pip-geometry を送る。
//   切り抜き: 演者映像の全体を出し、その上で出す範囲を四角で選ぶ。確定で track:camera-crop を送る。
//   演者映像が未配信のときは、枠だけを出して位置を決められる（16:9 の映像として扱う）。
// 会場コントロールに LiveKit の購読を足すと重くなるため、編集はこのウィンドウに分けてある（外部 PIP の配置の編集と同じ）。
import { api, ask, applyTheme, errorMessage, pageContext } from './common.js';
import { createCameraPip, pipRect } from './camera-view.js';
import { createStageVideo } from './livekitView.js';
import { followStage } from './stage-follow.js';

const REF_RATIO = 16 / 9;
const PIP_MIN = 3;   // 演者 PIP の幅の下限（%）
const CROP_MIN = 5;  // 切り抜きの幅・高さの下限（%。サーバと同じ）
const PIP_DEFAULT = { x: 5, y: 70, w: 25 };
const CROP_DEFAULT = { x: 0, y: 0, w: 100, h: 100 };

const ctx = pageContext();
const $ = (id) => document.getElementById(id);

const state = {
  socket: null,
  trackId: null,
  camera: null,        // サーバの演者映像の状態（camera:update）
  draft: null,         // 編集中の値 { pip: {x,y,w}, crop: {x,y,w,h} }（ドラッグ・入力の途中はこちらを出す）
  mode: 'pos',         // 'pos'＝配置 / 'crop'＝切り抜き
  activeRoomId: null,
  tokenSeq: 0,
  goneMessage: null,
};
const drag = { active: false };

const liveBadge = $('ce-live');
const waitBox = $('ce-wait');
const stageEl = $('ce-stage');
const box = $('ce-box');
const video = createStageVideo(stageEl, {
  onLive: setLive,
  onDisconnected: () => setTimeout(() => { if (state.activeRoomId && !state.goneMessage) showStage({ id: state.activeRoomId }); }, 3000),
});
// 演者 PIP を、会場モニターと同じ部品で実際の見え方のまま重ねる（映像はプレビューのトークンで受ける）
const cameraPip = createCameraPip(stageEl, {
  fetchToken: () => api('/api/livekit/preview-token', { method: 'POST', body: { trackId: state.trackId, kind: 'camera' } }),
  onRender: () => { placeBox(); renderStatus(); },
});
cameraPip.setRoomVisible(true);

function setLive(flag) {
  liveBadge.textContent = flag ? '● 受信中' : '映像なし';
  liveBadge.classList.toggle('on', !!flag);
  waitBox.classList.toggle('hidden', !!flag);
  if (!flag) waitBox.textContent = state.goneMessage || (state.activeRoomId ? '演目の映像がありません（配信待機中）' : '演目が選択されていません');
}

function say(text, isError = false) {
  const m = $('ce-msg');
  m.textContent = text;
  m.style.color = isError ? 'var(--danger)' : '';
}

// ===== 配置の計算 =====
/** ステージの中の 16:9 の枠（映像の contain と同じ。px） */
function frameRect() {
  const sw = stageEl.clientWidth;
  const sh = stageEl.clientHeight;
  let fw;
  let fh;
  if (sw / sh > REF_RATIO) { fh = sh; fw = sh * REF_RATIO; } else { fw = sw; fh = sw / REF_RATIO; }
  return { x: (sw - fw) / 2, y: (sh - fh) / 2, w: fw, h: fh };
}
/** 演者映像の縦横比（届いていなければ 16:9） */
function videoRatio() {
  const v = cameraPip.videoSize();
  return v.width > 0 && v.height > 0 ? v.width / v.height : REF_RATIO;
}
/** 演者 PIP の高さ（枠の高さに対する %）。幅と切り抜きの縦横比から決まる */
function pipHeightPct(pip, crop) {
  return (pip.w * ((crop.h / crop.w) / videoRatio())) * REF_RATIO;
}
/** 切り抜きの編集で、演者映像の全体を枠の中に収めて出すときの置き方（枠に対する %） */
function fullBox() {
  const r = videoRatio();
  const w = Math.min(100, (100 * r) / REF_RATIO);
  const h = (w / r) * REF_RATIO;
  return { x: (100 - w) / 2, y: (100 - h) / 2, w, h };
}

/** 重ねる演者 PIP（配置: 編集中の値のまま。切り抜き: 全体を出す） */
function shownCamera() {
  const c = state.camera;
  if (!c || !c.pipEnabled || !state.draft) return null;
  if (state.mode === 'crop') {
    const f = fullBox();
    return { ...c, pip: { x: f.x, y: f.y, w: f.w }, crop: CROP_DEFAULT };
  }
  return { ...c, pip: state.draft.pip, crop: state.draft.crop };
}

/** 編集の枠を、いまの値の位置へ（ステージに対する px） */
function placeBox() {
  const c = state.camera;
  if (!c || !c.pipEnabled || !state.draft) { box.classList.add('hidden'); return; }
  const f = frameRect();
  box.classList.remove('hidden');
  if (state.mode === 'crop') {
    const full = fullBox();
    const crop = state.draft.crop;
    box.style.left = `${f.x + (f.w * (full.x + (full.w * crop.x) / 100)) / 100}px`;
    box.style.top = `${f.y + (f.h * (full.y + (full.h * crop.y) / 100)) / 100}px`;
    box.style.width = `${(f.w * ((full.w * crop.w) / 100)) / 100}px`;
    box.style.height = `${(f.h * ((full.h * crop.h) / 100)) / 100}px`;
    return;
  }
  // 配置: 会場モニターと同じ計算（はみ出す分は内側へ寄せる）
  const v = cameraPip.videoSize();
  const r = pipRect(state.draft.pip, state.draft.crop, f.w, f.h, v.width, v.height);
  box.style.left = `${f.x + r.left}px`;
  box.style.top = `${f.y + r.top}px`;
  box.style.width = `${r.width}px`;
  box.style.height = `${r.height}px`;
}

// ===== 表示 =====
function setInputs() {
  const d = state.draft;
  if (!d) return;
  const g = state.mode === 'crop' ? d.crop : d.pip;
  for (const [id, key] of [['ce-x', 'x'], ['ce-y', 'y'], ['ce-w', 'w'], ['ce-h', 'h']]) {
    const inp = $(id);
    if (g[key] !== undefined && document.activeElement !== inp) inp.value = Math.round(g[key]);
  }
}

/** 状態の 1 行だけを描き直す（映像の大きさが変わったとき。入力欄・枠には触れない） */
function renderStatus() {
  const c = state.camera;
  if (!c || !c.pipEnabled || !c.live) return;
  const v = cameraPip.videoSize();
  const got = cameraPip.hasVideo() && v.width > 0 ? `（受信 ${v.width}×${v.height}）` : '';
  $('ce-status').textContent = `演者映像：配信中${got}`;
}

function render() {
  const c = state.camera;
  const status = $('ce-status');
  for (const [id, mode] of [['ce-mode-pos', 'pos'], ['ce-mode-crop', 'crop']]) {
    const on = state.mode === mode;
    $(id).classList.toggle('on', on);
    $(id).classList.toggle('ghost', !on);
    $(id).setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  $('ce-h-wrap').classList.toggle('hidden', state.mode !== 'crop');
  const usable = !!(c && c.pipEnabled);
  for (const id of ['ce-x', 'ce-y', 'ce-w', 'ce-h', 'ce-apply', 'ce-reset', 'ce-mode-pos', 'ce-mode-crop']) $(id).disabled = !usable;
  if (!c) { status.textContent = '演者映像：—'; cameraPip.update(null); placeBox(); return; }
  if (!c.pipEnabled) {
    status.textContent = 'このトラックでは演者 PIP を使いません（大会の管理のトラックの設定）';
    cameraPip.update(null);
    placeBox();
    return;
  }
  // 受けている映像の大きさ（会場モニターの演者 PIP と同じ受け方。2 層で送られていれば 480p の層＝854×480 前後になる）
  const v = cameraPip.videoSize();
  const got = cameraPip.hasVideo() && v.width > 0 ? `（受信 ${v.width}×${v.height}）` : '';
  status.textContent = c.live ? `演者映像：配信中${got}` : '演者映像：未配信（枠だけで位置を決められます）';
  if (!drag.active) setInputs();
  cameraPip.update(shownCamera());
  placeBox();
}

/** サーバの値を受け取る（ドラッグの途中でなければ、編集中の値も合わせる） */
function applyCamera(camera) {
  state.camera = camera;
  if (camera && !drag.active) state.draft = { pip: { ...camera.pip }, crop: { ...camera.crop } };
  render();
}

function setMode(mode) {
  state.mode = mode;
  if (state.camera) state.draft = { pip: { ...state.camera.pip }, crop: { ...state.camera.crop } }; // 確定していない編集は捨てる
  say('');
  render();
}

// ===== 送る =====
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
function inputGeom() {
  const num = (id, def) => { const v = parseFloat($(id).value); return Number.isFinite(v) ? v : def; };
  const d = state.draft;
  if (state.mode === 'crop') {
    const w = clamp(num('ce-w', d.crop.w), CROP_MIN, 100);
    const h = clamp(num('ce-h', d.crop.h), CROP_MIN, 100);
    return { x: clamp(num('ce-x', d.crop.x), 0, 100 - w), y: clamp(num('ce-y', d.crop.y), 0, 100 - h), w, h };
  }
  return { x: clamp(num('ce-x', d.pip.x), 0, 100), y: clamp(num('ce-y', d.pip.y), 0, 100), w: clamp(num('ce-w', d.pip.w), PIP_MIN, 100) };
}

async function send(mode, g, done) {
  const event = mode === 'crop' ? 'track:camera-crop' : 'track:camera-pip-geometry';
  const res = await ask(state.socket, event, { trackId: state.trackId, ...g });
  if (res && res.error) { say(res.error.message || errorMessage(res.error.code), true); applyCamera(state.camera); return; }
  applyCamera(res.camera);
  say(done);
}
const apply = () => send(state.mode, inputGeom(), state.mode === 'crop' ? '切り抜きを適用しました。' : '位置を適用しました。');
const reset = () => (state.mode === 'crop'
  ? send('crop', CROP_DEFAULT, '切り抜きを既定（全体）に戻しました。')
  : send('pos', PIP_DEFAULT, '位置を既定に戻しました。'));

// ===== ドラッグ（移動・角のハンドルで大きさ）=====
function setupDrag() {
  let mode = null; // 'move' | 'nw' | 'ne' | 'sw' | 'se'
  let g0 = null;
  let startX = 0;
  let startY = 0;
  let scale = null; // 1 px が何 % か（配置: 枠に対して。切り抜き: 演者映像の全体に対して）

  const onDown = (e) => {
    if (!state.camera || !state.camera.pipEnabled || !state.draft) return;
    const handle = e.target.closest('.o-handle');
    mode = handle ? handle.dataset.h : 'move';
    const f = frameRect();
    if (state.mode === 'crop') {
      const full = fullBox();
      scale = { x: 100 / ((f.w * full.w) / 100), y: 100 / ((f.h * full.h) / 100) };
      g0 = { ...state.draft.crop };
    } else {
      scale = { x: 100 / f.w, y: 100 / f.h };
      g0 = { ...state.draft.pip, h: pipHeightPct(state.draft.pip, state.draft.crop) };
    }
    startX = e.clientX;
    startY = e.clientY;
    drag.active = true;
    box.classList.add('dragging');
    try { box.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    e.preventDefault();
  };

  const onMove = (e) => {
    if (!mode || !scale) return;
    const dx = (e.clientX - startX) * scale.x;
    const dy = (e.clientY - startY) * scale.y;
    if (state.mode === 'crop') {
      let { x, y, w, h } = g0;
      if (mode === 'move') {
        x = clamp(g0.x + dx, 0, 100 - g0.w);
        y = clamp(g0.y + dy, 0, 100 - g0.h);
      } else {
        const right = g0.x + g0.w;
        const bottom = g0.y + g0.h;
        if (mode.includes('w')) { x = clamp(g0.x + dx, 0, right - CROP_MIN); w = right - x; }
        if (mode.includes('e')) w = clamp(g0.w + dx, CROP_MIN, 100 - g0.x);
        if (mode.includes('n')) { y = clamp(g0.y + dy, 0, bottom - CROP_MIN); h = bottom - y; }
        if (mode.includes('s')) h = clamp(g0.h + dy, CROP_MIN, 100 - g0.y);
      }
      state.draft.crop = { x, y, w, h };
    } else {
      // 配置: 大きさは幅だけ（高さは縦横比に従う）。左のハンドルは右端を、上のハンドルは下端を動かさない
      const k = g0.w > 0 ? g0.h / g0.w : 1; // 高さ ÷ 幅（%）
      let { x, y, w } = g0;
      if (mode === 'move') {
        x = clamp(g0.x + dx, 0, Math.max(0, 100 - g0.w));
        y = clamp(g0.y + dy, 0, Math.max(0, 100 - g0.h));
      } else {
        const right = g0.x + g0.w;
        const bottom = g0.y + g0.h;
        w = mode.includes('w') ? clamp(g0.w - dx, PIP_MIN, right) : clamp(g0.w + dx, PIP_MIN, 100 - g0.x);
        if (mode.includes('w')) x = right - w;
        if (mode.includes('n')) y = clamp(bottom - w * k, 0, 100);
      }
      state.draft.pip = { x, y, w };
    }
    setInputs();
    if (state.mode === 'pos') cameraPip.update(shownCamera()); // 実際の見え方のまま動かす
    placeBox();
  };

  const onUp = (e) => {
    if (!mode) return;
    mode = null;
    drag.active = false;
    box.classList.remove('dragging');
    try { box.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    send(state.mode, state.mode === 'crop' ? state.draft.crop : state.draft.pip,
      state.mode === 'crop' ? '切り抜きを適用しました。' : '位置を適用しました。');
  };

  box.addEventListener('pointerdown', onDown);
  box.addEventListener('pointermove', onMove);
  box.addEventListener('pointerup', onUp);
  box.addEventListener('pointercancel', onUp);

  // 数字の入力は、その場で枠に映す（確定は「適用」）
  for (const id of ['ce-x', 'ce-y', 'ce-w', 'ce-h']) {
    $(id).addEventListener('input', () => {
      if (!state.draft || !state.camera || !state.camera.pipEnabled) return;
      if (state.mode === 'crop') state.draft.crop = inputGeom();
      else state.draft.pip = inputGeom();
      if (state.mode === 'pos') cameraPip.update(shownCamera());
      placeBox();
    });
  }
}

// オンエア中の演目の映像（背景）。1 ソースのプレビューのトークン（短い期限）を使う
async function showStage(program) {
  const mySeq = ++state.tokenSeq;
  if (!program) { await video.clear(); return; }
  try {
    const { url, token, room } = await api('/api/livekit/preview-token', { method: 'POST', body: { programId: program.id } });
    if (state.tokenSeq !== mySeq) return;
    await video.show(`${url}|${room}`, url, token);
  } catch (e) {
    if (state.tokenSeq !== mySeq) return;
    waitBox.textContent = e.code === 'FORBIDDEN' ? '映像を見る権限がありません。' : '映像の取得に失敗しました。';
  }
}

window.addEventListener('resize', placeBox);
window.addEventListener('beforeunload', () => { try { video.clear(); cameraPip.clear(); } catch (e) { /* ignore */ } });

async function main() {
  applyTheme();
  if (!ctx || !ctx.track) {
    waitBox.textContent = '対象が指定されていません（会場コントロールから開いてください）。';
    return;
  }
  $('ce-apply').addEventListener('click', apply);
  $('ce-reset').addEventListener('click', reset);
  $('ce-mode-pos').addEventListener('click', () => setMode('pos'));
  $('ce-mode-crop').addEventListener('click', () => setMode('crop'));
  setupDrag();
  render();
  const follower = followStage(ctx, {
    onReady(detail) {
      const t = detail.tracks.find((x) => x.slug === ctx.track);
      const name = `${detail.event.title}${detail.tracks.length > 1 && t ? ` / ${t.name}` : ''}`;
      $('ce-title').textContent = `${name} — 演者 PIP の配置`;
      document.title = `演者 PIP の配置 — ${name}`;
    },
    onTrack(track) { state.trackId = track.id; applyCamera(track.camera || null); },
    onCamera(camera) { applyCamera(camera); },
    onCameraLive(liveFlag) { if (state.camera) { state.camera = { ...state.camera, live: liveFlag }; render(); } },
    onProgram(program) {
      state.activeRoomId = program ? program.id : null;
      showStage(program);
    },
    onProgramUpdate(program) { showStage(program); },
    onGone(message) {
      state.goneMessage = message;
      video.clear();
      cameraPip.clear();
      box.classList.add('hidden');
      waitBox.textContent = message;
      waitBox.classList.remove('hidden');
    },
  }, { joinProgram: false });
  const st = await follower.start();
  state.socket = st.socket;
  if (!state.trackId) state.trackId = st.trackId;
}

main();
