// 会場モニター（WebRTC の映像＋流れるコメント。映像とコメントだけ・上部の帯や投稿欄は無し）。
//   トラック   /t/{tenant}/{event}/tr/{track}/live   … オンエア中の演目・入力ソースに追従（v1 のステージ・ライブ）
//   演目指定   /t/{tenant}/{event}/p/{program}/live  … その演目だけ（v1 の部屋固定）
// 映像は演目の中継サーバ（LiveKit）から受ける。視聴のトークンはサーバが演目の実効ソース（画面共有か NanoKVM か）を
// 解決して返す（POST /api/livekit/view-token {programId}。W7）。応答の url と room で切替を見分け、
// 裏の video で次の映像を受けてから表へ入れ替える（ダブルバッファ。livekitView.js）。
// 流れるコメントは重なりを避けない（縦位置は毎回ランダム。danmaku.js の方針）。
// 演者映像（14）: 演者 PIP は演目の映像の上に小さく重ねる（camera-view.js。外部 PIP の下）。カメラ割込み中は、トラックに追従する
// 画面だけ、演目の映像の代わりに演者映像を出す（同じダブルバッファで入れ替える。カメラの映像が届くまでは今の映像のまま）。
// サーバ合成（16）: トラックに追従する画面は、サーバ合成の間、完成映像（サーバで重ねた 1 本）だけを受ける。演者 PIP・外部 PIP・
// カメラ割込みの入れ替えは端末では行わない（完成映像に入っている）。流れるコメント・投影は今までどおり。条件が欠けたら端末合成へ戻る。
import { applyTheme, connectSocket, errorMessage, fetchViewToken, keepScreenOn, pageContext } from './common.js';
import { cameraKey, createCameraPip, cutActive } from './camera-view.js';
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
  camera: null, // 演者映像の状態（track:join の camera・camera:update）
  compose: false, // サーバ合成か（track:join の compose.active・track:compose。16 §7.1）
  stageRoomId: null, // 完成映像の部屋（表に出ているかは video.currentId() と比べる）
  underKey: null, // 表に出した端末合成の絵（演目・入力ソース）。完成映像を待つ間に替わったら、下の絵も合わせる
  composeCheck: null, // 入り直しで「サーバ合成でない」と言われたときの、少し後の確かめ直し
  composeSeq: 0, // その確かめ直しの世代（間に track:compose が届いたら、古い答えを捨てる）
  cameraRoomId: null, // 割込みでつないだ演者映像の部屋（表に出ているかは video.currentId() と比べる）
  // 止めた絵（09 §7.17）: shownContent＝表に出ている（止めた絵を含む）絵の内容（contentKey）、asked＝いま頼んでいる入れ替え
  shownContent: null,
  asked: null,
  trackId: null,
  videoLive: false, // 映像が届いているか（止めた絵を出している間は、届いていた時のまま true。実際に流れているかは playing()）
  eventTitle: '',
  seq: 0,
  retryTimer: null, // 映像につなげなかった・切れたときの取り直し
  retryMs: 0,
};

const stageEl = document.getElementById('l-stage');
const waitBox = document.getElementById('l-wait');
const dmLayer = document.getElementById('l-dm');
const danmaku = createDanmaku(dmLayer);
// freeze・shouldHold: 映像が途切れた（異常）とき、待機の表示にせず、最後の絵を残す（2026-12-07。09 §7.17）
const video = createStageVideo(stageEl, { onLive: setLive, onDisconnected: () => scheduleRetry(), onShown, freeze: true, shouldHold });
// 演者 PIP（外部 PIP より先に置く＝下に重なる。透過画像を飾り枠に使える）
const cameraPip = createCameraPip(stageEl, { fetchToken: () => fetchViewToken({ trackId: state.trackId, kind: 'camera' }) });
const overlay = createOverlay(stageEl);
// 投影（固定表示/一覧）。流れるコメントより前面に重ねる
const projection = createProjection(stageEl);

function setLive(liveFlag) {
  state.videoLive = !!liveFlag;
  if (state.goneMessage) { showMessage(state.goneMessage); return; }
  if (state.closedMessage && !liveFlag) { showMessage(state.closedMessage); return; }
  if (!liveFlag) {
    waitBox.classList.remove('hidden');
    // 割込み中で、カメラを出している・下に出す演目が無い: カメラの映像を待つ
    if (cutOn() && !composed() && (cameraShown() || !state.program)) waitBox.textContent = 'カメラの映像を待っています';
    else waitBox.textContent = !state.program ? '演目の開始をお待ちください' : '配信開始をお待ちください';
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

// カメラ割込み中か（トラックに追従する画面だけ。演目固定の画面は入れ替えない。14 §7）
const cutOn = () => !!ctx.track && cutActive(state.camera);
// 割込みの演者映像が、いま表に出ているか
const cameraShown = () => !!state.cameraRoomId && video.currentId() === state.cameraRoomId
  && !cameraGone();
// カメラ入力で「停止」を押して、演者映像が外れた（14 §7.1）: 部屋は表に残っていても、演者映像は出ていない扱い（下の演目の映像を出す）
const cameraGone = () => !!(state.camera && state.camera.stopped && !state.camera.live) && !state.videoLive;
// サーバ合成で映すか（トラックに追従する画面だけ。映すものがあるとき＝演目があるか割込み中）
const composed = () => !!ctx.track && state.compose && !!state.trackId && (!!state.program || cutOn());
// 完成映像が、いま表に出ているか
const stageShown = () => !!state.stageRoomId && video.currentId() === state.stageRoomId;
// 割込み中は演者 PIP を出さない（同じ映像が二重になる）。サーバ合成のトラックでは、演者 PIP も外部 PIP も端末では重ねない
// （完成映像に入っている。演目がまだ決まっていない間も、先につなぎに行かない）。ただし、端末合成の絵が表に出ている間
// （完成映像へ移る途中）は残し、完成映像が表に出てから消す（2026-12-06 の点検: 移るたびに、PIP が先に消えていた）
function applySuppress() {
  const stage = !!ctx.track && state.compose && (stageShown() || !video.currentId());
  cameraPip.setSuppressed(cutOn() || stage);
  overlay.setSuppressed(stage);
}

// ---- 映像が途切れたとき（異常）は、最後の絵を残す（2026-12-07。09 §7.17）----
// いま出している内容（オンエアの演目・その入力ソース・カメラ割込みの入り切り。null＝映すものが無い）。これが変わっていないのに
// 映像が届かなくなったら「異常」。運営・発表者の操作で内容が変わったときは、今までどおりの入れ替え・待機の表示にする
const contentKey = () => (state.program || cutOn() ? `${sourceKeyOf(state.program) || ''}|${cutOn() ? 'cut' : ''}` : null);
// 映像が実際に流れているか（止めた絵を出している間は、流れていない）
const playing = () => state.videoLive && !video.frozen();
// 発表者が自分で配信を止めた演目か（画面共有の映像のこと。入力ソースが NanoKVM の間は関係ない）
const presenterStopped = () => !!(state.program && state.program.stopped && state.program.sourceKind === 'screen');
// カメラ入力のウィンドウで「停止」を押した（2026-12-08。14 §7.1）: 割込み中でも、演者映像の最後の絵を残さず、演目の映像に戻す
const cameraStopped = () => !!(state.camera && state.camera.stopped);
// その部屋の絵は、演目の映像か（完成映像・割込みの演者映像ではない）
const programRoom = (roomId) => roomId !== state.stageRoomId && roomId !== state.cameraRoomId;
// 途切れた瞬間に聞かれる（livekitView.js）: その部屋の絵を残すか。案内を出している（公開を閉じた・見られなくなった）・
// 映すものが無い・発表者が自分で止めた演目の映像、は残さない
function shouldHold(roomId) {
  if (state.goneMessage || state.closedMessage || contentKey() === null) return false;
  if (cameraStopped() && roomId === state.cameraRoomId) return false; // カメラ入力を自分で止めた（14 §7.1）
  return !(presenterStopped() && programRoom(roomId));
}
// いまの絵（映っている・止めている）と同じ内容を、映そうとしているか（取り直し・つなぎ直し・端末合成 ⇔ サーバ合成）
const sameContent = () => state.shownContent !== null && state.shownContent === contentKey() && (playing() || !!video.frozen());
// 入れ替えを頼む（表に出たとき、その絵の内容が分かるように覚えておく）
function showAs(roomId, url, token, opts) {
  state.asked = { roomId, content: contentKey() };
  return video.show(roomId, url, token, opts);
}
// 発表者が自分で止めたと分かった: その演目の止めた絵を出していたら、消す（今までどおり、待機の表示）。
// まだ映像が流れているなら何もしない（この後の途切れを、shouldHold が残さない）
function applyStopped() {
  const room = video.frozen();
  if (room && presenterStopped() && programRoom(room)) video.drop();
}
// カメラ入力を自分で止めたと分かった（14 §7.1）: 割込みの演者映像の止めた絵を出していたら捨てて、演目の映像を出し直す
// （割込み中でも、演者映像が届くまでは演目の映像。14 §7）。まだ演者映像が流れているなら何もしない（外れたら shouldHold が残さず、
// 送出が止まった知らせ（live: false）でここへ来る）
function applyCameraStopped() {
  if (!cameraStopped() || !cutOn() || !state.cameraRoomId) return;
  if (video && video.frozen() === state.cameraRoomId) { video.drop(); syncVideo({ force: true }); return; }
  // 演者映像が外れた後（出している部屋は空・映像は流れていない）: 演目の映像を出し直す（演者映像が戻るのは、つなぎ直しが待つ）
  if (state.camera && !state.camera.live && !playing()) syncVideo({ force: true });
}

// 表に出している部屋が替わった（livekitView.js）: PIP を重ねるかを、表の絵に合わせる
function onShown(roomId) {
  if (roomId && state.asked && state.asked.roomId === roomId) state.shownContent = state.asked.content;
  else if (!roomId && !video.frozen()) state.shownContent = null;
  applySuppress();
  if (!stageShown()) return;
  state.cameraRoomId = null;
  if (state.compose) state.sourceKey = wantKey(); // 完成映像が表に出た（以後、演目が替わっても映像は取り直さない）
}
// いま映すもの（null＝何も映さない）。割込み中は「演者映像（＋まだ出ていなければ、その下の演目の映像）」。
// サーバ合成は「完成映像（＋まだ出ていなければ、その下の端末合成の絵）」
function wantKey() {
  if (composed()) return `stage:${state.trackId}|${stageShown() ? '' : (sourceKeyOf(state.program) || '')}`;
  if (!cutOn()) return sourceKeyOf(state.program);
  return `${cameraKey(state.camera)}|${cameraShown() ? '' : (sourceKeyOf(state.program) || '')}`;
}

// 映すものを、いまの状態（演目・入力ソース・カメラ割込み）に合わせる。force: 同じでも取り直す
function syncVideo({ force = false } = {}) {
  applySuppress();
  const key = wantKey();
  if (key === null) {
    state.seq++;
    clearTimeout(state.retryTimer);
    state.retryMs = 0;
    state.sourceKey = null;
    state.cameraRoomId = null;
    state.underKey = null;
    video.clear();
    setLive(false);
    return;
  }
  if (key !== state.sourceKey || force) showVideo(key);
  // 映す部屋は同じまま、内容が替わった（完成映像・割込み中の演者映像は、演目が替わっても同じ部屋）: 映像が流れていれば、
  // その絵がいまの内容。止めた絵を出していたら、前の内容の絵なので残さない
  else if (playing()) { if (stageShown() || cameraShown()) state.shownContent = contentKey(); }
  else if (video.frozen() && state.shownContent !== contentKey()) video.drop();
}

// 入り直しで「サーバ合成でない」と言われたが、完成映像は流れている（LT の起動の直後など）: すぐには外さず、少し後に確かめる。
// 完成映像の視聴が通ればサーバ合成のまま、断られたら端末合成へ戻る（2026-12-06 の点検: LT を起動し直すたびに、
// 追従する画面がすべて端末合成へ一往復していた。16 §7.1）
const STAGE_RECHECK_MS = 3000;
function recheckStage() {
  clearTimeout(state.composeCheck);
  const my = ++state.composeSeq;
  state.composeCheck = setTimeout(async () => {
    if (my !== state.composeSeq || !state.compose || state.goneMessage) return;
    try {
      await fetchViewToken({ trackId: state.trackId, kind: 'stage' });
    } catch (e) {
      if (my !== state.composeSeq || !state.compose) return;
      if (['CONFLICT', 'VIDEO_CLOSED', 'FORBIDDEN', 'NOT_FOUND'].includes(e.code)) {
        state.compose = false;
        syncVideo({ force: true });
      } else recheckStage(); // 一時的な失敗: もう一度確かめる
    }
  }, STAGE_RECHECK_MS);
}
function setCompose(active) {
  clearTimeout(state.composeCheck);
  state.composeSeq++;
  state.compose = active;
}

// 映像を取り直す（演目・入力ソース・カメラ割込みが替わったとき）。つなげなかった・切れたときは、間をあけて取り直す
// （中継サーバの再起動・会場の回線断のあとも、読み直さずに戻る。2 秒から倍にして最長 30 秒おき）
async function showVideo(key) {
  const my = ++state.seq;
  clearTimeout(state.retryTimer);
  state.sourceKey = key;
  const cut = cutOn();
  const program = state.program;
  // 内容は変わっていない（取り直し・つなぎ直し・端末合成 ⇔ サーバ合成）: 新しい映像が届くまで、いまの絵（止めた絵）を残す。
  // つなげなくても外さない（09 §7.17）。内容が替わったときは、今までどおり（届かなければ待機の表示）
  const same = sameContent();
  const keepOpts = same ? { hold: true, keep: true } : {};
  if (!state.videoLive) setLive(false); // 映像が出ていない間の案内を、いまの状態（待機・配信待ち・カメラ待ち）に合わせる
  try {
    // サーバ合成: 完成映像の部屋だけを受ける（入れ替えは同じダブルバッファ。黒い画面をはさまない）
    if (key.startsWith('stage:')) {
      // 端末合成の絵を出したまま完成映像を待っている間に、演目・入力ソースが替わった: 下の絵も合わせる
      // （完成映像が届かないまま、前の演目の絵を出し続けない）
      const under = sourceKeyOf(program);
      if (program && video.currentId() && !stageShown() && state.underKey !== under && !(cut && cameraShown())) {
        const p = await fetchViewToken({ programId: program.id });
        if (my !== state.seq) return;
        await showAs(`${p.url}|${p.room}`, p.url, p.token);
        if (my !== state.seq) return;
        state.underKey = under;
      }
      let t;
      try {
        t = await fetchViewToken({ trackId: state.trackId, kind: 'stage' });
      } catch (e) {
        if (my !== state.seq) return;
        if (e.code !== 'CONFLICT') throw e;
        setCompose(false); // その瞬間に条件が欠けた: 端末合成として取り直す（戻れば track:compose が来る）
        syncVideo({ force: true });
        return;
      }
      if (my !== state.seq) return;
      state.closedMessage = null;
      state.stageRoomId = `${t.url}|${t.room}`;
      // 完成映像が届くまでは、今の絵（端末合成）のまま（hold）。つなげなくても、今の絵は外さない（keep）。
      // 表に出たら onShown が PIP を消す（2026-12-06 の点検: 1.5 秒で届かないと、映っていた絵を捨てて待機の画面にしていた）
      const ok = await showAs(state.stageRoomId, t.url, t.token, { hold: true, keep: true });
      if (my !== state.seq) return;
      if (ok === false) { scheduleRetry(); return; }
      state.retryMs = 0;
      return;
    }
    // 演目の映像。割込み中でも、演者映像がまだ表に出ていない間は、下の映像として出しておく
    // （割込み中の絵を残している間は、下の映像へは替えない。演者映像が戻るのを待つ）
    if (program && (!cut || !cameraShown()) && !(cut && same)) {
      const { url, token, room } = await fetchViewToken({ programId: program.id });
      if (my !== state.seq) return; // 切替が続いた
      state.closedMessage = null;
      const ok = await showAs(`${url}|${room}`, url, token, keepOpts);
      if (my !== state.seq) return;
      if (ok === false && !cut) { scheduleRetry(); return; }
      if (ok !== false) state.underKey = sourceKeyOf(program);
    }
    if (cut) {
      // 演者映像へ入れ替える。映像が届くまでは今の映像のまま（黒い画面にしない）
      const { url, token, room } = await fetchViewToken({ trackId: state.trackId, kind: 'camera' });
      if (my !== state.seq) return;
      state.closedMessage = null;
      state.cameraRoomId = `${url}|${room}`;
      const ok = await showAs(state.cameraRoomId, url, token, { hold: true, keep: same });
      if (my !== state.seq) return;
      if (ok === false) { scheduleRetry(); return; }
      state.sourceKey = wantKey(); // 演者映像が表に出た（以後、演目が替わっても映像は取り直さない）
    } else state.cameraRoomId = null;
    state.retryMs = 0;
  } catch (e) {
    if (my !== state.seq) return;
    const final = e.code === 'FORBIDDEN' || e.code === 'NOT_FOUND' || e.code === 'VIDEO_CLOSED';
    // 止めた絵を出している間（異常）: 視聴のトークンを取れなくても（会場の回線断では LT にも届かない）、案内は出さずに
    // 取り直しを続ける（09 §7.17）。見られなくなった（権限・削除・公開を閉じた）ときは、今までどおり
    if (same && video.frozen() && !final) { scheduleRetry(); return; }
    video.drop();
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
  if (wantKey() === null || state.goneMessage) return;
  state.retryMs = Math.min(state.retryMs ? state.retryMs * 2 : 2000, 30000);
  state.retryTimer = setTimeout(() => {
    if (!state.goneMessage) syncVideo({ force: true });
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
    onTrack(track) {
      overlay.update(track.overlay);
      state.trackId = track.id;
      state.camera = track.camera || null;
      const active = !!(track.compose && track.compose.active);
      // 入り直しで「サーバ合成でない」と言われても、完成映像が流れている間はすぐ外さない（少し後に確かめる）
      if (!active && state.compose && stageShown() && playing()) recheckStage();
      else setCompose(active);
      applySuppress();
      cameraPip.update(state.camera);
      syncVideo(); // 入り直したとき、割込み・サーバ合成の状態が変わっていれば合わせる
    },
    // サーバ合成の入り切り（16 §7.1）: 完成映像へ移る・端末合成へ戻る
    onCompose(active) {
      setCompose(active);
      syncVideo();
    },
    onOverlay(ov) { overlay.update(ov); },
    onOverlayVisible(visible) { overlay.setRoomVisible(visible); },
    // 演者映像（14）: 設定・入力・位置・切り抜き・割込みが変わった
    onCamera(camera) {
      state.camera = camera;
      cameraPip.update(camera);
      syncVideo();
    },
    onCameraLive(liveFlag, stoppedFlag) {
      if (!state.camera) return;
      state.camera = { ...state.camera, live: liveFlag, stopped: stoppedFlag };
      applyCameraStopped();
    },
    onCameraPipVisible(visible) { cameraPip.setRoomVisible(visible); },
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
        overlay.setRoomVisible(false);
        cameraPip.setRoomVisible(false);
        syncVideo(); // 待機（割込み中なら、演者映像はそのまま）
        return;
      }
      overlay.setRoomVisible(program.overlayVisible);
      cameraPip.setRoomVisible(program.cameraPipVisible);
      if (join && !state.gotProjection) projection.set(join.projection);
      applyStopped();
      syncVideo(); // 再接続で同じ演目・同じソースなら取り直さない
    },
    onProgramUpdate(program) {
      state.program = program;
      applyStopped();
      renderHead();
      overlay.setRoomVisible(program.overlayVisible);
      cameraPip.setRoomVisible(program.cameraPipVisible);
      // 入力ソースの切替（無瞬断）。NanoKVM のときは、ソースが同じでも取り直す（NanoKVM の停止・ホームの付け替えで
      // 映像の行き先が変わる。同じ部屋なら何もしない）。割込みで演者映像が出ている間は、演目の映像は取り直さない
      syncVideo({ force: program.sourceKind === 'device' && !(cutOn() && cameraShown()) && !composed() });
    },
    // 演目の配信状態（発表者の画面共有）。入力ソースが画面共有のときだけ使う（NanoKVM は届く映像そのもので判断する）。
    //   始まった → 映像が無ければ視聴のトークンを取り直す（中継サーバが付け替えられていれば、新しいサーバへつなぎ直す。
    //   同じ部屋ならつなぎ直さず、いまの映像の有無で表示を正す。07 §4）。
    //   止まった → ここでは幕を出さない（映像の有無は届く映像そのもので分かる。照合の一時的な失敗で「停止」と知らされても、
    //   流れている映像に幕をかけない）
    //   発表者が自分で止めた（stopped。09 §7.17）→ 覚えておき、止めた絵を出していたら消す（待機の表示）
    onLive(x) {
      if (state.program && typeof x.stopped === 'boolean') {
        state.program = { ...state.program, stopped: x.stopped };
        applyStopped();
      }
      if (!state.program || state.program.sourceKind !== 'screen') return;
      if (x.live && !playing() && !(cutOn() && cameraShown()) && !composed()) syncVideo({ force: true });
    },
    // 一般参加者への映像の公開が変わった: 視聴のトークンを取り直す（OFF なら一般参加者は断られて止まる。運営・キオスクは同じ部屋のまま）
    onViewerVideo() {
      cameraPip.refresh();
      if (wantKey() !== null) syncVideo({ force: true });
    },
    onGone(message) {
      state.goneMessage = message;
      state.seq++;
      clearTimeout(state.retryTimer);
      clearTimeout(state.composeCheck);
      state.composeSeq++;
      state.program = null;
      video.clear();
      projection.clear();
      danmaku.clear();
      overlay.clear();
      cameraPip.clear();
      showMessage(message);
    },
  }, { socket });
  await follower.start();
}

main();
