'use strict';

// POST /api/kiosk/resolve: キオスク（ラズパイ）の割当先の解決。仕様: doc/v2/08_devices.md §7、06 §2.7（v1 と同じパス・認証・応答の項目）
//   キーは本文の {key} か X-Device-Key。キオスクでない・無効・テナント停止・キー違いは 403（割当先は漏らさない）。
//   応答: 割当なし {assigned: false, deviceId, label}／割当あり {assigned: true, deviceId, label, slug, eventTitle, trackName,
//         programTitle, target: 'track'|'program', mode: 'live'|'display', view, dmScale}。
//   view は v2 の URL（トラック追従 /t/{tenant}/{event}/tr/{track}/{mode}・演目固定 /t/{tenant}/{event}/p/{program}/{mode}）。
//   同時にデバイスのセッション（Cookie __Host-ltcs_did・24 時間）を渡す。表示の画面はこのセッションで、割り当てられた
//   トラック・演目だけを見る（投稿・操作はできない）。同じデバイスの有効なセッション（残り 1 時間より長い）があれば使い回す
//   （キオスクは 15 秒ごとに解決し直すので、毎回は作らない）。

const express = require('express');
const { asyncHandler, errors } = require('./errors');
const { withTenant } = require('../db/context');
const { NAMES, setCookie } = require('../auth/cookies');
const devices = require('../domain/devices');

const REUSE_MS = 3600 * 1000;

function kioskRoutes(deps) {
  const { pools, deviceKeys, log = console } = deps;
  const router = express.Router();
  const enc = encodeURIComponent;

  router.post('/resolve', asyncHandler(async (req, res) => {
    const b = req.body || {};
    const key = (typeof b.key === 'string' && b.key) || req.get('X-Device-Key') || '';
    const d = await deviceKeys.findByKey(key);
    if (!d || d.kind !== 'kiosk' || !deviceKeys.usable(d)) throw errors.forbidden();
    await deviceKeys.touch(d.id).catch((e) => log.error(`[device] 最終接続を記録できません: ${e.message}`));
    const cur = req.device;
    if (!(cur && cur.deviceId === d.id && new Date(cur.expiresAt).getTime() - Date.now() > REUSE_MS)) {
      const s = await deviceKeys.createSession({ deviceId: d.id, tenantId: d.tenantId });
      setCookie(res, NAMES.device, s.token, s.maxAgeSec);
    }
    const a = await withTenant(pools.app, { tenantId: d.tenantId }, (q) => devices.assignmentFor(q, d.id));
    if (!a) return res.json({ assigned: false, deviceId: d.code, label: d.name });
    const mode = a.displayMode === 'display' ? 'display' : 'live';
    const base = `/t/${enc(d.tenantSlug)}/${enc(a.eventSlug)}`;
    const view = a.mode === 'fixed_program' ? `${base}/p/${a.programId}/${mode}` : `${base}/tr/${enc(a.trackSlug)}/${mode}`;
    return res.json({
      assigned: true,
      deviceId: d.code,
      label: d.name,
      slug: a.eventSlug,
      eventTitle: a.eventTitle,
      trackName: a.trackName,
      programTitle: a.programTitle || null,
      target: a.mode === 'fixed_program' ? 'program' : 'track',
      mode,
      view,
      dmScale: Number((d.settings || {}).dmScale ?? 1),
    });
  }));

  return router;
}

module.exports = { kioskRoutes };
