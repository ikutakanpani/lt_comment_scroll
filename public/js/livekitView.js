// LiveKit 視聴（ダブルバッファによる無瞬断の演目切替）。
//
// ステージ（/<slug>/stage/live）は演目切替のたびに別の LiveKit ルームへ繋ぎ替える。
// 単純に繋ぎ替えると切替中に黒画面が挟まるため、video 要素を 2 枚重ねて
// 「裏バッファで次のルームへ接続 → 映像が来たら表へスワップ → 旧ルームを切断」
// という二重化を行う。部屋固定（/live/<roomId>）でも同じ機構を単発で使う。
import { Room, RoomEvent, Track } from '/vendor/livekit-client.esm.mjs';

// 次ルームに映像が来ない場合でも、この時間で待機表示へスワップする（空演目への切替）
const SWAP_GRACE_MS = 1500;
// 止めた絵（09 §7.17）: 表の映像の絵を控えに写す間隔と、映像が戻ったときに最初の 1 枚を待つ上限
const SNAPSHOT_MS = 1000;
const THAW_MAX_MS = 1000;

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
  // 止めた絵（2026-12-07。09 §7.17。opts.freeze を渡した画面＝会場モニター・視聴ページだけ）:
  //   映像が途切れた（映像が外れた・中継サーバと切れた）とき、待機の表示にせず、最後に映っていた絵を出し続ける。
  //   表の映像の絵を 1 秒ごとに控えの canvas に写しておき（途切れた瞬間にも、取れれば写す）、途切れたら控えを映像の上に出す。
  //   その間は onLive(false) を呼ばない（呼び元は待機の表示を出さない）。映像が戻って表に出たら、控えを消す。
  //   残すか（異常か。発表者が自分で止めた・内容が替わった、は残さない）は、途切れた瞬間に opts.shouldHold(roomId) で呼び元に聞く。
  //   渡さない画面（配置の編集・プレビュー）は、今までどおり（映像が無いことが分かる方がよい）。
  const shouldHold = opts.freeze && typeof opts.shouldHold === 'function' ? opts.shouldHold : () => false;
  const els = [makeVideo(), makeVideo()];
  els.forEach((v) => stageEl.appendChild(v));
  // 控えは映像のすぐ上（後から置かれる PIP・流れるコメントより下）。映像と同じ枠・同じ収め方（.live-frame）なので、絵がずれない
  const still = opts.freeze ? makeStill() : null;
  if (still) {
    stageEl.appendChild(still);
    setInterval(() => { if (current && current.hasVideo) snapshot(current); }, SNAPSHOT_MS);
  }

  let seq = 0;        // 切替連打で古い接続を捨てるためのシーケンス番号（別の部屋へ切り替えるときだけ進める）
  let front = -1;     // 表示中の video index（-1=未表示）
  let current = null; // { room, roomId, idx, hasVideo } 表示中
  let pending = null; // 接続中（裏バッファ）
  let snapOf = null;  // 控えに写っている絵の持ち主（entry。ほかの部屋の絵を、止めた絵として出さないため）
  let held = null;    // 止めた絵を出している部屋（roomId。出していなければ null）
  let thaw = 0;       // 止めた絵を消す予約の世代（予約の後にまた途切れたら、消さない）

  function makeStill() {
    const c = document.createElement('canvas');
    c.className = 'live-frame live-still hidden';
    return c;
  }

  /** 表に出ている映像の絵を控えに写す（絵がまだ無い・もう無いときは写さない＝前の控えのまま）。@returns {boolean} 写せたか */
  function snapshot(entry) {
    if (!still || !entry || current !== entry || front !== entry.idx) return false;
    const el = els[entry.idx];
    const w = el.videoWidth;
    const h = el.videoHeight;
    if (el.classList.contains('hidden') || !w || !h || el.readyState < 2) return false;
    try {
      if (still.width !== w) still.width = w;
      if (still.height !== h) still.height = h;
      still.getContext('2d').drawImage(el, 0, 0, w, h);
    } catch (e) {
      return false;
    }
    snapOf = entry;
    return true;
  }

  /**
   * 表の映像（entry）が途切れた: 残すなら、控えを映像の上に出す。
   * @returns {boolean} 止めた絵を出しているか（出していれば、呼び元へ「映像なし」を知らせない）
   */
  function holdStill(entry) {
    if (!still) return false;
    if (held === entry.roomId) return true; // もう出している（映像が外れた知らせの後に、切断の知らせが続く）
    if (!shouldHold(entry.roomId)) return false;
    snapshot(entry); // 途切れた瞬間の絵（取れれば。取れなければ、最大 1 秒前の控え）
    if (snapOf !== entry) return false; // この映像の控えが無い（まだ 1 枚も写していない）: 今までどおり
    thaw += 1;
    still.classList.remove('hidden');
    held = entry.roomId;
    return true;
  }

  /** 止めた絵を、いますぐ消す */
  function dropStill() {
    if (!still) return;
    thaw += 1;
    held = null;
    still.classList.add('hidden');
  }

  /**
   * 映像が表に戻った（el）: 止めた絵を消す。新しい映像の最初の 1 枚が出てから消す（その間に黒をはさまない）。
   * 出たことを知る手段が無いブラウザ・しばらく待っても出ないときは、そのまま消す
   */
  function thawStill(el) {
    if (!still) return;
    held = null;
    if (still.classList.contains('hidden')) return;
    const my = ++thaw;
    const done = () => { if (my === thaw) still.classList.add('hidden'); };
    if (typeof el.requestVideoFrameCallback !== 'function') { done(); return; }
    el.requestVideoFrameCallback(done);
    setTimeout(done, THAW_MAX_MS);
  }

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
    dropStill();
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
      // 止めた絵を出している間は「映像なし」と知らせ直さない（つながったまま、映像が戻るのを待っている）
      if (current.hasVideo || held !== roomId) onLive(current.hasVideo);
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
        thawStill(el); // 止めた絵を出していたら、映像が戻ったので消す
        onLive(true);
      }
    };
    room.on(RoomEvent.TrackSubscribed, onTrack);
    room.on(RoomEvent.TrackUnsubscribed, (track) => {
      if (!mine() || track.kind !== Track.Kind.Video) return;
      entry.hasVideo = hasRemoteVideo(room);
      // 表の映像が外れた: 残すなら止めた絵を出す（「映像なし」は知らせない）。部屋にはつないだまま、映像が戻るのを待つ
      if (current === entry && !entry.hasVideo && !holdStill(entry)) onLive(false);
    });
    room.on(RoomEvent.Disconnected, () => {
      if (pending === entry) { pending = null; return; }
      if (current !== entry) return; // 入れ替えで切った前の部屋
      const keepStill = holdStill(entry); // 映像の要素を隠す前に（途切れた瞬間の絵を写せるように）
      current = null;
      entry.hasVideo = false;
      els.forEach((v) => v.classList.add('hidden'));
      front = -1;
      if (!keepStill) onLive(false);
      onShown(null);
      onDisconnected(roomId); // 止めた絵を出していても、呼び元は取り直しを続ける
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
    // 止めた絵: 映像が届いての入れ替えなら、その映像の最初の 1 枚が出てから消す。映像の無い入れ替え（内容が替わって、
    // 新しい映像が届かなかった）なら、今までどおりの待機の表示にする
    if (entry.hasVideo) thawStill(el); else dropStill();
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
    dropStill();
    onLive(false);
    onShown(null);
  }

  /**
   * 出している止めた絵を、いま消す（発表者が自分で止めたと分かった・内容が替わった、など）。消したら「映像なし」を知らせる
   * （呼び元は今までどおりの待機の表示にする）。つないでいる部屋はそのまま。
   * @returns {boolean} 消したか（出していなければ false）
   */
  function drop() {
    if (!held) return false;
    dropStill();
    onLive(false);
    return true;
  }

  return {
    show,
    clear,
    drop,
    /** いま表に出している部屋（show に渡した roomId。無ければ null） */
    currentId: () => (current ? current.roomId : null),
    /** 止めた絵を出しているか（出していれば、その絵の部屋の roomId。出していなければ null） */
    frozen: () => held,
  };
}
