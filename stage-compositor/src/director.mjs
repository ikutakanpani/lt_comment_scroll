// 本番 LT への追従（キオスクとして。読み取りだけ）。仕様: doc/v2/15_server_compose_test.md §5.2、doc/v2/08_devices.md §7
//
// キオスクと同じ手順でつなぐ: キーで解決（POST /api/kiosk/resolve）→ デバイスのセッション（Cookie）→ Socket.IO で
// 大会とトラックのルームに入る（演目のルームには入らない＝コメントは受けない）。
// 分かったこと（いまの演目・入力ソース・演者映像・外部 PIP）を onScene へ渡す。映像の受け方は mixer.mjs が決める。
// 記録に、キー・Cookie・トークンは出さない。
import { io } from 'socket.io-client';

const DEVICE_COOKIE = '__Host-ltcs_did';
const RETRY_MIN_MS = 2000;
const RETRY_MAX_MS = 30000;
// 確定的な拒否（つなぎ直しても変わらない。割当の変更を待つ）
const FINAL = new Set(['FORBIDDEN', 'NOT_FOUND', 'UNAUTHENTICATED', 'TENANT_SUSPENDED', 'VALIDATION_ERROR']);

/**
 * @param {object} o
 * @param {string} o.ltUrl LT の URL（https://…）
 * @param {string} o.key キオスクのキー
 * @param {string} [o.origin] Origin に付ける値（既定は ltUrl の origin。LT の公開 URL と同じでないと断られる）
 * @param {(scene: object|null, hint: {refresh: boolean}) => void} o.onScene
 * @param {(msg: string) => void} [o.log]
 * @param {number} [o.resolveMs] 解決し直す間隔
 */
export function createDirector({ ltUrl, key, origin = null, onScene, log = () => {}, resolveMs = 60000, askMs = 5000 }) {
  const base = String(ltUrl).replace(/\/+$/, '');
  const org = origin || new URL(base).origin;
  const st = {
    cookie: null, view: undefined /* まだ解決していない */, ctx: null, eventId: null, trackId: null,
    socket: null, gen: 0, stopped: false, resolveTimer: null, retryTimer: null, retryMs: 0, status: '起動中',
    overlay: null, camera: null, program: null, joined: false,
  };

  class ApiError extends Error {
    constructor(status, code, message) { super(message || `HTTP ${status}`); this.status = status; this.code = code; }
  }

  async function api(method, path, body) {
    const headers = { accept: 'application/json' };
    if (st.cookie) headers.cookie = `${DEVICE_COOKIE}=${st.cookie}`;
    if (method !== 'GET') {
      headers['content-type'] = 'application/json';
      headers['x-ltcs'] = '1';
      headers.origin = org;
    }
    const res = await fetch(base + path, { method, headers, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}), redirect: 'manual' });
    for (const sc of res.headers.getSetCookie()) {
      const pair = sc.split(';')[0];
      const i = pair.indexOf('=');
      if (pair.slice(0, i).trim() === DEVICE_COOKIE && pair.slice(i + 1).trim()) st.cookie = pair.slice(i + 1).trim();
    }
    return res;
  }

  async function json(method, path, body) {
    const res = await api(method, path, body);
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) throw new ApiError(res.status, data && data.error && data.error.code, data && data.error && data.error.message);
    return data;
  }

  const sceneOf = () => (st.joined ? {
    trackId: st.trackId,
    program: st.program,
    camera: st.camera,
    overlay: st.overlay,
  } : null);
  function emit(refresh = false) {
    try { onScene(sceneOf(), { refresh }); } catch (e) { log(`画面の状態を渡せません: ${e.message}`); }
  }

  function closeSocket() {
    st.gen += 1;
    clearTimeout(st.retryTimer);
    const s = st.socket;
    st.socket = null;
    st.joined = false;
    if (s) { s.removeAllListeners(); s.close(); }
  }

  function ask(s, event, payload) {
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve({ error: { code: 'TIMEOUT' } }), askMs);
      s.emit(event, payload, (r) => { clearTimeout(t); resolve(r || {}); });
    });
  }

  async function join(s, gen) {
    const e = await ask(s, 'event:join', { eventId: st.eventId });
    if (gen !== st.gen) return;
    const r = e.error ? e : await ask(s, 'track:join', { trackId: st.trackId });
    if (gen !== st.gen) return;
    if (r.error) {
      if (FINAL.has(r.error.code)) {
        st.status = `入れません（${r.error.code}）`;
        log(`トラックに入れません（${r.error.code}）。割当を確かめてください`);
        st.joined = false;
        emit();
      } else scheduleReconnect(s, gen);
      return;
    }
    st.overlay = r.track.overlay || null;
    st.camera = r.track.camera || null;
    st.program = r.onAir || null;
    st.joined = true;
    st.status = '追従中';
    st.retryMs = 0;
    log(`追従を始めました（オンエア: ${st.program ? st.program.title : 'なし'}）`);
    emit();
  }

  // 切れた・入れなかった: 間をあけて、セッションを確かめ直してからつなぎ直す
  function scheduleReconnect(s, gen) {
    if (gen !== st.gen || st.stopped) return;
    clearTimeout(st.retryTimer);
    st.retryMs = Math.min(st.retryMs ? st.retryMs * 2 : RETRY_MIN_MS, RETRY_MAX_MS);
    st.retryTimer = setTimeout(async () => {
      if (gen !== st.gen || st.stopped) return;
      await resolve(); // セッションの期限切れなら、ここで新しい Cookie になる（割当が変わっていれば開き直す）
      if (gen !== st.gen || st.stopped) return;
      s.io.opts.extraHeaders = { cookie: `${DEVICE_COOKIE}=${st.cookie}`, origin: org };
      if (!s.connected) s.connect();
      else join(s, gen);
    }, st.retryMs);
  }

  function openSocket() {
    const gen = st.gen;
    const s = io(base, {
      transports: ['websocket'], reconnection: false, forceNew: true,
      extraHeaders: { cookie: `${DEVICE_COOKIE}=${st.cookie}`, origin: org },
    });
    st.socket = s;
    const mine = () => gen === st.gen;
    const onTrack = (x) => !!x && x.trackId === st.trackId;
    const onProgram = (x) => !!x && !!st.program && x.programId === st.program.id;
    s.on('connect', () => { if (mine()) join(s, gen); });
    s.on('disconnect', (reason) => {
      if (!mine()) return;
      st.status = 'LT と切れました';
      log(`LT と切れました（${reason}）。つなぎ直します`);
      scheduleReconnect(s, gen); // 切れている間も、映像はいまのまま流し続ける（画面の状態は消さない）
    });
    s.on('connect_error', (e) => {
      if (!mine()) return;
      st.status = 'LT につなげません';
      log(`LT につなげません（${e && e.message}）`);
      scheduleReconnect(s, gen);
    });
    s.on('track:on-air', (x) => { if (mine() && onTrack(x)) { st.program = x.program || null; emit(); } });
    s.on('program:update', (p) => { if (mine() && p && st.program && p.id === st.program.id) { st.program = p; emit(p.sourceKind === 'device'); } });
    s.on('program:removed', (x) => { if (mine() && onProgram(x)) { st.program = null; emit(); } });
    s.on('overlay:update', (x) => { if (mine() && onTrack(x)) { st.overlay = x; emit(); } });
    s.on('overlay:visible', (x) => { if (mine() && onProgram(x)) { st.program = { ...st.program, overlayVisible: !!x.visible }; emit(); } });
    s.on('camera:update', (x) => { if (mine() && onTrack(x)) { st.camera = x; emit(); } });
    s.on('camera:live', (x) => { if (mine() && onTrack(x) && st.camera) { st.camera = { ...st.camera, live: !!x.live }; emit(); } });
    s.on('camera:pip-visible', (x) => { if (mine() && onProgram(x)) { st.program = { ...st.program, cameraPipVisible: !!x.visible }; emit(); } });
    // 画面共有が始まった・視聴の公開が変わった: 映像が出ていなければ取り直す
    s.on('live:status', (x) => { if (mine() && onProgram(x) && x.live) emit(true); });
    s.on('track:viewer-video', (x) => { if (mine() && onTrack(x)) emit(true); });
    s.on('device:assignment', () => { if (mine()) resolve(); });
    const lost = (why) => () => {
      if (!mine()) return;
      log(`${why}。割当を確かめ直します`);
      st.view = undefined;
      closeSocket();
      emit();
      resolve();
    };
    s.on('room:left', lost('この大会は見られなくなりました'));
    s.on('event:removed', lost('この大会は削除されました'));
  }

  // 割当の解決。割当先が変わったら、つなぎ直す
  async function resolve() {
    if (st.stopped) return;
    clearTimeout(st.resolveTimer);
    st.resolveTimer = setTimeout(resolve, resolveMs);
    let r;
    try {
      r = await json('POST', '/api/kiosk/resolve', { key });
    } catch (e) {
      if (e.status === 403) { st.status = 'キーが使えません'; log('このキーは使えません（無効・再発行・削除・キオスクではない）'); }
      else { st.status = 'LT に届きません'; log(`割当を確かめられません（${e.message}）`); }
      return;
    }
    if (st.stopped) return;
    const view = r.assigned ? r.view : null;
    if (view === st.view) return;
    st.view = view;
    closeSocket();
    emit();
    if (!view) { st.status = '未割り当て'; log('未割り当てです（テナント管理で、このキオスクを大会のトラックへ割り当ててください）'); return; }
    const m = /^\/t\/([^/]+)\/([^/]+)\/tr\/([^/]+)\//.exec(view);
    if (!m) {
      st.status = '演目固定の割当は未対応';
      log('演目固定の割当には対応していません（トラックへ割り当ててください）');
      return;
    }
    st.ctx = { tenant: m[1], event: m[2], track: decodeURIComponent(m[3]) };
    log(`割当: ${r.eventTitle || ''} ／ ${r.trackName || st.ctx.track}`);
    try {
      const d = await json('GET', `/api/t/${st.ctx.tenant}/e/${st.ctx.event}`);
      const t = d.tracks.find((x) => x.slug === st.ctx.track);
      if (!t) throw new Error('トラックが見つかりません');
      st.eventId = d.event.id;
      st.trackId = t.id;
    } catch (e) {
      st.status = '大会を読み込めません';
      log(`大会を読み込めません（${e.message}）。次の確かめでやり直します`);
      st.view = undefined; // 次の解決でやり直す
      clearTimeout(st.resolveTimer);
      st.resolveTimer = setTimeout(resolve, RETRY_MAX_MS / 3);
      return;
    }
    if (st.stopped || view !== st.view) return;
    openSocket();
  }

  return {
    start: () => resolve(),
    stop() {
      st.stopped = true;
      clearTimeout(st.resolveTimer);
      closeSocket();
    },
    /** 視聴のトークン（会場モニターと同じ。{programId} か {trackId, kind:'camera'}）→ {url, token, room} */
    fetchViewToken: (body) => json('POST', '/api/livekit/view-token', body),
    /** 外部 PIP の画像（overlay.imageUrl）→ Buffer */
    async fetchImage(imageUrl) {
      const res = await api('GET', imageUrl);
      if (!res.ok) throw new ApiError(res.status, null, `画像を取れません（HTTP ${res.status}）`);
      return Buffer.from(await res.arrayBuffer());
    },
    status: () => ({ status: st.status, track: st.ctx ? st.ctx.track : null, program: st.program ? st.program.title : null }),
  };
}
