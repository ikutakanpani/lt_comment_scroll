'use strict';

// Socket: 大会・トラックへの入室と、トラックの進行（v1 の stage・source・overlay・qr）。
// 仕様: doc/v2/06_api_realtime.md §4.3・§4.4、01_requirements.md §4.9、08_devices.md §3・§9
//   event:join {eventId}                                   event.view（event:{id}: 演目の変化・並び・配信状態・オンエア）
//   track:join {trackId}                                   event.view（track:{id}: オンエア・参加 QR・PIP）
//   track:set-on-air {trackId, programId|null}             event.operate（v1 の stage:set）
//   program:set-source {programId, kind, deviceId?}        event.operate（v1 の source:set）
//   program:set-overlay-visible {programId, visible}        event.operate（v1 の overlay:set-visible）
//   track:overlay-geometry {trackId, x, y, w, h}           event.operate（v1 の overlay:set-geometry）
//   track:overlay-lock {trackId, locked}                   event.operate（v1 の overlay:set-lock）
//   track:overlay-device {trackId, deviceId|null}          event.operate（新規。トラックの PIP の送出元）
//   overlay:clear {trackId}                                event.operate（そのトラックの送出元の画像を消す。画像はデバイスに付くので、
//                                                          同じ送出元を使うほかのトラックからも消える）
//   track:set-qr {trackId, visible}                        event.operate（v1 の qr:set）
//   演者映像（14 §12。どれも event.operate。変化は track:{id} へ camera:update。演目ごとの表示は camera:pip-visible）:
//   track:camera-source {trackId, kind, deviceId?}         入力（browser＝ブラウザのカメラ / device＝括り付けた NanoKVM）
//   program:set-camera-pip {programId, visible}            演者 PIP の表示（演目ごと）
//   track:camera-pip-geometry {trackId, x, y, w}           演者 PIP の位置と幅
//   track:camera-crop {trackId, x, y, w, h}                切り抜き
//   track:set-camera-cut {trackId, on}                     カメラ割込み
//   track:deck-row2 {trackId, role}                        Stream Deck の行 2 の役割（source / camera_pip）
//   入力ソース・PIP・オンエアの変化は bus の stage.changed でも知らせる（発表者モニター・キオスクが使う。W8）。
//   PIP の画像を出すのは、送出元のデバイスが有効のときだけ（imageOf・overlayChanged。2026-12-01 の点検の指摘:
//   無効にしたデバイスの前の画像が、後から開いた画面にも出続けた）。

const { errors } = require('../http/errors');
const operate = require('../domain/operate');
const devices = require('../domain/devices');
const camera = require('../domain/camera');
const { programView, trackView, viewerVideoOfTracks } = require('../domain/events');
const { rooms, send } = require('./rooms');

/** トラックの PIP の状態（画面へ送る形）。画像の URL は大会を見られる人だけが取れる。 */
function overlayView(track, image, { tenantSlug, eventSlug, trackSlug }) {
  return {
    trackId: track.id,
    deviceId: track.overlay_device_id,
    hasImage: !!image,
    version: image ? image.version : 0,
    x: track.overlay_x,
    y: track.overlay_y,
    w: track.overlay_w,
    h: track.overlay_h,
    lockGeometry: track.overlay_lock_geometry,
    imageUrl: image ? `/api/t/${tenantSlug}/e/${encodeURIComponent(eventSlug)}/tr/${trackSlug}/overlay.webp?v=${image.version}` : null,
  };
}

const slugsOf = (res, track) => ({ tenantSlug: res.tenant.slug, eventSlug: res.event.slug, trackSlug: track.slug });

function registerTracks(ctx, socket) {
  const { handle, allow, need, inTenant, resolve, live, bus, overlayImages } = ctx;
  const images = overlayImages;

  /** 進行の操作の入口: トラックを引いて event.operate を判定する。 */
  async function operateTrack(trackId) {
    const res = await need(resolve.byTrackId(trackId));
    return { res, principal: allow(socket, 'event.operate', res) };
  }

  /**
   * 同じソケットから続けて届いた、同じトラックの指示（PIP の位置・演者映像の操作）は、届いた順に 1 つずつ処理する。
   * 受け口は並行に動くので、そのままだと後の指示が先に書かれ、前の指示が上書きして、最後の一手が失われる
   * （Stream Deck のダイヤルを続けて回したとき・PIP を引きずったとき。10 §10.29 で見つかった競合）。
   * 前の指示が失敗しても、次の指示は処理する。
   */
  const turns = new Map();
  function inTurn(trackId, fn) {
    const key = String(trackId).slice(0, 64);
    const run = (turns.get(key) || Promise.resolve()).then(fn);
    const tail = run.then(() => {}, () => {});
    turns.set(key, tail);
    tail.then(() => { if (turns.get(key) === tail) turns.delete(key); });
    return run;
  }
  async function operateProgram(programId) {
    const res = await need(resolve.byProgramId(programId));
    return { res, principal: allow(socket, 'event.operate', res) };
  }
  const stageChanged = (res) => bus.emit('stage.changed', { tenantId: res.tenant.id, eventId: res.event.id, trackId: res.track.id });

  /** サーバ合成の状態（合成トラックか・いまサーバ合成か。理由は運営にだけ。16 §10） */
  async function composeOf(q, trackId, res) {
    if (!ctx.compose) return { server: false, active: false };
    const s = await ctx.compose.status(q, trackId);
    return { server: s.server, active: s.active, ...(ctx.can(socket, 'event.operate', res) ? { reason: s.reason } : {}) };
  }

  // 会場コントロール向け: サーバ合成の状態を取り直す（入り切りの知らせ・オンエアの変更の後。理由つき）
  handle(socket, 'track:compose-status', async (p) => {
    const { res, principal } = await operateTrack(p.trackId);
    return { compose: await inTenant(res.tenant.id, principal, (q) => composeOf(q, res.track.id, res)) };
  });

  /** オンエアの知らせ（トラックの画面と大会の画面へ）。 */
  function emitOnAir(res, track, program) {
    send(bus, [rooms.track(track.id), rooms.event(res.event.id)], 'track:on-air', {
      trackId: track.id, programId: program ? program.id : null, program: program ? programView(program, live) : null,
    });
  }
  /** トラックに出す画像（送出元のデバイスが有効のときだけ。無効のデバイスに残った画像は出さない）。q はテナントの文脈 */
  const imageOf = async (q, track) => {
    const image = images.get(track.overlay_device_id);
    return image && (await devices.overlaySourceActive(q, track.overlay_device_id)) ? image : null;
  };
  function emitOverlay(res, track, image) {
    send(bus, rooms.track(track.id), 'overlay:update', overlayView(track, image, slugsOf(res, track)));
  }

  handle(socket, 'event:join', async (p) => {
    const res = await need(resolve.byEventId(p.eventId));
    allow(socket, 'event.view', res);
    ctx.join(socket, 'event', rooms.event(res.event.id), { id: res.event.id, eventId: res.event.id, perm: 'event.view', resource: res });
    return { eventId: res.event.id };
  });

  handle(socket, 'track:join', async (p) => {
    const res = await need(resolve.byTrackId(p.trackId));
    const viewer = allow(socket, 'event.view', res);
    ctx.join(socket, 'track', rooms.track(res.track.id), { id: res.track.id, eventId: res.event.id, perm: 'event.view', resource: res });
    return inTenant(res.tenant.id, viewer, async (q) => {
      const t = (await q('SELECT * FROM tracks WHERE id = $1', [res.track.id])).rows[0];
      if (!t) throw errors.notFound();
      const onAir = t.on_air_program_id ? (await q('SELECT * FROM programs WHERE id = $1', [t.on_air_program_id])).rows[0] : null;
      const url = t.qr_visible
        ? await operate.qrUrl(q, ctx.linkDeps, { tenantSlug: res.tenant.slug, eventSlug: res.event.slug, eventId: res.event.id })
        : null;
      // 一般参加者への映像の公開（実効の値。07 §17）
      const video = (await viewerVideoOfTracks(q, { trackIds: [t.id] })).get(t.id);
      return {
        track: {
          ...trackView(t, video ?? true),
          eventId: res.event.id,
          qr: { visible: t.qr_visible, url },
          overlay: overlayView(t, await imageOf(q, t), slugsOf(res, t)),
          camera: camera.cameraView(await camera.cameraRow(q, t.id), live), // 演者映像（使わないトラックは enabled: false。14）
          compose: await composeOf(q, t.id, res), // サーバ合成（16 §7.1）
        },
        onAir: onAir ? programView(onAir, live) : null,
      };
    });
  });

  handle(socket, 'track:set-on-air', async (p) => {
    const { res, principal } = await operateTrack(p.trackId);
    const r = await inTenant(res.tenant.id, principal, (q) => operate.setOnAir(q, { trackId: res.track.id, programId: p.programId ?? null }));
    emitOnAir(res, r.track, r.program);
    stageChanged(res);
    return { trackId: r.track.id, programId: r.program ? r.program.id : null };
  });

  handle(socket, 'program:set-source', async (p) => {
    const { res, principal } = await operateProgram(p.programId);
    const out = await inTenant(res.tenant.id, principal, async (q) => {
      // サーバ合成のトラックでは、ホームが別の中継サーバの NanoKVM を選べない（16 §5）
      if (ctx.compose && p.kind === 'device') await ctx.compose.guard.deviceSource(q, { trackId: res.track.id, deviceId: p.deviceId });
      const row = await operate.setSource(q, { programId: res.program.id, kind: p.kind, deviceId: p.deviceId });
      const t = (await q('SELECT * FROM tracks WHERE id = $1', [row.track_id])).rows[0];
      return { row, onAir: t && t.on_air_program_id === row.id ? t : null };
    });
    ctx.notify.programUpdate(res.event.id, programView(out.row, live));
    // オンエア中の演目なら、視聴側が実効ソースを取り直して切り替える（ダブルバッファ。v1 と同じ）
    if (out.onAir) emitOnAir(res, out.onAir, out.row);
    stageChanged(res);
    return { programId: out.row.id, sourceKind: out.row.source_kind, sourceDeviceId: out.row.source_device_id };
  });

  handle(socket, 'program:set-overlay-visible', async (p) => {
    const { res, principal } = await operateProgram(p.programId);
    const row = await inTenant(res.tenant.id, principal, (q) => operate.setOverlayVisible(q, { programId: res.program.id, visible: p.visible }));
    send(bus, rooms.track(row.track_id), 'overlay:visible', { programId: row.id, trackId: row.track_id, visible: row.overlay_visible });
    ctx.notify.programUpdate(res.event.id, programView(row, live));
    stageChanged(res);
    return { programId: row.id, visible: row.overlay_visible };
  });

  handle(socket, 'track:overlay-geometry', (p) => inTurn(p.trackId, async () => {
    const { res, principal } = await operateTrack(p.trackId);
    const { t, image } = await inTenant(res.tenant.id, principal, async (q) => {
      const row = await operate.setOverlayGeometry(q, { trackId: res.track.id, input: p });
      return { t: row, image: await imageOf(q, row) };
    });
    emitOverlay(res, t, image);
    stageChanged(res);
    return { overlay: overlayView(t, image, slugsOf(res, t)) };
  }));

  handle(socket, 'track:overlay-lock', async (p) => {
    const { res, principal } = await operateTrack(p.trackId);
    const { t, image } = await inTenant(res.tenant.id, principal, async (q) => {
      const row = await operate.setOverlayLock(q, { trackId: res.track.id, locked: p.locked });
      return { t: row, image: await imageOf(q, row) };
    });
    emitOverlay(res, t, image);
    return { overlay: overlayView(t, image, slugsOf(res, t)) };
  });

  handle(socket, 'track:overlay-device', async (p) => {
    const { res, principal } = await operateTrack(p.trackId);
    const { t, image } = await inTenant(res.tenant.id, principal, async (q) => {
      const row = await operate.setOverlayDevice(q, { trackId: res.track.id, deviceId: p.deviceId ?? null });
      return { t: row, image: await imageOf(q, row) };
    });
    emitOverlay(res, t, image);
    stageChanged(res);
    return { overlay: overlayView(t, image, slugsOf(res, t)) };
  });

  handle(socket, 'overlay:clear', async (p) => {
    const { res, principal } = await operateTrack(p.trackId);
    const t = await inTenant(res.tenant.id, principal, async (q) => (await q('SELECT * FROM tracks WHERE id = $1', [res.track.id])).rows[0]);
    // 画像の変化はトラックへの配信（overlayChanged）と発表者モニターへ images.onChange で知らせる
    if (t.overlay_device_id) images.remove(t.overlay_device_id);
    return { overlay: overlayView(t, null, slugsOf(res, t)) };
  });

  // ===== 演者映像（14）=====
  /** トラックの演者映像の操作: 行を変えて、トラックの画面へ camera:update を送る */
  const cameraOp = (p, fn, { stage = false, changed = false } = {}) => inTurn(p.trackId, async () => {
    const { res, principal } = await operateTrack(p.trackId);
    const row = await inTenant(res.tenant.id, principal, (q) => fn(q, res.track.id));
    const view = camera.cameraView(row, live);
    send(bus, rooms.track(res.track.id), 'camera:update', view);
    if (stage) stageChanged(res); // 発表者モニター（割込み中の帯）
    // 入力の変更は、演目の入力ソースに選べる NanoKVM が変わる（用途を分ける）。大会の管理などの開いている画面に読み直してもらう
    if (changed) bus.emit('event.changed', { tenantId: res.tenant.id, eventId: res.event.id });
    return { camera: view };
  });
  handle(socket, 'track:camera-source', (p) => cameraOp(p, async (q, trackId) => {
    if (ctx.compose && p.kind === 'device') await ctx.compose.guard.deviceSource(q, { trackId, deviceId: p.deviceId }); // 16 §5
    return camera.setCameraSource(q, { trackId, kind: p.kind, deviceId: p.deviceId });
  }, { changed: true }));
  handle(socket, 'track:camera-pip-geometry', (p) => cameraOp(p, (q, trackId) => camera.setCameraPipGeometry(q, { trackId, input: p })));
  handle(socket, 'track:camera-crop', (p) => cameraOp(p, (q, trackId) => camera.setCameraCrop(q, { trackId, input: p })));
  handle(socket, 'track:set-camera-cut', (p) => cameraOp(p, (q, trackId) => camera.setCameraCut(q, { trackId, on: p.on }), { stage: true }));
  handle(socket, 'track:deck-row2', (p) => cameraOp(p, (q, trackId) => camera.setDeckRow2(q, { trackId, role: p.role })));

  handle(socket, 'program:set-camera-pip', async (p) => {
    const { res, principal } = await operateProgram(p.programId);
    const row = await inTenant(res.tenant.id, principal, (q) => camera.setCameraPipVisible(q, { programId: res.program.id, visible: p.visible }));
    send(bus, rooms.track(row.track_id), 'camera:pip-visible', { programId: row.id, trackId: row.track_id, visible: row.camera_pip_visible });
    ctx.notify.programUpdate(res.event.id, programView(row, live));
    return { programId: row.id, visible: row.camera_pip_visible };
  });

  handle(socket, 'track:set-qr', async (p) => {
    const { res, principal } = await operateTrack(p.trackId);
    const out = await inTenant(res.tenant.id, principal, async (q) => {
      const t = await operate.setQrVisible(q, { trackId: res.track.id, visible: p.visible });
      const url = t.qr_visible
        ? await operate.qrUrl(q, ctx.linkDeps, { tenantSlug: res.tenant.slug, eventSlug: res.event.slug, eventId: res.event.id })
        : null;
      return { visible: t.qr_visible, url };
    });
    send(bus, rooms.track(res.track.id), 'track:qr', { trackId: res.track.id, ...out });
    return out;
  });
}

/**
 * オーバーレイ画像が変わったとき、その送出元を使っているトラックすべてへ overlay:update を送る。
 * 送出元のデバイスが無効なら、画像があっても「画像なし」で送る（tracksUsingOverlay の overlay_device_status）。
 * @returns {(deviceId: string) => Promise<void>}
 */
function overlayChanged({ resolve, bus, overlayImages }) {
  return async (deviceId) => {
    const rows = await resolve.tracksUsingOverlay(deviceId);
    const image = overlayImages.get(deviceId);
    for (const t of rows) {
      const shown = t.overlay_device_status === 'active' ? image : null;
      send(bus, rooms.track(t.id), 'overlay:update', overlayView(t, shown, { tenantSlug: t.tenant_slug, eventSlug: t.event_slug, trackSlug: t.slug }));
    }
  };
}

module.exports = registerTracks;
module.exports.overlayView = overlayView;
module.exports.overlayChanged = overlayChanged;
