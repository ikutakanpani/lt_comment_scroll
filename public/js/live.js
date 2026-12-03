// 会場モニター（WebRTC の映像＋流れるコメント。映像とコメントだけ・上部の帯や投稿欄は無し）。
//   トラック   /t/{tenant}/{event}/tr/{track}/live   … オンエア中の演目・入力ソースに追従（v1 のステージ・ライブ）
//   演目指定   /t/{tenant}/{event}/p/{program}/live  … その演目だけ（v1 の部屋固定）
// 映像は演目の中継サーバ（LiveKit）から受ける。視聴のトークンはサーバが演目の実効ソース（画面共有か NanoKVM か）を
// 解決して返す（POST /api/livekit/view-token {programId}。W7）。応答の url と room で切替を見分け、
// 裏の video で次の映像を受けてから表へ入れ替える（ダブルバッファ。livekitView.js）。
// 流れるコメントは重なりを避けない（縦位置は毎回ランダム。danmaku.js の方針）。
import { applyTheme, connectSocket, errorMessage, fetchViewToken, keepScreenOn, pageContext } from './common.js';
import { createDanmaku, pushReflow } from './danmaku.js';
import { createStageVideo } from './livekitView.js';
import { createOverlay } from './overlay-view.js';
import { createProjection } from './projection.js';
import { followStage } from './stage-follow.js';

const ctx = pageContext();

// 流れるコメントの文字サイズ倍率（端末ごと）。キオスクが ?dev=<デバイス>&dm=<倍率> を付ける（W8）。
const _q = new URLSearchParams(location.search);
const myDeviceId = _q.get('dev') || null;
function applyDmScale(scale) {
  const n = Number(scale);
  if (!Number.isFinite(n) || n <= 0) return;
  document.documentElement.style.setProperty('--dm-scale', String(Math.min(Math.max(n, 0.5), 4)));
}
applyDmScale(_q.get('dm') || 1);

const state = {
  program: null,
  currentId: null,      // いま映している演目（切替の開始から。この演目のコメントだけ受ける）
  gotProjection: false, // 入室の応答より先に投影の知らせが届いたか
  goneMessage: null,    // 見られなくなった理由（以後の待機の表示で上書きしない）
  closedMessage: null,  // 一般参加者への映像の公開が OFF で断られた（07 §17。ON に戻れば消す）
  sourceKey: null, // いま映している入力ソース（変われば映像を取り直す）
  videoLive: false, // 映像が届いているか
  eventTitle: '',
  seq: 0,
  retryTimer: null, // 映像につなげなかった・切れたときの取り直し
  retryMs: 0,
};

const stageEl = document.getElementById('l-stage');
const waitBox = document.getElementById('l-wait');
const dmLayer = document.getElementById('l-dm');
const danmaku = createDanmaku(dmLayer);
const video = createStageVideo(stageEl, { onLive: setLive, onDisconnected: () => scheduleRetry() });
const overlay = createOverlay(stageEl);
// 投影（固定表示/一覧）。流れるコメントより前面に重ねる
const projection = createProjection(stageEl);

function setLive(liveFlag) {
  state.videoLive = !!liveFlag;
  if (state.goneMessage) { showMessage(state.goneMessage); return; }
  if (state.closedMessage && !liveFlag) { showMessage(state.closedMessage); return; }
  if (!liveFlag) {
    waitBox.classList.remove('hidden');
    waitBox.textContent = !state.program ? '演目の開始をお待ちください' : '配信開始をお待ちください';
  } else {
    waitBox.classList.add('hidden');
  }
}

function showMessage(text) {
  waitBox.textContent = text;
  waitBox.classList.remove('hidden');
}

const sourceKeyOf = (p) => (p ? `${p.id}:${p.sourceKind}:${p.sourceDeviceId || ''}` : null);

function renderHead() {
  document.title = state.program ? `${state.program.title} — ${state.eventTitle || '会場モニター'}` : (state.eventTitle || '会場モニター');
}

// 演目の映像を取り直す（演目・入力ソースが替わったとき）。つなげなかった・切れたときは、間をあけて取り直す
// （中継サーバの再起動・会場の回線断のあとも、読み直さずに戻る。2 秒から倍にして最長 30 秒おき）
async function showVideo(program) {
  const my = ++state.seq;
  clearTimeout(state.retryTimer);
  state.sourceKey = sourceKeyOf(program);
  try {
    const { url, token, room } = await fetchViewToken({ programId: program.id });
    if (my !== state.seq) return; // 切替が続いた
    state.closedMessage = null;
    const ok = await video.show(`${url}|${room}`, url, token);
    if (my !== state.seq) return;
    if (ok === false) scheduleRetry();
    else state.retryMs = 0;
  } catch (e) {
    if (my !== state.seq) return;
    // 一般参加者への映像の公開が OFF（運営・会場の機器ではない人が開いた）: 映像を止めて案内（取り直さない。ON に戻れば知らせが来る）
    if (e.code === 'VIDEO_CLOSED') {
      state.closedMessage = errorMessage(e.code);
      state.sourceKey = null;
      video.clear();
      showMessage(state.closedMessage);
      return;
    }
    setLive(false);
    showMessage(e.code === 'MEDIA_SERVER_UNAVAILABLE' ? errorMessage(e.code) : '映像の取得に失敗しました');
    if (e.code !== 'FORBIDDEN' && e.code !== 'NOT_FOUND') scheduleRetry();
  }
}

function scheduleRetry() {
  clearTimeout(state.retryTimer);
  if (!state.program || state.goneMessage) return;
  state.retryMs = Math.min(state.retryMs ? state.retryMs * 2 : 2000, 30000);
  const id = state.program.id;
  state.retryTimer = setTimeout(() => {
    if (state.program && state.program.id === id && !state.goneMessage) showVideo(state.program);
  }, state.retryMs);
}

function bindComments(s) {
  const mine = (programId) => !!state.currentId && programId === state.currentId;
  s.on('comment:new', (c) => { if (c && mine(c.programId)) danmaku.push(c.body); });
  // リアクションが付いた／モデレーターが「流す」を押したコメントを、強調してもう一度流す（縦位置は同じくランダム）
  s.on('comment:reflow', (p) => { if (p && mine(p.programId)) pushReflow(danmaku, p); });
  s.on('projection:update', (p) => {
    if (!p || !mine(p.programId)) return;
    state.gotProjection = true;
    projection.set(p.projection);
  });
  s.on('comment:reactions', (p) => { if (p && mine(p.programId)) projection.patchReactions(p.commentId, p.reactions); });
  s.on('comment:update', (c) => { if (c && mine(c.programId)) projection.patchComment(c); });
  s.on('comment:remove', (p) => { if (p && mine(p.programId)) projection.removeComment(p.commentId); });
  // キオスクの流れるコメントの文字サイズ倍率（自分のデバイス宛だけ。W8）
  s.on('device:dm-scale', (p) => { if (myDeviceId && p && p.deviceId === myDeviceId) applyDmScale(p.scale); });
}

async function main() {
  applyTheme();
  if (!ctx || (!ctx.track && !ctx.program)) {
    showMessage('演目が指定されていません');
    return;
  }
  setLive(false);
  keepScreenOn(); // 会場モニターは画面を消さない
  const socket = connectSocket();
  bindComments(socket);
  const follower = followStage(ctx, {
    onReady(detail) { state.eventTitle = detail.event.title; renderHead(); },
    onTrack(track) { overlay.update(track.overlay); },
    onOverlay(ov) { overlay.update(ov); },
    onOverlayVisible(visible) { overlay.setRoomVisible(visible); },
    onSwitch(programId) {
      const changed = programId !== state.currentId;
      state.currentId = programId;
      state.gotProjection = false;
      if (changed) danmaku.clear();
      projection.clear();
    },
    onProgram(program, join) {
      state.program = program;
      renderHead();
      if (!program) {
        state.seq++;
        clearTimeout(state.retryTimer);
        state.retryMs = 0;
        state.sourceKey = null;
        overlay.setRoomVisible(false);
        video.clear();
        setLive(false);
        return;
      }
      overlay.setRoomVisible(program.overlayVisible);
      if (join && !state.gotProjection) projection.set(join.projection);
      if (sourceKeyOf(program) !== state.sourceKey) showVideo(program); // 再接続で同じ演目・同じソースなら取り直さない
    },
    onProgramUpdate(program) {
      state.program = program;
      renderHead();
      overlay.setRoomVisible(program.overlayVisible);
      // 入力ソースの切替（無瞬断）。NanoKVM のときは、ソースが同じでも取り直す（NanoKVM の停止・ホームの付け替えで
      // 映像の行き先が変わる。同じ部屋なら何もしない）
      if (sourceKeyOf(program) !== state.sourceKey || program.sourceKind === 'device') showVideo(program);
    },
    // 演目の配信状態（発表者の画面共有）。入力ソースが画面共有のときだけ使う（NanoKVM は届く映像そのもので判断する）。
    //   始まった → 映像が無ければ視聴のトークンを取り直す（中継サーバが付け替えられていれば、新しいサーバへつなぎ直す。
    //   同じ部屋ならつなぎ直さず、いまの映像の有無で表示を正す。07 §4）。
    //   止まった → ここでは幕を出さない（映像の有無は届く映像そのもので分かる。照合の一時的な失敗で「停止」と知らされても、
    //   流れている映像に幕をかけない）
    onLive(x) {
      if (!state.program || state.program.sourceKind !== 'screen') return;
      if (x.live && !state.videoLive) showVideo(state.program);
    },
    // 一般参加者への映像の公開が変わった: 視聴のトークンを取り直す（OFF なら一般参加者は断られて止まる。運営・キオスクは同じ部屋のまま）
    onViewerVideo() {
      if (state.program) showVideo(state.program);
    },
    onGone(message) {
      state.goneMessage = message;
      state.seq++;
      clearTimeout(state.retryTimer);
      state.program = null;
      video.clear();
      projection.clear();
      danmaku.clear();
      overlay.clear();
      showMessage(message);
    },
  }, { socket });
  await follower.start();
}

main();
