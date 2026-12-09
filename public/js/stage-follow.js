// ステージ画面（会場モニター・コメント表示・オーバーレイ編集）のオンエアへの追従。
// 仕様: doc/v2/06_api_realtime.md §4（v1 の stage:update / room:join を v2 のトラック・演目へ）
//
//   トラック指定（/t/{t}/{e}/tr/{track}/…）: track:join → オンエア中の演目へ program:join。track:on-air で付け替える。
//   演目指定（/t/{t}/{e}/p/{program}/…）: その演目へ program:join。参加 QR・PIP のため、演目のトラックにも
//     track:join する（オンエアには追従しない。v1 の演目固定の画面と同じ見え方）。
//   どちらも event:join（演目の変化・配信状態）。Socket のルームは接続ごとなので、再接続のたびに入り直す。
//   接続の世代（gen）: つなぎ直すたびに進める。古い接続の応答・応答なし（TIMEOUT）では「見られません」にしない
//   （切断で応答が消えても、入り直せば戻る。見られないとするのは、いまの接続での拒否・削除だけ）。
//   演目指定の画面は、入り直すときに演目のいまのトラックを取り直す（ほかのトラックへ移されていても付いていく）。
//
// 入る途中の知らせの扱い: サーバはルームに入れてから状態を読んで応答する。そのため応答より先に、より新しい
// 知らせ（track:on-air・program:update・コメント）が届くことがある。追従では、入っている途中に届いた
// オンエア・演目の知らせを応答より優先する。コメントは、切替の開始（onSwitch）から画面が受け取り、
// 入室の応答（onProgram の join.comments）とまとめる（取りこぼさない）。
//
// 画面ごとの描画は handlers で受ける（どれも省略可）:
//   onReady(detail)                    大会の中身（GET /api/t/{t}/e/{e}）を取った
//   onTrack(track)                     トラックの状態（qr・overlay）。入り直したときも
//   onSwitch(programId|null)           表示する演目が替わり始めた（この時点から、その演目のコメントを受ける）
//   onProgram(program|null, join|null) 演目の情報がそろった（null＝待機）。join は program:join の応答（コメント・投影）
//   onProgramUpdate(program)           同じ演目の情報が変わった（題名・受付・入力ソース・PIP の表示）
//   onLive({live, startedAt})          表示中の演目の配信状態
//   onQr({visible, url}) / onOverlay(overlay) / onOverlayVisible(visible)
//   onViewerVideo(viewerVideo)         一般参加者への映像の公開（実効の値）が変わった（07 §17。入室の値は onTrack の track.viewerVideo）
//   onCamera(camera)                   演者映像の状態（camera:update。入室の値は onTrack の track.camera。14 §12）
//   onCameraLive(live)                 演者映像の配信の状態だけが変わった
//   onCameraPipVisible(visible)        表示中の演目の演者 PIP の表示（入室・切替のときは演目の cameraPipVisible）
//   onCompose(active)                  サーバ合成の入り切り（完成映像を受けるか、端末で重ねるか。入室の値は onTrack の track.compose。16 §7.1）
//   onOnAir(program|null)              演目指定の画面で、トラックのオンエアがほかの演目（null＝待機）に替わった。画面は switchTo で移れる
//                                      （演目ページはオンエアに付いていく。09 §2.9。会場の機器の演目固定の画面は使わない）
//   onGone(message)                    見られなくなった（削除・権限）
//
// switchTo(program): 演目指定の画面を、ほかの演目へ移す（入り直しもその演目で。URL は画面が替える）
import { ask, connectSocket, loadEvent } from './common.js';

// opts.joinProgram=false: 演目のルームに入らない（コメントが要らない画面。オーバーレイ編集）
export function followStage(ctx, h = {}, { socket: given = null, joinProgram = true } = {}) {
  const call = (name, ...args) => { if (typeof h[name] === 'function') h[name](...args); };
  const state = {
    eventId: null, trackId: null, followOnAir: !!ctx.track, programId: null, program: null, detail: null, socket: null,
    seq: 0, gone: false, gen: 0, retryTimer: null,
    joiningTrack: false, // track:join の応答を待っている（この間のオンエアの知らせは latestOnAir に置く）
    latestOnAir: undefined,
    latestProgram: null, // program:join の応答を待っている間に届いた program:update
    trackJoins: 0, // 応答を待っている track:join の数
    latestCompose: undefined, // track:join の応答を待っている間に届いた track:compose（応答より新しい）
  };

  function gone(message) {
    if (state.gone) return;
    state.gone = true;
    clearTimeout(state.retryTimer);
    call('onGone', message);
  }

  // 応答が無かった（切断で応答が消えた・サーバが重い）: つながっていれば少し待って入り直す。切れていれば、つながり直したときに入る
  function retryLater(gen) {
    clearTimeout(state.retryTimer);
    state.retryTimer = setTimeout(() => {
      if (gen === state.gen && !state.gone && state.socket && state.socket.connected) join();
    }, 3000);
  }
  const isTimeout = (r) => !!(r && r.error && r.error.code === 'TIMEOUT');
  // 確定的な拒否（権限・削除など）。これ以外（INTERNAL・RATE_LIMITED・応答なし）は一時的な失敗として、間をあけて入り直す
  // （DB の瞬断・再起動の直後に当たっても、会場の画面が止まったままにならないように。2026-12-01 の点検）
  const FINAL = new Set(['FORBIDDEN', 'NOT_FOUND', 'UNAUTHENTICATED', 'MEMBERSHIP_PENDING', 'TENANT_SUSPENDED', 'VALIDATION_ERROR']);
  const isTransient = (r) => !!(r && r.error && !FINAL.has(r.error.code));

  // 表示する演目を替える（同じ演目なら情報の更新だけ。force なら入り直す）
  async function show(program, { force = false } = {}) {
    const s = state.socket;
    const id = program ? program.id : null;
    if (!force && id === state.programId) {
      if (program && program.title !== undefined) {
        state.program = program;
        call('onProgramUpdate', program);
      }
      return;
    }
    const my = ++state.seq;
    if (joinProgram && state.programId && state.programId !== id) ask(s, 'program:leave', { programId: state.programId });
    state.programId = id;
    state.program = program && program.title !== undefined ? program : null;
    state.latestProgram = null;
    call('onSwitch', id);
    if (!id) {
      call('onProgram', null, null);
      return;
    }
    if (!joinProgram) {
      call('onProgram', state.program || { id }, null);
      return;
    }
    const gen = state.gen;
    const r = await ask(s, 'program:join', { programId: id });
    if (my !== state.seq || gen !== state.gen) return; // 切替が続いた・つなぎ直したときは古い応答を捨てる
    if (isTimeout(r) || isTransient(r)) { retryLater(gen); return; }
    if (r.error) {
      if (ctx.program) gone('この演目は見られません');
      else call('onProgram', null, null);
      return;
    }
    // 応答を待つ間に届いた演目の更新のほうが新しい
    const latest = state.latestProgram && state.latestProgram.id === id ? state.latestProgram : null;
    state.program = latest || r.program;
    state.latestProgram = null;
    call('onProgram', state.program, r);
  }

  async function joinTrack(gen = state.gen) {
    // サーバはルームに入れてから状態を読むので、応答より先に、より新しい track:compose が届くことがある。
    // 応答（onTrack）の後に当てる（2026-12-06 の点検: 古い応答で上書きして、次の入り切りまで端末合成のままになりえた）
    state.trackJoins += 1;
    state.latestCompose = undefined;
    let r;
    try {
      r = await ask(state.socket, 'track:join', { trackId: state.trackId });
    } finally {
      state.trackJoins -= 1;
    }
    const compose = state.latestCompose;
    if (!state.trackJoins) state.latestCompose = undefined;
    if (gen !== state.gen) return null; // 古い接続の応答
    if (isTimeout(r) || isTransient(r)) {
      if (compose !== undefined) call('onCompose', compose); // 応答は無かったが、知らせは届いている
      retryLater(gen);
      return null;
    }
    if (r.error) { gone('このトラックは見られません'); return null; }
    call('onTrack', r.track);
    if (compose !== undefined) call('onCompose', compose);
    return r;
  }

  async function join() {
    const s = state.socket;
    const gen = ++state.gen;
    clearTimeout(state.retryTimer);
    state.joiningTrack = true;
    state.latestOnAir = undefined;
    let target;
    try {
      const e = await ask(s, 'event:join', { eventId: state.eventId });
      if (gen !== state.gen || state.gone) return;
      if (isTimeout(e) || isTransient(e)) { retryLater(gen); return; }
      if (!state.followOnAir) {
        // 演目指定: 演目のいまのトラック（ほかのトラックへ移されていても付いていく）。switchTo で移っていれば、その演目
        try {
          const d = await loadEvent(ctx);
          const p = d.programs.find((x) => x.id === (state.programId || ctx.program));
          if (!p) { gone('この演目は削除されました'); return; }
          state.trackId = p.trackId;
        } catch (err) {
          if (err.status === 404) { gone('大会が見つかりません'); return; }
          // 一時的な失敗: いまのトラックのまま入る
        }
        if (gen !== state.gen || state.gone) return;
      }
      const r = await joinTrack(gen);
      if (!r) return;
      if (state.followOnAir) target = state.latestOnAir !== undefined ? state.latestOnAir : r.onAir;
      else target = { id: state.programId || ctx.program };
    } finally {
      state.joiningTrack = false;
    }
    await show(target, { force: true });
  }

  function bind(s) {
    s.on('connect', () => { join(); });
    s.on('track:on-air', (x) => {
      if (!x || x.trackId !== state.trackId) return;
      if (state.joiningTrack) { // join() が入り終えてから、最新のものへ入る
        if (state.followOnAir) state.latestOnAir = x.program || null;
        return;
      }
      if (state.followOnAir) show(x.program || null);
      else if (x.program && x.program.id === state.programId) {
        show(x.program); // 入力ソースの変更の送り直し
        call('onOnAir', x.program); // 開いている演目に戻った（確かめる知らせを消す）
      } else call('onOnAir', x.program || null); // 演目指定: ほかの演目（待機）に替わった。移るかは画面が決める
    });
    s.on('program:update', (p) => {
      if (!p || p.id !== state.programId) return;
      state.latestProgram = p;
      state.program = p;
      call('onProgramUpdate', p);
      // 演目指定で、演目が別のトラックへ移ったら、そのトラックの QR・PIP に付いていく
      if (!state.followOnAir && p.trackId && p.trackId !== state.trackId) {
        state.trackId = p.trackId;
        joinTrack();
      }
    });
    s.on('program:removed', ({ programId }) => {
      if (programId !== state.programId) return;
      if (state.followOnAir) show(null);
      else gone('この演目は削除されました');
    });
    s.on('live:status', (x) => { if (x && x.programId === state.programId) call('onLive', x); });
    s.on('track:qr', (x) => { if (x && x.trackId === state.trackId) call('onQr', x); });
    s.on('track:viewer-video', (x) => { if (x && x.trackId === state.trackId) call('onViewerVideo', !!x.viewerVideo); });
    s.on('overlay:update', (x) => { if (x && x.trackId === state.trackId) call('onOverlay', x); });
    s.on('overlay:visible', (x) => { if (x && x.programId === state.programId) call('onOverlayVisible', !!x.visible); });
    s.on('camera:update', (x) => { if (x && x.trackId === state.trackId) call('onCamera', x); });
    s.on('camera:live', (x) => { if (x && x.trackId === state.trackId) call('onCameraLive', !!x.live, !!x.stopped); });
    s.on('camera:pip-visible', (x) => { if (x && x.programId === state.programId) call('onCameraPipVisible', !!x.visible); });
    // サーバ合成の入り切り（16 §7.1。入室の値は onTrack の track.compose）
    s.on('track:compose', (x) => {
      if (!x || x.trackId !== state.trackId) return;
      if (state.trackJoins) state.latestCompose = !!x.active; // 入っている途中: 応答の後に当てる（joinTrack）
      else call('onCompose', !!x.active);
    });
    s.on('room:left', () => gone('この大会は見られなくなりました'));
    s.on('event:removed', () => gone('この大会は削除されました'));
  }

  async function start() {
    let detail;
    // 最初の読み込み: 無い・見られない・ログインが切れた（401・403・404）は止める。通信の失敗・サーバの一時的な失敗は、
    // 間をあけて読み直す（2 秒から倍にして最長 30 秒おき。会場の画面が「読み込めません」のまま止まらないように）
    for (let wait = 2000; ; wait = Math.min(wait * 2, 30000)) {
      try {
        detail = await loadEvent(ctx);
        break;
      } catch (e) {
        if ([401, 403, 404].includes(e.status)) {
          gone(e.status === 404 ? '大会が見つかりません' : '大会を読み込めません');
          return state;
        }
        await new Promise((r) => setTimeout(r, wait + Math.random() * 1000));
      }
    }
    state.detail = detail;
    state.eventId = detail.event.id;
    if (ctx.track) {
      const t = detail.tracks.find((x) => x.slug === ctx.track);
      if (!t) { gone('トラックが見つかりません'); return state; }
      state.trackId = t.id;
    } else {
      const p = detail.programs.find((x) => x.id === ctx.program);
      if (!p) { gone('演目が見つかりません'); return state; }
      state.trackId = p.trackId;
    }
    call('onReady', detail);
    state.socket = given || connectSocket();
    bind(state.socket);
    if (state.socket.connected) join();
    return state;
  }

  /** 演目指定の画面を、ほかの演目へ移す（09 §2.9）。入っている途中なら、入り終えてから移る */
  function switchTo(program) {
    if (state.followOnAir || !program || !program.id || program.id === state.programId) return;
    show(program);
  }

  return { start, state, show, switchTo };
}
