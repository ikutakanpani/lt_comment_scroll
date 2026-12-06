'use strict';

// /api/t/{tenant}/e/{event}/*: 大会の閲覧・管理（トラック・演目・発表者・会場 QR・大会の NG 語）。
// 仕様: doc/v2/06_api_realtime.md §2.3・§2.5、04 §4.3
//   モデレーション・投影・もう一度流す・PIP の画像は moderationRoutes.js、進行（オンエアなど）は Socket（realtime/）。
//   デバイス（括り付け・割当てと状態の一覧、大会の中での出力の割当先の変更）は W8。演目の変更・削除は画面へも知らせる。
//   W9: 管理用の取得（/manage）に、テナントで使える中継サーバ（同時配信の見込みと目安）と、この大会のゲストリンク（会場 QR の選択用）を
//   足した。演目の作成・中継サーバ／トラックの変更の応答には、目安を超えたときの警告（warnings）を付ける（拒否はしない。07 §3.1・§16）。
//   2026-12-01（v1 から抜けていたものを戻す）: 閲覧（GET /）にサイト名（siteTitle）、注意書きの最後に組み込みの既定、
//   管理用の取得（/manage）の演目に表示中のコメントの数（commentCount。v1 の部屋の一覧の「コメント数」）。

const express = require('express');
const { asyncHandler, errors, ApiError } = require('./errors');
const { withTenant, UUID_RE } = require('../db/context');
const { record, actors } = require('../services/audit');
const events = require('../domain/events');
const members = require('../domain/members');
const ngWords = require('../domain/ngWords');
const { settingsOf, posterNoticeOf } = require('../domain/tenants');
const { createNotify } = require('../realtime/notify');
const devices = require('../domain/devices');
const camera = require('../domain/camera');
const { deviceNotifier } = require('./deviceRoutes');

const idParam = (value) => {
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw errors.notFound();
  return value;
};

/**
 * 同時配信の見込み: この大会で、中継サーバごとに「演目が載っているトラックの数」（トラックの演目は順に進むので、
 * 同時に配信しうるのはトラックの数まで）。ほかの大会・テナントの分は数えない（サーバ全体はサーバ管理の画面で見る）。07 §16
 * @returns {Promise<Map<string, number>>} 中継サーバの ID → トラックの数
 */
async function plannedByServer(q, eventId) {
  const r = await q(
    'SELECT media_server_id, count(DISTINCT track_id)::int AS n FROM programs WHERE event_id = $1 GROUP BY media_server_id',
    [eventId],
  );
  return new Map(r.rows.map((x) => [x.media_server_id, x.n]));
}

/** 目安（max_live_programs）を超えたサーバの警告。目安はメモリの台帳から（ltcs_app はこの列を読めない）。 */
async function serverWarnings(q, eventId, media, serverIds) {
  if (!media) return [];
  const planned = await plannedByServer(q, eventId);
  const out = [];
  for (const id of new Set(serverIds.filter(Boolean))) {
    const srv = media.registry.get(id);
    const n = planned.get(id) || 0;
    if (srv && srv.maxLivePrograms && n > srv.maxLivePrograms) {
      out.push({
        code: 'MEDIA_SERVER_BUSY', mediaServerId: id, name: srv.name, planned: n, max: srv.maxLivePrograms,
        message: `中継サーバ「${srv.name}」は、この大会で同時に ${n} 件の配信が見込まれます（目安は ${srv.maxLivePrograms} 件）。別のサーバへの振り分けを検討してください`,
      });
    }
  }
  return out;
}

/** 管理用の取得に足すもの: テナントで使える中継サーバ（見込みと目安つき）・この大会のゲストリンク（会場 QR の選択用。URL は出さない） */
async function manageExtras(q, eventId, media) {
  const servers = (await q(
    `SELECT ms.id, ms.name, ms.status, tm.is_default FROM tenant_media_servers tm JOIN media_servers ms ON ms.id = tm.media_server_id
      ORDER BY ms.name`,
  )).rows;
  const planned = await plannedByServer(q, eventId);
  const links = (await q(
    `SELECT id, label, expires_at, max_uses, use_count, guest_enabled, account_mode,
            (revoked_at IS NULL AND expires_at > now() AND (max_uses IS NULL OR use_count < max_uses)) AS usable
       FROM guest_links WHERE event_id = $1 ORDER BY created_at DESC`,
    [eventId],
  )).rows;
  // テナントの一般参加者への映像の公開（大会の「テナントの設定に従う」の今の値を出すため。07 §17）
  const tenant = (await q('SELECT t.settings FROM tenants t JOIN events e ON e.tenant_id = t.id WHERE e.id = $1', [eventId])).rows[0];
  const ts = settingsOf(tenant ? tenant.settings : {});
  return {
    tenantViewerVideo: ts.viewerVideo,
    tenantPresenterEdit: ts.presenterEdit, // 発表者による演目の編集（大会の「テナントに従う」の今の値。04 §4.6）
    tenantCommentBadges: ts.commentBadges, // コメントの印（大会の「テナントに従う」の今の値。09 §7.13）
    tenantCommentAuthorId: ts.commentAuthorId, // 投稿者の ID の表示（同上。09 §7.14）
    mediaServers: servers.map((s) => {
      const max = media && media.registry.get(s.id) ? media.registry.get(s.id).maxLivePrograms : null;
      const n = planned.get(s.id) || 0;
      return { id: s.id, name: s.name, status: s.status, isDefault: s.is_default, planned: n, maxLivePrograms: max, over: !!max && n > max };
    }),
    guestLinks: links.map((l) => ({
      id: l.id, label: l.label, expiresAt: l.expires_at, maxUses: l.max_uses, useCount: l.use_count, usable: l.usable,
      guestEnabled: l.guest_enabled, accountMode: l.account_mode, // 入口の組み合わせ（03 §7.1）
    })),
  };
}

function eventRoutes(deps) {
  const { pools, bus, authz, live = { isProgramLive: () => false } } = deps;
  const compose = deps.media && deps.media.compose ? deps.media.compose : null; // サーバ合成（16）
  const router = express.Router({ mergeParams: true });
  const notify = createNotify(bus);
  const deviceNotify = deviceNotifier(deps);
  const perm = (id) => authz.requirePermission(id);

  const inTenant = (req, fn) => {
    const tenantId = req.resource.tenant.id;
    const eventId = req.resource.event.id;
    const user = req.principal.kind === 'user' ? req.auth.user : null;
    return withTenant(pools.app, { tenantId, userId: user ? user.id : null }, (q) => fn(q, {
      tenantId,
      eventId,
      audit: (action, extra = {}) => record(q, { tenantId, actor: actors.user(user), action, ip: req.ip, ...extra }),
    }));
  };
  const changed = (req) => bus.emit('event.changed', { tenantId: req.resource.tenant.id, eventId: req.resource.event.id });

  // ===== 閲覧（大会ページ。ゲストも）=====
  router.get('/', perm('event.view'), asyncHandler(async (req, res) => {
    const out = await inTenant(req, async (q, c) => {
      const d = await events.eventDetail(q, c.eventId, { live });
      const ev = (await q('SELECT settings FROM events WHERE id = $1', [c.eventId])).rows[0];
      const t = (await q('SELECT settings FROM tenants WHERE id = $1', [c.tenantId])).rows[0];
      // 注意書き: 大会 → テナント → サーバの既定 → 組み込みの既定（v1 の既定の文言。domain/tenants.js）
      const notice = await posterNoticeOf(q, ev.settings, t.settings);
      // サイト名（サーバの設定。参加者の画面の題名に使う。決めていなければ null＝画面の既定の名前。meRoutes の /nav と同じ読み方）
      const site = (await q("SELECT value FROM server_settings WHERE key = 'site_title'")).rows[0];
      const siteTitle = site && typeof site.value === 'string' && site.value ? site.value : null;
      return { ...d, notice, siteTitle };
    });
    const p = req.principal;
    out.tenant = { slug: req.resource.tenant.slug, name: req.resource.tenant.name };
    if (p.kind === 'guest') out.viewer = { kind: 'guest', nickname: req.guest.nickname };
    else if (p.kind === 'device') out.viewer = { kind: 'device', nickname: req.device.name }; // キオスク（W8）
    else out.viewer = { kind: 'user', nickname: req.auth.user.nickname };
    // 画面の出し分け用（守りはサーバ）
    out.can = Object.fromEntries(['event.participate', 'event.manage', 'event.operate', 'event.moderate']
      .map((id) => [id, authz.can(p, id, req.resource)]));
    res.json(out);
  }));

  // ===== 管理 =====
  const manageView = async (q, eventId) => {
    const view = {
      ...(await events.eventDetail(q, eventId, { manage: true, live })),
      ...(await manageExtras(q, eventId, deps.media)),
    };
    // サーバ合成（16 §7.2）: 合成トラックか、条件を満たしていない設定が残っていないか
    if (compose && Array.isArray(view.tracks)) {
      for (const t of view.tracks) t.compose = await compose.trackSetup(q, t.id);
    }
    return view;
  };

  router.get('/manage', perm('event.manage'), asyncHandler(async (req, res) => {
    res.json(await inTenant(req, (q, c) => manageView(q, c.eventId)));
  }));

  router.patch('/manage', perm('event.manage'), asyncHandler(async (req, res) => {
    const b = req.body || {};
    const videoChanged = !!(b.settings && typeof b.settings === 'object' && 'viewerVideo' in b.settings);
    const out = await inTenant(req, async (q, c) => {
      await events.updateEvent(q, c.eventId, b);
      await c.audit('event.update', { targetType: 'event', targetId: c.eventId, details: { keys: Object.keys(b) } });
      const view = await manageView(q, c.eventId);
      // 一般参加者への映像の公開を変えた: 大会のトラックを見ている画面へ実効の値を知らせる（すぐ止める・戻す。07 §17）
      return { view, video: videoChanged ? await events.viewerVideoOfTracks(q, { eventId: c.eventId }) : null };
    });
    changed(req);
    if (out.video) notify.viewerVideo(out.video);
    res.json(out.view);
  }));

  // ===== トラック =====
  router.post('/tracks', perm('event.manage'), asyncHandler(async (req, res) => {
    const b = req.body || {};
    const t = await inTenant(req, async (q, c) => {
      const r = await events.createTrack(q, { tenantId: c.tenantId, eventId: c.eventId, name: b.name, slug: b.slug });
      await c.audit('track.create', { targetType: 'track', targetId: r.id, details: { slug: r.slug } });
      return r;
    });
    changed(req);
    res.status(201).json({ track: { id: t.id, slug: t.slug, name: t.name, sortOrder: t.sort_order, defaultMediaServerId: t.default_media_server_id } });
  }));

  router.put('/tracks/order', perm('event.manage'), asyncHandler(async (req, res) => {
    await inTenant(req, (q, c) => events.reorderTracks(q, { eventId: c.eventId, ids: (req.body || {}).ids }));
    changed(req);
    res.json({ ok: true });
  }));

  router.patch('/tracks/:trackId', perm('event.manage'), asyncHandler(async (req, res) => {
    const trackId = idParam(req.params.trackId);
    const b = req.body || {};
    const out = await inTenant(req, async (q, c) => {
      const r = await events.updateTrack(q, { eventId: c.eventId, trackId, input: b });
      await c.audit('track.update', { targetType: 'track', targetId: trackId, details: { keys: Object.keys(b) } });
      // トラックの中継サーバを変えるとき、いまある演目もそのサーバへ移す（movePrograms: true。配信中の演目は残す。07 §4 の
      // 「まとめて付け替え」のトラック単位。トラックの設定だけでは、これから作る演目にしか効かないため。16 §4）
      let moved = [];
      let kept = [];
      let warnings = [];
      if (b.movePrograms === true && 'defaultMediaServerId' in b) {
        const target = r.default_media_server_id || (await q(
          `SELECT COALESCE(e.default_media_server_id,
                    (SELECT media_server_id FROM tenant_media_servers WHERE tenant_id = e.tenant_id AND is_default)) AS id
             FROM events e WHERE e.id = $1`, [c.eventId])).rows[0].id;
        if (target) {
          const rows = (await q('SELECT id, title FROM programs WHERE track_id = $1 AND media_server_id <> $2 ORDER BY sort_order, id', [trackId, target])).rows;
          kept = rows.filter((p) => live.isProgramLive(p.id));
          for (const p of rows.filter((x) => !live.isProgramLive(x.id))) {
            moved.push((await q('UPDATE programs SET media_server_id = $2 WHERE id = $1 RETURNING *', [p.id, target])).rows[0]);
          }
          if (moved.length) await c.audit('track.move_programs', { targetType: 'track', targetId: trackId, details: { mediaServerId: target, moved: moved.length, kept: kept.length } });
          // 移した先の同時配信の目安を確かめる（演目の中継サーバを 1 つずつ変えたときと同じ警告。07 §3.1。2026-12-06 の点検）
          if (moved.length) warnings = await serverWarnings(q, c.eventId, deps.media, [target]);
        }
      }
      return { t: r, video: await events.viewerVideoOfTracks(q, { trackIds: [trackId] }), cam: await camera.cameraRow(q, trackId), moved, kept, warnings };
    });
    changed(req);
    // 移した演目: 開いている発表ページ・視聴画面は、次の接続から新しいサーバを使う（07 §4）
    for (const p of out.moved) notify.programUpdate(req.resource.event.id, events.programView(p, live));
    if ('viewerVideo' in b) notify.viewerVideo(out.video); // 一般参加者への映像の公開（07 §17）
    // 演者映像を使うかの設定（14 §4）: トラックの画面へ知らせる（使わないにしたら、出ている演者 PIP・割込みが消える）。
    // 割込み中の帯を出している発表者モニターも作り直す
    if ('cameraPip' in b || 'cameraCut' in b) {
      notify.camera(camera.cameraView(out.cam, deps.media ? deps.media.live : null));
      bus.emit('stage.changed', { tenantId: req.resource.tenant.id, eventId: req.resource.event.id, trackId });
    }
    const { t } = out;
    res.json({
      track: {
        id: t.id, slug: t.slug, name: t.name, sortOrder: t.sort_order, defaultMediaServerId: t.default_media_server_id,
        viewerVideoSetting: t.viewer_video, viewerVideo: out.video.get(t.id),
        cameraPip: !!t.camera_pip_enabled, cameraCut: !!t.camera_cut_enabled, cameraDeviceId: t.camera_device_id,
      },
      ...(b.movePrograms === true ? { moved: out.moved.length, kept: out.kept.map((p) => p.title), warnings: out.warnings } : {}),
    });
  }));

  router.delete('/tracks/:trackId', perm('event.manage'), asyncHandler(async (req, res) => {
    const trackId = idParam(req.params.trackId);
    await inTenant(req, async (q, c) => {
      const r = await events.deleteTrack(q, { eventId: c.eventId, trackId });
      await c.audit('track.delete', { targetType: 'track', targetId: trackId, details: { slug: r.slug, name: r.name } });
    });
    changed(req);
    res.json({ ok: true });
  }));

  // ===== 演目 =====
  router.post('/programs', perm('event.manage'), asyncHandler(async (req, res) => {
    const { p, warnings } = await inTenant(req, async (q, c) => {
      const r = await events.createProgram(q, { tenantId: c.tenantId, eventId: c.eventId, input: req.body || {} });
      // サーバ合成のトラックの演目は、トラックの中継サーバに載せる（16 §5。断ると、作成ごと取り消される）
      if (compose) await compose.guard.programServer(q, { trackId: r.track_id, serverId: r.media_server_id });
      await c.audit('program.create', { targetType: 'program', targetId: r.id, details: { title: r.title } });
      return { p: r, warnings: await serverWarnings(q, c.eventId, deps.media, [r.media_server_id]) };
    });
    changed(req);
    res.status(201).json({
      program: { id: p.id, trackId: p.track_id, title: p.title, mediaServerId: p.media_server_id, sortOrder: p.sort_order }, warnings,
    });
  }));

  router.patch('/programs/:programId', perm('event.manage'), asyncHandler(async (req, res) => {
    const programId = idParam(req.params.programId);
    const b = req.body || {};
    const { p, warnings, pinned } = await inTenant(req, async (q, c) => {
      const before = (await q('SELECT track_id FROM programs WHERE id = $1 AND event_id = $2', [programId, c.eventId])).rows[0];
      const r = await events.updateProgram(q, { eventId: c.eventId, programId, input: b, isLive: live.isProgramLive });
      // サーバ合成のトラックの演目は、トラックの中継サーバに載せる（中継サーバを変える・ほかのトラックへ移す。16 §5）
      if (compose && ('mediaServerId' in b || 'trackId' in b)) await compose.guard.programServer(q, { trackId: r.track_id, serverId: r.media_server_id });
      await c.audit('program.update', { targetType: 'program', targetId: programId, details: { keys: Object.keys(b) } });
      // 中継サーバ・トラックを変えたときだけ目安を確かめる（07 §3.1）
      const assigning = 'mediaServerId' in b || 'trackId' in b;
      // ほかのトラックへ移した: この演目に固定した出力（キオスク・発表者モニター）の割当は付いていく（FK の ON UPDATE CASCADE）。
      // 画面の接続は接続したときのトラックで認可しているので、知らせて切り直してもらう（08 §7）
      const out = [];
      if (before && before.track_id !== r.track_id) {
        const ids = (await q('SELECT device_id FROM device_output_assignments WHERE program_id = $1', [programId])).rows;
        for (const { device_id: id } of ids) out.push({ device: await devices.getDevice(q, id), assignment: await devices.assignmentFor(q, id) });
      }
      return { p: r, warnings: assigning ? await serverWarnings(q, c.eventId, deps.media, [r.media_server_id]) : [], pinned: out };
    });
    changed(req);
    notify.programUpdate(req.resource.event.id, events.programView(p, live));
    for (const x of pinned) deviceNotify.assignment(x.device, x.assignment);
    res.json({
      program: { id: p.id, trackId: p.track_id, title: p.title, status: p.status, mediaServerId: p.media_server_id, sortOrder: p.sort_order },
      warnings,
    });
  }));

  // ===== 発表者による自分の演目の題名・説明の編集（04 §4.6。2026-11-30）=====
  //   GET: 発表ページが、題名・説明と、いま編集できるか（設定が「できる」で、この人がその演目の発表者）を読む
  router.get('/programs/:program/own', perm('program.present'), asyncHandler(async (req, res) => {
    const out = await inTenant(req, async (q) => {
      const p = (await q('SELECT id, title, description FROM programs WHERE id = $1', [req.resource.program.id])).rows[0];
      if (!p) throw errors.notFound();
      const allowed = authz.can(req.principal, 'program.edit_own', req.resource) && await events.presenterEditOf(q, p.id);
      return { program: { id: p.id, title: p.title, description: p.description }, editable: !!allowed };
    });
    res.json(out);
  }));

  router.patch('/programs/:program/own', perm('program.edit_own'), asyncHandler(async (req, res) => {
    const programId = req.resource.program.id;
    const b = req.body || {};
    const p = await inTenant(req, async (q, c) => {
      if (!(await events.presenterEditOf(q, programId))) {
        throw new ApiError(403, 'PRESENTER_EDIT_OFF', 'この演目の題名・説明は、発表者が編集できない設定です');
      }
      const r = await events.updateOwnProgram(q, { eventId: c.eventId, programId, input: b });
      await c.audit('program.update', { targetType: 'program', targetId: programId, details: { keys: Object.keys(b), by: 'presenter' } });
      return r;
    });
    changed(req);
    notify.programUpdate(req.resource.event.id, events.programView(p, live));
    res.json({ program: { id: p.id, title: p.title, description: p.description } });
  }));

  router.delete('/programs/:programId', perm('event.manage'), asyncHandler(async (req, res) => {
    const programId = idParam(req.params.programId);
    await inTenant(req, async (q, c) => {
      const r = await events.deleteProgram(q, { eventId: c.eventId, programId });
      await c.audit('program.delete', { targetType: 'program', targetId: programId, details: { title: r.title } });
    });
    changed(req);
    notify.programRemoved(req.resource.event.id, programId);
    res.json({ ok: true });
  }));

  // ===== 発表者 =====
  router.get('/member-search', perm('tenant.member_lookup'), asyncHandler(async (req, res) => {
    // 語が空なら有効なメンバーの全員（一覧から選ぶ。多すぎるときは more: true）
    res.json(await inTenant(req, (q) => members.searchMembers(q, typeof req.query.q === 'string' ? req.query.q : '')));
  }));

  const programOf = async (q, eventId, programId) => {
    const r = await q('SELECT id FROM programs WHERE id = $1 AND event_id = $2', [programId, eventId]);
    if (!r.rowCount) throw errors.notFound();
  };

  router.post('/programs/:programId/presenters', perm('event.manage'), asyncHandler(async (req, res) => {
    const programId = idParam(req.params.programId);
    const userId = (req.body || {}).userId;
    if (typeof userId !== 'string' || !UUID_RE.test(userId)) throw errors.validation({ userId: 'ID' });
    const added = await inTenant(req, async (q, c) => {
      await programOf(q, c.eventId, programId);
      const ok = await members.addPresenter(q, { tenantId: c.tenantId, eventId: c.eventId, programId, userId, grantedBy: req.auth.user.id });
      if (ok) await c.audit('presenter.add', { targetType: 'user', targetId: userId, details: { programId } });
      return ok;
    });
    if (added) bus.emit('roles.changed', { tenantId: req.resource.tenant.id, userId });
    res.status(added ? 201 : 200).json({ added });
  }));

  router.delete('/programs/:programId/presenters/:userId', perm('event.manage'), asyncHandler(async (req, res) => {
    const programId = idParam(req.params.programId);
    const userId = idParam(req.params.userId);
    const removed = await inTenant(req, async (q, c) => {
      await programOf(q, c.eventId, programId);
      const ok = await members.removePresenter(q, { programId, userId });
      if (ok) await c.audit('presenter.remove', { targetType: 'user', targetId: userId, details: { programId } });
      return ok;
    });
    if (removed) bus.emit('roles.changed', { tenantId: req.resource.tenant.id, userId });
    res.json({ removed });
  }));

  // ===== 会場 QR のリンク =====
  router.put('/qr-link', perm('event.manage'), asyncHandler(async (req, res) => {
    const guestLinkId = (req.body || {}).guestLinkId ?? null;
    await inTenant(req, async (q, c) => {
      await events.setQrLink(q, c.eventId, guestLinkId);
      // 会場 QR のリンクも大会の設定の変更として残す（04 §3。2026-11-30 の点検で抜けていた）
      await c.audit('event.update', { targetType: 'event', targetId: c.eventId, details: { keys: ['qrGuestLinkId'], guestLinkId } });
    });
    changed(req);
    res.json({ ok: true });
  }));

  // ===== 大会のデバイス（括り付けた入力・割り当てられた出力と状態。08 §5・§11）=====
  router.get('/devices', perm('event.devices_view'), asyncHandler(async (req, res) => {
    const list = await inTenant(req, (q, c) => devices.eventDevices(q, c.eventId));
    const media = deps.media;
    const lcd = req.app.locals.presenterLcd;
    res.json({
      devices: list.map((d) => ({
        ...d,
        live: d.kind === 'nanokvm' && media ? media.live.deviceStatus(d.code).live : null,
        ...(d.kind === 'lcd' ? { lcd: lcd ? lcd.statusOf(d, true) : { state: 'disabled' } } : {}),
      })),
    });
  }));

  // 出力デバイスの割当先（トラック追従・演目固定）と表示モード（大会の中で。event.outputs）
  router.patch('/outputs/:deviceId', perm('event.outputs'), asyncHandler(async (req, res) => {
    const deviceId = idParam(req.params.deviceId);
    const input = req.body || {};
    const out = await inTenant(req, async (q, c) => {
      const assignment = await devices.updateOutput(q, { eventId: c.eventId, deviceId, input, userId: req.auth.user.id });
      await c.audit('device.output', {
        targetType: 'device', targetId: deviceId,
        details: { trackId: assignment.trackId, programId: assignment.programId, displayMode: assignment.displayMode },
      });
      return { assignment, device: await devices.getDevice(q, deviceId) };
    });
    deviceNotify.assignment(out.device, out.assignment);
    changed(req);
    res.json({ assignment: out.assignment });
  }));

  // ===== 大会の NG 語 =====
  router.get('/ng-words', perm('event.moderate'), asyncHandler(async (req, res) => {
    res.json({ ngWords: await inTenant(req, (q, c) => ngWords.listNgWords(q, c.eventId)) });
  }));

  router.post('/ng-words', perm('event.moderate'), asyncHandler(async (req, res) => {
    const r = await inTenant(req, async (q, c) => {
      const out = await ngWords.addNgWord(q, { tenantId: c.tenantId, eventId: c.eventId, word: (req.body || {}).word, createdBy: req.auth.user.id });
      if (out.created) await c.audit('ng_word.add', { targetType: 'ng_word', targetId: out.id, details: { eventId: c.eventId } });
      return out;
    });
    res.status(r.created ? 201 : 200).json({ ngWord: { id: r.id, word: r.word } });
  }));

  router.delete('/ng-words/:id', perm('event.moderate'), asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    await inTenant(req, async (q, c) => {
      await ngWords.deleteNgWord(q, { eventId: c.eventId, id });
      await c.audit('ng_word.remove', { targetType: 'ng_word', targetId: id, details: { eventId: c.eventId } });
    });
    res.json({ ok: true });
  }));

  return router;
}

module.exports = eventRoutes;
