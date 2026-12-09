'use strict';

// /api/livekit/*: 配信（LiveKit）のトークンと、機器・サービス向けの受け口。仕様: doc/v2/06_api_realtime.md §2.6・§2.7、
// 07_media_servers.md §4〜§9（パスは v1 と同じ。認可がログインと権限に、接続先が演目ごとの中継サーバになった）。
//   画面向け（CSRF の対象。テナントの文脈で読む）:
//     POST publish-token   {programId}                program.publish   演目の中継サーバ・画面共有の部屋
//     POST view-token      {programId} | {trackId}    event.view        演目の実効ソース（画面共有か NanoKVM か）の部屋
//                          {trackId, kind: 'camera'}  event.view        トラックの演者映像（ブラウザのカメラか NanoKVM か。14 §10.2）
//     POST camera-token    {trackId}                  event.operate     演者映像の送出（ブラウザのカメラ。トラックの中継サーバ）
//     POST camera-stopped  {trackId}                  event.operate     カメラ入力で「停止」を押した（切る前に。最後の絵を残さない。14 §7.1）
//     POST camera-diag     {trackId, …}               event.operate     カメラ入力の送出の状態（6 秒ごと。ログに残すだけ。14 §5.1.1）
//     POST preview-token   {programId, kind?} | {deviceId, trackId}  event.operate  1 ソースのプレビュー（短い期限）。
//                          kind: 'screen' は演目の画面共有の部屋（実効ソースによらない。会場コントロールの行の「プレビュー」）
//                          {trackId, kind: 'camera'} はトラックの演者映像
//     POST multiview-token {trackId}                  event.operate     一括プレビュー（需要を延ばす・中継サーバごとの接続情報）
//     POST devices-status  {eventId}                  event.devices_view 括り付けた入力デバイスと NanoKVM の配信中
//   機器・サービス向け（CSRF の対象外。応答の形は v1 と同じ。現場の機器の設定を変えない）:
//     POST device-token    X-Device-Key（NanoKVM）    ホームの中継サーバの url とトークン
//     POST preview-jobs    Authorization: Bearer <変換キー>  そのサーバの変換のジョブ
//     POST webhook         LiveKit の署名（iss＝API Key）  配信状態（webhookHandler。JSON の読み取りより前に置く）
//   どのトークンも、使えない中継サーバ（停止・未割当・Secret を復号できない）なら 503 MEDIA_SERVER_UNAVAILABLE。

const express = require('express');
const { asyncHandler, errors, ApiError } = require('./errors');
const { withTenant, UUID_RE } = require('../db/context');
const { settingsOf, STREAM_QUALITIES } = require('../domain/tenants');
const { viewerVideoOfTracks } = require('../domain/events');
const tokens = require('../media/tokens');
const rooms = require('../media/rooms');
const { createCameraDiag } = require('../media/cameraDiag');

/**
 * @param {{ pools: {app: import('pg').Pool}, authz: object, media: ReturnType<import('../media').createMedia>,
 *           deviceKeys: ReturnType<import('../auth/deviceKeys').createDeviceKeys>, log?: Console }} deps
 */
function livekitRoutes(deps) {
  const { pools, authz, media, deviceKeys, log = console } = deps;
  const router = express.Router();
  const body = (req) => req.body || {};
  const perm = (id, resolver) => authz.requirePermission(id, resolver);
  const byProgram = (req) => authz.resolver.byProgramId(body(req).programId);
  const byTrack = (req) => authz.resolver.byTrackId(body(req).trackId);
  const byEvent = (req) => authz.resolver.byEventId(body(req).eventId);

  const inTenant = (req, fn) => {
    const user = req.principal.kind === 'user' ? req.auth.user : null;
    return withTenant(pools.app, { tenantId: req.resource.tenant.id, userId: user ? user.id : null }, fn);
  };

  // ===== 発表者（画面共有）=====
  router.post('/publish-token', perm('program.publish', byProgram), asyncHandler(async (req, res) => {
    const programId = req.resource.program.id;
    const got = await inTenant(req, async (q) => {
      const p = (await q('SELECT id, title, media_server_id FROM programs WHERE id = $1', [programId])).rows[0];
      const s = (await q('SELECT e.settings AS es, t.settings AS ts FROM events e JOIN tenants t ON t.id = e.tenant_id WHERE e.id = $1',
        [req.resource.event.id])).rows[0];
      return { p, s };
    });
    if (!got.p) throw errors.notFound();
    const server = await media.usableServer(got.p.media_server_id);
    // 画質: 大会 → テナント → 既定（standard）
    const es = got.s ? got.s.es || {} : {};
    const streamQuality = STREAM_QUALITIES.includes(es.streamQuality) ? es.streamQuality : settingsOf(got.s ? got.s.ts || {} : {}).streamQuality;
    // サーバ合成のトラックか（16 §4）。合成のときだけ、送る側のコーデックを選べる（中継サーバが H.264 に作り直すので、
    // 復号できない端末の心配が要らない）。合成でないときは H.264 に固定する（会場のキオスクが受ける。09 §2.10）
    let composed = false;
    if (media.compose) {
      try { composed = (await inTenant(req, (q) => media.compose.status(q, req.resource.track.id))).server; } catch (e) { composed = false; }
    }
    res.json({
      url: server.wsUrl,
      token: tokens.publishToken(server, programId, got.p.title),
      room: rooms.programRoom(programId),
      roomId: programId,
      publishAudio: media.publishAudio,
      streamQuality,
      composed,
      ...(server.fallbackUrl ? { fallbackUrl: server.fallbackUrl } : {}),
    });
  }));

  // ===== 発表者が自分で配信を止めた（「配信停止」・ブラウザの「共有を停止」。発表ページが、切る前に知らせる。2026-12-07。09 §7.17）=====
  //   その演目に「発表者が止めた」の印を付ける（メモリの中だけ。次に配信が始まったら消える）。画面と合成プログラムは、映像が
  //   途切れても最後の絵を残すが、この印のある演目は残さない。権限は配信のトークンと同じ
  router.post('/publish-stopped', perm('program.publish', byProgram), asyncHandler(async (req, res) => {
    await media.markStopped(req.resource.program.id);
    res.json({ ok: true });
  }));

  // ===== 演者映像の送出（ブラウザのカメラ。会場コントロールを開ける人だけ。14 §5.1）=====
  router.post('/camera-token', perm('event.operate', byTrack), asyncHandler(async (req, res) => {
    const target = await inTenant(req, (q) => media.cameraTarget(q, req.resource.track.id));
    if (!target) throw errors.conflict('このトラックでは演者映像を使いません（大会の管理のトラックの設定）');
    if (target.track.camera_source_kind !== 'browser') {
      throw errors.conflict('このトラックの演者映像の入力は NanoKVM です（会場コントロールで「ブラウザのカメラ」に切り替えてください）');
    }
    const { server, source, track } = target;
    res.json({
      url: server.wsUrl,
      // 音声は送らない（カメラのマイクで会場の音を拾わない。サーバ全体の MEDIA_PUBLISH_AUDIO にも従わない）
      token: tokens.cameraToken(server, track.id, `camera ${track.name}`),
      room: source.room,
    });
  }));

  // カメラ入力で「停止」を押した（2026-12-08。14 §7.1）。ウィンドウが中継サーバから切る前に知らせる（発表ページの publish-stopped と同じ）。
  // 割込み中でも、画面と合成プログラムは演者映像の最後の絵を残さず、演目の映像に戻す。次に送り始めたら印は消える
  router.post('/camera-stopped', perm('event.operate', byTrack), asyncHandler(async (req, res) => {
    media.markCameraStopped(req.resource.track.id);
    res.json({ ok: true });
  }));

  // カメラ入力の送出の状態（14 §5.1.1）。ウィンドウが送っている間 6 秒ごとに来る。異常が起きた・戻った瞬間と 1 分ごとの要約を
  // ログに残すだけ（DB には残さない）。ログの見出し（大会 ／ トラック）は、トラックごとに 1 回だけ引いて覚える
  const camDiag = createCameraDiag({ log });
  const camLabels = new Map();
  router.post('/camera-diag', perm('event.operate', byTrack), asyncHandler(async (req, res) => {
    const trackId = req.resource.track.id;
    let label = camLabels.get(trackId);
    if (!label) {
      const r = await inTenant(req, (q) => q('SELECT t.name, e.title FROM tracks t JOIN events e ON e.id = t.event_id WHERE t.id = $1', [trackId]));
      const row = r.rows[0];
      label = row ? `${row.title} ／ ${row.name}` : trackId;
      if (camLabels.size > 500) camLabels.clear();
      camLabels.set(trackId, label);
    }
    if (body(req).stop === true) camDiag.stopped(trackId, label);
    else camDiag.report(trackId, label, body(req));
    res.json({ ok: true });
  }));

  // ===== 視聴（演目、またはトラックのオンエア。kind: 'camera' はトラックの演者映像）=====
  const byProgramOrTrack = (req) => (body(req).programId !== undefined ? byProgram(req) : byTrack(req));
  router.post('/view-token', perm('event.view', byProgramOrTrack), asyncHandler(async (req, res) => {
    const kind = body(req).kind ?? null;
    if (kind !== null && (!['camera', 'stage'].includes(kind) || body(req).programId !== undefined)) {
      throw errors.validation({ kind: "'camera'（トラックの演者映像）・'stage'（サーバ合成の完成映像）のどちらか（trackId と一緒に）か、指定なし" });
    }
    // 一般参加者への映像の公開が OFF のトラック: 運営（event.operate）と会場の機器（キオスク）だけに出す（07 §17）
    const staff = req.principal.kind === 'device' || authz.can(req.principal, 'event.operate', req.resource);
    if (!staff) {
      const open = await inTenant(req, async (q) => (await viewerVideoOfTracks(q, { trackIds: [req.resource.track.id] })).get(req.resource.track.id));
      if (open === false) throw errors.videoClosed();
    }
    // サーバ合成の完成映像（16 §7.1）。サーバ合成でない瞬間は 409（画面は端末合成として取り直す）
    if (kind === 'stage') {
      const t = media.compose ? media.compose.target(req.resource.track.id) : null;
      if (!t) throw new ApiError(409, 'CONFLICT', 'いまはサーバ合成ではありません');
      return res.json({ url: t.server.wsUrl, token: tokens.viewToken(t.server, t.room, `stage ${req.resource.track.name}`), room: t.room, composed: true });
    }
    if (kind === 'camera') {
      const cam = await inTenant(req, (q) => media.cameraTarget(q, req.resource.track.id));
      if (!cam) throw errors.notFound('このトラックでは演者映像を使いません');
      return res.json({
        url: cam.server.wsUrl,
        token: tokens.viewToken(cam.server, cam.source.room, `camera ${cam.track.name}`),
        room: cam.source.room,
        sourceId: cam.source.sourceId,
        sourceKind: cam.source.kind,
      });
    }
    const target = await inTenant(req, async (q) => {
      let programId = req.resource.program ? req.resource.program.id : null;
      if (!programId) {
        const t = (await q('SELECT on_air_program_id FROM tracks WHERE id = $1', [req.resource.track.id])).rows[0];
        programId = t ? t.on_air_program_id : null;
        if (!programId) return null; // 待機
      }
      return media.programTarget(q, programId);
    });
    if (!target) return res.json({ programId: null });
    const { program, source, server } = target;
    return res.json({
      programId: program.id,
      url: server.wsUrl,
      token: tokens.viewToken(server, source.room, program.title),
      room: source.room,
      sourceId: source.sourceId,
      sourceKind: source.kind,
    });
  }));

  // ===== 1 ソースのプレビュー（会場コントロール・オーバーレイ編集）=====
  //   {programId}                 演目の実効ソース（画面共有か NanoKVM。オーバーレイ編集）
  //   {programId, kind: 'screen'} 演目の画面共有の部屋（入力ソースが NanoKVM でも。会場コントロールの行の「プレビュー」で、
  //                               切り替える前に発表者の画面を確かめる。v1 と同じ）
  //   {deviceId, trackId}         トラックの大会に括り付けた NanoKVM（会場コントロールの「配信デバイスの状況」）
  //   {trackId, kind: 'camera'}   トラックの演者映像（会場コントロールの「演者映像」の行・配置の編集。14 §8.3）
  const byPreviewTarget = (req) => (body(req).deviceId !== undefined || body(req).kind === 'camera' ? byTrack(req) : byProgram(req));
  router.post('/preview-token', perm('event.operate', byPreviewTarget), asyncHandler(async (req, res) => {
    const b = body(req);
    const kind = b.kind ?? null;
    if (kind === 'camera') {
      if (b.deviceId !== undefined || b.programId !== undefined) throw errors.validation({ kind: "'camera' は trackId だけと一緒に" });
      const cam = await inTenant(req, (q) => media.cameraTarget(q, req.resource.track.id));
      if (!cam) throw errors.notFound('このトラックでは演者映像を使いません');
      return res.json({
        url: cam.server.wsUrl, token: tokens.previewToken(cam.server, cam.source.room, `preview camera ${cam.track.name}`),
        room: cam.source.room, sourceId: cam.source.sourceId, sourceKind: cam.source.kind,
      });
    }
    if (kind !== null && (kind !== 'screen' || b.deviceId !== undefined)) {
      throw errors.validation({ kind: "'screen'（演目の画面共有）・'camera'（トラックの演者映像）か、指定なし（実効ソース）。NanoKVM の指定とは一緒に使えない" });
    }
    if (kind === 'screen') {
      const p = await inTenant(req, async (q) => (await q('SELECT id, title, media_server_id FROM programs WHERE id = $1',
        [req.resource.program.id])).rows[0]);
      if (!p) throw errors.notFound();
      const server = await media.usableServer(p.media_server_id);
      const room = rooms.programRoom(p.id);
      return res.json({
        url: server.wsUrl, token: tokens.previewToken(server, room, `preview ${p.title}`), room, sourceId: p.id, sourceKind: 'screen',
      });
    }
    if (b.deviceId !== undefined) {
      if (typeof b.deviceId !== 'string' || !UUID_RE.test(b.deviceId)) throw errors.notFound();
      const d = await inTenant(req, async (q) => (await q(
        `SELECT d.id, d.code, d.name, d.media_server_id FROM devices d
           JOIN device_event_bindings x ON x.device_id = d.id AND x.event_id = $2
          WHERE d.id = $1 AND d.kind = 'nanokvm' AND d.status = 'active'`,
        [b.deviceId, req.resource.event.id],
      )).rows[0]);
      if (!d) throw errors.notFound();
      const server = await media.usableServer(d.media_server_id);
      const room = rooms.deviceRoom(d.code);
      return res.json({
        url: server.wsUrl, token: tokens.previewToken(server, room, `preview ${d.name}`), room,
        sourceId: rooms.deviceSourceId(d.code), sourceKind: 'device',
      });
    }
    const target = await inTenant(req, (q) => media.programTarget(q, req.resource.program.id));
    if (!target) throw errors.notFound();
    const { program, source, server } = target;
    return res.json({
      url: server.wsUrl, token: tokens.previewToken(server, source.room, `preview ${program.title}`), room: source.room,
      sourceId: source.sourceId, sourceKind: source.kind,
    });
  }));

  // ===== 一括プレビュー =====
  router.post('/multiview-token', perm('event.operate', byTrack), asyncHandler(async (req, res) => {
    const out = await inTenant(req, async (q) => {
      const track = (await q('SELECT id, event_id, on_air_program_id FROM tracks WHERE id = $1', [req.resource.track.id])).rows[0];
      if (!track) throw errors.notFound();
      return media.multiview(q, track);
    });
    res.json(out);
  }));

  // ===== 入力デバイスの配信状態 =====
  router.post('/devices-status', perm('event.devices_view', byEvent), asyncHandler(async (req, res) => {
    const rows = await inTenant(req, async (q) => (await q(
      `SELECT d.id, d.code, d.kind, d.name, d.status, ct.id AS camera_track_id FROM devices d
         JOIN device_event_bindings b ON b.device_id = d.id AND b.event_id = $1
         LEFT JOIN tracks ct ON ct.event_id = b.event_id AND ct.camera_device_id = d.id
        ORDER BY d.kind, d.name, d.code`,
      [req.resource.event.id],
    )).rows);
    res.json({
      devices: rows.map((d) => ({
        id: d.id, code: d.code, kind: d.kind, name: d.name, status: d.status,
        live: d.kind === 'nanokvm' ? media.live.deviceStatus(d.code).live : null,
        // 演者映像の入力に選ばれている NanoKVM（そのトラックの ID。演目の入力ソースの選択肢から外す。14 §5.2）
        ...(d.kind === 'nanokvm' ? { cameraTrackId: d.camera_track_id || null } : {}),
      })),
    });
  }));

  // ===== NanoKVM（自分の部屋へ配信。v1 と同じ形: X-Device-Key、または本文の {deviceId, key}）=====
  router.post('/device-token', asyncHandler(async (req, res) => {
    const b = body(req);
    const header = req.get('X-Device-Key');
    const key = typeof header === 'string' && header ? header : b.key;
    const d = await deviceKeys.findByKey(key);
    if (!d || (b.deviceId && b.deviceId !== d.code) || d.kind !== 'nanokvm' || !deviceKeys.usable(d)) throw errors.forbidden();
    const server = await media.usableServer(d.mediaServerId);
    await deviceKeys.touch(d.id).catch((e) => log.error(`[device] 最終接続を記録できません: ${e.message}`));
    res.json({
      url: server.wsUrl,
      roomId: rooms.deviceSourceId(d.code),
      room: rooms.deviceRoom(d.code),
      publishAudio: media.publishAudio,
      // キーの世代を入れる（発行し直した後、このトークンでのつなぎ直しを入室の知らせで外す。media/index.js）
      token: tokens.deviceToken(server, d.code, d.name, d.keyGeneration),
      deviceId: d.code,
    });
  }));

  // ===== サーバ合成（合成サーバの合成プログラム。合成キーでどのサーバ用かを見分ける。16 §6）=====
  const composeServerOf = async (req) => {
    const m = /^Bearer\s+(.+)$/i.exec(req.get('Authorization') || '');
    const server = m && media.compose ? await media.registry.findByComposeKey(m[1].trim()) : null;
    if (!server) throw errors.forbidden();
    if (!server.usable) throw new ApiError(503, 'MEDIA_SERVER_UNAVAILABLE', 'この中継サーバは停止中です');
    return server;
  };
  router.post('/compose-jobs', asyncHandler(async (req, res) => {
    // 相手が応答の前に居なくなった（合成プログラムが落ちた・回線が切れた）ら、待たせている問い合わせをすぐ解く
    // （2026-12-06 の点検: waitMs まで「応答あり」に数えられ、端末合成へ戻るのが遅れた。16 §6.3）
    const gone = new AbortController();
    res.on('close', () => { if (!res.writableFinished) gone.abort(); });
    const server = await composeServerOf(req);
    const b = req.body || {};
    // その機械の GPU の状態の報告（メトリクス画面。07 §18.5。形の違うものは捨てるだけ）
    if (deps.metrics && b.gpu) deps.metrics.reportGpu(server.id, b.gpu);
    const out = await media.compose.poll(server, { since: b.since ?? null, waitMs: b.waitMs, stats: b.stats, signal: gone.signal });
    if (!gone.signal.aborted) res.json(out);
  }));
  router.get('/compose-overlay', asyncHandler(async (req, res) => {
    const server = await composeServerOf(req);
    const trackId = String(req.query.trackId || '');
    const image = /^[0-9a-f-]{36}$/i.test(trackId) ? await media.compose.overlayImage(server, trackId.toLowerCase()) : null;
    if (!image) throw errors.notFound();
    res.set('Content-Type', 'image/webp').set('Cache-Control', 'no-store').send(image.buf);
  }));

  // ===== 縮小変換（中継サーバごとの変換プログラム。キーでどのサーバ用かを見分ける）=====
  router.post('/preview-jobs', asyncHandler(async (req, res) => {
    const m = /^Bearer\s+(.+)$/i.exec(req.get('Authorization') || '');
    const server = m ? await media.registry.findByPreviewKey(m[1].trim()) : null;
    if (!server) throw errors.forbidden();
    // その機械の状態の報告（メトリクス画面。07 §18.2。古い変換プログラムは載せない。形の違うものは捨てるだけ）
    if (deps.metrics && req.body && req.body.host) deps.metrics.reportHost(server.id, req.body.host);
    if (!server.usable) throw new ApiError(503, 'MEDIA_SERVER_UNAVAILABLE', 'この中継サーバは停止中です');
    res.json(await media.previewJobs(server));
  }));

  return router;
}

/**
 * Webhook（POST /api/livekit/webhook）。署名の検証に生の本文が要るので、JSON の読み取り・ログインの文脈より前に置く。
 * 応答は 200（受け付けた）か 401（知らない iss・検証の失敗）だけ（v1 と同じ）。
 */
function webhookHandler({ media, log = console }) {
  return [
    express.raw({ type: () => true, limit: '64kb' }),
    asyncHandler(async (req, res) => {
      const text = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
      let ok = false;
      try {
        ok = await media.webhook(text, req.get('Authorization'));
      } catch (e) {
        log.error(`[live] Webhook の処理に失敗: ${e.message}`);
      }
      res.status(ok ? 200 : 401).end();
    }),
  ];
}

module.exports = { livekitRoutes, webhookHandler };
