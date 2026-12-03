'use strict';

// 外部 PIP の画像（オーバーレイ送出のデバイス）。仕様: doc/v2/08_devices.md §9、06 §2.7、
// v1 の doc/02_design/overlay_push_spec.md（パス・認証・本文・クエリは v1 と同じ）。
//   POST /api/overlay/push        画像の送信。本文は WebP（RIFF/WEBP）の生のバイト列
//   GET  /api/overlay/state       送信の結果の確かめ: 画像の有無・版と、送出先のトラックの位置・大きさ・位置固定
//   GET  /api/overlay/image.webp  いまの画像（無ければ 404。同じ版の再取得は 304）
//   確かめの 2 つは v1 の GET /api/events/{slug}/overlay・overlay.webp（認可なし・大会ごと）の代わり。v2 の画像はデバイスに付くので、
//   送信と同じキーで自分の画像だけを見る（2026-12-01。v2 へ移すときに抜けていた）。
//   認可はどれも X-Device-Key（オーバーレイ送出だけ。無効・テナント停止・キー違い・ほかの種類のキーは 403）。
//   画像はデバイスに付き（メモリだけ。services/overlayImages.js）、そのデバイスを PIP の送出元にしているトラックすべてに出る。
//   v1 の ?slug=（宛先の大会の指定）は受け付けて無視する（どこに出すかはトラックの側が選ぶ）。
//   位置（クエリ x,y,w,h。百分率）は、そのデバイスを使っているトラックのうち「位置固定」でないものに効く（変わらなければ書かない）。
//   どのトラックにも使われていなくても受け付ける（応答の tracks が 0。台帳の画面に「使われていません」と出す）。
//   送信の応答は v2 の {ok, version, tracks: 数} に、v1 の形の overlay（overlayCompat）を足す（v1 の送出プログラムが読む）。
//   別オリジンのブラウザからの送信・確かめ（CORS）は OVERLAY_CORS_ORIGINS で許す（認可はキーなので Cookie は使わない）。
//   2026-12-01 の点検の指摘への手当て:
//   - 保持する画像の合計に上限がある（OVERLAY_TOTAL_MAX_BYTES。既定 64 MiB。全テナントの合計）。超える送信は 507 OVERLAY_STORAGE_FULL
//     （すでに画像を持っているデバイスの差し替えは、前の画像の分を差し引いて数える）。
//   - 受け取りの途中でデバイスが無効・削除・キーの再発行になったら 403 にする（前のキーで送り続けていても、消した後に前のキーの
//     画像が戻らない）。確かめは 2 つ:
//     ① 位置を書くトランザクションの中で、有効でキーが同じことを確かめ直す（行はロックしない）。
//     ② キーの照合より前に取り消しの通し番号を取り（overlayImages.mark）、保存のときに渡す。その後に取り消されていたら、
//        保存を断る（services/overlayImages.js。①の後に確定した取り消しも、ここで止まる）。
//     はじめは①でデバイスの行を共有ロック（FOR SHARE）していたが、確かめで外した: 前のキーで 10 本ほど並べて送り続けるだけで
//     共有ロックが途切れず、管理者の無効化・再発行・削除が待たされて 5 秒で失敗した（漏れたキーを止める操作を、漏れたキーの
//     持ち主が止められた）。受け取りはデバイスの行を待たせない。

const express = require('express');
const { asyncHandler, errors, ApiError } = require('./errors');
const { withTenant } = require('../db/context');
const { clampGeometry } = require('../domain/operate');
const { sha256 } = require('../services/crypto');

const PUSH_METHODS = 'POST, OPTIONS';
const READ_METHODS = 'GET, HEAD, OPTIONS';
const ALLOW_HEADERS = 'X-Device-Key, Content-Type';
const MAX_AGE_SEC = 600;
const IMAGE_PATH = '/api/overlay/image.webp';

const storageFull = () => new ApiError(
  507, 'OVERLAY_STORAGE_FULL',
  'サーバが保持できる PIP の画像の合計の上限に達しています（使っていないオーバーレイ送出を削除するか、サーバ管理者にお問い合わせください）',
);
// 受け取りが、取り消しの記録を保持する時間（5 分）より長くかかった（取り消されたかを確かめられない。ふつうは起きない）
const tookTooLong = () => new ApiError(503, 'OVERLAY_RETRY', '受け取りに時間がかかりすぎました。もう一度送ってください');

/** CORS（v1 の overlayCors と同じ規則）。preflightFor(許すメソッド) が事前確認への応答 */
function corsOf(cors) {
  const c = cors || { any: true, origins: [] };
  const allowValue = (origin) => (c.any ? '*' : (c.origins.includes(String(origin).toLowerCase()) ? origin : null));
  const preflightFor = (methods) => (req, res) => {
    if (res.getHeader('Access-Control-Allow-Origin')) {
      res.setHeader('Access-Control-Allow-Methods', methods);
      res.setHeader('Access-Control-Allow-Headers', ALLOW_HEADERS);
      res.setHeader('Access-Control-Max-Age', String(MAX_AGE_SEC));
    }
    res.setHeader('Allow', methods);
    res.status(204).end();
  };
  return {
    headers(req, res, next) {
      if (!c.any && c.origins.length) res.vary('Origin');
      const origin = req.get('Origin');
      if (origin) {
        const allow = allowValue(origin);
        if (allow) res.setHeader('Access-Control-Allow-Origin', allow);
      }
      next();
    },
    preflight: preflightFor(PUSH_METHODS),
    preflightFor,
  };
}

/** 送出先のトラックの PIP（応答の形）。位置・大きさは 1920×1080 基準の百分率 */
const trackOverlay = (t) => ({
  trackId: t.id, x: t.overlay_x, y: t.overlay_y, w: t.overlay_w, h: t.overlay_h, lockGeometry: t.overlay_lock_geometry,
});

/**
 * v1 の応答の overlay（{hasImage, version, x, y, w, h, lockGeometry, imageUrl}）。v1 は大会に 1 つだったので、位置・大きさ・
 * 位置固定は、送出先のトラックがちょうど 1 つのときだけ付ける（0 や 2 つ以上なら付けない。トラックごとは state の tracks）。
 * imageUrl は、このデバイスのいまの画像（GET /api/overlay/image.webp。送信と同じキーが要る）。
 * @param {{version: number}|null} image
 * @param {ReturnType<typeof trackOverlay>[]} tracks
 */
function overlayCompat(image, tracks) {
  const one = tracks.length === 1 ? tracks[0] : null;
  return {
    hasImage: !!image,
    version: image ? image.version : 0,
    ...(one ? { x: one.x, y: one.y, w: one.w, h: one.h, lockGeometry: one.lockGeometry } : {}),
    imageUrl: image ? `${IMAGE_PATH}?v=${image.version}` : null,
  };
}

function overlayRoutes(deps) {
  const { pools, deviceKeys, overlayImages, cfg, log = console } = deps;
  const opts = (cfg && cfg.overlay) || {};
  const router = express.Router();
  const cors = corsOf(opts.cors);
  const raw = express.raw({ type: () => true, limit: opts.maxBytes || 1024 * 1024 });

  /** X-Device-Key のオーバーレイ送出（無い・無効・テナント停止・キー違い・ほかの種類は 403） */
  const overlayDevice = async (req) => {
    const d = await deviceKeys.findByKey(req.get('X-Device-Key'));
    if (!d || d.kind !== 'overlay' || !deviceKeys.usable(d)) throw errors.forbidden();
    return d;
  };
  // 送出先のトラック（そのデバイスを PIP の送出元にしているもの）
  const TRACKS_SQL = 'SELECT * FROM tracks WHERE overlay_device_id = $1 ORDER BY event_id, sort_order, id';

  router.options('/push', cors.headers, cors.preflight);
  router.post('/push', cors.headers, raw, asyncHandler(async (req, res) => {
    // キーの照合より前に、取り消しの通し番号を取る（この後にデバイスが取り消されたら、下の保存で断る）
    const mark = overlayImages.mark();
    const d = await overlayDevice(req);
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || !overlayImages.isWebp(buf)) throw new ApiError(400, 'INVALID_IMAGE', 'WebP（RIFF/WEBP）だけ受け付けます');
    // 保持する画像の合計の上限（位置を書く前に断る）
    if (!overlayImages.fits(d.id, buf.length)) throw storageFull();
    await deviceKeys.touch(d.id).catch((e) => log.error(`[device] 最終接続を記録できません: ${e.message}`));
    const q = req.query || {};
    const wantGeometry = ['x', 'y', 'w', 'h'].some((k) => q[k] !== undefined);
    const keyHash = sha256(req.get('X-Device-Key'));
    const tracks = await withTenant(pools.app, { tenantId: d.tenantId }, async (tq) => {
      // 受け取りの途中で無効・削除・キーの再発行になっていないか（位置を書く前に確かめ直す。行はロックしない＝無効化・再発行・
      // 削除を待たせない。この後に確定した取り消しは、下の保存が断る）
      const still = await tq("SELECT 1 FROM devices WHERE id = $1 AND status = 'active' AND key_hash = $2", [d.id, keyHash]);
      if (!still.rowCount) throw errors.forbidden();
      const list = (await tq(`${TRACKS_SQL} FOR UPDATE`, [d.id])).rows;
      const out = [];
      for (const t of list) {
        let row = t;
        if (wantGeometry && !t.overlay_lock_geometry) {
          const base = { x: t.overlay_x, y: t.overlay_y, w: t.overlay_w, h: t.overlay_h };
          const g = clampGeometry({ x: q.x, y: q.y, w: q.w, h: q.h }, base);
          if (g.x !== base.x || g.y !== base.y || g.w !== base.w || g.h !== base.h) {
            row = (await tq('UPDATE tracks SET overlay_x = $2, overlay_y = $3, overlay_w = $4, overlay_h = $5 WHERE id = $1 RETURNING *',
              [t.id, g.x, g.y, g.w, g.h])).rows[0];
          }
        }
        out.push(trackOverlay(row));
      }
      return out;
    });
    // 画像を差し替える → そのデバイスを使っているトラックへ overlay:update（realtime/index.js）。
    // mark を渡す: キーの照合の後にデバイスが無効・削除・キーの再発行（テナントの削除も）になっていたら、置かずに 403
    let version;
    try {
      version = overlayImages.save(d.id, buf, { tenantId: d.tenantId, mark });
    } catch (e) {
      if (e && e.code === 'OVERLAY_TOTAL_EXCEEDED') throw storageFull(); // 上の確かめの後に、ほかのデバイスの画像で埋まった
      if (e && e.code === 'OVERLAY_REVOKED') throw errors.forbidden();
      if (e && e.code === 'OVERLAY_MARK_EXPIRED') throw tookTooLong();
      throw e;
    }
    res.json({ ok: true, version, tracks: tracks.length, overlay: overlayCompat({ version }, tracks) });
  }));

  // ===== 送信の結果の確かめ（送出プログラム・試験用。送信と同じキー・CORS）=====
  router.options('/state', cors.headers, cors.preflightFor(READ_METHODS));
  router.get('/state', cors.headers, asyncHandler(async (req, res) => {
    const d = await overlayDevice(req);
    const tracks = await withTenant(pools.app, { tenantId: d.tenantId }, async (tq) => (await tq(TRACKS_SQL, [d.id])).rows.map(trackOverlay));
    const image = overlayImages.get(d.id);
    const overlay = overlayCompat(image, tracks);
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, hasImage: overlay.hasImage, version: overlay.version, imageUrl: overlay.imageUrl, tracks, overlay });
  }));

  router.options('/image.webp', cors.headers, cors.preflightFor(READ_METHODS));
  router.get('/image.webp', cors.headers, asyncHandler(async (req, res) => {
    const d = await overlayDevice(req);
    const image = overlayImages.get(d.id);
    if (!image) throw errors.notFound('画像はありません（まだ送っていない・消した・サーバを再起動した。次の送信で戻ります）');
    // URL はどのデバイスも同じなので、キーごとに分けて覚えてもらう（共有のキャッシュには置かせない）
    res.vary('X-Device-Key');
    res.type('image/webp');
    res.set('ETag', `"ov-${image.version}"`);
    res.set('Cache-Control', 'private, max-age=0');
    res.send(image.buf);
  }));

  return router;
}

module.exports = { overlayRoutes, corsOf, overlayCompat };
