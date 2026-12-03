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
//   入力ソース・PIP・オンエアの変化は bus の stage.changed でも知らせる（発表者モニター・キオスクが使う。W8）。
//   PIP の画像を出すのは、送出元のデバイスが有効のときだけ（imageOf・overlayChanged。2026-12-01 の点検の指摘:
//   無効にしたデバイスの前の画像が、後から開いた画面にも出続けた）。

const { errors } = require('../http/errors');
const operate = require('../domain/operate');
const devices = require('../domain/devices');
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
  async function operateProgram(programId) {
    const res = await need(resolve.byProgramId(programId));
    return { res, principal: allow(socket, 'event.operate', res) };
  }
  const stageChanged = (res) => bus.emit('stage.changed', { tenantId: res.tenant.id, eventId: res.event.id, trackId: res.track.id });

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

  handle(socket, 'track:overlay-geometry', async (p) => {
    const { res, principal } = await operateTrack(p.trackId);
    const { t, image } = await inTenant(res.tenant.id, principal, async (q) => {
      const row = await operate.setOverlayGeometry(q, { trackId: res.track.id, input: p });
      return { t: row, image: await imageOf(q, row) };
    });
    emitOverlay(res, t, image);
    stageChanged(res);
    return { overlay: overlayView(t, image, slugsOf(res, t)) };
  });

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
