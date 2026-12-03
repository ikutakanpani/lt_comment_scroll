// オーバーレイ配置エディタ・ポップアップ（会場コントロールから起動）。/t/{tenant}/{event}/tr/{track}/overlay-edit
// 実際の投影映像（このトラックでオンエア中の演目の映像）の上に送出済みのオーバーレイ画像を重ねて表示し、
// ドラッグ/リサイズで配置を決める。確定時に track:overlay-geometry を送る（v1 のコントロールキーは廃止。event.operate）。
// 会場コントロールに LiveKit の購読を足すと重くなるため、編集はこのポップアップに分けてある。
import { api, ask, applyTheme, errorMessage, pageContext } from './common.js';
import { createStageVideo } from './livekitView.js';
import { followStage } from './stage-follow.js';

const REF_RATIO = 16 / 9;
const OVERLAY_MIN = 3; // 最小サイズ（%）

const ctx = pageContext();

const state = {
  socket: null,
  trackId: null,
  overlay: null,      // { trackId, deviceId, hasImage, version, x,y,w,h, lockGeometry, imageUrl }
  activeRoomId: null, // このトラックでオンエア中の演目
  tokenSeq: 0,        // 切替連打で古い token 取得を捨てる
};
const drag = { active: false };

const liveBadge = document.getElementById('oe-live');
const waitBox = document.getElementById('oe-wait');
const stageEl = document.getElementById('oe-stage');
const frameEl = document.getElementById('oe-frame');
const pbox = document.getElementById('oe-pbox');
const pimg = document.getElementById('oe-pimg');
const video = createStageVideo(stageEl, {
  onLive: setLive,
  // 表示中の映像が切れた（中継サーバの再起動など）: 少し待って取り直す
  onDisconnected: () => setTimeout(() => { if (state.activeRoomId && !state.goneMessage) showStage({ id: state.activeRoomId }); }, 3000),
});

function setLive(flag) {
  liveBadge.textContent = flag ? '● 受信中' : '映像なし';
  liveBadge.classList.toggle('on', !!flag);
  waitBox.classList.toggle('hidden', !!flag);
  // 見られなくなった理由は、あとから来る「映像なし」で上書きしない
  if (!flag) waitBox.textContent = state.goneMessage || (state.activeRoomId ? '映像がありません（配信待機中）' : '演目が選択されていません');
}

function overlayMsg(text, isError = false) {
  const m = document.getElementById('oe-msg');
  m.textContent = text;
  m.style.color = isError ? 'var(--danger)' : '';
}

// ステージ内に収まる最大の 16:9 枠を算出し編集フレームを中央配置（映像の contain と一致）。
function layoutFrame() {
  const sw = stageEl.clientWidth;
  const sh = stageEl.clientHeight;
  let fw;
  let fh;
  if (sw / sh > REF_RATIO) { fh = sh; fw = sh * REF_RATIO; } else { fw = sw; fh = sw / REF_RATIO; }
  frameEl.style.width = `${fw}px`;
  frameEl.style.height = `${fh}px`;
  frameEl.style.left = `${(sw - fw) / 2}px`;
  frameEl.style.top = `${(sh - fh) / 2}px`;
}

function applyBoxGeom({ x, y, w, h }) {
  pbox.style.left = `${x}%`;
  pbox.style.top = `${y}%`;
  pbox.style.width = `${w}%`;
  pbox.style.height = `${h}%`;
}

function overlayInputGeom() {
  const num = (id, def) => { const v = parseFloat(document.getElementById(id).value); return Number.isFinite(v) ? v : def; };
  return { x: num('oe-x', 0), y: num('oe-y', 0), w: num('oe-w', OVERLAY_MIN), h: num('oe-h', OVERLAY_MIN) };
}

function setOverlayInputs({ x, y, w, h }) {
  document.getElementById('oe-x').value = Math.round(x);
  document.getElementById('oe-y').value = Math.round(y);
  document.getElementById('oe-w').value = Math.round(w);
  document.getElementById('oe-h').value = Math.round(h);
}

function renderOverlay() {
  const ov = state.overlay;
  const status = document.getElementById('oe-status');
  const lock = document.getElementById('oe-lock');
  layoutFrame();
  if (!ov) {
    status.textContent = '画像：—';
    pbox.classList.add('hidden');
    return;
  }
  status.textContent = ov.hasImage ? '画像：あり（送出済み）' : '画像：なし（未送出）';
  if (document.activeElement !== lock) lock.checked = !!ov.lockGeometry;
  if (ov.hasImage) {
    pbox.classList.remove('hidden');
    if (pimg.getAttribute('src') !== ov.imageUrl) pimg.src = ov.imageUrl;
    if (!drag.active) {
      applyBoxGeom(ov);
      for (const [id, key] of [['oe-x', 'x'], ['oe-y', 'y'], ['oe-w', 'w'], ['oe-h', 'h']]) {
        const inp = document.getElementById(id);
        if (document.activeElement !== inp) inp.value = Math.round(ov[key]);
      }
    }
  } else {
    pbox.classList.add('hidden');
  }
}

async function applyOverlayGeometry() {
  const g = overlayInputGeom();
  const res = await ask(state.socket, 'track:overlay-geometry', { trackId: state.trackId, x: g.x, y: g.y, w: g.w, h: g.h });
  if (res && res.error) { overlayMsg(errorMessage(res.error.code), true); return; }
  state.overlay = res.overlay;
  renderOverlay();
  overlayMsg('位置を適用しました。');
}

async function setOverlayLockFlag(locked) {
  const res = await ask(state.socket, 'track:overlay-lock', { trackId: state.trackId, locked });
  if (res && res.error) { overlayMsg(errorMessage(res.error.code), true); return; }
  state.overlay = res.overlay;
  renderOverlay();
  overlayMsg(locked ? '位置を固定しました（送出端末の位置指定を無視）。' : '送出端末の位置指定を許可しました。');
}

async function clearOverlay() {
  const res = await ask(state.socket, 'overlay:clear', { trackId: state.trackId });
  if (res && res.error) { overlayMsg(errorMessage(res.error.code), true); return; }
  state.overlay = res.overlay;
  renderOverlay();
  overlayMsg('画像をクリアしました（次の送信で戻ります）。');
}

// フレーム上のドラッグ移動・角ハンドルでのリサイズ。確定時に set-geometry を送る。
function setupDrag() {
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  let mode = null;   // 'move' | 'nw' | 'ne' | 'sw' | 'se'
  let g0 = null;
  let startX = 0, startY = 0, rect = null;

  const onDown = (e) => {
    if (!state.overlay || !state.overlay.hasImage) return;
    const handle = e.target.closest('.o-handle');
    if (!handle && !e.target.closest('#oe-pbox')) return;
    mode = handle ? handle.dataset.h : 'move';
    rect = frameEl.getBoundingClientRect();
    startX = e.clientX; startY = e.clientY;
    g0 = overlayInputGeom();
    drag.active = true;
    pbox.classList.add('dragging');
    try { frameEl.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    e.preventDefault();
  };

  const onMove = (e) => {
    if (!mode || !rect) return;
    const dx = ((e.clientX - startX) / rect.width) * 100;
    const dy = ((e.clientY - startY) / rect.height) * 100;
    let { x, y, w, h } = g0;
    if (mode === 'move') {
      x = clamp(g0.x + dx, 0, 100 - g0.w);
      y = clamp(g0.y + dy, 0, 100 - g0.h);
    } else {
      const right = g0.x + g0.w;
      const bottom = g0.y + g0.h;
      if (mode.includes('w')) { x = clamp(g0.x + dx, 0, right - OVERLAY_MIN); w = right - x; }
      if (mode.includes('e')) { w = clamp(g0.w + dx, OVERLAY_MIN, 100 - g0.x); }
      if (mode.includes('n')) { y = clamp(g0.y + dy, 0, bottom - OVERLAY_MIN); h = bottom - y; }
      if (mode.includes('s')) { h = clamp(g0.h + dy, OVERLAY_MIN, 100 - g0.y); }
    }
    const g = { x, y, w, h };
    applyBoxGeom(g);
    setOverlayInputs(g);
  };

  const onUp = (e) => {
    if (!mode) return;
    mode = null;
    drag.active = false;
    pbox.classList.remove('dragging');
    try { frameEl.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    applyOverlayGeometry();
  };

  frameEl.addEventListener('pointerdown', onDown);
  frameEl.addEventListener('pointermove', onMove);
  frameEl.addEventListener('pointerup', onUp);
  frameEl.addEventListener('pointercancel', onUp);

  for (const id of ['oe-x', 'oe-y', 'oe-w', 'oe-h']) {
    document.getElementById(id).addEventListener('input', () => {
      if (state.overlay && state.overlay.hasImage) applyBoxGeom(overlayInputGeom());
    });
  }
}

// オンエア中の演目の映像へ繋ぎ替える（待機なら映像なし）。1 ソースのプレビューのトークン（短い期限。W7）を使う。
async function showStage(program) {
  const mySeq = ++state.tokenSeq;
  if (!program) { await video.clear(); return; }
  try {
    const { url, token, room } = await api('/api/livekit/preview-token', { method: 'POST', body: { programId: program.id } });
    if (state.tokenSeq !== mySeq) return; // 間に別の切替
    await video.show(`${url}|${room}`, url, token);
  } catch (e) {
    if (state.tokenSeq !== mySeq) return;
    waitBox.textContent = e.code === 'FORBIDDEN' ? '映像を見る権限がありません。' : '映像の取得に失敗しました。';
  }
}

window.addEventListener('resize', layoutFrame);
window.addEventListener('beforeunload', () => { try { video.clear(); } catch (e) { /* ignore */ } });

async function main() {
  applyTheme();
  if (!ctx || !ctx.track) {
    waitBox.textContent = '対象が指定されていません（会場コントロールから開いてください）。';
    return;
  }
  document.getElementById('oe-apply').addEventListener('click', applyOverlayGeometry);
  document.getElementById('oe-clear').addEventListener('click', clearOverlay);
  document.getElementById('oe-lock').addEventListener('change', (e) => setOverlayLockFlag(e.target.checked));
  setupDrag();
  // オンエアの追従（演目のコメントは要らないので、演目のルームには入らない）
  const follower = followStage(ctx, {
    onReady(detail) {
      const t = detail.tracks.find((x) => x.slug === ctx.track);
      const name = `${detail.event.title}${detail.tracks.length > 1 && t ? ` / ${t.name}` : ''}`;
      document.getElementById('oe-title').textContent = `${name} — オーバーレイ配置`;
      document.title = `オーバーレイ配置 — ${name}`;
    },
    onTrack(track) { state.overlay = track.overlay; renderOverlay(); },
    onOverlay(ov) { state.overlay = ov; renderOverlay(); },
    onProgram(program) {
      state.activeRoomId = program ? program.id : null;
      showStage(program);
    },
    onProgramUpdate(program) { showStage(program); }, // 入力ソースが替わったときも映像を取り直す（同じ部屋なら何もしない）
    onGone(message) { state.goneMessage = message; video.clear(); waitBox.textContent = message; waitBox.classList.remove('hidden'); },
  }, { joinProgram: false });
  const st = await follower.start();
  state.socket = st.socket;
  state.trackId = st.trackId;
}

main();
