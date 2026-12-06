'use strict';

// /api/t/{tenant}/admin/devices/*: デバイスの台帳（テナント管理者）。仕様: doc/v2/06_api_realtime.md §2.4、08 §2〜§6
//   GET    /                       一覧（括り付け・割当・NanoKVM の配信中・最終接続）
//   POST   /                       登録 {kind, name, mediaServerId?(NanoKVM), iotNumber?(発表者モニター), dmScale?(キオスク)}
//   PATCH  /{id}                   変更 {name?, status?, mediaServerId?, iotNumber?, dmScale?}
//   DELETE /{id}                   削除
//   POST   /{id}/key               キーの発行・再発行（平文はこの応答だけ。前のキーとキオスクのセッションは無効になる）
//   PUT    /{id}/events/{eventId}  入力デバイスの括り付け ／ DELETE で解除
//   PUT    /{id}/assignment        出力デバイスの割当 {eventId, trackId?, programId?, displayMode?} ／ DELETE で解除
//   すべて記録。開いている画面へは、大会の変更（event.changed）・デバイスへの知らせ（device:assignment・device:dm-scale）と、
//   キオスクの接続の切り直し（device.changed）で伝える。NanoKVM のホームを変えたら、前のサーバの部屋から外す（07 §5）。
//   キーの再発行・無効化・削除は、すでに出したものにも効かせる（2026-12-01 の点検の指摘。それまではキオスクのセッションと
//   Socket だけを切っていた）:
//   - NanoKVM: キーを発行し直した・無効にしたら、ホームの中継サーバの部屋（lt-dev-<code>）から外す。発行済みのトークン
//     （6 時間有効）でのつなぎ直しは、入室の知らせでキーの世代を比べて外す（media/index.js の checkDeviceJoin）。
//   - オーバーレイ送出: 無効にした・キーを発行し直した・削除したら、前に送られた画像を消す（画面と発表者モニターへは
//     overlayImages の onChange で伝わる。削除は DB がトラックの送出元を「なし」に戻すので、ここからトラックへ知らせる）。
//     消すのは DB に確定した直後（ほかの処理を待たない）。進行中の受け取りの保存も断らせる（overlayImages.revoke）。
//   - NanoKVM を外せたかを応答に載せる（kicked。2026-12-01 の確かめの指摘）: 中継サーバに届かないと、前のキーの接続がそのまま
//     残るのに、操作は何も言わずに成功していた（再発行で締め出せたと思い込む）。再発行・無効化・削除は、外す依頼の結果を
//     少しだけ待ち（DEVICE_KICK_WAIT_MS。既定 3 秒）、届かなかった・間に合わなかったら kicked: false を返す（操作そのものは成功。
//     管理画面が「切れませんでした」と出す）。残った接続は、1 分ごとの照合が外す（media/index.js の checkDeviceRooms）。

const express = require('express');
const { asyncHandler, errors } = require('./errors');
const { withTenant, UUID_RE } = require('../db/context');
const { record, actors } = require('../services/audit');
const devices = require('../domain/devices');
const { newDeviceKey } = require('../auth/deviceKeys');
const { rooms, send } = require('../realtime/rooms');
const { createNotify } = require('../realtime/notify');
const { programView } = require('../domain/events');
const camera = require('../domain/camera');
const mediaRooms = require('../media/rooms');
const { overlayView } = require('../realtime/tracks');

const idParam = (value) => {
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw errors.notFound();
  return value;
};

const KICK_WAIT_MS = 3000;

/** 開いている画面への知らせ（HTTP・CLI から共通） */
function deviceNotifier({ bus, deviceKeys, media, overlayImages, cfg, log = console }) {
  const kickWaitMs = (cfg && cfg.media && cfg.media.kickWaitMs) || KICK_WAIT_MS;
  /**
   * NanoKVM を中継サーバの部屋から外す。届かない・断られたときは記録だけして、操作そのものは成功させる（例外にしない）。
   * @returns {Promise<boolean>|null} 中継サーバに届いたか（外した・もともと居なかった = true、届かない・断られた = false）。
   *   外す先が無い（中継サーバの部品が無い・ホームが無い）なら null
   */
  const leave = (device, serverId, what) => {
    if (!media || !serverId) return null;
    const room = mediaRooms.deviceRoom(device.code);
    return media.removeParticipant(serverId, room, mediaRooms.deviceIdentity(device.code)).then(
      () => true,
      (e) => {
        log.error(`[device] ${what}（${room}）: ${e.message}`);
        return false;
      },
    );
  };
  return {
    /** 大会の構成が変わった（会場コントロールの入力ソース・PIP の選択肢など） */
    events(tenantId, eventIds) {
      for (const eventId of new Set(eventIds.filter(Boolean))) bus.emit('event.changed', { tenantId, eventId });
    },
    /** キオスクの割当が変わった → 画面へ知らせてから接続を切り直す（新しい割当で入り直す） */
    assignment(device, assignment) {
      send(bus, rooms.device(device.id), 'device:assignment', { deviceId: device.code, assignment: assignment || null });
      bus.emit('device.changed', { deviceId: device.id, tenantId: device.tenant_id });
    },
    /** キー・状態が変わった → セッションを失効して接続を切る */
    async revoke(device) {
      await deviceKeys.revokeSessions(device.id);
      bus.emit('device.changed', { deviceId: device.id, tenantId: device.tenant_id });
    },
    dmScale(device, scale) {
      send(bus, rooms.device(device.id), 'device:dm-scale', { deviceId: device.code, scale });
    },
    /** NanoKVM のホームを変えた → 前のサーバの部屋から外す（NanoKVM は次のトークンで新しいサーバへ） */
    moveHome(device, oldServerId) {
      leave(device, oldServerId, '前の中継サーバから外せません');
    },
    /**
     * NanoKVM のキーを発行し直した・無効にした・削除した → いまの接続をホームの中継サーバの部屋から外す。
     * 外さないと、前のキーでつないだ参加者が配信を続けられ、無効から有効に戻したときも前の接続の映像がそのまま出る。
     * @returns {Promise<boolean>|null} 外す依頼の結果（kicked に渡す）
     */
    leaveRoom(device, serverId = device.media_server_id) {
      return leave(device, serverId, 'キーの再発行・無効化・削除で中継サーバの部屋から外せません');
    },
    /**
     * 外す依頼の結果を、応答に載せるために少しだけ待つ（kickWaitMs。中継サーバが応答しないときに、操作を長く待たせない）。
     * @param {Promise<boolean>|null} kick leaveRoom の戻り値
     * @returns {Promise<boolean|null>} true = 中継サーバに届いた、false = 届かなかった・間に合わなかった、null = 外す依頼をしていない
     */
    kicked(kick) {
      if (!kick) return Promise.resolve(null);
      let timer;
      const late = new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), kickWaitMs);
        if (timer.unref) timer.unref();
      });
      return Promise.race([kick, late]).finally(() => clearTimeout(timer));
    },
    /**
     * オーバーレイ送出を無効にした・キーを発行し直した・削除した → 前に送られた画像を消し、進行中の受け取りの保存も断らせる
     * （overlayImages.revoke。消すだけの remove では、前のキーで受け取りの途中だった画像が、消した後に置き直される）。
     * DB に確定した直後に、ほかの処理を待たずに呼ぶこと（待つ間は、確定の前に照合を通った受け取りの画像が出たままになる）。
     * @returns {boolean} 消したか
     */
    dropImage(device) {
      return overlayImages ? overlayImages.revoke(device.id) : false;
    },
  };
}

function deviceRoutes(deps) {
  const { pools, cfg, authz, media, deviceKeys } = deps;
  const router = express.Router({ mergeParams: true });
  const perm = authz.requirePermission('tenant.devices');
  const notify = deviceNotifier(deps);
  const screens = createNotify(deps.bus);
  const live = deps.live || { isProgramLive: () => false };
  // NanoKVM を入力ソースにしている演目（変える前に引く。括り付けの解除・削除では DB のトリガが画面共有に戻すので後では引けない）
  const programsUsing = async (q, deviceId) => (await q('SELECT id FROM programs WHERE source_device_id = $1', [deviceId])).rows.map((r) => r.id);
  // それらの演目のいまの状態を、開いている画面（会場モニター・会場コントロールなど）へ知らせる（映像を取り直してもらう）
  const announcePrograms = async (tenantId, programIds) => {
    if (!programIds.length) return;
    const rows = await withTenant(pools.app, { tenantId }, (q) => q('SELECT * FROM programs WHERE id = ANY($1::uuid[])', [programIds]));
    for (const row of rows.rows) screens.programUpdate(row.event_id, programView(row, live));
  };

  // 演者映像の入力にしているトラック（14 §5.2。削除・括り付けの解除では DB がブラウザのカメラへ戻すので、先に引く）
  const camerasUsing = async (q, deviceId, eventId = null) => (await q(
    'SELECT id FROM tracks WHERE camera_device_id = $1 AND ($2::uuid IS NULL OR event_id = $2)', [deviceId, eventId],
  )).rows.map((r) => r.id);
  // それらのトラックの演者映像のいまの状態を、開いている画面へ知らせる（映像を取り直してもらう）
  const announceCameras = async (tenantId, trackIds) => {
    if (!trackIds || !trackIds.length) return;
    const rows = await withTenant(pools.app, { tenantId }, async (q) => {
      const out = [];
      for (const id of trackIds) out.push(await camera.cameraRow(q, id));
      return out;
    });
    for (const row of rows) if (row) screens.camera(camera.cameraView(row, media ? media.live : null));
  };
  const announceCamerasSafe = (tenantId, trackIds) => announceCameras(tenantId, trackIds)
    .catch((e) => deps.log && deps.log.error(`[device] 演者映像の知らせを送れません: ${e.message}`));

  const inTenant = (req, fn) => {
    const tenantId = req.resource.tenant.id;
    const actor = actors.user(req.auth.user);
    return withTenant(pools.app, { tenantId, userId: req.auth.user.id }, (q) => fn(q, {
      tenantId,
      audit: (action, extra = {}) => record(q, { tenantId, actor, action, ip: req.ip, ...extra }),
    }));
  };
  const liveOf = (d) => (d.kind === 'nanokvm' && media ? media.live.deviceStatus(d.code).live : null);

  router.get('/', perm, asyncHandler(async (req, res) => {
    const list = await inTenant(req, (q) => devices.listDevices(q));
    const lcd = req.app.locals.presenterLcd; // 発表者モニター（起動の側で作る。試験では無いこともある）
    res.json({
      devices: list.map((d) => ({
        ...d,
        live: liveOf(d),
        ...(d.kind === 'lcd' ? { lcd: lcd ? lcd.statusOf(d, !!d.assignment) : { state: 'disabled' } } : {}),
      })),
    });
  }));

  router.post('/', perm, asyncHandler(async (req, res) => {
    const row = await inTenant(req, async (q, c) => {
      const d = await devices.createDevice(q, { tenantId: c.tenantId, input: req.body || {} });
      await c.audit('device.create', { targetType: 'device', targetId: d.id, details: { kind: d.kind, name: d.name, code: d.code } });
      return d;
    });
    res.status(201).json({ device: devices.publicDevice(row) });
  }));

  router.patch('/:id', perm, asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    const input = req.body || {};
    const out = await inTenant(req, async (q, c) => {
      const r = await devices.updateDevice(q, { id, input });
      // サーバ合成のトラックで使われている NanoKVM のホームは、そのトラックの中継サーバ以外へ変えられない（16 §5）
      if (media && media.compose && 'mediaServerId' in input && input.mediaServerId) {
        await media.compose.guard.deviceHome(q, { deviceId: id, serverId: input.mediaServerId });
      }
      await c.audit('device.update', { targetType: 'device', targetId: id, details: { keys: Object.keys(input) } });
      r.using = await programsUsing(q, id);
      r.cameras = await camerasUsing(q, id);
      const events = (await q(
        `SELECT event_id FROM device_event_bindings WHERE device_id = $1 UNION SELECT event_id FROM device_output_assignments WHERE device_id = $1`,
        [id],
      )).rows.map((x) => x.event_id);
      return { ...r, events };
    });
    const { row, before } = out;
    const stopped = before.status === 'active' && row.status !== 'active';
    // オーバーレイ送出: 無効にしたら前の画像を消す（使っているトラックへ overlay:update・発表者モニターへ伝わる）。確定の直後に行う
    if (stopped && row.kind === 'overlay') notify.dropImage(row);
    // NanoKVM: 無効にしたら（ホームも同時に変えたときも）つないでいた変える前のホームから、ホームを変えただけなら前のサーバから外す。
    // 無効化は、外せたかを応答に載せる（kicked）
    let kick = null;
    if (stopped && row.kind === 'nanokvm') kick = notify.leaveRoom(row, before.media_server_id);
    else if (row.media_server_id !== before.media_server_id) notify.moveHome(row, before.media_server_id);
    if (row.status !== before.status || (row.kind === 'kiosk' && row.status !== 'active')) await notify.revoke(row);
    if (row.kind === 'kiosk' && Number((row.settings || {}).dmScale ?? 1) !== Number((before.settings || {}).dmScale ?? 1)) {
      notify.dmScale(row, Number(row.settings.dmScale));
    }
    if (row.name !== before.name || row.status !== before.status || row.iot_number !== before.iot_number) {
      notify.events(row.tenant_id, out.events);
    }
    // NanoKVM の停止・再開・ホームの付け替え: 入力ソースにしている演目の映像の行き先が変わる（停止なら画面共有に戻る）
    if (row.kind === 'nanokvm' && (row.status !== before.status || row.media_server_id !== before.media_server_id)) {
      await announcePrograms(row.tenant_id, out.using).catch((e) => deps.log && deps.log.error(`[device] 演目の知らせを送れません: ${e.message}`));
      await announceCamerasSafe(row.tenant_id, out.cameras); // 演者映像の入力にしているトラックも
    }
    const kicked = await notify.kicked(kick);
    res.json({ device: devices.publicDevice(row), ...(kicked === null ? {} : { kicked }) });
  }));

  router.delete('/:id', perm, asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    const out = await inTenant(req, async (q, c) => {
      const using = await programsUsing(q, id);
      const cameras = await camerasUsing(q, id);
      // PIP の送出元にしていたトラック（削除で DB が「なし」に戻すので、先に引く）
      const pip = (await q('SELECT id FROM tracks WHERE overlay_device_id = $1', [id])).rows.map((x) => x.id);
      const r = await devices.deleteDevice(q, id);
      await c.audit('device.delete', { targetType: 'device', targetId: id, details: { kind: r.row.kind, name: r.row.name, code: r.row.code } });
      const tracks = pip.length
        ? (await q('SELECT tr.*, e.slug AS event_slug FROM tracks tr JOIN events e ON e.id = tr.event_id WHERE tr.id = ANY($1::uuid[])', [pip])).rows
        : [];
      return { ...r, using, tracks, cameras };
    });
    deps.bus.emit('device.changed', { deviceId: id, tenantId: out.row.tenant_id }); // セッションは削除で消えている
    // NanoKVM: ホームの中継サーバの部屋から外す（外せたかを応答に載せる。残っても、次の照合が「台帳に無いデバイス」として外す）
    const kick = out.row.kind === 'nanokvm' ? notify.leaveRoom(out.row) : null;
    if (out.row.kind === 'overlay') {
      // 画像をメモリから消す（残すと、どの画面からも見えず誰も消せないまま溜まる）。送出元にしていたトラックの画面には
      // 「送出元なし・画像なし」を知らせる（DB が送出元を外した後なので、画像の変化の知らせはトラックへ届かない）
      notify.dropImage(out.row);
      for (const t of out.tracks) {
        send(deps.bus, rooms.track(t.id), 'overlay:update',
          overlayView(t, null, { tenantSlug: req.resource.tenant.slug, eventSlug: t.event_slug, trackSlug: t.slug }));
      }
    }
    notify.events(out.row.tenant_id, out.events);
    // 入力ソースにしていた演目は画面共有に戻った（DB のトリガ）。開いている画面に知らせて映像を取り直してもらう
    await announcePrograms(out.row.tenant_id, out.using).catch((e) => deps.log && deps.log.error(`[device] 演目の知らせを送れません: ${e.message}`));
    await announceCamerasSafe(out.row.tenant_id, out.cameras); // 演者映像の入力にしていたトラックは、ブラウザのカメラに戻った
    const kicked = await notify.kicked(kick);
    res.json({ ok: true, ...(kicked === null ? {} : { kicked }) });
  }));

  router.post('/:id/key', perm, asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    const { key, hash } = newDeviceKey();
    const d = await inTenant(req, async (q, c) => {
      const row = await devices.setKeyHash(q, id, hash);
      await c.audit('device.key', { targetType: 'device', targetId: id, details: { kind: row.kind, name: row.name } });
      return row;
    });
    // d は発行し直す前の行。前のキーが有ったときだけ、前のキーで出したものを止める（初めての発行なら何も無い）。
    // 確定の直後に行う（セッションの失効を待たない。NanoKVM は、外せたかを応答に載せる＝kicked）
    if (d.kind === 'overlay') notify.dropImage(d);
    const kick = d.kind === 'nanokvm' && d.key_hash ? notify.leaveRoom(d) : null;
    await notify.revoke(d);
    const kicked = await notify.kicked(kick);
    // キーはこの応答だけ（ログ・記録に残さない）。キオスクは起動 URL も（v1 と同じ形）
    res.json({
      key,
      ...(d.kind === 'kiosk' ? { kioskUrl: `${cfg.publicOrigin}/kiosk#k=${key}` } : {}),
      ...(kicked === null ? {} : { kicked }),
    });
  }));

  router.put('/:id/events/:eventId', perm, asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    const eventId = idParam(req.params.eventId);
    const added = await inTenant(req, async (q, c) => {
      const ok = await devices.bindInput(q, { tenantId: c.tenantId, deviceId: id, eventId, userId: req.auth.user.id });
      if (ok) await c.audit('device.bind', { targetType: 'device', targetId: id, details: { eventId } });
      return ok;
    });
    if (added) notify.events(req.resource.tenant.id, [eventId]);
    res.status(added ? 201 : 200).json({ added });
  }));

  router.delete('/:id/events/:eventId', perm, asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    const eventId = idParam(req.params.eventId);
    const out = await inTenant(req, async (q, c) => {
      // この大会で入力ソースにしていた演目（解除で DB のトリガが画面共有に戻す）
      const using = (await q('SELECT id FROM programs WHERE source_device_id = $1 AND event_id = $2', [id, eventId])).rows.map((r) => r.id);
      const cameras = await camerasUsing(q, id, eventId); // 演者映像の入力にしていたトラック（解除でブラウザのカメラに戻る）
      const ok = await devices.unbindInput(q, { deviceId: id, eventId });
      if (ok) await c.audit('device.unbind', { targetType: 'device', targetId: id, details: { eventId } });
      return { ok, using, cameras };
    });
    const removed = out.ok;
    if (removed) {
      notify.events(req.resource.tenant.id, [eventId]);
      await announcePrograms(req.resource.tenant.id, out.using).catch((e) => deps.log && deps.log.error(`[device] 演目の知らせを送れません: ${e.message}`));
      await announceCamerasSafe(req.resource.tenant.id, out.cameras);
    }
    res.json({ removed });
  }));

  router.put('/:id/assignment', perm, asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    const out = await inTenant(req, async (q, c) => {
      const r = await devices.assignOutput(q, { tenantId: c.tenantId, deviceId: id, input: req.body || {}, userId: req.auth.user.id });
      await c.audit('device.assign', {
        targetType: 'device', targetId: id,
        details: { eventId: r.assignment.eventId, trackId: r.assignment.trackId, programId: r.assignment.programId, displayMode: r.assignment.displayMode },
      });
      return r;
    });
    notify.assignment(out.device, out.assignment);
    notify.events(out.device.tenant_id, [out.assignment.eventId, out.previousEventId]);
    res.json({ assignment: out.assignment });
  }));

  router.delete('/:id/assignment', perm, asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    const out = await inTenant(req, async (q, c) => {
      const d = await devices.getDevice(q, id);
      if (!d) throw errors.notFound();
      const eventId = await devices.unassignOutput(q, id);
      if (eventId) await c.audit('device.unassign', { targetType: 'device', targetId: id, details: { eventId } });
      return { d, eventId };
    });
    if (out.eventId) {
      notify.assignment(out.d, null);
      notify.events(out.d.tenant_id, [out.eventId]);
    }
    res.json({ removed: !!out.eventId });
  }));

  return router;
}

module.exports = { deviceRoutes, deviceNotifier };
