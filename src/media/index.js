'use strict';

// 中継サーバ（LiveKit）の部品の組み立て。仕様: doc/v2/07_media_servers.md
//   台帳（registry.js）・配信中の判定（liveState.js）・照合（sync.js）・一括プレビューの需要（demand.js）と、
//   ltcs_system が要る処理（台帳と Secret の読み込み・Webhook・変換のジョブ・演目 → 大会の引き当て）をここに閉じる
//   （05 §5.1。画面向けの API の src/http/livekitRoutes.js は、ここが返す関数とテナントの文脈の q だけを使う）。
//   live（配信中の判定）は、W6 の画面・API が使う deps.live の形（statusOf・isProgramLive・onChange）で渡す。
//   NanoKVM の部屋の番（2026-12-01 の点検の指摘）: NanoKVM のトークンは 6 時間有効なので、キーを発行し直しても・無効にしても、
//   発行済みのトークンでつなぎ直せた。トークンに入れたキーの世代（参加者の metadata）を、入室の知らせ（participant_joined）で
//   今のキーと比べ、違う・デバイスが無効（または無い）なら、その参加者を部屋から外す（checkDeviceJoin）。
//   入室の知らせだけでは、すでに入っている参加者を見られない（2026-12-01 の確かめの指摘）: キーの再発行・無効化のときに中継サーバへ
//   届かなかった・知らせを取りこぼした・LT の停止中に入った参加者が、入り直すまで残った。1 分ごとの照合（sync.js）でも、
//   NanoKVM の部屋に居る送出の参加者を同じ判定で確かめて外す（checkDeviceRooms）。

const { WebhookReceiver } = require('livekit-server-sdk');
const { createRegistry } = require('./registry');
const { createLiveState, isVideo } = require('./liveState');
const { createSync, listLive, countRooms, removeParticipant, removeParticipantUnless } = require('./sync');
const { createDemand } = require('./demand');
const { createCompose } = require('./compose');
const sources = require('./sources');
const tokens = require('./tokens');
const rooms = require('./rooms');
const { decryptSecret } = require('../services/mediaServers');
const { keyGeneration } = require('../auth/deviceKeys');
const { ApiError } = require('../http/errors');

// 一括プレビューの変換の既定（v1 の既定と同じ。変換プログラムへ伝える）。env の PREVIEW_* で変える（config.js → opts）
const PREVIEW_VIDEO = Object.freeze({ width: 480, height: 270, fps: 10, bitrate: 200000 });
const PREVIEW_POLL_MS = 2000;
const DEMAND_TTL_MS = 30000;

const unavailable = () => new ApiError(503, 'MEDIA_SERVER_UNAVAILABLE', '中継サーバが使えません（サーバ管理者にお問い合わせください）');

/** Webhook の Authorization（JWT）の発行者（API Key）。検証の前に、どのサーバの鍵で確かめるかを決めるためだけに読む */
function issuerOf(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof claims.iss === 'string' ? claims.iss : null;
  } catch {
    return null;
  }
}

/**
 * @param {{ pools: {system: import('pg').Pool}, cipher: object, bus?: import('node:events').EventEmitter, log?: Console,
 *           opts?: { publishAudio?: boolean, syncIntervalMs?: number, syncStartDelayMs?: number, syncTimeoutMs?: number,
 *                    demandTtlMs?: number, previewPollMs?: number,
 *                    previewVideo?: { width?: number, height?: number, fps?: number, bitrate?: number },
 *                    listLiveVideo?: (server: object) => Promise<Array|{tracks: Array, devices?: Array}> } }} deps
 *   syncIntervalMs: 照合の間隔（0 で照合しない）。syncTimeoutMs: 1 台あたりの打ち切り（既定 8 秒）
 *   demandTtlMs・previewPollMs・previewVideo: 一括プレビュー（config.js の media。env の PREVIEW_*。省くと v1 の既定）
 */
function createMedia({ pools, cipher, bus, log = console, opts = {} }) {
  const sq = (text, params) => pools.system.query(text, params);
  const registry = createRegistry({
    load: async () => (await sq('SELECT * FROM media_servers ORDER BY name')).rows,
    decrypt: (row) => decryptSecret(cipher, row),
    log,
  });
  const liveState = createLiveState({ log });
  const demand = createDemand({ ttlMs: opts.demandTtlMs ?? DEMAND_TTL_MS });
  // 変換プログラムへ伝える大きさ・フレームレート・ビットレートと、仕事を聞く間隔（preview-jobs の応答）
  const previewVideo = Object.freeze({ ...PREVIEW_VIDEO, ...(opts.previewVideo || {}) });
  const previewPollMs = opts.previewPollMs ?? PREVIEW_POLL_MS;
  const sync = createSync({
    registry, liveState, list: opts.listLiveVideo || listLive, log,
    checkDevices: (server, devices) => checkDeviceRooms(server, devices),
    intervalMs: opts.syncIntervalMs ?? 60000, startDelayMs: opts.syncStartDelayMs ?? 1500, timeoutMs: opts.syncTimeoutMs ?? 8000,
  });
  const publishAudio = !!opts.publishAudio;

  // 台帳から消えた・Secret を失ったサーバの配信中は外す
  registry.onChange(({ lost }) => {
    for (const id of lost) liveState.clearServer(id);
  });

  // ---- 配信中の判定（deps.live）----
  // 演目 → 大会（live:status の宛先。演目の大会は変わらない）
  const eventIds = new Map();
  async function eventOf(programId) {
    if (eventIds.has(programId)) return eventIds.get(programId);
    const r = await sq('SELECT event_id FROM programs WHERE id = $1', [programId]);
    const id = r.rows[0] ? r.rows[0].event_id : null;
    if (id) {
      if (eventIds.size >= 10000) eventIds.clear();
      eventIds.set(programId, id);
    }
    return id;
  }
  const liveListeners = new Set();
  const tell = (change) => {
    for (const fn of liveListeners) {
      try {
        fn(change);
      } catch (e) {
        log.error(`[live] 配信状態の知らせの処理に失敗: ${e.message}`);
      }
    }
  };
  liveState.onChange((c) => {
    if (c.kind === 'device') {
      tell({ deviceCode: c.code, live: c.live, startedAt: c.startedAt });
      return;
    }
    // 演者映像（ブラウザのカメラ。部屋の名前にトラックの ID が入っている。14 §10.3）
    if (c.kind === 'camera') {
      if (c.live) stoppedCameras.delete(c.trackId); // また送り始めた: 「自分で止めた」の印を消す
      tellCamera(c.trackId);
      return;
    }
    if (c.kind === 'compose') return; // 完成映像（サーバ合成）。compose.js が直接見る（16 §6.3）
    if (c.live) stoppedPrograms.delete(c.programId); // また配信が始まった: 「発表者が止めた」の印を消す
    tellProgram(c.programId);
  });

  // ---- 「発表者が止めた」の印（2026-12-07。09 §7.17）----
  //   発表者が「配信停止」を押したことを、発表ページが切る前に知らせてくる（POST /api/livekit/publish-stopped）。
  //   画面と合成プログラムは、映像が途切れても最後の絵を残す（異常の扱い）が、この印のある演目は残さない（待機の表示）。
  //   メモリの中だけ（配信の状態と同じ。LT を起動し直すと消える＝異常の扱いになる）。次に配信が始まったら消す。
  const stoppedPrograms = new Set();
  /** 演目の配信の状態（と、この印）を知らせる。大会を引いてから。知らせる時点の状態を読む（引く間に変わっても、最後に届くのは今の状態） */
  function tellProgram(programId) {
    return eventOf(programId).then((eventId) => {
      if (!eventId) return;
      const s = liveState.statusOf(programId);
      tell({ programId, eventId, live: s.live, startedAt: s.startedAt, stopped: stoppedPrograms.has(programId) });
    }).catch((e) => log.error(`[live] 演目の大会を引けません: ${e.message}`));
  }
  /** 「発表者が止めた」の印を付けて知らせる（配信の状態の変化と同じ知らせ）。@returns {Promise<void>} 知らせ終えたら */
  function markStopped(programId) {
    if (stoppedPrograms.has(programId)) return Promise.resolve();
    if (stoppedPrograms.size >= 10000) stoppedPrograms.clear(); // 止めたまま二度と配信しない演目が溜まり続けないように
    stoppedPrograms.add(programId);
    return tellProgram(programId);
  }
  // ---- 「カメラ入力を自分で止めた」の印（2026-12-08。14 §7.1）----
  //   演目の「発表者が止めた」と同じ考え方。カメラ入力のウィンドウで「停止」を押したことを、切る前に知らせてくる
  //   （POST /api/livekit/camera-stopped）。カメラ割込み中に演者映像が途切れても、画面と合成プログラムは最後の絵を残す
  //   （異常の扱い）が、この印のあるトラックは残さず、演目の映像に戻す。メモリの中だけ。次に送り始めたら消す。
  const stoppedCameras = new Set();
  function tellCamera(trackId) {
    const s = liveState.cameraStatus(trackId);
    tell({ cameraTrackId: trackId, live: s.live, startedAt: s.startedAt, stopped: stoppedCameras.has(trackId) });
  }
  /** 「カメラ入力を自分で止めた」の印を付けて知らせる（演者映像の配信の状態の知らせと同じ） */
  function markCameraStopped(trackId) {
    if (stoppedCameras.has(trackId)) return;
    if (stoppedCameras.size >= 10000) stoppedCameras.clear();
    stoppedCameras.add(trackId);
    tellCamera(trackId);
  }
  const live = Object.freeze({
    /** {live, startedAt, stopped}。stopped は「発表者が止めた」の印 */
    statusOf: (programId) => ({ ...liveState.statusOf(programId), stopped: stoppedPrograms.has(programId) }),
    isProgramLive: (programId) => liveState.isProgramLive(programId),
    deviceStatus: (code) => liveState.deviceStatus(code),
    /** {live, startedAt, stopped}。stopped は「カメラ入力を自分で止めた」の印 */
    cameraStatus: (trackId) => ({ ...liveState.cameraStatus(trackId), stopped: stoppedCameras.has(trackId) }),
    onChange(fn) {
      liveListeners.add(fn);
      return () => liveListeners.delete(fn);
    },
  });

  // ---- サーバ合成（16）----
  //   removeParticipant: 合成キーを替えたとき、前の合成プログラムを部屋から外す
  const compose = createCompose({ sq, registry, liveState, live, bus, log, removeParticipant, opts: opts.compose || {} });

  // ---- 中継サーバ ----
  /** トークンを出せるサーバ（無い・停止・Secret を復号できないなら MEDIA_SERVER_UNAVAILABLE） */
  async function usableServer(id) {
    const s = id ? await registry.find(id) : null;
    if (!s || !s.usable) throw unavailable();
    return s;
  }

  // ---- Webhook（POST /api/livekit/webhook）----
  const receivers = new WeakMap();
  /**
   * 署名を確かめて配信状態へ取り込む。iss（API Key）で台帳のサーバを引き、そのサーバの Secret で検証する。
   * @returns {Promise<boolean>} 受け付けたか（知らない iss・検証の失敗は false）
   */
  async function webhook(body, authHeader) {
    const token = String(authHeader || '').replace(/^Bearer\s+/i, '');
    const server = await registry.findByApiKey(issuerOf(token));
    if (!server || !server.ready) return false;
    let receiver = receivers.get(server);
    if (!receiver) {
      receiver = new WebhookReceiver(server.apiKey, server.secret);
      receivers.set(server, receiver);
    }
    let ev;
    try {
      ev = await receiver.receive(body, token);
    } catch {
      return false;
    }
    liveState.handleWebhook(server.id, ev);
    // 演目の部屋で映像の送出が始まった: 「発表者が止めた」の印を消す（09 §7.17）。配信中の判定が変わらないとき（止めた知らせを
    // 取りこぼしたまま、次の配信が始まった）も、ここで消える
    if (ev.event === 'track_published' && isVideo(ev.track)) {
      const parsed = rooms.parseRoom(ev.room && ev.room.name);
      if (parsed && parsed.kind === 'program' && stoppedPrograms.delete(parsed.programId)) tellProgram(parsed.programId);
      if (parsed && parsed.kind === 'camera' && stoppedCameras.delete(parsed.trackId)) tellCamera(parsed.trackId);
    }
    // 中継サーバへの応答は待たせない（外すのは別の依頼。失敗は記録だけ）
    const check = checkDeviceJoin(server, ev)
      .catch((e) => log.error(`[device] NanoKVM の部屋の入室を確かめられません: ${e.message}`))
      .then(() => checkComposeJoin(server, ev))
      .catch((e) => log.error(`[compose] 合成プログラムの入室を確かめられません: ${e.message}`))
      .finally(() => joinChecks.delete(check));
    joinChecks.add(check);
    return true;
  }

  /**
   * 入室の知らせ（participant_joined）: 合成プログラムの identity（lt-compose-…）で入ってきた参加者を確かめる（16 §11）。
   * 2026-12-06 の点検: 合成キーを発行し直しても・消しても、前のキーで受け取ったトークン（6 時間有効）で入り直せた。
   * トークンに入れた合成キーの世代（参加者の metadata）が今のキーと違えば、部屋から外す（NanoKVM のキーと同じ考え方）。
   * 世代の無いトークン（この確かめを入れる前に出したもの。6 時間で無くなる）は残す。
   * @returns {Promise<boolean>} 外したか
   */
  async function checkComposeJoin(server, ev) {
    if (!ev || ev.event !== 'participant_joined') return false;
    const room = ev.room && ev.room.name;
    const who = ev.participant;
    if (!who || typeof who.identity !== 'string' || !who.identity.startsWith(rooms.composeIdentity('')) || !rooms.parseRoom(room)) return false;
    const valid = (metadata) => {
      const gen = tokens.keyGenerationOf(metadata);
      if (!gen) return true;
      const now = registry.get(server.id);
      return !!now && gen === tokens.composeKeyGeneration(now.composeKeyHash);
    };
    if (valid(who.metadata)) return false;
    // 見つけてから外すまでに、今のキーのトークンで入り直していたら残す
    const removed = await removeParticipantUnless(server, room, who.identity, valid);
    if (removed) log.warn(`[compose] 部屋 ${room} に入った合成プログラムを外しました（今の合成キーより前に出したトークン）`);
    return removed;
  }

  const joinChecks = new Set(); // 進行中の入室の確かめ
  const moveCuts = new Set(); // 進行中の「中継サーバが替わった演目の発表者を、前のサーバから外す」

  /**
   * NanoKVM の部屋（lt-dev-<code>）に、送出の identity で居る参加者を確かめる（入室の知らせ・1 分ごとの照合から）。
   * 残すのは、デバイスが NanoKVM・有効で、トークンのキーの世代が今のキーと同じときだけ。それ以外（発行し直す前のキーの
   * トークン・世代の無い古いトークン・無効や削除済みのデバイス）は部屋から外す。実機の NanoKVM は切られるたびにトークンを
   * 取り直すので、正規の機器は今の世代で入り直す。
   * @param {{room: string, code: string, identity: string, metadata?: string}} who metadata は見つけた時点のもの
   * @param {string} found ログに出す見つけ方（「に入った」「に残っていた」）
   * @returns {Promise<boolean>} 外したか
   */
  async function checkDeviceParticipant(server, who, found) {
    const d = (await sq('SELECT kind, status, key_hash FROM devices WHERE code = $1', [who.code])).rows[0];
    const current = d && d.kind === 'nanokvm' && d.status === 'active' ? keyGeneration(d.key_hash) : null;
    const valid = (metadata) => !!current && tokens.keyGenerationOf(metadata) === current;
    if (valid(who.metadata)) return false;
    // 見つけてから外すまでに正規の機器が入り直していたら残す（外す直前に、今の参加者の世代を確かめる）
    const removed = await removeParticipantUnless(server, who.room, who.identity, valid);
    if (removed) {
      const why = !d ? '台帳に無いデバイス' : (d.status !== 'active' ? '無効のデバイス' : '今のキーより前に出したトークン');
      log.warn(`[device] NanoKVM の部屋 ${who.room} ${found}参加者を外しました（${why}）`);
    }
    return removed;
  }

  /** 入室の知らせ（participant_joined）: NanoKVM の部屋に送出の identity で入ってきた参加者を確かめる。視聴・変換（別の identity。受信だけ）は見ない */
  async function checkDeviceJoin(server, ev) {
    if (!ev || ev.event !== 'participant_joined') return false;
    const room = ev.room && ev.room.name;
    const parsed = rooms.parseRoom(room);
    const who = ev.participant;
    if (!parsed || parsed.kind !== 'device' || !who || who.identity !== rooms.deviceIdentity(parsed.code)) return false;
    return checkDeviceParticipant(server, { room, code: parsed.code, identity: who.identity, metadata: who.metadata }, 'に入った');
  }

  /**
   * 1 分ごとの照合: NanoKVM の部屋に居る送出の参加者を、入室の知らせと同じ判定で確かめる。
   * 再発行・無効化・削除のときに中継サーバへ届かなかった分、知らせの取りこぼし、LT の停止中の入室が、ここで片付く。
   * 1 つの失敗でほかを止めない（記録だけ）。
   * @param {Array<{room: string, code: string, identity: string, metadata?: string}>} devices sync.js の listLive の devices
   * @returns {Promise<number>} 外した数
   */
  async function checkDeviceRooms(server, devices) {
    let n = 0;
    for (const who of devices) {
      try {
        if (await checkDeviceParticipant(server, who, 'に残っていた')) n += 1;
      } catch (e) {
        log.error(`[device] NanoKVM の部屋 ${who.room} の参加者を確かめられません: ${e.message}`);
      }
    }
    return n;
  }

  // ---- 視聴・プレビュー（画面の API。q はテナントの文脈）----
  /** 演目の実効ソースの接続情報。@returns {Promise<{server, source, program}|null>} */
  async function programTarget(q, programId) {
    const got = await sources.programSource(q, programId);
    if (!got) return null;
    return { ...got, server: await usableServer(got.source.serverId) };
  }

  /**
   * トラックの演者映像の接続情報（14 §10.2）。使わないトラックは null。
   * 載せる中継サーバが決まらない・使えないときは MEDIA_SERVER_UNAVAILABLE。
   * @returns {Promise<{server, source, track}|null>}
   */
  async function cameraTarget(q, trackId) {
    const got = await sources.trackCamera(q, trackId);
    if (!got) return null;
    return { ...got, server: await usableServer(got.source.serverId) };
  }

  /** 一括プレビュー（トラック）。需要を延ばし、タイルと中継サーバごとの接続情報を返す */
  async function multiview(q, track) {
    demand.touch(track.id);
    const progs = await sources.trackSources(q, track.id);
    const kvms = await sources.eventNanoKvms(q, track.event_id);
    const cam = await sources.trackCamera(q, track.id); // 演者映像（使わないトラックは null。14 §8.2）
    if (!registry.list().length) await registry.reload().catch(() => {});
    if (!registry.list().some((s) => s.ready && s.hasPreviewKey)) {
      throw new ApiError(503, 'PREVIEW_UNCONFIGURED', 'プレビュー変換が設定されていません（中継サーバの変換キー）');
    }
    const serverIds = [...new Set([...progs.map((x) => x.source.serverId), ...kvms.map((d) => d.serverId),
      ...(cam && cam.source.serverId ? [cam.source.serverId] : [])])];
    const servers = [];
    for (const id of serverIds) {
      const s = await registry.find(id);
      if (s && s.usable && s.hasPreviewKey) servers.push(s);
    }
    const covered = new Set(servers.map((s) => s.id));
    const liveOf = (src) => liveState.isRoomLive(src.serverId, src.room);
    const room = rooms.previewRoom(track.id);
    return {
      ttlSec: tokens.TTL.preview,
      onAirProgramId: track.on_air_program_id || null,
      tiles: progs.map(({ program, source }) => ({
        programId: program.id, title: program.title, status: program.status,
        sourceId: source.sourceId, sourceKind: source.kind, sourceLabel: source.label,
        live: liveOf(source), preview: covered.has(source.serverId),
      })),
      devices: kvms.map((d) => ({ id: d.id, sourceId: d.sourceId, name: d.name, live: liveOf(d), preview: covered.has(d.serverId) })),
      camera: cam ? {
        sourceId: cam.source.sourceId, sourceKind: cam.source.kind, label: cam.source.label,
        live: !!cam.source.serverId && liveOf(cam.source), preview: covered.has(cam.source.serverId),
        cut: !!(cam.track.camera_cut_enabled && cam.track.camera_cut),
      } : null,
      servers: servers.map((s) => ({ url: s.wsUrl, room, token: tokens.previewToken(s, room, 'multiview') })),
    };
  }

  // ---- 変換のジョブ（POST /api/livekit/preview-jobs。サービスキーでサーバが決まる）----
  /** v1 と同じ形 {pollMs, video, jobs: [{eventId, room: {url, name, token}, sources: [{id, room, token}]}]}。eventId はジョブの鍵（v2 はトラック） */
  async function previewJobs(server) {
    const jobs = [];
    for (const trackId of demand.active()) {
      const t = (await sq('SELECT id, event_id FROM tracks WHERE id = $1', [trackId])).rows[0];
      if (!t) continue;
      const cam = await sources.trackCamera(sq, trackId); // 演者映像（14 §10.4。変換プログラムは識別子ごとにそのまま変換する）
      const list = [...(await sources.trackSources(sq, trackId)).map((x) => x.source), ...(await sources.eventNanoKvms(sq, t.event_id)),
        ...(cam ? [cam.source] : [])];
      const mine = list.filter((s) => s.serverId === server.id);
      if (!mine.length) continue; // このサーバに載っているソースが無いトラックは、このサーバの仕事ではない
      const seen = new Set();
      const srcs = [];
      for (const s of mine) {
        if (seen.has(s.sourceId) || !liveState.isRoomLive(server.id, s.room)) continue;
        seen.add(s.sourceId);
        srcs.push({ id: s.sourceId, room: s.room, token: tokens.transcoderSourceToken(server, s.room) });
      }
      jobs.push({
        eventId: trackId,
        trackId,
        room: { url: server.wsUrl, name: rooms.previewRoom(trackId), token: tokens.transcoderPublishToken(server, trackId) },
        sources: srcs,
      });
    }
    return { pollMs: previewPollMs, video: previewVideo, jobs };
  }

  const onChanged = () => {
    registry.reload().catch((e) => log.error(`[media] 中継サーバの台帳を読めません: ${e.message}`));
  };

  return {
    registry,
    liveState,
    sync,
    demand,
    live,
    markStopped,
    markCameraStopped,
    compose,
    publishAudio,
    usableServer,
    programTarget,
    cameraTarget,
    multiview,
    previewJobs,
    webhook,
    /** 部屋の数と参加者の数（メトリクス画面。07 §18。opts.countRooms で差し替えられる＝試験） */
    countRooms: (server) => (opts.countRooms || countRooms)(server),
    /** 台帳を読み直す（試験・管理の API の後） */
    reload: () => registry.reload(),
    /** 進行中の「NanoKVM の部屋の入室の確かめ」が終わるのを待つ（試験） */
    joinChecksSettled: async () => {
      while (joinChecks.size) await Promise.all([...joinChecks]);
    },
    /**
     * 参加者を部屋から外す（W8: NanoKVM のホームの付け替え・キーの再発行・無効化・削除）。
     * @returns {Promise<boolean>} 外したか（居なければ false）。中継サーバが使えない・届かないときは例外（呼び出し側が記録する）
     */
    removeParticipant: async (serverId, room, identity) => {
      const s = registry.get(serverId);
      if (!s || !s.ready) throw new Error('中継サーバが台帳に無いか、API Secret を復号できません');
      return removeParticipant(s, room, identity);
    },
    /**
     * 演目の中継サーバが替わった（07 §4）: 前のサーバで配信中なら、発表者を前の部屋から外す（配信は切れる。発表ページで
     * 始め直すと、新しいサーバにつながる）。外す依頼は待たない（中継サーバが応答しなくても、設定の操作を待たせない）。
     * 届かなかったら記録だけ（落ちているサーバなら、配信はすでに切れている）。
     * @returns {boolean} 前のサーバで配信中だったか（＝配信が切れるか）
     */
    programMoved(programId, previousServerId) {
      const room = rooms.programRoom(programId);
      if (!previousServerId || !liveState.isRoomLive(previousServerId, room)) return false;
      const s = registry.get(previousServerId);
      const cut = s && s.ready
        ? removeParticipant(s, room, rooms.presentIdentity(programId))
        : Promise.reject(new Error('中継サーバが台帳に無いか、API Secret を復号できません'));
      const p = cut.then(
        (removed) => { if (removed) log.info(`[live] 演目 ${programId} の中継サーバが替わったので、前のサーバ（${s.name}）から発表者を外しました`); },
        (e) => log.warn(`[live] 演目 ${programId} の中継サーバが替わりましたが、前のサーバから発表者を外せませんでした（${e && e.message}）`),
      ).finally(() => moveCuts.delete(p));
      moveCuts.add(p);
      return true;
    },
    /** 進行中の「前のサーバから発表者を外す」が終わるのを待つ（試験） */
    moveCutsSettled: async () => {
      while (moveCuts.size) await Promise.all([...moveCuts]);
    },
    /** 台帳を読み、照合を始め、台帳の変更の知らせを受ける */
    async start() {
      if (bus) bus.on('media_servers.changed', onChanged);
      try {
        await registry.reload();
      } catch (e) {
        log.error(`[media] 中継サーバの台帳を読めません: ${e.message}`);
      }
      sync.start();
      compose.start();
    },
    stop() {
      if (bus) bus.off('media_servers.changed', onChanged);
      sync.stop();
      compose.stop();
    },
  };
}

module.exports = { createMedia, issuerOf, PREVIEW_VIDEO };
