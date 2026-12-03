'use strict';
// Stream Deck コントローラのロジック（デバイス I/O から分離・テスト可能）。
//
// 盤面（9×4=36キー。列＝1演目）:
//   行0: 演目の切替（発表順。>9 はダイヤル/◀▶でページ送り）
//   行1: その列の演目の PIP（外部 PIP オーバーレイ）表示 ON/OFF
//   行2: その列の演目のソース（画面共有 ⇔ NanoKVM）
//   行3: コメント系（一覧投影/今の一番を固定・流す/投影解除/受付開閉/QR/緊急待機）＋ページ送り
// ダイヤル6個: D0=オーバーレイX D1=Y D2=サイズ D3=コメントジョグ D4=演目ページ D5=明るさ
// 細長液晶: 現在の演目・配信状態・時計のステータスバー。
//
// 外部依存（テストで差し替え可能）は引数で注入する:
//   surface … デッキのI/O（paintKey / fillStrip / setBrightness / onInput）
//   socket  … Socket.IO（track:set-on-air / program:set-overlay-visible / program:set-source / track:set-qr と各通知）
//   api     … REST（fetch ラッパ。{ get(path), post(path, body) }）
//   ctx（pageContext）/ eventId / trackId … 会場コントロールのトラック（v2 はトラックごと）
// 認可はログイン（会場コントロール画面と同じ event.operate。v1 のコントロールキーは廃止）。

export const COLS = 9;
export const ROWS = 4;
export const NUM_KEYS = COLS * ROWS;
const CLR = {
  roomOpen: '#17263a', roomClosed: '#2a2f36', active: '#ff2d2d', live: '#d0021b',
  pipOn: '#1f7a46', pipOff: '#1b222b', srcScreen: '#213449', srcDevice: '#342a52',
  comment: '#155b57', listOn: '#1f8a4c', qrOn: '#1f8a4c', qr: '#1b222b',
  page: '#2a2f36', blank: '#0c1016', text: '#eef3f8', dim: '#9fb0c0',
};
// 行3のキー割り当て: コメント系は左下から（27-30）、参加QR=31、ページ送りは右下2個（34-35）、32-33は空き
const C = { LIST: 27, PIN: 28, FLOW: 29, CLEAR: 30, QR: 33, PAGE_PREV: 34, PAGE_NEXT: 35 };
// ダイヤルの役割（細長液晶の下段に枠で表示。物理ダイヤルの並びに対応）
const DIAL_LABELS = ['PIP X', 'PIP Y', 'PIP 大きさ', '—', 'ページ', '明るさ'];
const LIST_N = 10;        // 一覧投影の最大件数
const GEO_STEP = 1;       // ダイヤル1クリックでのオーバーレイ移動量（%）

export function createController(deps) {
  const { surface, socket, api, ctx, eventId, trackId, now = () => Date.now() } = deps;

  const state = {
    event: null,
    rooms: [],              // このトラックの演目（live / status / overlayVisible / sourceKind / sourceDeviceId 付き）
    devices: [],            // 大会に括り付けた入力デバイス（NanoKVM・オーバーレイ送出）
    activeRoomId: null,     // オンエア中の演目
    overlay: null,          // { hasImage, x, y, w, h, ... }
    qrVisible: false,
    listProjecting: false,  // 一覧投影中か（投影状態 kind==='list'）
    page: 0,                // 演目のページ（0..）
    msg: '', msgUntil: 0,          // エラー等の一時メッセージ（液晶中央）
    joinedRoomId: null,           // 一覧投影の状態同期のため入っている演目のルーム
    memos: {},                    // 運用メモ（programId → 文字列）。control:join で受け取る（運用者だけの情報）
    dialFlash: null,              // ダイヤルを回したときに、その枠へ出す一時的な値
  };

  // ---- 盤面の計算 ----
  function pageCount() { return Math.max(1, Math.ceil(state.rooms.length / COLS)); }
  function roomAtCol(col) { return state.rooms[state.page * COLS + col] || null; }

  function roomKeySpec(col) {
    const room = roomAtCol(col);
    if (!room) return { label: '', bg: CLR.blank };
    const isActive = room.id === state.activeRoomId;
    return {
      memo: state.memos[room.id] || '',   // 運用メモ（キーの上端に小さい文字で 1 行）
      label: room.title,
      sub: room.status === 'open' ? (room.live ? '● LIVE' : '受付中') : '終了',
      bg: room.status === 'open' ? CLR.roomOpen : CLR.roomClosed,
      border: isActive ? CLR.active : null,
      dot: room.live ? CLR.live : null,
    };
  }
  function pipKeySpec(col) {
    const room = roomAtCol(col);
    if (!room) return { label: '', bg: CLR.blank };
    return { label: 'PIP', sub: room.overlayVisible ? 'ON' : 'OFF', bg: room.overlayVisible ? CLR.pipOn : CLR.pipOff };
  }
  function sourceKeySpec(col) {
    const room = roomAtCol(col);
    if (!room) return { label: '', bg: CLR.blank };
    const dev = room.sourceKind === 'device';
    const devName = dev ? (deviceLabel(room.sourceDeviceId) || 'KVM') : '';
    return { top: '入力ソース', label: dev ? 'KVM' : '画面共有', sub: dev ? devName : '', bg: dev ? CLR.srcDevice : CLR.srcScreen };
  }
  function commentKeySpec(index) {
    switch (index) {
      case C.LIST: return { label: '一覧投影', sub: state.listProjecting ? 'ON' : '', bg: state.listProjecting ? CLR.listOn : CLR.comment };
      case C.PIN: return { label: '今の一番', sub: 'を固定', bg: CLR.comment };
      case C.FLOW: return { label: '今の一番', sub: 'を流す', bg: CLR.comment };
      case C.CLEAR: return { label: 'コメント一覧', sub: '投影解除', bg: CLR.comment };
      case C.QR: return { label: '参加QR', sub: state.qrVisible ? 'ON' : 'OFF', bg: state.qrVisible ? CLR.qrOn : CLR.qr };
      case C.PAGE_PREV: return { label: '◀ ページ', sub: `${state.page + 1}/${pageCount()}`, bg: CLR.page };
      case C.PAGE_NEXT: return { label: 'ページ ▶', sub: `${state.page + 1}/${pageCount()}`, bg: CLR.page };
      default: return { label: '', bg: CLR.blank };    // 32,33 は空き
    }
  }

  function specFor(index) {
    const row = Math.floor(index / COLS), col = index % COLS;
    if (row === 0) return roomKeySpec(col);
    if (row === 1) return pipKeySpec(col);
    if (row === 2) return sourceKeySpec(col);
    return commentKeySpec(index);
  }

  const lastSpec = new Array(NUM_KEYS).fill(null);
  function render() {
    for (let i = 0; i < NUM_KEYS; i++) {
      const spec = specFor(i);
      const key = JSON.stringify(spec);
      if (key === lastSpec[i]) continue;   // 変わっていないキーは描き直さない（USB 負荷・ちらつき回避）
      lastSpec[i] = key;
      try { surface.paintKey(i, spec); } catch (e) { /* 1キーの失敗で全体を止めない */ }
    }
    renderStrip();
  }
  function renderStrip() {
    const r = activeRoom();
    const d = new Date(now());
    const p2 = (n) => String(n).padStart(2, '0');
    const clock = `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
    const stateText = r ? (r.live ? '● 投影中' : '□ 投影停止') : '待機中';
    const msg = now() < state.msgUntil ? state.msg : '';
    const flash = state.dialFlash && now() < state.dialFlash.until ? { index: state.dialFlash.index, text: state.dialFlash.text } : null;
    const memo = !msg && r ? (state.memos[r.id] || '') : '';   // 投影中の演目の運用メモ（演目名の右に薄い色で）
    try { surface.fillStrip && surface.fillStrip({ title: msg || (r ? r.title : '待機中'), memo, state: stateText, live: !!(r && r.live), clock, dials: DIAL_LABELS, flash }); } catch (e) { /* 任意 */ }
  }

  function activeRoom() { return state.rooms.find((x) => x.id === state.activeRoomId) || null; }
  function deviceLabel(id) { const d = state.devices.find((x) => x.id === id); return d ? (d.name || d.code) : ''; }
  function firstNanokvm() { return state.devices.find((d) => d.kind === 'nanokvm') || null; }

  // ---- 操作（キー押下）----
  function onKeyDown(index) {
    const row = Math.floor(index / COLS), col = index % COLS;
    if (row === 0) return selectRoom(col);
    if (row === 1) return togglePip(col);
    if (row === 2) return toggleSource(col);
    return onCommentKey(index);
  }
  function selectRoom(col) {
    const room = roomAtCol(col);
    if (!room) return;
    emit('track:set-on-air', { trackId, programId: room.id });
  }
  function togglePip(col) {
    const room = roomAtCol(col);
    if (!room) return;
    emit('program:set-overlay-visible', { programId: room.id, visible: !room.overlayVisible });
  }
  function toggleSource(col) {
    const room = roomAtCol(col);
    if (!room) return;
    let payload, applied;
    if (room.sourceKind === 'device') {
      payload = { kind: 'screen' }; applied = { sourceKind: 'screen', sourceDeviceId: null };
    } else {
      const dev = room.sourceDeviceId ? state.devices.find((d) => d.id === room.sourceDeviceId && d.kind === 'nanokvm') : firstNanokvm();
      if (!dev) { flash('NanoKVM が括り付いていません'); return; }
      payload = { kind: 'device', deviceId: dev.id }; applied = { sourceKind: 'device', sourceDeviceId: dev.id };
    }
    // 待たずに即反映（サーバも program:update を配信して全端末を同期する）
    Object.assign(room, applied); render();
    socket.emit('program:set-source', { programId: room.id, ...payload }, (res) => {
      if (res && res.error) { flash(errorText(res.error.code)); refreshRooms(); }
    });
  }
  function onCommentKey(index) {
    switch (index) {
      case C.PAGE_PREV: if (pageCount() > 1) { state.page = (state.page - 1 + pageCount()) % pageCount(); render(); } break;
      case C.PAGE_NEXT: if (pageCount() > 1) { state.page = (state.page + 1) % pageCount(); render(); } break;
      case C.LIST: return toggleListProjection();
      case C.PIN: return projectTop('pin');
      case C.FLOW: return projectTop('flow');
      case C.CLEAR: return clearProjection();
      case C.QR: return emit('track:set-qr', { trackId, visible: !state.qrVisible });
      default: break;
    }
  }

  // ---- コメント投影（会場コントロールの Socket 操作。モデレーター画面と同じ処理をサーバが行う）----
  const ask = (ev, payload) => new Promise((resolve) => socket.emit(ev, payload, (res) => resolve(res || {})));
  async function topComments(n) {
    const r = activeRoom();
    if (!r) return [];
    const res = await ask('control:top-comments', { programId: r.id, n });
    if (res.error) { flash(errorText(res.error.code)); return []; }
    return res.comments || [];
  }
  async function projectTop(mode) {
    const r = activeRoom();
    if (!r) { flash('演目がステージに出ていません'); return; }
    const top = await topComments(1);
    if (!top.length) { flash('リアクションの付いたコメントがありません'); return; }
    const res = mode === 'pin'
      ? await ask('control:projection', { programId: r.id, kind: 'pin', commentId: top[0].id })
      : await ask('control:flow', { commentId: top[0].id });
    if (res.error) flash(mode === 'pin' ? '固定に失敗' : '流すのに失敗');
  }
  async function toggleListProjection() {
    const r = activeRoom();
    if (!r) { flash('演目がステージに出ていません'); return; }
    if (state.listProjecting) return clearProjection();
    const top = await topComments(LIST_N);
    if (!top.length) { flash('リアクションの付いたコメントがありません'); return; }
    const res = await ask('control:projection', { programId: r.id, kind: 'list', title: 'リアクションランキング', commentIds: top.map((c) => c.id) });
    if (res.error) { flash('一覧投影に失敗'); return; }
    state.listProjecting = true; render();
  }
  async function clearProjection() {
    const r = activeRoom();
    if (!r) return;
    const res = await ask('control:projection', { programId: r.id, kind: 'none' });
    if (res.error) { flash('投影解除に失敗'); return; }
    state.listProjecting = false; render();
  }
  // ---- ダイヤル ----
  // ダイヤル: D0=オーバーレイX / D1=Y / D2=サイズ / D4=演目ページ / D5=明るさ（D3は未使用）。
  // 何をしているか分かるよう、回すたびに結果を細長液晶の右下へ出す。
  function onRotate(dialIndex, delta) {
    switch (dialIndex) {
      case 0: return nudgeOverlay(0, { x: delta * GEO_STEP });
      case 1: return nudgeOverlay(1, { y: delta * GEO_STEP });
      case 2: return nudgeOverlay(2, { w: delta * GEO_STEP, h: delta * GEO_STEP });
      case 4: if (pageCount() > 1) { state.page = (state.page + (delta > 0 ? 1 : -1) + pageCount()) % pageCount(); render(); flashDial(4, `${state.page + 1}/${pageCount()}`); } break;
      case 5: return bumpBrightness(delta);
      default: break; // D3 は未使用
    }
  }
  function onEncoderDown(dialIndex) {
    if (dialIndex >= 0 && dialIndex <= 2) { emit('track:overlay-geometry', { trackId, x: 70, y: 70, w: 25, h: 25 }); flashDial(dialIndex, 'リセット'); }
  }
  function nudgeOverlay(dialIndex, d) {
    const ov = state.overlay || { x: 70, y: 70, w: 25, h: 25 };
    const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
    const next = {
      x: clamp((ov.x ?? 70) + (d.x || 0), 0, 100),
      y: clamp((ov.y ?? 70) + (d.y || 0), 0, 100),
      w: clamp((ov.w ?? 25) + (d.w || 0), 1, 100),
      h: clamp((ov.h ?? 25) + (d.h || 0), 1, 100),
    };
    emit('track:overlay-geometry', { trackId, ...next });
    const val = dialIndex === 0 ? next.x : dialIndex === 1 ? next.y : next.w;
    flashDial(dialIndex, `${Math.round(val)}%`);
  }
  let brightness = 80;
  function bumpBrightness(delta) {
    brightness = Math.min(100, Math.max(10, brightness + delta * 5));
    try { surface.setBrightness && surface.setBrightness(brightness); } catch (e) { /* 任意 */ }
    flashDial(5, `${brightness}%`);
  }

  // ---- 送受信 ----
  function emit(ev, payload) {
    socket.emit(ev, payload, (res) => {
      if (res && res.error) flash(errorText(res.error.code));
    });
  }
  function errorText(code) {
    return ({ FORBIDDEN: '操作の権限がありません', NOT_FOUND: '見つかりません', RATE_LIMITED: '操作が速すぎます' }[code]) || ('エラー: ' + code);
  }
  function flash(msg) { state.msg = msg; state.msgUntil = now() + 2500; renderStrip(); }
  function flashDial(index, text) { state.dialFlash = { index, text, until: now() + 2500 }; renderStrip(); }

  function applyRoomsPatch(rooms) {
    // live/status/overlayVisible/sourceKind を取り込みつつ page は保つ
    state.rooms = rooms;
    if (state.page >= pageCount()) state.page = pageCount() - 1;
    render();
  }

  async function refreshRooms() {
    try {
      const detail = await api.get(ctx.apiBase);
      applyRoomsPatch(detail.programs.filter((p) => p.trackId === trackId).sort((a, b) => a.sortOrder - b.sortOrder));
    } catch (e) { /* 一時的な失敗は無視 */ }
  }
  async function refreshDevices() {
    // ソースの切替に要るのは括り付けた NanoKVM の一覧だけ（配信中かどうかは演目の live が持つ）
    try {
      const { devices } = await api.get(`${ctx.apiBase}/devices`);
      state.devices = devices || [];
      render();
    } catch (e) { /* 権限エラー等は無視 */ }
  }

  // 演目が切り替わったら、その演目の投影状態（一覧投影か）を取り直してボタンと一致させる。
  // 投影は演目ごとに残るため、戻ってくると再び ON 表示になる。program:join の応答に projection が入る。
  function syncActiveRoom() {
    const rid = state.activeRoomId;
    if (state.joinedRoomId && state.joinedRoomId !== rid) socket.emit('program:leave', { programId: state.joinedRoomId }, () => {});
    state.joinedRoomId = rid;
    if (!rid) { state.listProjecting = false; render(); return; }
    socket.emit('program:join', { programId: rid }, (res) => {
      if (rid !== state.activeRoomId) return;  // 切替連打時は古い応答を破棄
      state.listProjecting = !!(res && res.projection && res.projection.kind === 'list');
      render();
    });
  }

  // ---- Socket 購読 ----
  // 受け取りの登録（止めるときに外す。会場コントロール画面で接続・切断を繰り返しても重複させないため）
  const handlers = [];
  function on(ev, fn) { socket.on(ev, fn); handlers.push([ev, fn]); }
  function bindSocket() {
    on('track:on-air', (p) => {
      if (p.trackId !== trackId) return;
      state.activeRoomId = p.programId;
      if (p.program) { const r = state.rooms.find((x) => x.id === p.program.id); if (r) Object.assign(r, p.program); }
      syncActiveRoom();
    });
    on('overlay:visible', ({ programId, visible }) => { const r = state.rooms.find((x) => x.id === programId); if (r) { r.overlayVisible = visible; render(); } });
    on('overlay:update', (ov) => { if (ov.trackId === trackId) { state.overlay = ov; renderStrip(); } });
    on('track:qr', (p) => { if (p.trackId === trackId) { state.qrVisible = !!p.visible; render(); } });
    on('program:update', (room) => {
      const r = state.rooms.find((x) => x.id === room.id);
      if (r && room.trackId === trackId) { Object.assign(r, room); render(); } else if (r || room.trackId === trackId) refreshRooms();
    });
    on('program:removed', ({ programId }) => { if (state.rooms.some((x) => x.id === programId)) refreshRooms(); });
    on('live:status', (p) => { const r = state.rooms.find((x) => x.id === p.programId); if (r) { r.live = p.live; render(); } });
    on('event:changed', () => { refreshRooms(); refreshDevices(); });
    on('projection:update', (p) => { if (p.programId === state.activeRoomId) { state.listProjecting = !!(p.projection && p.projection.kind === 'list'); render(); } });
    // 演目の並び替え（会場コントロールでの変更）→ 一覧を取り直して列を並べ直す
    on('programs:order', (p) => { if (p.trackId === trackId) refreshRooms(); });
    // 運用メモの更新
    on('program:memo', ({ programId, memo }) => { state.memos[programId] = memo; render(); });
    // 再接続したら入り直す（Socket のルームは接続ごとに消えるため。通知を受け続ける）
    on('connect', () => { if (state._started) join().then(() => { render(); syncActiveRoom(); }); });
  }

  // 大会・トラックのルーム（全員向けの通知）と、運用者だけのルーム（運用メモ）に入る。
  async function join() {
    await ask('event:join', { eventId });
    const t = await ask('track:join', { trackId });
    if (!t.error) {
      state.activeRoomId = t.track.onAirProgramId;
      state.overlay = t.track.overlay || null;
      state.qrVisible = !!t.track.qr.visible;
    }
    const c = await ask('control:join', { trackId });
    if (!c.error) state.memos = c.memos || {};
  }

  // ---- 入力の配線 ----
  function bindInput() {
    surface.onInput((e) => {
      if (e.type === 'keyDown') onKeyDown(e.index);
      else if (e.type === 'rotate') onRotate(e.index, e.value);
      else if (e.type === 'encoderDown') onEncoderDown(e.index);
    });
  }

  async function start() {
    bindSocket();
    bindInput();
    await join();
    state._started = true;
    await refreshRooms();
    await refreshDevices();
    render();
    syncActiveRoom();   // 現在の演目の投影状態をボタンへ反映
    // 細長液晶の時計は毎秒更新。配信状態（live）などの一覧取得は3秒ごと（control 画面と同じ考え方）。
    state._clock = setInterval(renderStrip, 1000);
    state._poll = setInterval(() => { refreshRooms(); refreshDevices(); }, 3000);
  }

  function stop() {
    if (state._clock) clearInterval(state._clock);
    if (state._poll) clearInterval(state._poll);
    state._started = false;
    for (const [ev, fn] of handlers.splice(0)) socket.off(ev, fn);
    // 投影状態の同期のために入っていた演目のルームから出る（会場コントロール画面は演目のルームを使わない）。
    // 運用者だけのルーム（ctl:track:{id}）・大会とトラックのルームは、会場コントロール画面自身も使うので出ない。
    if (state.joinedRoomId) { socket.emit('program:leave', { programId: state.joinedRoomId }, () => {}); state.joinedRoomId = null; }
  }

  // テスト用に内部も公開する
  return { start, stop, render, state, specFor, onKeyDown, onRotate, onEncoderDown, refreshRooms, refreshDevices, _: { topComments } };
}
