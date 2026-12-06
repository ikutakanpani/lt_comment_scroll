// LiveKit 視聴（ダブルバッファによる無瞬断の演目切替）。
//
// ステージ（/<slug>/stage/live）は演目切替のたびに別の LiveKit ルームへ繋ぎ替える。
// 単純に繋ぎ替えると切替中に黒画面が挟まるため、video 要素を 2 枚重ねて
// 「裏バッファで次のルームへ接続 → 映像が来たら表へスワップ → 旧ルームを切断」
// という二重化を行う。部屋固定（/live/<roomId>）でも同じ機構を単発で使う。
import { Room, RoomEvent, Track } from '/vendor/livekit-client.esm.mjs';

// 次ルームに映像が来ない場合でも、この時間で待機表示へスワップする（空演目への切替）
const SWAP_GRACE_MS = 1500;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function waitFor(pred, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(100);
  }
  return pred();
}
async function safeDisconnect(room) {
  try { await room.disconnect(); } catch (e) { /* ignore */ }
}

export function createStageVideo(stageEl, opts = {}) {
  const onLive = opts.onLive || (() => {});
  // 表示中の部屋が切れた（中継サーバの再起動・回線断で LiveKit の再接続を使い切った・サーバから切られた）。
  // 呼び元は少し待って視聴のトークンを取り直す（同じ部屋でも、切れた後は新しくつなぐ）
  const onDisconnected = opts.onDisconnected || (() => {});
  // 表に出している部屋が替わった（入れ替え・外した。roomId か null）。呼び元は、表の絵に合わせるもの（サーバ合成の間は
  // 端末で PIP を重ねない、など）をここで直す（show の応答は、切替が続くと呼び元に届かないことがある）
  const onShown = opts.onShown || (() => {});
  const els = [makeVideo(), makeVideo()];
  els.forEach((v) => stageEl.appendChild(v));

  let seq = 0;        // 切替連打で古い接続を捨てるためのシーケンス番号（別の部屋へ切り替えるときだけ進める）
  let front = -1;     // 表示中の video index（-1=未表示）
  let current = null; // { room, roomId, idx, hasVideo } 表示中
  let pending = null; // 接続中（裏バッファ）

  function makeVideo() {
    const v = document.createElement('video');
    v.className = 'live-frame hidden';
    v.autoplay = true;
    v.muted = true;
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    return v;
  }

  function swapVisible(idx, visible) {
    els.forEach((v) => v.classList.add('hidden'));
    if (visible) els[idx].classList.remove('hidden');
    front = idx;
  }

  const hasRemoteVideo = (room) => {
    for (const p of room.remoteParticipants.values()) {
      for (const pub of p.trackPublications.values()) {
        if (pub.track && pub.track.kind === Track.Kind.Video) return true;
      }
    }
    return false;
  };

  /** 表示中の映像を外す（切替の失敗・切断のとき）。前の演目の映像を出したままにしない */
  async function dropCurrent() {
    const c = current;
    current = null;
    els.forEach((v) => v.classList.add('hidden'));
    front = -1;
    onLive(false);
    onShown(null);
    if (c) await safeDisconnect(c.room);
  }

  /**
   * roomId のルームへ（必要なら裏バッファ経由で）切り替える。
   * hold: 映像が届くまで入れ替えない（カメラ割込み。14 §7: カメラが未配信なら、届くまで今の映像のまま。黒い画面にしない）。
   *       待っている間に別の切替が来れば、そちらが優先される。
   * keep: つなげなかったときも、今の映像を外さない（サーバ合成の完成映像へ移るとき。16 §7.1: 端末合成の絵を出したまま取り直す）。
   * @returns {Promise<boolean>} つながった（または、もうつながっている）か。つなげなければ false（呼び元が取り直す）
   */
  async function show(roomId, url, token, { hold = false, keep = false } = {}) {
    // 同じ部屋に表示中・接続中なら何もしない。ただし、いまの映像の有無は知らせ直す（配信の開始の知らせが映像より先に
    // 届いて呼び元が「映像なし」と思っているときに正す）。seq は進めない（進めると、いまの部屋の映像を捨ててしまう）
    // ただし、ほかの部屋への切替が裏で進んでいれば止める（止めないと、後から映像が届いたときにそちらへ入れ替わってしまう。
    // A → B → A と続けて切り替えたとき・カメラ割込みを映像が届く前に解除したとき）。前の表示（current）はそのまま残る
    if (current && current.roomId === roomId) {
      if (pending) { seq += 1; const p = pending; pending = null; safeDisconnect(p.room); }
      onLive(current.hasVideo);
      return true;
    }
    if (pending && pending.roomId === roomId) return true;
    const mySeq = ++seq;
    if (pending) { const p = pending; pending = null; await safeDisconnect(p.room); }

    const idx = front < 0 ? 0 : (front === 0 ? 1 : 0);
    const el = els[idx];
    const room = new Room({ adaptiveStream: true, dynacast: false });
    const entry = { room, roomId, idx, hasVideo: false };
    pending = entry;
    const mine = () => current === entry || pending === entry;

    const onTrack = (track) => {
      if (!mine() || track.kind !== Track.Kind.Video) return;
      track.attach(el);
      entry.hasVideo = true;
      // 表示中ルームに後から publish された場合はその場でライブ表示へ
      if (current === entry) {
        el.classList.remove('hidden');
        onLive(true);
      }
    };
    room.on(RoomEvent.TrackSubscribed, onTrack);
    room.on(RoomEvent.TrackUnsubscribed, (track) => {
      if (!mine() || track.kind !== Track.Kind.Video) return;
      entry.hasVideo = hasRemoteVideo(room);
      if (current === entry && !entry.hasVideo) onLive(false);
    });
    room.on(RoomEvent.Disconnected, () => {
      if (pending === entry) { pending = null; return; }
      if (current !== entry) return; // 入れ替えで切った前の部屋
      current = null;
      entry.hasVideo = false;
      els.forEach((v) => v.classList.add('hidden'));
      front = -1;
      onLive(false);
      onShown(null);
      onDisconnected(roomId);
    });

    try {
      await room.connect(url, token);
    } catch (e) {
      if (pending === entry) pending = null;
      await safeDisconnect(room);
      if (seq === mySeq && !keep) await dropCurrent(); // 別の部屋へ切り替えられなかった: 前の映像は外す（呼び元が取り直す）
      return false;
    }
    if (seq !== mySeq || pending !== entry) { await safeDisconnect(room); return false; } // 間に別切替
    // 既存 publication を取り込む
    for (const p of room.remoteParticipants.values()) {
      for (const pub of p.trackPublications.values()) {
        if (pub.track) onTrack(pub.track);
      }
    }
    // 映像到着を待つ（来なければ grace 後に待機表示でスワップ）。hold なら、届くまで（別の切替・切断まで）待つ
    if (hold) {
      while (!entry.hasVideo && seq === mySeq && pending === entry) await sleep(100);
    } else {
      await waitFor(() => entry.hasVideo, SWAP_GRACE_MS);
    }
    if (seq !== mySeq || pending !== entry) { await safeDisconnect(room); return false; }

    const prev = current;
    swapVisible(idx, entry.hasVideo);
    current = entry;
    pending = null;
    onLive(entry.hasVideo);
    onShown(roomId);
    if (prev) await safeDisconnect(prev.room);
    return true;
  }

  /** 全ルーム切断・待機表示（演目なし）。 */
  async function clear() {
    seq++;
    if (pending) { const p = pending; pending = null; await safeDisconnect(p.room); }
    const c = current;
    current = null; // 先に外す（切断の知らせで「切れた → 取り直す」と扱わないように）
    if (c) await safeDisconnect(c.room);
    els.forEach((v) => v.classList.add('hidden'));
    front = -1;
    onLive(false);
    onShown(null);
  }

  return {
    show,
    clear,
    /** いま表に出している部屋（show に渡した roomId。無ければ null） */
    currentId: () => (current ? current.roomId : null),
  };
}
