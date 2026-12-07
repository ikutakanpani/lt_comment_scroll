'use strict';

// サーバ合成（会場の映像をサーバで重ねて、完成した映像を送る）の制御。仕様: doc/v2/16_server_compose.md
//
//   合成サーバ   … 合成キー（media_servers.compose_key_hash）のある中継サーバ
//   合成トラック … 自分の中継サーバ（トラックの既定 → 大会の既定 → テナントの既定）が合成サーバのトラック
//   仕事         … いま合成するトラック（オンエア中の演目がある・またはカメラ割込み中で、重ねる元の映像がすべて合成サーバに載っている）
//
// ここで持つのは、合成プログラム（stage-compositor）へ渡す仕事と版、合成プログラムの稼働、トラックごとの「いまサーバ合成か」。
// 設定は無い（§4）。条件が 1 つでも欠けたら、画面は端末合成に戻る（安定性を優先）。
// DB はシステムの接続（sq）で読む（合成キーの列は ltcs_app から読めない。テナントをまたぐ）。画面の API 向けの確かめ（guard）は、
// 呼び出し側の q（テナントの文脈）で読む。

const crypto = require('node:crypto');
// タイマーは node:timers から取る（大域の setTimeout を差し替える環境＝画面の試験の jsdom でも、待たせている問い合わせが必ず返るように）
const { setTimeout, clearTimeout, setInterval, clearInterval } = require('node:timers');
const rooms = require('./rooms');
const tokens = require('./tokens');
const sources = require('./sources');
const cameraDomain = require('../domain/camera');
const { programView } = require('../domain/events');
const { ApiError } = require('../http/errors');

const RT_CHANNEL = 'rt.send'; // 画面への知らせ（src/realtime/rooms.js の CHANNEL）
// 版が変わりうる知らせ（トラック・大会の画面へ流れるもの）
const SCENE_EVENTS = new Set([
  'track:on-air', 'program:update', 'program:removed', 'overlay:update', 'overlay:visible',
  'camera:update', 'camera:pip-visible',
]);
const ALIVE_MS = 10000; // 合成プログラムの最後の問い合わせから、この時間は「応答あり」
const MAX_WAIT_MS = 25000;
const TOKEN_TTL_SEC = 6 * 3600;
// LT の起動の直後は、まだ聞いてきていない合成サーバも「応答あり」とみなす時間（2026-12-06 の点検: LT を起動し直すと、
// 完成映像は流れ続けているのに、合成プログラムの次の問い合わせまで、追従する画面がすべて端末合成へ一往復した）
const BOOT_GRACE_MS = 20000;
// 同じ合成キーで合成プログラムが 2 つ動いている（問い合わせが重なって届く）とみなす回数と、その見張りの幅・警告の間隔
const MULTI_HITS = 3;
const MULTI_WINDOW_MS = 30000;
const MULTI_WARN_MS = 5 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// トラックの中継サーバ（演目を作るときと同じ順: トラックの既定 → 大会の既定 → テナントの既定）
const SERVER_SQL = `COALESCE(t.default_media_server_id, e.default_media_server_id,
  (SELECT media_server_id FROM tenant_media_servers WHERE tenant_id = t.tenant_id AND is_default))`;

const conflict = (message) => new ApiError(409, 'CONFLICT', message);

/**
 * 合成プログラムが載せてくるトラックごとの状態（stats）を確かめる（2026-12-06 の点検: 中身を見ずに覚えていた）。
 * 残すのは、トラックの ID（UUID）と、決まった名前の数値・短い文字列だけ。形の違う要素は捨てる。
 * @returns {Array<{trackId: string, fps: number|null, dropped: number|null, restarts: number|null, upSec: number|null,
 *                  main: string|null, lastError: string|null}>}
 */
function cleanStats(raw) {
  if (!Array.isArray(raw)) return [];
  const num = (v, hi) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= hi ? Math.round(v * 10) / 10 : null);
  // 表示できない文字（制御文字）は空白にして、長さを切る
  const str = (v, max) => (typeof v === 'string' && v ? [...v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()].slice(0, max).join('') || null : null);
  const out = [];
  for (const s of raw.slice(0, 64)) {
    if (!s || typeof s !== 'object' || typeof s.trackId !== 'string' || !UUID_RE.test(s.trackId)) continue;
    out.push({
      trackId: s.trackId.toLowerCase(), fps: num(s.fps, 1000), dropped: num(s.dropped, 1e12), restarts: num(s.restarts, 1e9),
      upSec: num(s.upSec, 1e9), main: str(s.main, 32), lastError: str(s.lastError, 200),
    });
  }
  return out;
}

/**
 * @param {object} o
 * @param {(text: string, params?: any[]) => Promise<{rows: any[], rowCount: number}>} o.sq システムの接続
 * @param {object} o.registry 中継サーバの台帳（registry.js）
 * @param {object} o.liveState 配信状態（liveState.js）
 * @param {object} o.live 配信状態の読み取り口（cameraView が使う）
 * @param {object} [o.bus] 内部の知らせ
 * @param {(server: object, room: string, identity: string) => Promise<boolean>} [o.removeParticipant] 参加者を部屋から外す（sync.js）
 */
function createCompose({ sq, registry, liveState, live, bus = null, log = console, now = Date.now, removeParticipant = null, opts = {} }) {
  const aliveMs = opts.aliveMs ?? ALIVE_MS;
  const recheckMs = opts.recheckMs ?? 3000;
  const bootGraceMs = opts.bootGraceMs ?? BOOT_GRACE_MS;
  const multiHits = opts.multiHits ?? MULTI_HITS;
  let bootAt = now();
  let overlayImages = null;
  /** @type {Map<string, {version: number, hash: string, jobs: any[], blocked: Map<string, string>, lastSeen: number, pending: number, waiters: Set<Function>, stats: any[]}>} */
  const states = new Map();
  const active = new Map(); // trackId -> true（いまサーバ合成）
  const listeners = new Set();
  let timer = null;
  let dirtyTimer = null;
  let dirty = false; // 画面の状態が変わった知らせを受けたが、まだ確かめ直していない
  let running = Promise.resolve();
  let queued = null; // 積んだが、まだ始まっていない確かめ直し（重ねて積まない）
  let stopped = false;
  const keyHashes = new Map(); // serverId -> 合成キーの SHA-256（変わったら、前の合成プログラムを部屋から外す）
  const cuts = new Set(); // 進行中の「部屋から外す」（試験が待つ）

  const composeServer = (id) => {
    const s = id ? registry.get(id) : null;
    return s && s.hasComposeKey && s.usable ? s : null;
  };
  const stateOf = (serverId) => {
    let st = states.get(serverId);
    if (!st) {
      st = {
        version: 0, hash: '', jobs: [], blocked: new Map(), lastSeen: -Infinity, pending: 0, waiters: new Set(), stats: [],
        multiHits: 0, multiAt: -Infinity, multiWarnAt: -Infinity,
      };
      states.set(serverId, st);
    }
    return st;
  };
  // 応答あり: 待たせている問い合わせがある・最後の問い合わせから aliveMs 以内。LT の起動の直後だけは、まだ 1 度も聞いてきて
  // いなくても応答ありとみなす（完成映像が出ていれば、そのままサーバ合成を続ける。出ていなければ、どのみち端末合成）
  const responding = (st) => !!st && (st.pending > 0 || now() - st.lastSeen < aliveMs);
  const alive = (st) => responding(st) || (!!st && st.lastSeen === -Infinity && now() - bootAt < bootGraceMs);
  // 同じ合成キーの合成プログラムが複数動いている（問い合わせが続けて重なっている）
  const multiple = (st) => !!st && now() - st.multiAt < MULTI_WINDOW_MS;

  // ---- 仕事を組み立てる ----
  async function overlayOf(t) {
    const image = overlayImages && t.overlay_device_id ? overlayImages.get(t.overlay_device_id) : null;
    if (!image) return null;
    const ok = (await sq("SELECT 1 FROM devices WHERE id = $1 AND kind = 'overlay' AND status = 'active'", [t.overlay_device_id])).rowCount > 0;
    if (!ok) return null;
    return {
      hasImage: true, version: image.version, x: t.overlay_x, y: t.overlay_y, w: t.overlay_w, h: t.overlay_h,
      imageUrl: `/api/livekit/compose-overlay?trackId=${t.id}&v=${image.version}`,
    };
  }

  /** そのサーバの仕事（トークン抜き）と、合成できないトラックの理由 */
  async function buildJobs(server) {
    const r = await sq(
      `SELECT t.*, e.title AS event_title FROM tracks t JOIN events e ON e.id = t.event_id
        WHERE ${SERVER_SQL} = $1 AND e.status IN ('draft', 'published')
          AND (t.on_air_program_id IS NOT NULL OR (t.camera_cut_enabled AND t.camera_cut))
        ORDER BY t.id`,
      [server.id],
    );
    const jobs = [];
    const blocked = new Map();
    for (const t of r.rows) {
      let program = null;
      let programInput = null;
      if (t.on_air_program_id) {
        const got = await sources.programSource(sq, t.on_air_program_id);
        if (got) {
          if (got.source.serverId !== server.id) {
            blocked.set(t.id, got.source.kind === 'device'
              ? `入力ソースの NanoKVM「${got.source.label}」のホームが別の中継サーバです`
              : `演目「${got.program.title}」が別の中継サーバに載っています`);
            continue;
          }
          const row = (await sq('SELECT * FROM programs WHERE id = $1', [t.on_air_program_id])).rows[0];
          program = programView(row);
          // 発表者が「配信停止」を押して止めた（09 §7.17）。画面共有の映像のことなので、入力ソースが NanoKVM の間は付けない
          program.stopped = got.source.kind === 'screen' && !!(live && live.statusOf(row.id).stopped);
          programInput = { room: got.source.room };
        }
      }
      const cam = await sources.trackCamera(sq, t.id);
      let cameraInput = null;
      if (cam) {
        if (cam.source.serverId !== server.id) {
          blocked.set(t.id, cam.source.kind === 'device'
            ? `演者映像の NanoKVM「${cam.source.label}」のホームが別の中継サーバです`
            : '演者映像の中継サーバが合成サーバではありません');
          continue;
        }
        cameraInput = { room: cam.source.room };
      }
      const camRow = await cameraDomain.cameraRow(sq, t.id);
      const camera = camRow ? cameraDomain.cameraView(camRow, live) : null;
      if (!program && !(camera && camera.cutEnabled && camera.cut)) continue; // 映すものが無い
      jobs.push({
        trackId: t.id,
        label: `${t.event_title} ／ ${t.name}`,
        room: rooms.composeRoom(t.id),
        programInput,
        cameraInput,
        scene: {
          trackId: t.id,
          program: program ? {
            id: program.id, title: program.title, sourceKind: program.sourceKind, sourceDeviceId: program.sourceDeviceId,
            overlayVisible: !!program.overlayVisible, cameraPipVisible: !!program.cameraPipVisible,
            // 発表者が止めた（2026-12-07。09 §7.17）: 合成プログラムは、演目の映像を失っても最後の絵を残すが、これが付いたら残さない。
            // 版に入れる（押したことを、すぐ伝える）
            stopped: !!program.stopped,
          } : null,
          // 配信中かどうか（live）は版に入れない（合成プログラムは届く映像そのもので判断する。入り切りのたびに版が変わらないように）
          camera: camera && camera.enabled ? {
            pipEnabled: camera.pipEnabled, cutEnabled: camera.cutEnabled, cut: camera.cut, source: camera.source, pip: camera.pip, crop: camera.crop,
          } : null,
          overlay: await overlayOf(t),
        },
      });
    }
    return { jobs, blocked };
  }

  function wake(st) {
    for (const fn of [...st.waiters]) fn();
  }

  async function refreshServer(server) {
    const st = stateOf(server.id);
    const { jobs, blocked } = await buildJobs(server);
    const hash = crypto.createHash('sha256').update(JSON.stringify(jobs)).digest('hex');
    st.blocked = blocked;
    if (hash !== st.hash) {
      st.hash = hash;
      st.jobs = jobs;
      st.version += 1;
      wake(st);
    }
  }

  /** いまサーバ合成のトラックを確かめ直し、変わったら知らせる（§4 の条件 1〜5） */
  function updateActive() {
    const next = new Map();
    for (const [serverId, st] of states) {
      const server = composeServer(serverId);
      if (!server || !alive(st)) continue;
      for (const j of st.jobs) if (liveState.isRoomLive(serverId, j.room)) next.set(j.trackId, true);
    }
    const changed = [];
    for (const id of new Set([...active.keys(), ...next.keys()])) {
      if (!!active.get(id) !== !!next.get(id)) changed.push(id);
    }
    active.clear();
    for (const id of next.keys()) active.set(id, true);
    for (const id of changed) {
      for (const fn of listeners) {
        try { fn({ trackId: id, active: active.has(id) }); } catch (e) { log.error(`[compose] 知らせの処理に失敗: ${e.message}`); }
      }
    }
  }

  /**
   * すべての合成サーバの仕事を確かめ直す（重ならないよう順に）。
   * 積んだがまだ始まっていない確かめ直しがあれば、それを返す（始まる時点の DB を読むので、1 回で足りる。2026-12-06 の点検:
   * 知らせが続く間（PIP を引きずっている間など）、知らせの数だけ順に走っていた）
   */
  function refresh() {
    dirty = false;
    if (queued) return queued;
    const run = running.then(async () => {
      queued = null;
      const servers = registry.list().filter((s) => s.hasComposeKey && s.usable);
      const ids = new Set(servers.map((s) => s.id));
      for (const id of [...states.keys()]) {
        if (ids.has(id)) continue;
        const st = states.get(id); // 合成サーバでなくなった（キーを消した・停止）
        states.delete(id);
        st.jobs = [];
        st.version += 1;
        wake(st);
      }
      for (const s of servers) {
        try {
          await refreshServer(s);
        } catch (e) {
          log.error(`[compose] 「${s.name}」の仕事を組み立てられません: ${e.message}`);
        }
      }
      updateActive();
    });
    queued = run;
    running = run.catch(() => {});
    return run;
  }

  const hasServers = () => registry.list().some((s) => s.hasComposeKey);
  function refreshSoon() {
    if (!hasServers()) return;
    dirty = true;
    if (dirtyTimer) return;
    dirtyTimer = setTimeout(() => { dirtyTimer = null; if (dirty) refresh(); }, 10);
  }
  const onSend = (m) => { if (m && SCENE_EVENTS.has(m.event)) refreshSoon(); };
  // 完成映像の部屋の変化。まだ仕事を組み立てていなければ（起動の直後の照合）、組み立ててから確かめる
  const onLive = (c) => {
    if (!c || c.kind !== 'compose') return;
    if (!states.size && hasServers()) refresh().catch(() => {});
    else updateActive();
  };
  let offLive = null;
  let offProgram = null;
  // 演目の配信の状態の知らせ（「発表者が止めた」の印が付いた・消えたときも届く。media/index.js）: 仕事の stopped を確かめ直す
  const onProgram = (c) => { if (c && c.programId) refreshSoon(); };
  let offRegistry = null;

  // ---- 合成キーが変わった（発行し直した・消した）とき、前の合成プログラムを部屋から外す ----
  // 2026-12-06 の点検: キーを替えても、前のキーで受け取ったトークン（6 時間有効）でつないだままの参加者は残った
  // （元の映像を受け続けられる・完成映像の部屋へ送り続けられる）。そのサーバのいまの仕事の部屋から、合成プログラムの
  // identity を外す。届かない・居ないは記録だけ（キーの操作は失敗にしない）。入り直しは media/index.js が入室の知らせで外す。
  function cutOff(server, jobs) {
    if (!removeParticipant || !server || !server.ready || !jobs.length) return;
    const targets = [];
    for (const j of jobs) {
      const id = rooms.composeIdentity(j.trackId);
      targets.push([j.room, id]);
      if (j.programInput) targets.push([j.programInput.room, `${id}-in`]);
      if (j.cameraInput) targets.push([j.cameraInput.room, `${id}-cam`]);
    }
    const run = (async () => {
      let n = 0;
      for (const [room, identity] of targets) {
        try {
          if (await removeParticipant(server, room, identity)) n += 1;
        } catch (e) {
          log.error(`[compose] 「${server.name}」の部屋 ${room} から前の合成プログラムを外せません: ${e.message}`);
        }
      }
      if (n) log.warn(`[compose] 「${server.name}」の合成キーが変わったので、前の合成プログラムを部屋から外しました（${n} 件）`);
    })().finally(() => cuts.delete(run));
    cuts.add(run);
  }
  function onRegistry() {
    const seen = new Set();
    for (const s of registry.list()) {
      seen.add(s.id);
      const before = keyHashes.get(s.id);
      const hash = s.composeKeyHash || null;
      if (before && before !== hash) {
        const st = states.get(s.id);
        cutOff(s, st ? [...st.jobs] : []);
      }
      if (hash) keyHashes.set(s.id, hash);
      else keyHashes.delete(s.id);
    }
    for (const id of [...keyHashes.keys()]) if (!seen.has(id)) keyHashes.delete(id);
  }

  // ---- 合成プログラムとの通信 ----
  function withTokens(server, j) {
    // トークンに合成キーの世代を入れる（キーを替えた後、前のキーで受け取ったトークンでの入り直しを見分ける。media/index.js）
    const metadata = tokens.deviceMetadata(tokens.composeKeyGeneration(server.composeKeyHash));
    const sub = (room, what) => ({
      url: server.wsUrl, room,
      token: tokens.mint(server, {
        room, identity: `${rooms.composeIdentity(j.trackId)}-${what}`, ttlSec: TOKEN_TTL_SEC, canSubscribe: true, hidden: true, metadata,
      }),
    });
    return {
      trackId: j.trackId,
      label: j.label,
      output: {
        url: server.wsUrl, room: j.room,
        token: tokens.mint(server, { room: j.room, identity: rooms.composeIdentity(j.trackId), ttlSec: TOKEN_TTL_SEC, canPublish: true, metadata }),
      },
      inputs: {
        program: j.programInput ? sub(j.programInput.room, 'in') : null,
        camera: j.cameraInput ? sub(j.cameraInput.room, 'cam') : null,
      },
      scene: j.scene,
    };
  }

  /**
   * 合成プログラムが仕事を聞く（§6.2）。since が今の版と同じなら、変化があるまで（waitMs まで）待つ。
   * signal: 相手が応答の前に居なくなった（接続が閉じた）ら、待ちをすぐ解く（2026-12-06 の点検: 落ちた合成プログラムの
   * 問い合わせが waitMs まで「待たせている」に数えられ、端末合成へ戻るのが waitMs＋10 秒かかった）。
   * @returns {Promise<{version: number, pollMs: number, jobs: any[]}>}
   */
  async function poll(server, { since = null, waitMs = 0, stats = null, signal = null } = {}) {
    const st = stateOf(server.id);
    const first = !responding(st);
    st.lastSeen = now();
    if (Array.isArray(stats)) st.stats = cleanStats(stats);
    st.pending += 1;
    // 同じキーの問い合わせが重なって届く（1 つの合成プログラムは、前の応答を受けてから次を聞く）→ 2 つ動いている
    // （起動し直しの前後で 1 度だけ重なるのは数えない。続けて重なったときだけ）
    if (st.pending > 1) {
      st.multiHits += 1;
      if (st.multiHits >= multiHits) {
        st.multiAt = now();
        if (now() - st.multiWarnAt > MULTI_WARN_MS) {
          st.multiWarnAt = now();
          log.warn(`[compose] 「${server.name}」の合成キーで、合成プログラムが複数動いているようです（問い合わせが続けて重なっています）`);
        }
      }
    } else st.multiHits = 0;
    try {
      // 変化の知らせを受けていれば、確かめ直してから答える（進行中の確かめ直しも待つ。古い仕事を返さない）
      if (first || st.version === 0 || dirty) await refresh();
      else { await running; updateActive(); }
      const wait = Math.min(Math.max(Number(waitMs) || 0, 0), opts.maxWaitMs ?? MAX_WAIT_MS);
      const gone = () => !!signal && signal.aborted;
      if (since !== null && Number(since) === st.version && wait > 0 && !stopped && !gone()) {
        await new Promise((resolve) => {
          const done = () => {
            clearTimeout(t);
            st.waiters.delete(done);
            if (signal) signal.removeEventListener('abort', done);
            resolve();
          };
          const t = setTimeout(done, wait);
          st.waiters.add(done);
          if (signal) signal.addEventListener('abort', done, { once: true });
        });
      }
      return { version: st.version, pollMs: opts.pollMs ?? 2000, jobs: st.jobs.map((j) => withTokens(server, j)) };
    } finally {
      st.pending -= 1;
      st.lastSeen = now();
    }
  }

  /** 外部 PIP の画像（合成キーのサーバの、いまの仕事のトラックの分だけ）。@returns {Promise<{buf: Buffer, version: number}|null>} */
  async function overlayImage(server, trackId) {
    const st = states.get(server.id);
    const job = st && st.jobs.find((j) => j.trackId === trackId);
    if (!job || !job.scene.overlay || !overlayImages) return null;
    const t = (await sq('SELECT overlay_device_id FROM tracks WHERE id = $1', [trackId])).rows[0];
    const image = t ? overlayImages.get(t.overlay_device_id) : null;
    return image ? { buf: image.buf, version: image.version } : null;
  }

  // ---- 画面の API 向け ----
  /** トラックの中継サーバが合成サーバなら、そのサーバ（q はテナントの文脈でもよい） */
  async function serverOfTrack(q, trackId) {
    const r = await q(`SELECT ${SERVER_SQL} AS server_id FROM tracks t JOIN events e ON e.id = t.event_id WHERE t.id = $1`, [trackId]);
    return r.rows[0] ? composeServer(r.rows[0].server_id) : null;
  }

  /**
   * トラックの状態（track:join の応答・会場コントロール）。
   * @returns {Promise<{server: boolean, active: boolean, reason: string|null}>} reason は、合成トラックなのにサーバ合成でない理由
   */
  async function status(q, trackId) {
    const server = await serverOfTrack(q, trackId);
    if (!server) return { server: false, active: false, reason: null };
    if (active.has(trackId)) return { server: true, active: true, reason: null };
    const st = states.get(server.id);
    let reason;
    if (st && st.blocked.has(trackId)) reason = st.blocked.get(trackId);
    else if (!st || !st.jobs.some((j) => j.trackId === trackId)) reason = 'オンエア中の演目がありません';
    else if (!alive(st)) reason = '合成プログラムが応答していません';
    else reason = '完成映像を待っています';
    return { server: true, active: false, reason };
  }

  /** 完成映像の視聴先（サーバ合成でなければ null） */
  function target(trackId) {
    if (!active.has(trackId)) return null;
    for (const [serverId, st] of states) {
      if (!st.jobs.some((j) => j.trackId === trackId)) continue;
      const server = composeServer(serverId);
      return server ? { server, room: rooms.composeRoom(trackId) } : null;
    }
    return null;
  }

  /**
   * 大会の管理向け: 合成トラックか、条件を満たしていない設定（§5 の表の状態）が残っていないか。
   * @returns {Promise<{server: boolean, serverName: string|null, blockers: string[]}>}
   */
  async function trackSetup(q, trackId) {
    const server = await serverOfTrack(q, trackId);
    if (!server) return { server: false, serverName: null, blockers: [] };
    const blockers = [];
    for (const { program, source } of await sources.trackSources(q, trackId)) {
      if (source.serverId === server.id) continue;
      blockers.push(source.kind === 'device'
        ? `演目「${program.title}」の入力ソースの NanoKVM「${source.label}」のホームが別の中継サーバ`
        : `演目「${program.title}」が別の中継サーバ`);
    }
    const cam = await sources.trackCamera(q, trackId);
    if (cam && cam.source.kind === 'device' && cam.source.serverId !== server.id) blockers.push(`演者映像の NanoKVM「${cam.source.label}」のホームが別の中継サーバ`);
    return { server: true, serverName: server.name, blockers };
  }

  // ---- 禁止する設定（§5）。断るときは 409 ----
  const guard = {
    /** 演目の中継サーバ（変える・ほかのトラックへ移す）。trackId は変えた後のトラック、serverId は変えた後のサーバ */
    async programServer(q, { trackId, serverId }) {
      const server = await serverOfTrack(q, trackId);
      if (server && serverId && serverId !== server.id) throw conflict(`サーバ合成のトラックの演目は、トラックの中継サーバ（${server.name}）に載せます`);
    },
    /** NanoKVM を、演目の入力ソース・演者映像に選ぶ */
    async deviceSource(q, { trackId, deviceId }) {
      if (!deviceId) return;
      const server = await serverOfTrack(q, trackId);
      if (!server) return;
      const d = (await q('SELECT media_server_id FROM devices WHERE id = $1', [deviceId])).rows[0];
      if (d && d.media_server_id !== server.id) {
        throw conflict(`この NanoKVM のホームは別の中継サーバです。サーバ合成のトラックで使うには、テナント管理でホームを ${server.name} に変えてください`);
      }
    },
    /**
     * NanoKVM のホームを変える（合成トラックで使われている間は、そのトラックの中継サーバ以外へ変えられない）。
     * 見るのは、開催前・開催中の大会（draft・published）のトラックだけ（2026-12-06 の点検: 終わった大会の演目に入力ソースとして
     * 残っているだけで、ホームを変えられなかった）
     */
    async deviceHome(q, { deviceId, serverId }) {
      const r = await q(
        `SELECT t.id, t.name, ${SERVER_SQL} AS server_id
           FROM tracks t JOIN events e ON e.id = t.event_id
          WHERE e.status IN ('draft', 'published')
            AND (t.camera_device_id = $1
             OR EXISTS (SELECT 1 FROM programs p WHERE p.track_id = t.id AND p.source_device_id = $1 AND p.source_kind = 'device'))`,
        [deviceId],
      );
      for (const t of r.rows) {
        const server = composeServer(t.server_id);
        if (server && serverId !== server.id) throw conflict(`サーバ合成のトラック（${t.name}）で使われています。先に入力ソースから外してください`);
      }
    },
  };

  return {
    poll,
    overlayImage,
    status,
    target,
    trackSetup,
    serverOfTrack,
    guard,
    refresh,
    isActive: (trackId) => active.has(trackId),
    /**
     * サーバ管理向け: 合成プログラムの状態。tracks は、いまの仕事のトラックごとの報告（fps・最後のエラー。応答が無い間は null）。
     * multiple は、同じ合成キーで合成プログラムが複数動いているようだ、の印
     */
    serverStatus(serverId) {
      const st = states.get(serverId);
      const up = responding(st); // 起動の直後の「みなし」は入れない（実際に聞いてきているか）
      const statOf = (trackId) => (up && st.stats.find((s) => s.trackId === trackId)) || null;
      return {
        alive: up, jobs: st ? st.jobs.length : 0, active: st ? st.jobs.filter((j) => active.has(j.trackId)).length : 0,
        multiple: multiple(st),
        tracks: st ? st.jobs.map((j) => {
          const s = statOf(j.trackId);
          return { trackId: j.trackId, label: j.label, active: active.has(j.trackId), fps: s ? s.fps : null, lastError: s ? s.lastError : null };
        }) : [],
        stats: st ? st.stats : [], waiting: st ? st.pending : 0, lastSeenMsAgo: st && Number.isFinite(st.lastSeen) ? now() - st.lastSeen : null,
      };
    },
    /** 進行中の「前の合成プログラムを部屋から外す」が終わるのを待つ（試験） */
    cutsSettled: async () => {
      while (cuts.size) await Promise.all([...cuts]);
    },
    /** 外部 PIP の画像の置き場所（app.js が渡す） */
    setOverlayImages(images) {
      overlayImages = images;
      if (images && typeof images.onChange === 'function') images.onChange(() => refreshSoon());
    },
    /** サーバ合成の入り切りの知らせ {trackId, active}。@returns {() => void} */
    onActiveChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    start() {
      stopped = false;
      bootAt = now();
      onRegistry();
      offRegistry = registry.onChange(onRegistry);
      if (bus) {
        bus.on(RT_CHANNEL, onSend);
        bus.on('event.changed', refreshSoon);
        bus.on('media_servers.changed', refreshSoon);
      }
      offLive = liveState.onChange(onLive);
      if (live && typeof live.onChange === 'function') offProgram = live.onChange(onProgram);
      // 取りこぼしと、合成プログラムの応答なし（時間切れ）に備えて確かめ直す
      timer = setInterval(() => { if (states.size || hasServers()) refresh(); }, recheckMs);
      if (timer.unref) timer.unref();
      // 起動のときに 1 度組み立てておく（起動の 1.5 秒後の照合で完成映像の部屋が見つかったら、すぐサーバ合成にできるように）
      if (hasServers()) refresh().catch((e) => log.error(`[compose] 仕事を組み立てられません: ${e.message}`));
    },
    stop() {
      if (bus) {
        bus.off(RT_CHANNEL, onSend);
        bus.off('event.changed', refreshSoon);
        bus.off('media_servers.changed', refreshSoon);
      }
      if (offLive) offLive();
      if (offProgram) offProgram();
      if (offRegistry) offRegistry();
      stopped = true;
      clearInterval(timer);
      clearTimeout(dirtyTimer);
      for (const st of states.values()) wake(st);
    },
  };
}

module.exports = { createCompose, cleanStats };
