// 一括プレビュー（トラック）の動き。仕様: doc/v2/07_media_servers.md §9、v1 の doc/02_design/multiview_spec.md
// LT から「タイルの一覧＋中継サーバごとのプレビュー用の部屋の受信トークン」を受け取り、各部屋の映像を
// 演目・NanoKVM のタイルへ取り付ける。ソースがある中継サーバの数だけつなぐ（ふつうは 1〜2）。
// 部屋のトラック名＝ソースの識別子（画面共有＝演目 ID、NanoKVM＝dev-<code>）なので、どの部屋のものでも同じ表で引ける。
// 中継サーバ（LiveKit）への接続は引数 livekit で受け取る（試験で差し替えるため）。
//   livekit.connect(url, token, { onTrack(sourceId, track), onTrackGone(sourceId), onDisconnected() })
//     → Promise<{ disconnect() }>。track は attach(video) / detach(video) を持つ。
import { createMultiviewView } from './multiview-view.js';
import { ask } from './common.js';

const MESSAGES = {
  FORBIDDEN: '一括プレビューを見る権限がありません。',
  NOT_FOUND: 'トラックが見つかりません（削除された可能性があります）。',
  PREVIEW_UNCONFIGURED: 'プレビュー変換が設定されていません（中継サーバの変換キーと、変換プログラムを確認してください）。',
};
const FATAL = new Set(['FORBIDDEN', 'NOT_FOUND', 'UNAUTHENTICATED']);

/**
 * @param {{ eventId: string, trackId: string, gridEl: Element, statusEl: Element, api: Function, socket: object,
 *           livekit: object, doc?: Document, heartbeatMs?: number }} deps
 */
export function startMultiview(deps) {
  const { eventId, trackId, gridEl, statusEl, api, socket, livekit, doc = document, heartbeatMs = 10000 } = deps;
  const view = createMultiviewView(gridEl);
  const state = {
    tiles: [], devices: [], onAirProgramId: null, memos: {}, overlay: null,
    camera: null, // 演者映像のタイル（使わないトラックは null。14 §8.2）
    servers: [], // [{ url, room, token }]（変換キーのある、ソースが載っている中継サーバ）
    conns: new Map(), // `${url}|${room}` -> { conn, connecting }
    tracks: new Map(), // sourceId -> { track, key }
    fatal: false, stopped: false,
  };

  function setStatus(text, cls) {
    statusEl.textContent = text;
    statusEl.className = `mv-status${cls ? ` ${cls}` : ''}`;
  }

  function attachAll() {
    for (const slot of view.videoSlots()) {
      const got = state.tracks.get(slot.sourceId);
      const track = got ? got.track : null;
      const v = slot.video;
      if (v._mvTrack !== track) {
        if (v._mvTrack) { try { v._mvTrack.detach(v); } catch (e) { /* 既に外れている */ } }
        if (track) track.attach(v);
        v._mvTrack = track;
      }
      slot.setHasVideo(!!track);
      if (track && v.paused && typeof v.play === 'function') {
        const p = v.play();
        if (p && p.catch) p.catch(() => {});
      }
    }
  }

  function render() {
    view.render({
      tiles: state.tiles, devices: state.devices, onAirProgramId: state.onAirProgramId, memos: state.memos, overlay: state.overlay,
      camera: state.camera,
    });
    attachAll();
  }

  function updateStatus() {
    if (state.fatal) return;
    const connected = [...state.conns.values()].filter((c) => c.conn).length;
    if (state.servers.length && !connected) { setStatus('中継サーバへ接続中…'); return; }
    const live = new Set([...state.tiles, ...state.devices, ...(state.camera ? [state.camera] : [])].filter((t) => t.live).map((t) => t.sourceId));
    const shown = [...live].filter((id) => state.tracks.has(id)).length;
    setStatus(live.size ? `配信中のソース ${live.size} 件（映像 ${shown} 件）` : '配信中のソースはありません', 'ok');
  }

  // 中継サーバごとのプレビュー用の部屋につなぐ（増えたらつなぎ、要らなくなったら切る）
  function syncConnections() {
    const want = new Map(state.servers.map((s) => [`${s.url}|${s.room}`, s]));
    for (const [key, c] of state.conns) {
      if (want.has(key)) continue;
      state.conns.delete(key);
      if (c.conn) { try { c.conn.disconnect(); } catch (e) { /* 無視 */ } }
      dropTracks(key);
    }
    for (const [key, s] of want) {
      if (state.conns.has(key)) continue;
      const c = { conn: null, connecting: true };
      state.conns.set(key, c);
      livekit.connect(s.url, s.token, {
        onTrack(sourceId, track) { state.tracks.set(sourceId, { track, key }); attachAll(); updateStatus(); },
        onTrackGone(sourceId) {
          const got = state.tracks.get(sourceId);
          if (got && got.key === key) state.tracks.delete(sourceId);
          attachAll();
          updateStatus();
        },
        // 切れたら、次の定期取得で新しいトークンをもらってつなぎ直す
        onDisconnected() {
          if (state.conns.get(key) === c) state.conns.delete(key);
          dropTracks(key);
          attachAll();
          updateStatus();
        },
      }).then((conn) => {
        c.connecting = false;
        if (state.stopped || state.conns.get(key) !== c) { try { conn.disconnect(); } catch (e) { /* 無視 */ } return; }
        c.conn = conn;
        updateStatus();
      }, () => {
        if (state.conns.get(key) === c) state.conns.delete(key);
        updateStatus();
      });
    }
  }

  function dropTracks(key) {
    for (const [id, got] of state.tracks) if (got.key === key) state.tracks.delete(id);
  }

  // LT から一覧とトークンを取り直す。呼ぶたびに「見ている人がいる」が延長され、中継サーバの変換が続く。
  async function refresh() {
    if (state.stopped) return;
    let res;
    try {
      res = await api('/api/livekit/multiview-token', { method: 'POST', body: { trackId } });
    } catch (e) {
      const code = e && e.code;
      state.fatal = FATAL.has(code);
      setStatus(MESSAGES[code] || 'LT サーバに接続できません。自動で再試行します…', 'bad');
      return;
    }
    if (state.stopped) return;
    state.fatal = false;
    state.tiles = res.tiles || [];
    state.devices = res.devices || [];
    state.camera = res.camera || null;
    state.onAirProgramId = res.onAirProgramId || null;
    state.servers = res.servers || [];
    render();
    syncConnections();
    updateStatus();
  }

  // ---- Socket（すぐ反映したい変化）----
  async function join() {
    await ask(socket, 'event:join', { eventId });
    const t = await ask(socket, 'track:join', { trackId });
    if (t && t.ok) {
      state.overlay = t.track.overlay || null;
      state.onAirProgramId = t.track.onAirProgramId || null;
      render();
    }
    const c = await ask(socket, 'control:join', { trackId });
    if (c && c.ok) { state.memos = c.memos || {}; render(); }
    refresh();
  }
  socket.on('connect', join);
  socket.on('track:on-air', (p) => { if (p && p.trackId === trackId) { state.onAirProgramId = p.programId || null; render(); refresh(); } });
  socket.on('program:update', (p) => { if (p && p.trackId === trackId) refresh(); }); // ソースの切替など
  socket.on('program:removed', () => refresh());
  socket.on('programs:order', (p) => { if (p && p.trackId === trackId) refresh(); }); // 並び替え
  socket.on('event:changed', () => refresh());
  socket.on('live:status', () => refresh());
  socket.on('program:memo', ({ programId, memo }) => { state.memos[programId] = memo; render(); });
  socket.on('overlay:update', (ov) => { if (ov && ov.trackId === trackId) { state.overlay = ov; render(); } });
  // 演者映像（設定・入力・割込み・配信の状態）: タイルと、つなぐ中継サーバが変わりうるので取り直す
  socket.on('camera:update', (c) => { if (c && c.trackId === trackId) refresh(); });
  socket.on('camera:live', (c) => { if (c && c.trackId === trackId) refresh(); });
  if (socket.connected) join();

  // ---- 定期取得（表示中だけ。隠れている間は呼ばない → 30 秒で変換が止まる）----
  const timer = setInterval(() => { if (!doc.hidden) refresh(); }, heartbeatMs);
  const onVisible = () => { if (!doc.hidden) refresh(); };
  doc.addEventListener('visibilitychange', onVisible);
  if (!socket.connected) refresh();

  return {
    state,
    refresh,
    stop() {
      state.stopped = true;
      clearInterval(timer);
      doc.removeEventListener('visibilitychange', onVisible);
      for (const c of state.conns.values()) {
        if (c.conn) { try { c.conn.disconnect(); } catch (e) { /* 無視 */ } }
      }
      state.conns.clear();
    },
  };
}
