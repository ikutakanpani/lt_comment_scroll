'use strict';

// リアルタイム（Socket.IO）の本体。仕様: doc/v2/06_api_realtime.md §4、04_roles_permissions.md §7
//   接続時の認証は realtime/auth.js（attachSocketAuth）。ここは入室（*:join）と操作の判定・配信を受け持つ。
//   - 入室のたびに権限を判定し、通ったときだけルームに入れる。以後の操作も毎回、リソース（大会・演目の状態）を
//     引き直して判定する（主体は接続時に読んだもの。所属・ロールの変更では realtime/auth.js が接続を切る）。
//   - 1 つの接続が入れるルームは種類ごとに 1 つ（大会・トラック・演目・会場コントロール・モデレーター）。
//     同じ種類の別のルームに入ると、前のルームから出る（v1 の room:join と同じ）。
//   - 大会の変更（bus の event.changed）では、その大会のルームに入っている接続を判定し直し、見られなくなった
//     ルームから出して room:left を送る。大会の削除（event.deleted）では event:removed を送ってルームから出す。
//   - HTTP・Socket の処理からの配信は、bus の 'rt.send'（realtime/rooms.js）で受けて Socket.IO へ渡す。
//   - 応答（ack）は成功なら { ok: true, … }、失敗なら { error: { code, message, details? } }（HTTP と同じコード）。
//   - 回数の制限（2026-12-01 の点検: 操作の多くに制限が無く、制限のある投稿・リアクションも DB を読んだ後だったので、
//     ゲスト 1 人が 1 本の接続から流し続けるだけで ltcs_system の接続を使い切り、全員の認証の照合を待たせられた）:
//       接続ごと … 全部の操作を合わせて、瞬間 40 回・以後 1 秒に 20 回まで。同時に処理するのは 8 つまで。超えた分は
//                  DB に触れずに RATE_LIMITED を返す（handle）。ふつうの画面は、入室が 3〜5 回・操作は人の手の速さ・
//                  リアクションの連打は主体ごとの 1 秒に 10 回が先に効くので、当たらない。
//                  断った回数が 1 秒の間に 100 回を超えた接続は、session:ended（reason: "rate_limited"）を送って切る
//                  （同じ日の確かめ: 断るだけでは、1 本の接続から休みなく送り続けられると、断る応答を作って返す処理
//                  だけで、ほかの全員の HTTP・Socket が 100 倍以上遅くなった）。断る応答は固定の本文で、すぐ返す。
//       主体ごと … 投稿（5 件まで続けて、以後 1 秒に 1 件）・リアクション（30 回・1 秒に 10 回）・自分のコメントの
//                  編集と削除（合わせて、投稿と同じ値）・program:join（30 回・1 秒に 5 回。1 回で最大 500 件を読むため。
//                  接続の数の上限 30 と同じにして、全部のタブが一度に入り直しても当たらない）。どれも解決（DB）より
//                  前に数える（throttle）。主体は接続の最初の主体（利用者 → ゲスト → デバイス）。
//     解決は、認証の照合と別のプール（pools.systemRealtime）で引く（src/db/pool.js）。

const { withTenant } = require('../db/context');
const { ApiError, errors } = require('../http/errors');
const { toApiError, createResolver } = require('../authz/http');
const { rooms, CHANNEL } = require('./rooms');
const { createNotify } = require('./notify');
const { createBuckets, take } = require('./buckets');
const { createReflow } = require('./reflow');
const comments = require('../domain/comments');
const registerComments = require('./comments');
const registerTracks = require('./tracks');
const registerControl = require('./control');
const { createOverlayImages } = require('../services/overlayImages');

/** 配信中の判定を渡さないとき（試験など。ふだんは src/media の live を渡す）。 */
const NULL_LIVE = Object.freeze({
  statusOf: () => ({ live: false, startedAt: null }),
  isProgramLive: () => false,
  deviceStatus: () => ({ live: false, startedAt: null }),
  cameraStatus: () => ({ live: false, startedAt: null }),
  onChange: () => () => {},
});

const KINDS = ['event', 'track', 'program', 'control', 'moderation'];

/**
 * 接続ごとの制限で断るときの応答（固定。断るたびに ApiError を作らない。文は errors.rateLimited と同じ）。
 * 2026-12-01 の確かめ: 断る処理そのものが負荷になっていた。
 */
const REFUSED = Object.freeze({ error: Object.freeze({ code: 'RATE_LIMITED', message: errors.rateLimited(1).message }) });
/** 断った回数を数える幅（ms）。この間に limits.kickRefusals を超えたら、その接続を切る。 */
const REFUSED_WINDOW_MS = 1000;
/** 回数の超過で切った接続の TCP を閉じるまでの間（ms。切る理由と閉じる合図を送り終えるための間）。 */
const CUT_GRACE_MS = 1000;

/**
 * 回数を超えて送り続ける接続を切る。理由（session:ended）を送ってから切断するのは realtime/auth.js の kick と同じ。
 * それに加えて、WebSocket の読み取りをその場で止め、少し後に TCP の接続も閉じる。
 * 2026-12-01 の確かめ: 切断は、相手が閉じる手順に応じるまで（ws の既定で 30 秒）TCP を開いたまま待つ。応じない相手は
 * その間も送り続けられ、サーバはフレームを読んで捨てるだけで、ほかの全員の応答が 100 倍ほど遅くなった。
 * polling の接続には開いたままの TCP が無い（切った後の要求は、中身を読まずに 400 で断る）ので、何も足さない。
 */
function cutFlooder(socket) {
  const transport = socket.conn && socket.conn.transport;
  const ws = transport && transport.socket; // websocket のときだけある（ws の WebSocket）
  socket.emit('session:ended', { reason: 'rate_limited' });
  socket.disconnect(true);
  if (!ws || typeof ws.pause !== 'function' || typeof ws.terminate !== 'function') return;
  ws.pause(); // 以後は読まない（送るほうは止まらないので、理由と閉じる合図は届く）
  const timer = setTimeout(() => ws.terminate(), CUT_GRACE_MS);
  if (timer.unref) timer.unref();
}

/** 回数の制限に使う主体の鍵（接続の最初の主体。DB を読まずに決まる）。 */
function principalKey(socket) {
  const p = (socket.data.principals || [])[0];
  if (p && p.kind === 'user') return `u:${p.userId}`;
  if (p && p.kind === 'guest') return `g:${p.guestId}`;
  if (p && p.kind === 'device') return `d:${p.deviceId}`;
  return `s:${socket.id}`;
}

/**
 * @param {{ io: import('socket.io').Server, socketAuth: ReturnType<import('./auth').attachSocketAuth>,
 *           pools: {app: import('pg').Pool, system: import('pg').Pool, systemRealtime?: import('pg').Pool},
 *           bus: import('node:events').EventEmitter,
 *           cipher: object, cfg: {publicOrigin: string}, live?: object, overlayImages?: object, log?: Console,
 *           opts?: { postBurst?: number, postPerSec?: number, reactionBurst?: number, reactionPerSec?: number,
 *                    joinBurst?: number, joinPerSec?: number, socketBurst?: number, socketPerSec?: number,
 *                    socketMaxConcurrent?: number, socketKickRefusals?: number, now?: () => number,
 *                    reflow?: object } }} deps
 *   overlayImages は HTTP（画像の配信・W8 の受け取り）と同じものを渡す。
 *   opts.now は、接続ごとの制限が見る時刻（試験が時刻を進めるためのもの。ふだんは渡さない）。
 */
function createRealtime(deps) {
  const { io, socketAuth, pools, bus, cipher, cfg, live = NULL_LIVE, log = console, opts = {} } = deps;
  const compose = deps.media && deps.media.compose ? deps.media.compose : null; // サーバ合成（16）
  const overlayImages = deps.overlayImages || createOverlayImages();
  // ID → テナント・大会・トラック・演目・コメント（ltcs_system は authz の側に閉じる。認証の照合とは別のプールで引く）
  const resolve = createResolver(pools, { realtime: true });
  // 接続ごとの制限（全部の操作を合わせて数える）
  const limits = {
    burst: Math.max(opts.socketBurst ?? 40, 1),
    perSec: opts.socketPerSec ?? 20,
    maxConcurrent: Math.max(opts.socketMaxConcurrent ?? 8, 1),
    // 1 秒の間に断った回数がこれを超えたら、その接続を切る
    kickRefusals: Math.max(opts.socketKickRefusals ?? 100, 1),
  };
  const clock = typeof opts.now === 'function' ? opts.now : Date.now;
  const authorKey = comments.authorKeyFor(cipher);

  const inTenant = (tenantId, principal, fn) => withTenant(
    pools.app,
    { tenantId, userId: principal && principal.kind === 'user' ? principal.userId : null },
    fn,
  );

  const reflow = createReflow({
    emit: (to, event, payload) => io.to(to).emit(event, payload),
    load: (tenantId, commentId) => withTenant(pools.app, { tenantId }, async (q) => {
      const got = await comments.getComment(q, commentId, { visibleOnly: true });
      return got ? comments.publicComment(got.row, got.reactions, authorKey) : null;
    }),
    log,
    opts: opts.reflow,
  });

  /**
   * 操作の応答をまとめる。fn の戻り値を { ok: true, ... } で返し、例外はコードにして返す。
   * 接続ごとの回数・同時に処理する数を超えた分は、fn を呼ばずに RATE_LIMITED を返す（DB に触れない）。
   * 断った回数が 1 秒の間に上限（limits.kickRefusals）を超えたら、応答の代わりに session:ended を送って切る
   * （cutFlooder。画面は切断を受けて 1〜2 秒後につなぎ直す）。
   * つながった直後の照合（realtime/auth.js の socket.data.verified）が済むまでは待ち、切られた接続の操作は行わない。
   */
  function handle(socket, name, fn) {
    socket.on(name, (payload, ack) => {
      const now = clock();
      const gate = socket.data.gate
        || (socket.data.gate = { tokens: limits.burst, last: now, running: 0, refused: 0, refusedAt: now, kicked: false });
      if (gate.kicked) return; // 切った後（切断が成り立つまで）に届いた分には、何もしない
      let p = payload;
      let reply = ack;
      if (typeof p === 'function') { // payload を省いた呼び出し
        reply = p;
        p = {};
      }
      if (!take(gate, limits.burst, limits.perSec, now) || gate.running >= limits.maxConcurrent) {
        if (now - gate.refusedAt >= REFUSED_WINDOW_MS) {
          gate.refusedAt = now;
          gate.refused = 0;
        }
        gate.refused += 1;
        if (gate.refused > limits.kickRefusals) {
          gate.kicked = true;
          cutFlooder(socket);
          return;
        }
        // 断る応答は、その場で固定の本文を返す（Promise・ApiError を作らない）
        if (typeof reply === 'function') reply(REFUSED);
        return;
      }
      const done = typeof reply === 'function' ? reply : () => {};
      gate.running += 1;
      Promise.resolve(socket.data.verified)
        .then((verified) => {
          if (verified === false) throw errors.unauthenticated();
          return fn(p && typeof p === 'object' && !Array.isArray(p) ? p : {});
        })
        .finally(() => { gate.running -= 1; })
        .then((out) => done({ ok: true, ...(out || {}) }))
        .catch((e) => {
          if (e instanceof ApiError) {
            const body = { code: e.code, message: e.message };
            if (e.details !== undefined) body.details = e.details;
            return done({ error: body });
          }
          log.error(`[socket] ${name}: ${(e && e.stack) || e}`);
          return done({ error: { code: 'INTERNAL', message: 'サーバでエラーが発生しました' } });
        });
    });
  }

  /** 判定（通らなければ例外）。@returns 通った主体 */
  function allow(socket, permId, resource, accept = null) {
    const d = socketAuth.authorizeSocket(socket, permId, resource, accept);
    if (!d.ok) throw toApiError(d);
    return d.principal;
  }
  const can = (socket, permId, resource) => socketAuth.authorizeSocket(socket, permId, resource).ok;

  /** 解決の結果が無ければ 404。 */
  async function need(promise) {
    const r = await promise;
    if (!r) throw errors.notFound();
    return r;
  }

  /** 種類ごとに 1 つのルームへ入る（前のルームから出る）。info は判定し直しに使う { id, eventId, perm, resource }。 */
  function join(socket, kind, room, info) {
    const joined = socket.data.joined;
    const cur = joined[kind];
    if (cur && cur.room !== room) socket.leave(cur.room);
    socket.join(room);
    joined[kind] = { room, ...info };
  }
  function leave(socket, kind, id = null) {
    const cur = socket.data.joined[kind];
    if (!cur || (id && cur.id !== id)) return false;
    socket.leave(cur.room);
    socket.data.joined[kind] = null;
    return true;
  }

  const ctx = {
    io, bus, log, cfg, cipher, live, compose, inTenant, authorKey, reflow, handle, allow, can, need, join, leave, overlayImages,
    linkDeps: { cipher, publicOrigin: cfg.publicOrigin },
    notify: createNotify(bus),
    postBuckets: createBuckets({ burst: opts.postBurst ?? 5, perSec: opts.postPerSec ?? 1 }),
    reactionBuckets: createBuckets({ burst: opts.reactionBurst ?? 30, perSec: opts.reactionPerSec ?? 10 }),
    // 自分のコメントの編集・削除（値は投稿と同じ。投稿の分とは別に数える）と、演目への入室
    editBuckets: createBuckets({ burst: opts.postBurst ?? 5, perSec: opts.postPerSec ?? 1 }),
    joinBuckets: createBuckets({ burst: opts.joinBurst ?? 30, perSec: opts.joinPerSec ?? 5 }),
    /** 主体ごとの間引き。DB を読む前（解決より前）に呼ぶ。超えていれば RATE_LIMITED。 */
    throttle(socket, buckets) {
      if (!buckets.take(principalKey(socket))) throw errors.rateLimited(1);
    },
    resolve,
  };

  // ===== 接続 =====
  io.on('connection', (socket) => {
    socket.data.joined = Object.fromEntries(KINDS.map((k) => [k, null]));
    // 本人・ゲストリンクのルーム（失効・権限の変更・第 2 段階の通知）
    if (socket.data.auth) socket.join(rooms.user(socket.data.auth.user.id));
    if (socket.data.guest) socket.join(rooms.guestLink(socket.data.guest.guestLinkId));
    if (socket.data.device) socket.join(rooms.device(socket.data.device.deviceId));
    registerComments(ctx, socket);
    registerTracks(ctx, socket);
    registerControl(ctx, socket);
  });

  // ===== bus からの配信 =====
  const onSend = ({ to, event, payload }) => {
    if (Array.isArray(to) && to.length && typeof event === 'string') io.to(to).emit(event, payload);
  };

  /** 大会の変更: 入っている接続を判定し直す（見られなくなったルームから出す）。 */
  async function revalidate(eventId) {
    const now = await resolve.byEventId(eventId);
    for (const socket of io.sockets.sockets.values()) {
      const joined = socket.data.joined;
      if (!joined) continue;
      for (const kind of KINDS) {
        const j = joined[kind];
        if (!j || j.eventId !== eventId) continue;
        const ok = now && socketAuth.authorizeSocket(socket, j.perm, { ...j.resource, tenant: now.tenant, event: now.event }).ok;
        if (ok) {
          j.resource = { ...j.resource, tenant: now.tenant, event: now.event };
          continue;
        }
        socket.leave(j.room);
        joined[kind] = null;
        socket.emit('room:left', { kind, id: j.id, reason: now ? 'forbidden' : 'removed' });
      }
    }
  }
  const onEventChanged = ({ eventId }) => {
    if (!eventId) return;
    io.to(rooms.event(eventId)).emit('event:changed', { eventId });
    revalidate(eventId).catch((e) => log.error(`[socket] 判定のし直しに失敗: ${e.message}`));
  };
  const onEventDeleted = ({ eventId }) => {
    if (!eventId) return;
    io.to(rooms.event(eventId)).emit('event:removed', { eventId });
    for (const socket of io.sockets.sockets.values()) {
      const joined = socket.data.joined;
      if (!joined) continue;
      for (const kind of KINDS) {
        if (joined[kind] && joined[kind].eventId === eventId) {
          socket.leave(joined[kind].room);
          joined[kind] = null;
        }
      }
    }
  };
  // 配信中の変化（W7 の liveState）
  const offLive = live.onChange((s) => {
    if (s && s.eventId && s.programId) {
      // stopped: 発表者が「配信停止」を押して止めた（09 §7.17。印が付いたときも、この知らせで伝える）
      io.to(rooms.event(s.eventId)).emit('live:status', {
        programId: s.programId, live: !!s.live, startedAt: s.live ? s.startedAt || null : null, stopped: !!s.stopped,
      });
    }
    // 演者映像（14 §10.3）: ブラウザのカメラはそのトラックへ、NanoKVM はそれを演者映像に選んでいるトラックへ
    if (s && s.cameraTrackId) ctx.notify.cameraLive(s.cameraTrackId, s.live, !!s.stopped);
    if (s && s.deviceCode) {
      resolve.tracksUsingCameraDevice(s.deviceCode)
        .then((ids) => { for (const id of ids) ctx.notify.cameraLive(id, s.live); })
        .catch((e) => log.error(`[socket] 演者映像の知らせに失敗: ${e.message}`));
    }
  });

  // オーバーレイ画像の変化（会場コントロールのクリア・W8 の受け取り）→ その送出元を使うトラックへ
  const onOverlay = registerTracks.overlayChanged({ resolve, bus, overlayImages });
  const offOverlay = overlayImages.onChange((deviceId) => {
    onOverlay(deviceId).catch((e) => log.error(`[socket] オーバーレイの知らせに失敗: ${e.message}`));
  });

  // サーバ合成の入り切り（16 §6.3）→ トラックの画面へ
  const offCompose = compose ? compose.onActiveChange((c) => {
    io.to(rooms.track(c.trackId)).emit('track:compose', { trackId: c.trackId, active: !!c.active });
  }) : () => {};

  bus.on(CHANNEL, onSend);
  bus.on('event.changed', onEventChanged);
  bus.on('event.deleted', onEventDeleted);

  return {
    ctx,
    revalidate,
    overlayImages,
    close() {
      offCompose();
      bus.off(CHANNEL, onSend);
      bus.off('event.changed', onEventChanged);
      bus.off('event.deleted', onEventDeleted);
      if (typeof offLive === 'function') offLive();
      offOverlay();
      reflow.stop();
    },
  };
}

module.exports = { createRealtime, NULL_LIVE };
