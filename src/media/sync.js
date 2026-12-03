'use strict';

// 配信中の照合（中継サーバごとに並行）。仕様: doc/v2/07_media_servers.md §8、v1 の doc/02_design/live_sync_spec.md
//   起動の 1.5 秒後と 1 分ごとに、各サーバの RoomService（ListRooms → 参加者のいる部屋だけ ListParticipants）で
//   公開中の映像トラックを集め、liveState を補正する。読み取りだけ。1 台あたり 8 秒で打ち切り、1 台の失敗がほかを止めない。
//   2 回続けて失敗したサーバは「応答なし」とし、そのサーバの部屋の配信中を外す（落ちたサーバの演目を付け替えられるように）。
//   応答が戻れば、通常の照合で戻る。ログは内容が変わったときだけ 1 行（v1 と同じ）。
//   NanoKVM の部屋の番（2026-12-01 の確かめの指摘）: 照合のついでに、NanoKVM の部屋（lt-dev-<code>）に送出の identity で居る
//   参加者も集め、checkDevices（media/index.js の checkDeviceRooms）へ渡す。キーの再発行・無効化・削除のときに中継サーバへ
//   届かなかった分、入室の知らせ（Webhook）の取りこぼし、LT の停止中の入室を、次の照合で外すため（ここだけは読み取りではない）。
//   この確かめの失敗は記録だけで、配信中の照合の結果・サーバの応答の判定には数えない。

const { RoomServiceClient } = require('livekit-server-sdk');
const { parseRoom, deviceIdentity } = require('./rooms');
const { isVideo } = require('./liveState');

const PER_SERVER_MS = 8000;

/**
 * LiveKit の RoomService で、LT の部屋（一括プレビューを除く）の公開中の映像トラックと、NanoKVM の部屋に送出の identity
 * （lt-dev-<code>）で居る参加者を集める（映像を出していなくても数える。視聴・変換は別の identity なので入らない）。
 * @returns {Promise<{tracks: Array<{room: string, identity: string, sid: string}>,
 *                    devices: Array<{room: string, code: string, identity: string, metadata: string}>}>}
 */
async function listLive(server) {
  const svc = new RoomServiceClient(server.apiUrl, server.apiKey, server.secret, { requestTimeout: PER_SERVER_MS / 1000, failover: false });
  const tracks = [];
  const devices = [];
  for (const r of await svc.listRooms()) {
    const p = parseRoom(r.name);
    if (!p || p.kind === 'preview' || !r.numParticipants) continue;
    for (const part of await svc.listParticipants(r.name)) {
      for (const t of part.tracks || []) if (isVideo(t)) tracks.push({ room: r.name, identity: part.identity, sid: t.sid });
      if (p.kind === 'device' && part.identity === deviceIdentity(p.code)) {
        devices.push({ room: r.name, code: p.code, identity: part.identity, metadata: part.metadata || '' });
      }
    }
  }
  return { tracks, devices };
}

/** 公開中の映像トラックだけ（前からの形）。@returns {Promise<Array<{room: string, identity: string, sid: string}>>} */
const listLiveVideo = async (server) => (await listLive(server)).tracks;

/**
 * 部屋の数と、参加者の数の合計（メトリクス画面の「接続数」。07 §18）。一覧を 1 回取るだけ（参加者の中身は読まない）。
 * @returns {Promise<{rooms: number, participants: number}>}
 */
async function countRooms(server, timeoutMs = 4000) {
  const svc = new RoomServiceClient(server.apiUrl, server.apiKey, server.secret, { requestTimeout: timeoutMs / 1000, failover: false });
  const rooms = await svc.listRooms();
  let participants = 0;
  for (const r of rooms) participants += Number(r.numParticipants) || 0;
  return { rooms: rooms.length, participants };
}

const roomService = (server) => new RoomServiceClient(server.apiUrl, server.apiKey, server.secret, { requestTimeout: PER_SERVER_MS / 1000, failover: false });
// 部屋・参加者が居ない（LiveKit の Twirp の not_found）
const isNotFound = (e) => !!e && (e.status === 404 || e.code === 'not_found');

/**
 * 参加者を部屋から外す（NanoKVM のホームの付け替え・キーの再発行・無効化・削除）。
 * 居ないのは誤りにしない（false）。中継サーバに届かない・断られたときは例外にする（呼び出し側が記録する。
 * 2026-12-01: それまでは失敗も false にしていて、外せなかったことが記録に残らなかった）。
 * @returns {Promise<boolean>} 外したか
 */
async function removeParticipant(server, room, identity) {
  try {
    await roomService(server).removeParticipant(room, identity);
    return true;
  } catch (e) {
    if (isNotFound(e)) return false;
    throw e;
  }
}

/**
 * いま部屋に居る参加者を確かめてから外す（入室の知らせで NanoKVM の部屋の参加者を外すとき。media/index.js）。
 * 外すのは部屋と identity の指定なので、知らせが届くまでに正規の機器が同じ identity で入り直していたら、そちらを外してしまう。
 * 外す直前に今の参加者の metadata を読み、keep が true なら外さない。
 * @param {(metadata: string) => boolean} keep 今の参加者を残すか
 * @returns {Promise<boolean>} 外したか（もう居ない・残したなら false）
 */
async function removeParticipantUnless(server, room, identity, keep) {
  const svc = roomService(server);
  let now;
  try {
    now = await svc.getParticipant(room, identity);
  } catch (e) {
    if (isNotFound(e)) return false;
    throw e;
  }
  if (keep(now ? now.metadata : '')) return false;
  try {
    await svc.removeParticipant(room, identity);
    return true;
  } catch (e) {
    if (isNotFound(e)) return false;
    throw e;
  }
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${ms / 1000} 秒で応答がありません`)), ms);
      if (timer.unref) timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * @param {{ registry: ReturnType<import('./registry').createRegistry>, liveState: ReturnType<import('./liveState').createLiveState>,
 *           list?: (server: object) => Promise<Array|{tracks: Array, devices?: Array}>,
 *           checkDevices?: (server: object, devices: Array) => Promise<unknown>, intervalMs?: number, startDelayMs?: number,
 *           timeoutMs?: number, failLimit?: number, log?: Console, now?: () => number }} deps
 *   list: 映像トラックの配列（前からの形）か、{tracks, devices}（listLive）を返す。
 *   checkDevices: NanoKVM の部屋の参加者（devices）の確かめ（外すのはこの中。省くと確かめない）。
 */
function createSync({
  registry, liveState, list = listLive, checkDevices = null, intervalMs = 60000, startDelayMs = 1500, timeoutMs = PER_SERVER_MS,
  failLimit = 2, log = console, now = Date.now,
}) {
  const health = new Map(); // serverId -> { failures, down, problem }
  let running = null;
  let timers = [];

  const stateOf = (id) => {
    if (!health.has(id)) health.set(id, { failures: 0, down: false, problem: '' });
    return health.get(id);
  };

  async function syncServer(server, reason) {
    const h = stateOf(server.id);
    const since = now();
    try {
      const got = await withTimeout(Promise.resolve().then(() => list(server)), timeoutMs);
      const tracks = Array.isArray(got) ? got : got.tracks;
      const devices = (!Array.isArray(got) && got.devices) || [];
      const r = liveState.reconcile(server.id, tracks, since);
      // NanoKVM の部屋の番（失敗は記録だけ。配信中の照合の結果は変えない）
      if (checkDevices && devices.length) {
        await withTimeout(Promise.resolve().then(() => checkDevices(server, devices)), timeoutMs)
          .catch((e) => log.error(`[device] ${server.name} の NanoKVM の部屋を確かめられません（${e && e.message}）`));
      }
      if (h.down || h.problem) log.info(`[live] ${server.name} との照合が戻りました（配信中 ${r.live} 件）`);
      else if (reason === 'startup') log.info(`[live] 起動時に ${server.name} と照合しました（配信中 ${r.live} 件）`);
      else if (r.added || r.removed) log.info(`[live] ${server.name} と照合して補正しました（開始 ${r.added}・停止 ${r.removed}、配信中 ${r.live} 件）`);
      h.failures = 0;
      h.down = false;
      h.problem = '';
      return r;
    } catch (e) {
      h.failures += 1;
      const msg = `[live] ${server.name} と照合できません（${e && e.message}）`;
      if (h.failures >= failLimit && !h.down) {
        h.down = true;
        const n = liveState.clearServer(server.id);
        log.error(`${msg}。${failLimit} 回続けて失敗したので「応答なし」とし、配信中の扱いを外しました（${n} 件）`);
      } else if (msg !== h.problem) {
        log.error(`${msg}。通知だけで続けます`);
      }
      h.problem = msg;
      return null;
    }
  }

  /** 1 回照合する（重ならない）。台帳も読み直す */
  function syncOnce(reason = 'periodic') {
    if (running) return running;
    running = (async () => {
      try {
        await registry.reload();
      } catch (e) {
        log.error(`[live] 中継サーバの台帳を読めません（${e.message}）。前の台帳で続けます`);
      }
      const targets = registry.list().filter((s) => s.ready);
      for (const id of health.keys()) if (!targets.some((s) => s.id === id)) health.delete(id);
      await Promise.all(targets.map((s) => syncServer(s, reason)));
    })().finally(() => {
      running = null;
    });
    return running;
  }

  function start() {
    stop();
    if (!intervalMs) return;
    const t1 = setTimeout(async () => {
      await syncOnce('startup');
      const t2 = setInterval(() => { syncOnce('periodic'); }, intervalMs);
      if (t2.unref) t2.unref();
      timers.push(t2);
    }, startDelayMs);
    if (t1.unref) t1.unref();
    timers = [t1];
  }

  function stop() {
    for (const t of timers) {
      clearTimeout(t);
      clearInterval(t);
    }
    timers = [];
  }

  return {
    start,
    stop,
    syncOnce,
    /** サーバの応答（null = まだ照合していない） @returns {{up: boolean|null, failures: number}} */
    health: (serverId) => {
      const h = health.get(serverId);
      return h ? { up: !h.down, failures: h.failures } : { up: null, failures: 0 };
    },
  };
}

module.exports = { createSync, listLive, listLiveVideo, countRooms, removeParticipant, removeParticipantUnless };
