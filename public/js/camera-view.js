// 演者 PIP の表示（会場モニター・トラック視聴の映像の上に、演者映像を小さく重ねる）。仕様: doc/v2/14_presenter_camera.md §6
//
// 演者映像は、演目の映像とは別のもう 1 本の映像（トラックごと。ブラウザのカメラか NanoKVM）。出すときだけ中継サーバへつなぐ。
// 表示の条件は 3 つ: ①トラックで演者 PIP を「使う」 ②いまの演目の演者 PIP が ON ③カメラ割込み中でない（同じ映像が二重になるため）。
// どれかが欠ければつながない・出さない。つないでいても、映像が届くまでは何も出さない（枠だけが出ることはない）。
//
// 位置は外部 PIP と同じ「映像の 16:9 の枠」に対する百分率（x・y＝左上、w＝幅）。高さは切り抜きの縦横比から決まる（映像をゆがめない）。
// 切り抜き（crop。元の映像のうち出す四角形・百分率）は、ここ（表示する側）で行う: 枠で隠し、中の video を広げてずらす。
// 受ける映像は**小さい層（480p）**。2 層（1080p＋480p）で送られていれば 480p の層が届く。1 層だけ（1080p だけ・480p だけ・
// NanoKVM）のときは、その 1 本が届く（中継サーバは、求めた大きさ以上でいちばん小さい層を選び、無ければいちばん大きい層を渡す）。
// 求める大きさ（PIP_REQUEST）は、小さい層より少し小さくしてある（4:3 のカメラの 640×480 の層にも収まるように）。
//   はじめは LiveKit の adaptiveStream（video の大きさから層を選ぶ）だけに任せていた。切り抜くと中の video を枠より大きく
//   広げるので（幅 40% に切り抜くと 2.5 倍）、大きい画面・4K の画面では 1280px を超え、1080p の層が届いていた
//   （2026-12-06 利用者の指摘「1080p+720p にしても演者 PIP のソースが 1080p になっているような気がする」）。
//   求める大きさを明示して、表示の大きさによらず小さい層を受けるようにした。
//   小さい層は、はじめ 720p だった。実機で見て「PIP を大きく表示する場面は少ない」ので 480p に置き換えた（同日 利用者の指示）。
import { Room, RoomEvent, Track } from '/vendor/livekit-client.esm.mjs';

const REF_RATIO = 16 / 9;
/** 演者 PIP で中継サーバへ求める映像の大きさ（小さい層＝480p が届く。14 §6） */
export const PIP_REQUEST = Object.freeze({ width: 640, height: 360 });

/** カメラ割込み中か（演目の映像の代わりに演者映像を出す。14 §7） */
export const cutActive = (camera) => !!(camera && camera.cutEnabled && camera.cut);
/** 演者映像の入力の見分け（替わったら映像を取り直す） */
export const cameraKey = (camera) => `cam:${camera.source.kind}:${camera.source.deviceId || ''}`;
const RETRY_MIN_MS = 2000;
const RETRY_MAX_MS = 30000;

/**
 * 切り抜きと枠の幅から、枠の高さと中の video の置き方を求める（配置の編集の画面でも使う）。
 * @param {{x:number,y:number,w:number,h:number}} crop 元の映像のうち出す四角形（%）
 * @param {number} boxW 枠の幅（px）
 * @param {number} videoW 元の映像の幅（px。分からなければ 16）
 * @param {number} videoH 元の映像の高さ（px。分からなければ 9）
 * @returns {{boxH:number, video:{left:string, top:string, width:string, height:string}}}
 */
export function cropLayout(crop, boxW, videoW, videoH) {
  const c = crop || { x: 0, y: 0, w: 100, h: 100 };
  const vw = videoW > 0 ? videoW : 16;
  const vh = videoH > 0 ? videoH : 9;
  const cw = Math.max(c.w, 1);
  const ch = Math.max(c.h, 1);
  const boxH = boxW * ((ch / 100) * vh) / ((cw / 100) * vw);
  return {
    boxH,
    video: {
      width: `${(100 / cw) * 100}%`,
      height: `${(100 / ch) * 100}%`,
      left: `${-(c.x / cw) * 100}%`,
      top: `${-(c.y / ch) * 100}%`,
    },
  };
}

/**
 * 演者 PIP の枠（16:9 の枠の中の px）。高さは切り抜きの縦横比から決まる。枠からはみ出す分は、位置を内側へ寄せる
 * （位置は左上の % で持つので、幅を広げた・縦長に切り抜いたときに、下や右へはみ出して切れないように）。
 * @param {{x:number,y:number,w:number}} pip 位置と幅（枠に対する %）
 * @param {{x:number,y:number,w:number,h:number}} crop 切り抜き（%）
 * @param {number} fw 枠の幅（px） @param {number} fh 枠の高さ（px）
 * @param {number} videoW 元の映像の幅 @param {number} videoH 元の映像の高さ（分からなければ 16:9）
 * @returns {{left:number, top:number, width:number, height:number, video:object}}
 */
export function pipRect(pip, crop, fw, fh, videoW, videoH) {
  const width = fw * (pip.w / 100);
  const l = cropLayout(crop, width, videoW, videoH);
  const left = Math.max(0, Math.min(fw * (pip.x / 100), fw - width));
  const top = Math.max(0, Math.min(fh * (pip.y / 100), fh - l.boxH));
  return { left, top, width, height: l.boxH, video: l.video };
}

/**
 * @param {Element} stageEl 映像のステージ（.live-stage）
 * @param {{ fetchToken: () => Promise<{url:string, token:string, room:string}>, onRender?: (shown: boolean) => void }} deps
 *   fetchToken: 演者映像の視聴のトークン（POST /api/livekit/view-token {trackId, kind: 'camera'}）。VIDEO_CLOSED なら例外（code）
 *   onRender: 描き直した後に呼ぶ（配置の編集の画面が、編集の枠を合わせ直す）
 */
export function createCameraPip(stageEl, { fetchToken, onRender = null }) {
  const wrap = document.createElement('div');
  wrap.className = 'campip-wrap hidden';
  const frame = document.createElement('div');
  frame.className = 'campip-frame';
  const box = document.createElement('div');
  box.className = 'campip-box';
  const video = document.createElement('video');
  video.className = 'campip-video';
  video.autoplay = true;
  video.muted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  box.appendChild(video);
  frame.appendChild(box);
  wrap.appendChild(frame);
  stageEl.appendChild(wrap);

  let cam = null;          // サーバからの演者映像の状態（camera:update）
  let roomVisible = false; // いまの演目の演者 PIP が ON か
  let suppressed = false;  // カメラ割込みを出している（PIP は出さない）
  let closed = false;      // 一般参加者への映像の公開が OFF で断られた（知らせが来るまで取り直さない）
  let conn = null;         // { room, key, hasVideo }
  let seq = 0;
  let retryTimer = null;
  let retryMs = 0;

  const sourceKey = () => (cam ? `${cam.source.kind}:${cam.source.deviceId || ''}` : '');
  const want = () => !!(cam && cam.pipEnabled && roomVisible && !suppressed);

  function layout() {
    const sw = stageEl.clientWidth;
    const sh = stageEl.clientHeight;
    let fw;
    let fh;
    if (sw / sh > REF_RATIO) { fh = sh; fw = sh * REF_RATIO; } else { fw = sw; fh = sw / REF_RATIO; }
    frame.style.width = `${fw}px`;
    frame.style.height = `${fh}px`;
    frame.style.left = `${(sw - fw) / 2}px`;
    frame.style.top = `${(sh - fh) / 2}px`;
    if (!cam) return;
    const r = pipRect(cam.pip, cam.crop, fw, fh, video.videoWidth, video.videoHeight);
    box.style.left = `${r.left}px`;
    box.style.top = `${r.top}px`;
    box.style.width = `${r.width}px`;
    box.style.height = `${r.height}px`;
    Object.assign(video.style, r.video);
  }

  function render() {
    const show = want() && !!(conn && conn.hasVideo);
    wrap.classList.toggle('hidden', !show);
    if (show) layout();
    if (onRender) onRender(show);
  }

  function drop() {
    seq += 1;
    clearTimeout(retryTimer);
    const c = conn;
    conn = null;
    if (c) c.room.disconnect().catch(() => {});
  }

  function scheduleRetry() {
    clearTimeout(retryTimer);
    if (!want() || closed) return;
    retryMs = Math.min(retryMs ? retryMs * 2 : RETRY_MIN_MS, RETRY_MAX_MS);
    retryTimer = setTimeout(() => { if (want() && !conn) connect(); }, retryMs);
  }

  async function connect() {
    const my = ++seq;
    clearTimeout(retryTimer);
    const key = sourceKey();
    let t;
    try {
      t = await fetchToken();
    } catch (e) {
      if (my !== seq) return;
      // 映像の公開が OFF・演者映像を使わなくなった: 取り直さない（設定が変われば知らせが来る）
      if (e && (e.code === 'VIDEO_CLOSED' || e.code === 'NOT_FOUND' || e.code === 'FORBIDDEN')) { closed = e.code === 'VIDEO_CLOSED'; return; }
      scheduleRetry();
      return;
    }
    if (my !== seq) return;
    const room = new Room({ adaptiveStream: true, dynacast: false });
    const entry = { room, key, hasVideo: false };
    const mine = () => conn === entry;
    const hasRemoteVideo = () => {
      for (const p of room.remoteParticipants.values()) {
        for (const pub of p.trackPublications.values()) if (pub.track && pub.track.kind === Track.Kind.Video) return true;
      }
      return false;
    };
    const onTrack = (track, publication) => {
      if (!mine() || track.kind !== Track.Kind.Video) return;
      // 小さい層（480p）を求める。表示の大きさ（adaptiveStream）の方が小さければ、そちらが使われる（届く層は同じ）
      if (publication && typeof publication.setVideoDimensions === 'function') {
        try { publication.setVideoDimensions({ ...PIP_REQUEST }); } catch (e) { /* 指定できなくても映像は出す */ }
      }
      track.attach(video);
      entry.hasVideo = true;
      retryMs = 0;
      render();
    };
    room.on(RoomEvent.TrackSubscribed, onTrack);
    room.on(RoomEvent.TrackUnsubscribed, (track) => {
      if (!mine() || track.kind !== Track.Kind.Video) return;
      entry.hasVideo = hasRemoteVideo();
      render();
    });
    room.on(RoomEvent.Disconnected, () => {
      if (!mine()) return;
      conn = null;
      render();
      scheduleRetry();
    });
    conn = entry;
    try {
      await room.connect(t.url, t.token);
    } catch (e) {
      if (mine()) { conn = null; scheduleRetry(); }
      room.disconnect().catch(() => {});
      return;
    }
    if (!mine()) { room.disconnect().catch(() => {}); return; }
    for (const p of room.remoteParticipants.values()) {
      for (const pub of p.trackPublications.values()) if (pub.track) onTrack(pub.track, pub);
    }
    render();
  }

  /** つなぐ・切るを、いまの条件に合わせる */
  function sync() {
    if (!want()) {
      if (conn) drop();
      clearTimeout(retryTimer);
      render();
      return;
    }
    if (conn && conn.key !== sourceKey()) drop(); // 入力が替わった（ブラウザ ⇔ NanoKVM）
    if (!conn && !closed) connect();
    render();
  }

  const relayout = () => { layout(); if (onRender) onRender(!wrap.classList.contains('hidden')); };
  video.addEventListener('loadedmetadata', relayout);
  video.addEventListener('resize', relayout);
  window.addEventListener('resize', relayout);

  return {
    /** サーバから track:join の camera・camera:update を受けたとき */
    update(next) { cam = next || null; sync(); },
    /** 演目の切替・camera:pip-visible を受けたとき */
    setRoomVisible(v) { roomVisible = !!v; sync(); },
    /** カメラ割込みを出している間は PIP を出さない */
    setSuppressed(v) { suppressed = !!v; sync(); },
    /** 一般参加者への映像の公開が変わった: 取り直す */
    refresh() { closed = false; if (conn) drop(); sync(); },
    /** 待機・見られなくなったとき */
    clear() { cam = null; roomVisible = false; closed = false; drop(); render(); },
    /** 届いている映像の大きさ（まだなら 0） */
    videoSize: () => ({ width: video.videoWidth || 0, height: video.videoHeight || 0 }),
    /** 映像が届いているか */
    hasVideo: () => !!(conn && conn.hasVideo),
    /** 試験用 */
    _: { wrap, box, video, state: () => ({ want: want(), connected: !!conn, hasVideo: !!(conn && conn.hasVideo), closed }) },
  };
}
