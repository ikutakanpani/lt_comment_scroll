// 映像の受信 → 重ねる → 送出（@livekit/rtc-node）。仕様: doc/v2/15_server_compose_test.md §5.3・§5.4
//
// 受けるもの: ①主の映像（演目の映像。カメラ割込み中は演者映像）②演者 PIP の映像 ③外部 PIP の画像。
// 入れ替えは会場モニター（public/js/live.js・livekitView.js）と同じ: 次の映像を裏で受け、届いてから入れ替える。
// 演者映像（演者 PIP・カメラ割込み）は、使うトラックではあらかじめ受け続けておく（cameraStandby）。割込みを押してからつなぐと、
// トークンの取得・接続・最初の 1 枚で 1 秒前後かかる。受け続けておけば、押された次の 1 枚から入れ替わる。解除で戻るときも、
// 演目の映像はつないだままなので、すぐ戻る（2026-12-06 利用者の指摘「カメラ割込みの切替をしてからの反応が遅い」）。
// 出力の 1 枚は、主の映像の 1 枚が届いたらすぐ作る（出力側の時計に合わせて待たない＝遅延を足さない）。
// 主の映像が止まっている間（動きの無いスライドの画面共有は、ほとんど絵が届かない）は、演者 PIP の 1 枚が届いたときに作る
// （演者 PIP の動きを、主の映像の届き方に引きずらせない）。
// 主の映像（割込み中は演者映像）が、内容が変わっていないのに途切れたら（異常）、黒にしないで最後の絵を出し続ける
// （2026-12-07。doc/v2/09_portal_pwa.md §7.17。下の「映像が途切れたとき」）。
// 復号はこのプロセスの中（SDK＝libwebrtc）。符号化と送出は子プロセス（encoder.mjs）に任せる: GPU の復号（NVDEC）は 1 回あたり
// 50 ms ほど遅く、GPU の符号化（NVENC）は速いので、「復号はソフトウェア・符号化は GPU」にするため（プロセスごとにしか選べない）。
import { Room, RoomEvent, TrackKind, VideoBufferType, VideoCodec, VideoStream } from '@livekit/rtc-node';
import { blendOverlay, blit, copyFrame, createFrame, evenFrame, fillBlack } from './frame.mjs';
import { cameraPipRect, containRect, frameRect, overlayRect } from './layout.mjs';

export const CODECS = { h264: VideoCodec.H264, h265: VideoCodec.H265, av1: VideoCodec.AV1, vp9: VideoCodec.VP9, vp8: VideoCodec.VP8 };
const SWAP_GRACE_MS = 5000; // 次の映像を待つ上限（越えたら前の映像を外す。livekitView.js と同じ考え方）
const RETRY_MIN_MS = 2000;
const RETRY_MAX_MS = 30000;
const IDLE_MS = 500; // 主の映像が届かない間、同じ絵（無ければ黒）を出す間隔
const MAIN_SLOW_MS = 50; // 主の映像がこれより長く届いていなければ、演者 PIP の絵で出力を進める
const INPUT_CLOSE_MS = 5000; // 入力を閉じる（つなぎ終わるのを待って切る）のを待つ上限
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
/** p が終わるか ms たつまで待つ（p が失敗しても投げない。待ちきれなくても、p はそのまま続く） */
const settleWithin = (p, ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  const done = () => { clearTimeout(timer); resolve(); };
  Promise.resolve(p).then(done, done);
});

const cutActive = (camera) => !!(camera && camera.cutEnabled && camera.cut);
const cameraKey = (camera) => `cam:${camera.source.kind}:${camera.source.deviceId || ''}`;
const sourceKeyOf = (p) => (p ? `${p.id}:${p.sourceKind}:${p.sourceDeviceId || ''}` : null);

/**
 * @param {object} o
 * @param {{width:number,height:number,fps:number}} o.video 出力の大きさ・fps
 * @param {{start:()=>void, capture:(data:Uint8Array)=>void, stats:()=>object, stop:()=>Promise<void>}} o.encoder 符号化と送出（encoder.mjs）
 * @param {{fetchViewToken:(body:object)=>Promise<{url:string,token:string,room:string}>, fetchImage:(url:string)=>Promise<Buffer>}} o.source
 * @param {(buf:Buffer, w:number, h:number)=>Promise<object>} o.decodeOverlay 画像 → 重ねる用の絵（overlay.mjs）
 * @param {(frame:{width:number,height:number,data:Uint8Array}, t:number)=>void} [o.onCompose] 出す直前の絵（自己診断用。
 *   読むだけ。書き換えないこと: 何も重ねない 1 枚は、受けた絵・止めた絵そのものが渡る。16 §13.7）
 */
let mixerSeq = 0;
/**
 * @param {object} o … scaler: 拡大・縮小を別スレッドで行う部品（scaler.mjs。省けば、このスレッドで計算する）。
 *   inputCloseMs: 入力を閉じるのを待つ上限・retryMinMs／retryMaxMs: 取り直しの間隔・swapGraceMs: 次の映像を待つ上限
 *   （どれも試験用に変えられる）
 */
export function createMixer({
  video, encoder, source, decodeOverlay, log = () => {}, onCompose = null, cameraStandby = true, scaler = null,
  inputCloseMs = INPUT_CLOSE_MS, retryMinMs = RETRY_MIN_MS, retryMaxMs = RETRY_MAX_MS, swapGraceMs = SWAP_GRACE_MS,
}) {
  const mixId = ++mixerSeq;
  const W = video.width;
  const H = video.height;
  const frame16x9 = frameRect(W, H);
  const minGap = 1000 / video.fps - 4;
  const pool = [createFrame(W, H), createFrame(W, H), createFrame(W, H)];
  let poolAt = 0;
  let scene = null;
  let stopped = false;
  let idleTimer = null;
  let lastComposeAt = 0;

  const stat = {
    startedAt: Date.now(), frames: 0, composeMsSum: 0, composeMsMax: 0, ageMsSum: 0, ageMsMax: 0, ageCount: 0,
    switches: 0, inputLost: 0, lastError: null, deferred: 0, window: { at: now(), frames: 0, fps: 0 },
    interval: { frames: 0, composeMsSum: 0, composeMsMax: 0 }, // 前に intervalStats() を呼んでからの分（1 分ごとの記録用）
    stillCopies: 0, // 止めた絵を、出力の大きさに合わせて作った回数（途切れるたびに多くて 1 回。1 枚ごとには増えない）
    direct: 0, // 写さずに、主の絵の入れ物をそのまま符号化へ渡した枚数（16 §13.7）
  };
  const canDirect = typeof encoder.direct === 'function'; // 符号化の側が「写さずに渡してよいか」を答えられるか（encoder.mjs）
  // 取れるようになった・要らなくなった: その種類（「主の映像: 」など）の最後のエラーを消す。消さないと、一度の失敗が
  // LT の管理の画面に出続ける（2026-12-06 の点検）
  const clearError = (prefix) => { if (stat.lastError && stat.lastError.startsWith(prefix)) stat.lastError = null; };

  // ---------- 入力（中継サーバの 1 部屋 = 1 本の映像） ----------
  let inputSeq = 0;
  // 読んでいる途中の映像を取り消す。映像の部品は、取り消すまで読み取りを全体の置き場につないだままにする（部屋を切っても・
  // 購読が外れても、終わりの合図は来ない）。取り消さないと、絵が来なくなった読み取りが待ち続け、入力（最新の絵 3 MB）と
  // この合成の入れ物ごと残り続ける（2026-12-06 の点検）
  function cancelReaders(inp) {
    for (const r of inp.readers) r.cancel().catch(() => {});
    inp.readers.clear();
  }
  function openInput(label, roomId, { url, token }, { onFrame = null, onLost = null } = {}) {
    const inp = {
      n: ++inputSeq, label, roomId, room: new Room(), latest: null, hasVideo: false, frames: 0, closed: false, lost: false,
      lastAt: 0, size: '', pump: 0, connected: false, raw: null, scheduled: false, version: 0, skipped: 0,
      readers: new Set(), trackSid: null,
    };
    const lose = () => {
      if (inp.closed || inp.lost) return;
      inp.lost = true;
      inp.hasVideo = false;
      stat.inputLost += 1;
      if (onLost) onLost(inp);
    };
    inp.room.on(RoomEvent.TrackSubscribed, (track) => { if (track.kind === TrackKind.KIND_VIDEO) pump(inp, track, onFrame); });
    inp.room.on(RoomEvent.TrackUnsubscribed, (track) => {
      if (track.kind !== TrackKind.KIND_VIDEO) return;
      // いま読んでいる映像が外れたときだけ止める。新しい映像が先に入り、古い方が後から外れたときに、新しい方まで止めない
      // （止めると、部屋はつながったままなので取り直しも掛からず、黒のままになる。2026-12-06 の点検）
      if (inp.trackSid != null && track.sid != null && track.sid !== inp.trackSid) return;
      inp.pump += 1; // 読んでいる途中のループを止める
      inp.hasVideo = false;
      cancelReaders(inp);
    });
    inp.room.on(RoomEvent.Disconnected, lose);
    inp.ready = inp.room.connect(url, token, { autoSubscribe: true, dynacast: false })
      .then(() => { inp.connected = true; return true; })
      .catch((e) => { log(`${label}: 中継サーバにつなげません（${e.message}）`); lose(); return false; });
    inp.close = async () => {
      if (inp.closed) return;
      inp.closed = true;
      inp.pump += 1;
      inp.hasVideo = false;
      cancelReaders(inp);
      inp.latest = null; // 絵を持ち続けない（この入力を、部品の側がまだ参照していても）
      inp.raw = null;
      // つなぎ終わるのを待って切る。部品が応答を返さなくても、止める処理を待たせ続けない（待ちきれなくても、切る処理は続く）
      await settleWithin((async () => {
        await inp.ready;
        try { await inp.room.disconnect(); } catch (e) { /* 切断済み */ }
      })(), inputCloseMs);
      // サーバの側から切られた部屋は、部品の disconnect() が何もしないで戻る（ここの受け口が残る）。自分で外す
      inp.room.removeAllListeners();
    };
    return inp;
  }

  async function pump(inp, track, onFrame) {
    const my = ++inp.pump;
    inp.trackSid = track.sid ?? null;
    cancelReaders(inp); // 前の映像の読み取りが残っていれば取り消す（この部屋で読むのは 1 本）
    let reader = null;
    try {
      // 届いた絵は「最新の 1 枚」として置くだけにして、重い処理（形式の変換・縮める・重ねる）は setImmediate で後に回す。
      // ここで続けて処理すると、処理が追いつかないとき（1080p でない映像の拡大など）に、溜まった絵を次々に読むだけの状態になって、
      // 通信や書き出し（符号化のプロセスへ渡す・LT への問い合わせ）に戻れなくなる。実際に、完成映像が止まったままになった
      // （2026-12-06。1656×972 の画面共有に切り替えたとき）。後に回せば、追いつかない分は古い絵を飛ばして最新の絵だけを使う。
      // 読み取り（reader）は入力に持たせて、閉じる・購読が外れる・次の映像が入るときに取り消せるようにする（cancelReaders）
      reader = new VideoStream(track).getReader();
      inp.readers.add(reader);
      for (;;) {
        const { done, value: ev } = await reader.read();
        if (done || inp.closed || my !== inp.pump) break;
        if (inp.raw) inp.skipped += 1; // 前の絵をまだ使っていない（飛ばす）
        inp.raw = ev.frame;
        inp.lastAt = now();
        inp.frames += 1;
        if (inp.scheduled) continue;
        inp.scheduled = true;
        setImmediate(() => {
          inp.scheduled = false;
          if (inp.closed || my !== inp.pump || !inp.raw) return;
          let f = inp.raw;
          inp.raw = null;
          try {
            if (f.type !== VideoBufferType.I420) f = f.convert(VideoBufferType.I420);
          } catch (e) { return; }
          // 幅か高さが奇数の絵は、偶数に切り詰めてから使う（色の面の並びが違う。frame.mjs の evenFrame。偶数なら何もしない）
          f = evenFrame(f);
          if (!f) return;
          inp.latest = { width: f.width, height: f.height, data: f.data };
          inp.version += 1;
          inp.hasVideo = true;
          inp.size = `${f.width}x${f.height}`;
          if (onFrame) onFrame(inp);
        });
      }
    } catch (e) {
      if (!inp.closed) log(`${inp.label}: 映像の読み取りでエラー（${e.message}）`);
    } finally {
      if (reader) {
        inp.readers.delete(reader);
        reader.cancel().catch(() => {});
      }
    }
  }

  // ---------- 主の映像（裏で受けてから入れ替える） ----------
  // shownKey: いま主の映像の枠に出している内容（演目とその入力ソース。sourceKeyOf）。入力が入れ替わったとき（show）に変わる。
  // 画面の状態（scene）が先に変わっても、次の映像と入れ替わるまでは前の内容のまま（前の映像を出し続けている間）
  const main = { current: null, pending: null, seq: 0, key: null, showSeq: 0, retryTimer: null, retryMs: 0, shownKey: null };
  const cutOn = () => !!scene && cutActive(scene.camera);
  const wantKey = () => (scene ? sourceKeyOf(scene.program) : null);

  // ---------- 映像が途切れたとき（異常）は、最後の絵を残す（2026-12-07。09 §7.17） ----------
  // 内容（演目とその入力ソース・カメラ割込みの入り切り）が変わっていないのに映像が届かなくなったら、黒にしないで、最後の絵を
  // 主の絵として出し続ける（演者 PIP・外部 PIP は、その上に今までどおり重ねる）。取り直しは裏で続き、届いたら生の絵に戻る。
  // 残さないのは、内容が変わったとき（演目・入力ソースが入れ替わった・割込みを解除した）と、発表者が自分で止めたとき
  // （scene.program.stopped）。止めた絵は、生の絵と同じ扱いで入れ替わる（演目を替えたら、次の映像と入れ替わる時まで出す）。
  // keep: 最後に受けた絵（main＝演目の映像・cut＝割込みで出していた演者映像）。受けた絵（入力の latest）は 1 枚ごとに新しく
  //   作られ、あとから書き換えられないので、指すだけでよい（写さない＝ふだんの 1 枚ごとの手間は増えない。入力を閉じても残る）。
  //   合わせ済みの絵（fit・fitJob）は使い回して書き換えるので、覚えない。key は、その絵の内容（main は main.shownKey）
  // still: いま出している「止めた絵」（出力の大きさ）。途切れたときに 1 度だけ作る（出力と同じ大きさの絵は、指すだけ）
  const keep = { main: { raw: null, key: null }, cut: { raw: null, key: null } };
  const still = { kind: null, raw: null, frame: null };
  const programStopped = () => !!(scene && scene.program && scene.program.stopped === true);
  // 割込みで出す演者映像の内容（どのカメラか）。形の違う画面の状態でも投げない（compose の中で使う）
  const camSourceKey = (c) => { const s = (c && c.source) || {}; return `${s.kind || ''}:${s.deviceId || ''}`; };
  // カメラ入力を自分で止めた（2026-12-08。LT の scene.camera.stopped。14 §7.1）: 割込みの最後の絵を残さず、演目の映像に戻す
  const camStopped = () => !!(scene && scene.camera && scene.camera.stopped === true);
  const cutKept = () => !!keep.cut.raw && keep.cut.key === camSourceKey(scene.camera) && !camStopped();
  function rememberMain(raw) {
    if (programStopped() || main.shownKey === null) { keep.main.raw = null; return; }
    keep.main.raw = raw;
    keep.main.key = main.shownKey;
  }
  /** 止めた絵（出力の大きさ）。はじめて出すときに 1 度だけ作る */
  function stillBase(kind) {
    const raw = keep[kind].raw;
    if (still.kind !== kind || still.raw !== raw) {
      let frame = raw;
      if (raw.width !== W || raw.height !== H) {
        // 出力と違う大きさの絵: ここで 1 度だけ合わせる（このスレッドで計算する。途切れたときの 1 回だけ）
        frame = createFrame(W, H);
        fillBlack(frame);
        blit(frame, raw, containRect(raw.width, raw.height, W, H));
        stat.stillCopies += 1;
      }
      still.kind = kind;
      still.raw = raw;
      still.frame = frame;
      log(kind === 'cut' ? 'カメラ割込み: 演者映像が途切れました。最後の絵を出し続けます' : '主の映像が途切れました。最後の絵を出し続けます');
    }
    return still.frame;
  }
  function endStill(text) {
    still.kind = null;
    still.raw = null;
    still.frame = null;
    if (text) log(text);
  }

  // 全体の書き換えの見張り（主の映像）: 前の 1 枚との差（明るさ。16 画素おき）が大きく変わったら「書き換え」とみなし、
  // そのあと小さな変化が何枚・何 ms 続いたか（＝送る側が、粗い絵から少しずつ描き直している時間）を記録する。
  // 書き換えが遅く見えるとき、送る側（発表者の画面共有・NanoKVM）の描き直しなのか、合成より後なのかを見分けるため。
  const rw = { prev: null, w: 0, h: 0, ev: null, last: null, count: 0 };
  function watchRewrite(f, at) {
    const step = 16;
    const cols = Math.floor(f.width / step);
    const rows = Math.floor(f.height / step);
    if (!rw.prev || rw.w !== f.width || rw.h !== f.height) { rw.prev = new Uint8Array(cols * rows); rw.w = f.width; rw.h = f.height; rw.ev = null; }
    let sum = 0;
    let i = 0;
    for (let y = 0; y < rows; y++) {
      const row = y * step * f.width;
      for (let x = 0; x < cols; x++, i++) { const v = f.data[row + x * step]; sum += Math.abs(v - rw.prev[i]); rw.prev[i] = v; }
    }
    const diff = sum / i;
    const ev = rw.ev;
    if (!ev) {
      if (diff >= 10) rw.ev = { at, first: diff, frames: 1, lastChange: at, wall: Date.now() };
      return;
    }
    if (diff >= 0.3) { ev.frames += 1; ev.lastChange = at; }
    if (at - ev.lastChange > 400 || at - ev.at > 3000) {
      rw.ev = null;
      rw.count += 1;
      rw.last = { at: ev.wall, firstDiff: +ev.first.toFixed(1), frames: ev.frames, settleMs: Math.round(ev.lastChange - ev.at) };
      log(`書き換え: 主の映像が大きく変わりました（差 ${rw.last.firstDiff}）。送る側の描き直しは ${rw.last.frames} 枚・${rw.last.settleMs} ms`);
    }
  }

  function onMainFrame(inp) {
    if (inp !== main.current) return;
    watchRewrite(inp.latest, inp.lastAt);
    if (cutShown()) {
      // 割込みで演者映像が出ている間は、演者映像の 1 枚で出力を進める。この絵は合わせ直さないので、合わせ済みの絵（fitJob）は
      // 古くなった、と印を付けておく（割込みの解除で、最新の絵で合わせ直してから出す。付けないと、割込みの間に進んだスライドが、
      // 次の 1 枚が届くまで割込み前の絵で出る。2026-12-06 の点検）
      fitJob.staleN = inp.n;
      rememberMain(inp.latest); // 割込みの間に演目の映像が途切れたら、解除のときに、この絵（最後に受けた絵）を出す
      return;
    }
    // 1080p でない映像は、先に出力の大きさへ合わせる（別スレッド）。終わったら出す
    if (scaler && needsFit(inp)) requestFit(inp, inp.lastAt);
    else compose(inp.lastAt);
  }
  function onMainLost(inp) {
    if (inp === main.pending) { main.pending = null; inp.close(); return; }
    if (inp !== main.current) return;
    main.current = null;
    inp.close();
    log(`${inp.label}: 中継サーバと切れました。取り直します`);
    scheduleRetry();
  }

  /** roomId の部屋へ入れ替える（livekitView.js の show と同じ動き）。つながったら true */
  async function show(label, roomId, conn, { hold = false, key = null } = {}) {
    if (main.current && main.current.roomId === roomId) {
      if (main.pending) { main.seq += 1; const p = main.pending; main.pending = null; p.close(); }
      main.shownKey = key; // 同じ部屋のまま、内容が替わった（同じ NanoKVM を入力にした別の演目）: 前の内容の絵は残さない
      return true;
    }
    if (main.pending && main.pending.roomId === roomId) { main.pending.key = key; return true; }
    const my = ++main.seq;
    // うまくいかなかったとき、これがまだ最新の入れ替えなら、ここで取り直しを予約する。呼び出し側（showMain）に任せると、
    // 同じ部屋へ 2 回目の showMain が来て「入れ替え中」として戻った後でこの接続が失敗したときに、誰も取り直さず黒のままになる
    // （1 回目の showMain は、もう最新でないので結果を捨てる。2026-12-06 の点検）
    const failed = () => { if (main.seq === my) scheduleRetry(); return false; };
    if (main.pending) { const p = main.pending; main.pending = null; await p.close(); }
    const entry = openInput(label, roomId, conn, { onFrame: onMainFrame, onLost: onMainLost });
    entry.key = key;
    main.pending = entry;
    const ok = await entry.ready;
    if (!ok) {
      if (main.pending === entry) main.pending = null;
      await entry.close();
      // 切り替えられなかった: 前の映像は外す（内容が替わっていれば、前の内容の絵は残さない。同じ内容の取り直しなら残る）
      if (main.seq === my) { const c = main.current; main.current = null; main.shownKey = entry.key; if (c) await c.close(); }
      return failed();
    }
    if (main.seq !== my || main.pending !== entry) { await entry.close(); return failed(); }
    const until = now() + swapGraceMs;
    while (!entry.hasVideo && main.seq === my && main.pending === entry && (hold || now() < until)) await sleep(20);
    if (main.seq !== my || main.pending !== entry) { await entry.close(); return failed(); }
    const prev = main.current;
    main.current = entry;
    main.pending = null;
    main.shownKey = entry.key;
    stat.switches += 1;
    log(`主の映像: ${label}${entry.hasVideo ? `（${entry.size}）` : '（映像なし）'}`);
    if (entry.hasVideo) compose(entry.lastAt);
    if (prev) await prev.close();
    return true;
  }

  async function clearMain() {
    main.seq += 1;
    main.showSeq += 1;
    clearTimeout(main.retryTimer);
    main.retryMs = 0;
    main.key = null;
    main.shownKey = null;
    clearError('主の映像: ');
    const p = main.pending;
    const c = main.current;
    main.pending = null;
    main.current = null;
    // 2 つを並べて閉じる（片方の切断が返らなくても、もう片方を待たせない）
    await Promise.all([p ? p.close() : null, c ? c.close() : null]);
  }

  function scheduleRetry() {
    clearTimeout(main.retryTimer);
    if (stopped || wantKey() === null) return;
    main.retryMs = Math.min(main.retryMs ? main.retryMs * 2 : retryMinMs, retryMaxMs);
    main.retryTimer = setTimeout(() => syncMain(true), main.retryMs);
  }

  function syncMain(force = false) {
    if (stopped) return;
    const key = wantKey();
    if (key === null) { if (main.key !== null || main.current || main.pending) clearMain(); return; }
    if (key !== main.key || force) showMain(key);
  }

  // 主の映像（演目の映像）を取り直す
  async function showMain(key) {
    const my = ++main.showSeq;
    clearTimeout(main.retryTimer);
    main.key = key;
    const program = scene.program;
    try {
      const t = await source.fetchViewToken({ programId: program.id });
      if (my !== main.showSeq) return;
      const ok = await show(`演目「${program.title}」`, `${t.url}|${t.room}`, t, { key });
      if (my !== main.showSeq) return;
      if (ok === false) return; // 取り直しは show() が予約している
      main.retryMs = 0;
      clearError('主の映像: ');
    } catch (e) {
      if (my !== main.showSeq) return;
      stat.lastError = `主の映像: ${e.code || e.message}`;
      log(`主の映像を取れません（${e.code || e.message}）`);
      scheduleRetry();
    }
  }

  // ---------- 演者映像（演者 PIP・カメラ割込みで共用する 1 本） ----------
  const cam = { input: null, key: null, seq: 0, retryTimer: null, retryMs: 0, cutShown: false };
  // 演者 PIP を出すか（トラックで「使う」・いまの演目で表示 ON・割込み中でない）
  const pipShown = () => !!scene && !!scene.camera && !!scene.program && !!scene.camera.pipEnabled && !!scene.program.cameraPipVisible && !cutOn();
  function wantCam() {
    if (!scene || !scene.camera) return null;
    const c = scene.camera;
    // あらかじめ受けておく: 演者 PIP かカメラ割込みを「使う」トラックなら、出していない間もつないでおく
    const use = cameraStandby ? (c.pipEnabled || c.cutEnabled) : (pipShown() || cutOn());
    return use ? cameraKey(c) : null;
  }
  const camFrame = () => (cam.input && cam.input.hasVideo ? cam.input.latest : null);
  // 割込みで演者映像が出ているか（割込み中でも、演者映像が届くまでは演目の映像のまま。14 §7）。出していた演者映像が
  // 途切れて、最後の絵を出している間も「出ている」（09 §7.17）
  const cutShown = () => cutOn() && (!!camFrame() || cutKept());
  // 演者 PIP の絵（切り抜いて縮めたもの）。演者映像の 1 枚が届いたとき・位置や切り抜きが変わったときに作っておき、出力を作る
  // ときは写すだけにする（縮める処理が重い。主の映像の 1 枚が届いてから送り出すまでの時間に、これを入れない）
  const pipPatch = { frame: null, rect: null };
  const pp = { busy: false, dirty: false, back: null }; // 別スレッドでの計算の進み具合（裏の絵に作って、できたら入れ替える）
  const mainSlow = () => { const m = main.current; return !m || !m.hasVideo || now() - m.lastAt > MAIN_SLOW_MS; };
  function updatePipPatch() {
    const p = camFrame();
    const r = p && pipShown() ? cameraPipRect(scene.camera.pip, scene.camera.crop, frame16x9, p.width, p.height) : null;
    if (!r) { pipPatch.rect = null; return; }
    if (!scaler) {
      if (!pipPatch.frame || pipPatch.frame.width !== r.dst.w || pipPatch.frame.height !== r.dst.h) pipPatch.frame = createFrame(r.dst.w, r.dst.h);
      blit(pipPatch.frame, p, { x: 0, y: 0, w: r.dst.w, h: r.dst.h }, r.src);
      pipPatch.rect = r.dst;
      return;
    }
    if (pp.busy) { pp.dirty = true; return; } // 前の計算が終わったら、そのときの最新の絵でやり直す
    pp.busy = true;
    if (!pp.back || pp.back.width !== r.dst.w || pp.back.height !== r.dst.h) pp.back = scaler.createFrame(r.dst.w, r.dst.h);
    const back = pp.back;
    scaler.scale(`pip-${mixId}`, p, r.src, back, { x: 0, y: 0, w: r.dst.w, h: r.dst.h }).then(() => {
      pp.busy = false;
      if (stopped) return;
      const old = pipPatch.frame;
      pp.back = old && old !== back && old.width === back.width && old.height === back.height ? old : null;
      pipPatch.frame = back;
      pipPatch.rect = pipShown() ? r.dst : null;
      if (!cutOn() && pipShown() && mainSlow()) compose(0); // 主の映像が止まっている間は、演者 PIP の絵で出力を進める
      if (pp.dirty) { pp.dirty = false; updatePipPatch(); }
    }).catch(() => { pp.busy = false; });
  }
  function onCamFrame(inp) {
    if (inp !== cam.input) return;
    if (cutOn()) { // 割込み中は、演者映像が主の映像
      if (scaler && needsFit(inp)) requestFit(inp, inp.lastAt);
      else compose(inp.lastAt);
      return;
    }
    if (!pipShown()) return; // 受けているだけ（出していない）: 出力は進めない
    updatePipPatch();
    if (!scaler && mainSlow()) compose(0); // 別スレッドで計算するときは、できあがったときに出す
  }
  async function closeCam() {
    cam.seq += 1;
    clearTimeout(cam.retryTimer);
    cam.key = null;
    const i = cam.input;
    cam.input = null;
    if (i) await i.close();
  }
  function scheduleCamRetry() {
    clearTimeout(cam.retryTimer);
    if (stopped) return;
    cam.retryMs = Math.min(cam.retryMs ? cam.retryMs * 2 : retryMinMs, retryMaxMs);
    cam.retryTimer = setTimeout(() => syncCam(true), cam.retryMs);
  }
  // 演者映像の入力が切れた: それがいまの入力なら、取り直す。「どの回の syncCam が開いた入力か」は条件にしない（映像なしで
  // 待機している間に取り直しを頼まれると、回の番号だけが進んで同じ入力を使い続ける。前はそこで切れると、取り直しが掛からな
  // かった。2026-12-06 の点検）
  const onCamLost = (inp) => { if (inp === cam.input) scheduleCamRetry(); };
  /** 演者映像を、いまの画面の状態に合わせる。投げない（呼び出し側は待たないので、失敗は記録して終わる） */
  function syncCam(force = false) {
    return syncCamNow(force).catch((e) => {
      stat.lastError = `演者映像: ${(e && (e.code || e.message)) || e}`;
      log(`演者映像を合わせられません（${(e && e.message) || e}）`);
    });
  }
  async function syncCamNow(force) {
    if (stopped) return;
    const key = wantCam();
    if (key === null) { clearError('演者映像: '); if (cam.key !== null || cam.input) await closeCam(); return; }
    if (key === cam.key && !force && cam.input && !cam.input.lost) return;
    if (key === cam.key && force && cam.input && !cam.input.lost && cam.input.hasVideo) return; // 映像が出ているなら取り直さない
    const my = ++cam.seq;
    clearTimeout(cam.retryTimer);
    cam.key = key;
    try {
      const t = await source.fetchViewToken({ trackId: scene.trackId, kind: 'camera' });
      if (my !== cam.seq) return;
      const roomId = `${t.url}|${t.room}`;
      if (cam.input && cam.input.roomId === roomId && !cam.input.lost) { clearError('演者映像: '); return; }
      const old = cam.input;
      cam.input = openInput('演者映像', roomId, t, { onFrame: onCamFrame, onLost: onCamLost });
      if (old) old.close();
      if (await cam.input.ready) { cam.retryMs = 0; clearError('演者映像: '); }
    } catch (e) {
      if (my !== cam.seq) return;
      stat.lastError = `演者映像: ${e.code || e.message}`;
      scheduleCamRetry();
    }
  }

  // ---------- 外部 PIP ----------
  // buf・bufUrl: LT から取った画像（URL ごと。URL に版が入っているので、中身が替われば URL も替わる）。大きさだけの変更
  // （大きさを動かす操作）では、取り直さずに、これを復号し直す。retryTimer: 取れなかったときの取り直し
  const ovl = { key: null, image: null, rect: null, seq: 0, buf: null, bufUrl: null, retryTimer: null, retryMs: 0 };
  /** 外部 PIP を、いまの画面の状態に合わせる。投げない（呼び出し側は待たない） */
  function syncOverlay() {
    return syncOverlayNow().catch((e) => {
      stat.lastError = `外部 PIP: ${(e && e.message) || e}`;
      log(`外部 PIP を合わせられません（${(e && e.message) || e}）`);
    });
  }
  async function syncOverlayNow() {
    clearTimeout(ovl.retryTimer);
    if (stopped) return;
    const o = scene && scene.overlay;
    const show = !!(o && o.hasImage && o.imageUrl && scene.program && scene.program.overlayVisible);
    const rect = show ? overlayRect(o, frame16x9) : null;
    if (!rect) { ovl.seq += 1; ovl.key = null; ovl.image = null; ovl.rect = null; ovl.retryMs = 0; clearError('外部 PIP: '); return; }
    const key = `${o.imageUrl}|${rect.w}x${rect.h}`;
    ovl.rect = rect; // 位置だけの変更は、画像を取り直さない
    if (key === ovl.key) return;
    const my = ++ovl.seq;
    ovl.key = key;
    try {
      let buf = ovl.bufUrl === o.imageUrl ? ovl.buf : null;
      if (!buf) {
        buf = await source.fetchImage(o.imageUrl);
        if (my === ovl.seq) { ovl.buf = buf; ovl.bufUrl = o.imageUrl; }
      }
      const image = await decodeOverlay(buf, rect.w, rect.h);
      if (my === ovl.seq) { ovl.image = image; ovl.retryMs = 0; clearError('外部 PIP: '); kick(); }
    } catch (e) {
      if (my !== ovl.seq) return;
      ovl.key = null;
      ovl.image = null;
      ovl.buf = null; // 壊れた画像を持ち続けて、同じ失敗を繰り返さない
      ovl.bufUrl = null;
      stat.lastError = `外部 PIP: ${e.message}`;
      log(`外部 PIP の画像を取れません（${e.message}）`);
      // 間をあけて取り直す（前は、次に画面の状態が変わるまで外部 PIP が出ないままだった。2026-12-06 の点検）
      ovl.retryMs = Math.min(ovl.retryMs ? ovl.retryMs * 2 : retryMinMs, retryMaxMs);
      ovl.retryTimer = setTimeout(syncOverlay, ovl.retryMs);
    }
  }

  // ---------- 重ねて出す ----------
  // 画面の状態が変わった（PIP の位置・表示の切替など）: 主の映像が止まっていても、すぐ 1 枚出す
  // 出力の大きさに合わせた主の映像。1080p でない映像（ウィンドウの画面共有・720p のカメラなど）は、縦横比を保って中央に置く。
  // 拡大・縮小は重いので、その映像の新しい 1 枚が届いたときだけ行い、結果を使い回す（演者 PIP の絵で出力を進めるたびにやり直さない）
  const fit = { key: '', frame: null };
  function fitted(inp) {
    const m = inp.latest;
    if (m.width === W && m.height === H) return m;
    const key = `${inp.n}:${inp.version}`;
    if (fit.key !== key) {
      if (!fit.frame) fit.frame = createFrame(W, H);
      fillBlack(fit.frame);
      blit(fit.frame, m, containRect(m.width, m.height, W, H));
      fit.key = key;
    }
    return fit.frame;
  }

  // 別スレッドで合わせる場合（scaler あり）: 裏の絵に作って、できたら表と入れ替えてから出す。計算中に次の絵が届いたら、
  // 終わってから最新の 1 枚でやり直す（溜めない）
  // staleN: 合わせ済みの絵が古くなった入力（割込みの間に届いた絵を合わせていない。onMainFrame）。その入力の最新の絵で
  // 合わせ始めたら消す
  const fitJob = { front: null, frontN: 0, back: null, busy: false, dirty: null, staleN: 0 };
  const needsFit = (inp) => !!inp.latest && !(inp.latest.width === W && inp.latest.height === H);
  function requestFit(inp, arrivedAt) {
    if (fitJob.busy) { fitJob.dirty = { inp, arrivedAt }; return; }
    if (fitJob.staleN === inp.n) fitJob.staleN = 0; // ここから先は、この入力の最新の絵で合わせる
    const m = inp.latest;
    fitJob.busy = true;
    if (!fitJob.back) fitJob.back = scaler.createFrame(W, H);
    const back = fitJob.back;
    fillBlack(back);
    const n = inp.n;
    scaler.scale(`main-${mixId}`, m, null, back, containRect(m.width, m.height, W, H)).then(() => {
      fitJob.busy = false;
      if (stopped) return;
      fitJob.back = fitJob.front;
      fitJob.front = back;
      fitJob.frontN = n;
      const d = fitJob.dirty;
      fitJob.dirty = null;
      compose(arrivedAt);
      if (d && !d.inp.closed && d.inp.latest) requestFit(d.inp, d.arrivedAt);
    }).catch(() => { fitJob.busy = false; });
  }

  let kickTimer = null;
  function kick() {
    clearTimeout(kickTimer);
    kickTimer = setTimeout(() => compose(0), Math.max(0, minGap - (now() - lastComposeAt)) + 1);
  }
  function compose(arrivedAt = 0) {
    if (stopped) return;
    const t0 = now();
    // 出力の fps を超える分は、すぐには出さない（60fps の入力・主の映像と演者 PIP が続けて届いたとき）。ただし捨てずに、
    // 出せる時刻になったら、そのときの最新の絵で 1 枚出す。回線越しの映像は届く間隔がゆれる（33 ms のはずが 20〜45 ms）ので、
    // 早く届いた分を捨てると、30 fps の入力から 25〜27 fps しか出なかった（2026-12-06 本番の合成サーバで見つけた）。
    if (t0 - lastComposeAt < minGap) { stat.deferred += 1; kick(); return; }
    const cf = camFrame();
    const cutWant = cutOn();
    // 覚えている絵のうち、内容が変わったものを捨てる（09 §7.17）: 演目・入力ソースが入れ替わった・発表者が止めた／
    // 割込みを解除した・割込みのカメラが替わった・カメラ入力を自分で止めた（演者映像が外れてから。14 §7.1）
    if (keep.main.raw && (keep.main.key !== main.shownKey || programStopped())) keep.main.raw = null;
    if (keep.cut.raw && (!cutWant || keep.cut.key !== camSourceKey(scene.camera) || (camStopped() && !cf))) keep.cut.raw = null;
    // 割込みで演者映像を出す: 届いている、または、出していたのが途切れた（最後の絵を出す）
    const cutNow = cutWant && (!!cf || !!keep.cut.raw);
    if (cutNow !== cam.cutShown) {
      cam.cutShown = cutNow;
      stat.switches += 1;
      log(cutNow ? `カメラ割込み: 演者映像へ入れ替えました（${cam.input ? cam.input.size : ''}）` : 'カメラ割込み: 演目の映像へ戻しました');
    }
    const kind = cutNow ? 'cut' : 'main';
    const mainInp = cutNow ? (cf ? cam.input : null) : (main.current && main.current.hasVideo ? main.current : null);
    const m = mainInp ? mainInp.latest : null;
    // 1080p でない主の映像（別スレッドで合わせる場合）: 合わせた絵がまだ無ければ、いまは出さない（前の絵のまま。黒をはさまない）
    let base = m;
    if (m && needsFit(mainInp)) {
      if (!scaler) base = fitted(mainInp);
      else if (fitJob.front && fitJob.frontN === mainInp.n && fitJob.staleN !== mainInp.n) base = fitJob.front;
      else { requestFit(mainInp, arrivedAt); return; }
    }
    if (m) {
      // 生の絵を出す: 最後の絵として覚える（指すだけ）。止めた絵を出していたなら、手放す
      if (cutNow) { keep.cut.raw = m; keep.cut.key = camSourceKey(scene.camera); } else rememberMain(m);
      if (still.kind) endStill(still.kind !== kind ? '' : (cutNow ? 'カメラ割込み: 演者映像が戻りました' : '主の映像が戻りました'));
    } else if (keep[kind].raw) {
      base = stillBase(kind); // 途切れた（内容は変わっていない）: 最後の絵を出し続ける
    } else if (still.kind) {
      endStill('止めた絵を消しました（内容が変わった・発表者が配信を止めた）');
    }
    lastComposeAt = t0;
    // 演者 PIP・外部 PIP は、主の絵（生の絵・止めた絵）があるときに重ねる（黒の上には重ねない。今までどおり）
    const pipDraw = !cutNow && !!base && !!cf && pipShown() && !!pipPatch.rect;
    const ovlDraw = !!ovl.image && !!ovl.rect && !!base;
    let out;
    if (base && !pipDraw && !ovlDraw && canDirect && encoder.direct() && base.data.length === pool[0].data.length) {
      // 何も重ねない 1 枚（PIP も外部 PIP も無い画面・割込みの絵）: 写さずに、主の絵の入れ物をそのまま符号化へ渡す
      // （2026-12-07。16 §13.7。1 枚 3 MB の複写を 1 回減らす）。渡す先が、戻るまでに使い終える（共有メモリへ書き終える）とき
      // だけ（encoder.direct()）。パイプで渡すときは、前のとおり写す。主の絵（受けた絵・合わせた絵・止めた絵）には、書き込まない
      out = base;
      stat.direct += 1;
    } else {
      out = pool[poolAt];
      poolAt = (poolAt + 1) % pool.length;
      if (!base) fillBlack(out);
      else copyFrame(out, base);
      if (pipDraw) blit(out, pipPatch.frame, pipPatch.rect);
      if (ovlDraw) blendOverlay(out, ovl.image, ovl.rect.x, ovl.rect.y);
    }
    if (onCompose) onCompose(out, t0);
    encoder.capture(out.data);
    const dt = now() - t0;
    stat.frames += 1;
    stat.window.frames += 1;
    stat.composeMsSum += dt;
    if (dt > stat.composeMsMax) stat.composeMsMax = dt;
    stat.interval.frames += 1;
    stat.interval.composeMsSum += dt;
    if (dt > stat.interval.composeMsMax) stat.interval.composeMsMax = dt;
    if (arrivedAt) {
      const age = t0 - arrivedAt + dt; // 受けてから送り出すまで（この処理の中で足した時間）
      stat.ageMsSum += age;
      stat.ageCount += 1;
      if (age > stat.ageMsMax) stat.ageMsMax = age;
    }
  }

  return {
    async start() {
      encoder.start();
      idleTimer = setInterval(() => { if (now() - lastComposeAt >= IDLE_MS) compose(0); }, 100);
    },
    /** 画面の状態（director.mjs の scene。null＝何も映さない）。refresh: 同じでも主の映像を取り直す */
    setScene(next, { refresh = false } = {}) {
      scene = next;
      // 取り直しは、映像が出ていないとき・NanoKVM の行き先が変わりうるときだけ意味がある（同じ部屋なら何もしない）
      syncMain(refresh);
      syncCam(refresh);
      syncOverlay();
      updatePipPatch(); // 位置・切り抜き・表示が変わった: いまの演者映像で作り直す（出していなければ消す）
      kick();
    },
    async stop() {
      stopped = true;
      clearInterval(idleTimer);
      clearTimeout(kickTimer);
      clearTimeout(ovl.retryTimer);
      // 覚えている絵・止めた絵を手放す
      keep.main.raw = null;
      keep.cut.raw = null;
      endStill('');
      // 符号化と入力を並べて止める。前は 入力 → 符号化 の順に待っていたので、入力の切断が返らないと符号化の子プロセスが
      // 送出の部屋に残り、止める処理も終わらなかった（2026-12-06 の点検）。入力を閉じる待ちには上限がある（inputCloseMs）
      const [enc] = await Promise.allSettled([(async () => encoder.stop())(), clearMain(), closeCam()]);
      // 拡大・縮小の部品（全トラックで共有）に置いた、この合成の元の絵の入れ物を手放す
      if (scaler && scaler.release) {
        scaler.release(`main-${mixId}`);
        scaler.release(`pip-${mixId}`);
      }
      if (enc.status === 'rejected') throw enc.reason;
    },
    stats() {
      const t = now();
      const w = stat.window;
      if (t - w.at >= 1000) { w.fps = (w.frames * 1000) / (t - w.at); w.at = t; w.frames = 0; }
      const inputOf = (i) => (i ? { label: i.label, size: i.size, frames: i.frames, skipped: i.skipped, video: i.hasVideo, lastMsAgo: i.lastAt ? Math.round(t - i.lastAt) : null } : null);
      return {
        upSec: Math.round((Date.now() - stat.startedAt) / 1000),
        output: { width: W, height: H, fps: Math.round(w.fps * 10) / 10, frames: stat.frames },
        composeMs: { avg: stat.frames ? +(stat.composeMsSum / stat.frames).toFixed(2) : 0, max: +stat.composeMsMax.toFixed(2) },
        holdMs: { avg: stat.ageCount ? +(stat.ageMsSum / stat.ageCount).toFixed(2) : 0, max: +stat.ageMsMax.toFixed(2) },
        main: cutShown() ? { ...inputOf(cam.input), label: 'カメラ割込み' } : inputOf(main.current), pending: inputOf(main.pending), cut: cutOn(),
        program: inputOf(main.current), cameraPip: inputOf(cam.input), pipShown: pipShown(), cameraStandby, overlay: ovl.image ? { ...ovl.rect } : null,
        // transport: 符号化のプロセスへの絵の渡し方（shm＝共有メモリ／pipe）。directFrames: 写さずに渡した枚数（16 §13.7）
        ...(() => { const e = encoder.stats(); return { outputs: e.outputs, encoder: { mode: e.mode, dropped: e.dropped, restarts: e.restarts, transport: e.transport || null } }; })(),
        directFrames: stat.direct,
        switches: stat.switches, inputLost: stat.inputLost, lastError: stat.lastError, deferred: stat.deferred,
        // 映像が途切れて、最後の絵を出しているか（09 §7.17）。heldKind: main＝演目の映像／cut＝割込みの演者映像
        held: !!still.kind, heldKind: still.kind, heldSize: still.raw ? `${still.raw.width}x${still.raw.height}` : null, heldCopies: stat.stillCopies,
        rewrites: rw.count, lastRewrite: rw.last,
        memMb: Math.round(process.memoryUsage().rss / 1048576),
      };
    },
    /**
     * 前に呼んでからの分の、出した枚数と、重ねる時間の平均・最大（1 分ごとの記録用。呼ぶと数え直す）。stats() の composeMs は
     * 起動からの通算なので、はじめの頃の大きな値がずっと残る（いまの様子が分からない。2026-12-06 の点検）
     */
    intervalStats() {
      const i = stat.interval;
      const out = { frames: i.frames, composeMs: { avg: i.frames ? +(i.composeMsSum / i.frames).toFixed(2) : 0, max: +i.composeMsMax.toFixed(2) } };
      stat.interval = { frames: 0, composeMsSum: 0, composeMsMax: 0 };
      return out;
    },
    /** 自己診断用: 計測の最大値を消す */
    resetPeaks() { stat.composeMsMax = 0; stat.ageMsMax = 0; stat.composeMsSum = 0; stat.ageMsSum = 0; stat.ageCount = 0; stat.frames = 0; },
  };
}
