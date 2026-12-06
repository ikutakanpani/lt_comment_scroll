'use strict';

// 配信中の判定（中継サーバごと・部屋ごと）。仕様: doc/v2/07_media_servers.md §7・§8、v1 の doc/02_design/live_sync_spec.md
//   LiveKit の Webhook（速い経路）と照合（補正）で、部屋ごとに公開中の映像トラックを数える。状態はメモリだけ
//   （LT を再起動しても、起動の 1.5 秒後の照合で戻る）。
//   - 演目の配信中 = 演目の画面共有の部屋（lt-<演目ID>）が、どれかの中継サーバで映像を出している（発表者が配信中。v1 と同じ）。
//     入力ソースが NanoKVM でも、演目の「配信中」は画面共有のこと（中継サーバの付け替えの判定 PROGRAM_LIVE もこれ）。
//   - NanoKVM の配信中 = lt-dev-<code> の部屋（ホームの中継サーバ）。
//   - 演者映像（ブラウザのカメラ）の配信中 = lt-cam-<トラックID> の部屋（14 §10.3。演目の「配信中」には数えない）。
//   - 一括プレビューの部屋（lt-pv-）・LT の規則でない部屋は数えない。
//   照合の最中に Webhook が届いた部屋は、その回の照合では書き換えない（古い一覧で新しい知らせを消さない。v1 と同じ）。

const { parseRoom, programRoom, deviceRoom, cameraRoom } = require('./rooms');

// TrackType: AUDIO=0・VIDEO=1（Webhook・照合の JSON では名前のこともある）
const isVideo = (t) => !!t && (t.type === 1 || t.type === 'VIDEO');

/**
 * @param {{ now?: () => number, log?: Console }} [opts]
 */
function createLiveState({ now = Date.now, log = console } = {}) {
  // serverId -> Map(room -> { pubs: Map(identity -> Set(sid)), startedAt: number|null, lastEventAt: number })
  const servers = new Map();
  const listeners = new Set();

  const roomsOf = (serverId) => {
    let m = servers.get(serverId);
    if (!m) {
      m = new Map();
      servers.set(serverId, m);
    }
    return m;
  };
  const entryOf = (serverId, room) => {
    const m = roomsOf(serverId);
    let e = m.get(room);
    if (!e) {
      e = { pubs: new Map(), startedAt: null, lastEventAt: 0 };
      m.set(room, e);
    }
    return e;
  };
  const liveEntry = (e) => {
    if (!e) return false;
    for (const set of e.pubs.values()) if (set.size) return true;
    return false;
  };

  /** そのサーバで、その部屋が映像を出しているか */
  function isRoomLive(serverId, room) {
    const m = servers.get(serverId);
    return liveEntry(m && m.get(room));
  }

  /** 部屋の状態（どれかのサーバで出ていれば配信中。開始時刻は最も早いもの） */
  function roomStatus(room) {
    let startedAt = null;
    let live = false;
    for (const m of servers.values()) {
      const e = m.get(room);
      if (!liveEntry(e)) continue;
      live = true;
      if (e.startedAt !== null && (startedAt === null || e.startedAt < startedAt)) startedAt = e.startedAt;
    }
    return { live, startedAt: live ? startedAt : null };
  }

  function emit(room, status) {
    const parsed = parseRoom(room);
    if (!parsed || parsed.kind === 'preview') return;
    const ref = parsed.kind === 'program' ? { programId: parsed.programId }
      : (parsed.kind === 'camera' || parsed.kind === 'compose' ? { trackId: parsed.trackId } : { code: parsed.code });
    const change = { room, kind: parsed.kind, ...ref, ...status };
    for (const fn of listeners) {
      try {
        fn(change);
      } catch (e) {
        log.error(`[live] 配信状態の知らせの処理に失敗: ${e.message}`);
      }
    }
  }

  /** 部屋の状態を変える（全体で配信中かが変わったら知らせる） */
  function mutate(serverId, room, fn) {
    const before = roomStatus(room).live;
    const e = entryOf(serverId, room);
    const wasLive = liveEntry(e);
    fn(e);
    const isLive = liveEntry(e);
    if (isLive && !wasLive) e.startedAt = now();
    if (!isLive) {
      e.startedAt = null;
      if (!e.pubs.size && !e.lastEventAt) servers.get(serverId).delete(room);
    }
    const after = roomStatus(room);
    if (after.live !== before) emit(room, after);
  }

  const counted = (room) => {
    const p = parseRoom(room);
    return !!p && p.kind !== 'preview';
  };

  /** 検証済みの Webhook（WebhookEvent）を取り込む */
  function handleWebhook(serverId, ev) {
    const room = ev && ev.room && ev.room.name;
    if (!serverId || !counted(room)) return;
    const identity = ev.participant && ev.participant.identity;
    const sid = ev.track && ev.track.sid;
    mutate(serverId, room, (e) => {
      e.lastEventAt = now();
      switch (ev.event) {
        case 'track_published':
          if (isVideo(ev.track) && identity && sid) {
            if (!e.pubs.has(identity)) e.pubs.set(identity, new Set());
            e.pubs.get(identity).add(sid);
          }
          break;
        case 'track_unpublished':
          if (identity && sid && e.pubs.has(identity)) {
            e.pubs.get(identity).delete(sid);
            if (!e.pubs.get(identity).size) e.pubs.delete(identity);
          }
          break;
        case 'participant_left':
          if (identity) e.pubs.delete(identity);
          break;
        case 'room_finished':
          e.pubs.clear();
          break;
        default:
          break;
      }
    });
  }

  /**
   * 照合: そのサーバの公開中の映像トラックの一覧で置き換える（since 以降に Webhook が届いた部屋は飛ばす）。
   * @param {Array<{room: string, identity: string, sid: string}>} tracks
   * @returns {{added: number, removed: number, live: number}}
   */
  function reconcile(serverId, tracks, since) {
    const next = new Map();
    for (const t of tracks || []) {
      if (!t || !counted(t.room) || !t.identity || !t.sid) continue;
      if (!next.has(t.room)) next.set(t.room, new Map());
      const m = next.get(t.room);
      if (!m.has(t.identity)) m.set(t.identity, new Set());
      m.get(t.identity).add(t.sid);
    }
    let added = 0;
    let removed = 0;
    const known = servers.get(serverId) || new Map();
    for (const room of new Set([...known.keys(), ...next.keys()])) {
      const e = known.get(room);
      if (e && e.lastEventAt >= since) continue;
      const before = isRoomLive(serverId, room);
      mutate(serverId, room, (x) => {
        x.pubs = next.get(room) || new Map();
        x.lastEventAt = 0;
      });
      const after = isRoomLive(serverId, room);
      if (after && !before) added += 1;
      if (!after && before) removed += 1;
    }
    let live = 0;
    for (const room of (servers.get(serverId) || new Map()).keys()) if (isRoomLive(serverId, room)) live += 1;
    return { added, removed, live };
  }

  /** そのサーバの状態を捨てる（応答なし・台帳から消えた）。配信中でなくなった部屋は知らせる */
  function clearServer(serverId) {
    const m = servers.get(serverId);
    if (!m) return 0;
    let n = 0;
    for (const room of [...m.keys()]) {
      if (isRoomLive(serverId, room)) n += 1;
      mutate(serverId, room, (e) => {
        e.pubs = new Map();
        e.lastEventAt = 0;
      });
    }
    servers.delete(serverId);
    return n;
  }

  /** そのサーバで配信中の部屋の数（目安の警告・第 2 段階のメトリクス） */
  function liveCount(serverId) {
    let n = 0;
    for (const room of (servers.get(serverId) || new Map()).keys()) {
      // 完成映像（サーバ合成の出力）は、配信中の数に数えない（16 §6.3）
      if (isRoomLive(serverId, room) && parseRoom(room).kind !== 'compose') n += 1;
    }
    return n;
  }

  return {
    handleWebhook,
    reconcile,
    clearServer,
    isRoomLive,
    roomStatus,
    liveCount,
    statusOf: (programId) => roomStatus(programRoom(programId)),
    isProgramLive: (programId) => roomStatus(programRoom(programId)).live,
    deviceStatus: (code) => roomStatus(deviceRoom(code)),
    cameraStatus: (trackId) => roomStatus(cameraRoom(trackId)),
    /** 変化の知らせ {room, kind: 'program'|'device'|'camera'|'compose', programId?|code?|trackId?, live, startedAt}。@returns {() => void} */
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

module.exports = { createLiveState, isVideo };
