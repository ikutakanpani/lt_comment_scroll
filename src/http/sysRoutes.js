'use strict';

// /api/sys/*: サーバ管理（サーバ管理者だけ）。仕様: doc/v2/06_api_realtime.md §2.8、04 §4.1
//   テナントをまたぐので ltcs_system で行う（[05] §5.1 で許した場所）。操作は監査ログへ。
//   テナントの中身（メンバー・大会など）は、自分をテナント管理者に加えてからテナント管理の API で扱う（D-15）。
//   中継サーバを変えたら media_servers.changed を流す（メモリの台帳を読み直す。src/media/）。

const express = require('express');
const { asyncHandler, errors, ApiError } = require('./errors');
const { withSystem, UUID_RE } = require('../db/context');
const { record, actors } = require('../services/audit');
const tenants = require('../domain/tenants');
const events = require('../domain/events');
const { createProgramMoves } = require('./programMoves');
const media = require('../services/mediaServers');
const { revokeUserSessions } = require('../auth/sessions');
const { issueFromAdmin } = require('../auth/recovery');
const { text, check } = require('../domain/common');
const sso = require('../auth/sso');
const { requireRecentAuth } = require('../auth/reauth');

const idParam = (value) => {
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw errors.notFound();
  return value;
};

const SETTING_KEYS = {
  siteTitle: ['site_title', { min: 1, max: 60 }],
  terms: ['terms', { max: 20000, multiline: true }],
  privacyPolicy: ['privacy_policy', { max: 20000, multiline: true }],
  defaultPosterNotice: ['default_poster_notice', { max: 2000, multiline: true }],
};

function sysRoutes(deps) {
  const { pools, cfg, cipher, bus, authz } = deps;
  const router = express.Router();
  const perm = (id) => authz.requirePermission(id, () => Promise.resolve({}));
  const tx = (req, fn) => withSystem(pools.system, (q) => fn(q, {
    audit: (action, extra = {}) => record(q, { actor: actors.user(req.auth.user), action, ip: req.ip, ...extra }),
  }));
  const tenantRow = async (q, id) => {
    const t = (await q('SELECT id, slug, name, status FROM tenants WHERE id = $1', [id])).rows[0];
    if (!t) throw errors.notFound();
    return t;
  };

  // ===== テナント =====
  router.get('/tenants', perm('sys.tenants'), asyncHandler(async (req, res) => {
    const r = await pools.system.query(
      `SELECT t.id, t.slug, t.name, t.status, t.created_at,
              (SELECT count(*)::int FROM tenant_memberships m WHERE m.tenant_id = t.id AND m.status = 'active') AS members,
              (SELECT count(*)::int FROM tenant_memberships m WHERE m.tenant_id = t.id AND m.status = 'pending') AS pending,
              (SELECT count(*)::int FROM events e WHERE e.tenant_id = t.id) AS events,
              COALESCE((SELECT json_agg(json_build_object('userId', u.id, 'nickname', u.nickname) ORDER BY u.nickname)
                          FROM role_assignments ra JOIN users u ON u.id = ra.user_id
                         WHERE ra.tenant_id = t.id AND ra.role = 'tenant_admin'), '[]') AS admins,
              COALESCE((SELECT json_agg(json_build_object('id', ms.id, 'name', ms.name, 'isDefault', tm.is_default) ORDER BY ms.name)
                          FROM tenant_media_servers tm JOIN media_servers ms ON ms.id = tm.media_server_id
                         WHERE tm.tenant_id = t.id), '[]') AS media_servers,
              COALESCE((SELECT json_agg(n.iot_number ORDER BY n.iot_number) FROM tenant_iot_numbers n WHERE n.tenant_id = t.id), '[]') AS iot_numbers
         FROM tenants t ORDER BY t.slug`,
    );
    // 画面（/sys）の表示用に、許可した中継サーバ（既定つき）と IoT 番号も返す（W9）
    res.json({
      tenants: r.rows.map(({ created_at: createdAt, media_servers: mediaServers, iot_numbers: iotNumbers, ...t }) => ({
        ...t, createdAt, mediaServers, iotNumbers,
      })),
    });
  }));

  router.post('/tenants', perm('sys.tenants'), asyncHandler(async (req, res) => {
    const b = req.body || {};
    const t = await tx(req, async (q, c) => {
      const row = await tenants.createTenant(q, { slug: b.slug, name: b.name });
      await c.audit('tenant.create', { tenantId: row.id, targetType: 'tenant', targetId: row.id, details: { slug: row.slug, name: row.name } });
      return row;
    });
    res.status(201).json({ tenant: { id: t.id, slug: t.slug, name: t.name, status: t.status } });
  }));

  router.patch('/tenants/:id', perm('sys.tenants'), asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    const b = req.body || {};
    const out = await tx(req, async (q, c) => {
      await tenantRow(q, id);
      if ('name' in b) {
        const name = text(b.name, { min: 1, max: 64 });
        check(name ? {} : { name: '1〜64 文字' });
        await q('UPDATE tenants SET name = $2 WHERE id = $1', [id, name]);
        await c.audit('tenant.rename', { tenantId: id, targetType: 'tenant', targetId: id, details: { name } });
      }
      let suspended = false;
      if ('status' in b) {
        const r = await tenants.setTenantStatus(q, id, b.status);
        if (r.changed) {
          await c.audit(b.status === 'suspended' ? 'tenant.suspend' : 'tenant.resume', { tenantId: id, targetType: 'tenant', targetId: id });
          suspended = b.status === 'suspended';
        }
      }
      return { tenant: await tenantRow(q, id), suspended };
    });
    if (out.suspended) bus.emit('tenant.suspended', { tenantId: id });
    res.json({ tenant: out.tenant });
  }));

  // テナント管理者の指名・解除（自分を加える＝立ち入り。D-15）
  router.post('/tenants/:id/admins', perm('sys.tenants'), asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    const { userId, force = false } = req.body || {};
    if (typeof userId !== 'string' || !UUID_RE.test(userId)) throw errors.validation({ userId: 'ID' });
    const out = await tx(req, async (q, c) => {
      await tenantRow(q, id);
      const r = await tenants.addTenantAdmin(q, { tenantId: id, userId, force: force === true, grantedBy: req.auth.user.id });
      const base = { tenantId: id, targetType: 'user', targetId: userId };
      if (r.memberAdded) await c.audit('member.add', { ...base, details: { previousStatus: r.previousStatus } });
      if (r.granted) await c.audit('role.grant', { ...base, details: { role: 'tenant_admin', self: userId === req.auth.user.id } });
      return r;
    });
    if (out.granted || out.memberAdded) bus.emit('roles.changed', { tenantId: id, userId });
    res.status(out.granted ? 201 : 200).json({ granted: out.granted, memberAdded: out.memberAdded });
  }));

  router.delete('/tenants/:id/admins/:userId', perm('sys.tenants'), asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    const userId = idParam(req.params.userId);
    const removed = await tx(req, async (q, c) => {
      await tenantRow(q, id);
      const ok = await tenants.removeTenantAdmin(q, { tenantId: id, userId });
      if (ok) await c.audit('role.revoke', { tenantId: id, targetType: 'user', targetId: userId, details: { role: 'tenant_admin' } });
      return ok;
    });
    if (removed) bus.emit('roles.changed', { tenantId: id, userId });
    res.json({ removed });
  }));

  // テナントが使える中継サーバと既定（置き換え）
  router.put('/tenants/:id/media-servers', perm('sys.media_servers'), asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    const list = (req.body || {}).servers;
    if (!Array.isArray(list) || list.some((s) => !s || typeof s.id !== 'string' || !UUID_RE.test(s.id))
      || list.filter((s) => s.isDefault).length > 1 || new Set(list.map((s) => s.id)).size !== list.length) {
      throw errors.validation({ servers: '[{id, isDefault}]（既定は 1 つまで・重複なし）' });
    }
    const movedRows = await tx(req, async (q, c) => {
      await tenantRow(q, id);
      const ids = list.map((s) => s.id);
      try {
        await q('DELETE FROM tenant_media_servers WHERE tenant_id = $1 AND NOT (media_server_id = ANY($2::uuid[]))', [id, ids]);
      } catch (e) {
        if (e.code === '23503') throw errors.conflict('外そうとしたサーバを使っている演目・NanoKVM があります');
        throw e;
      }
      await q('UPDATE tenant_media_servers SET is_default = false WHERE tenant_id = $1', [id]);
      for (const s of list) {
        try {
          await q(
            `INSERT INTO tenant_media_servers (tenant_id, media_server_id, is_default) VALUES ($1, $2, $3)
             ON CONFLICT (tenant_id, media_server_id) DO UPDATE SET is_default = EXCLUDED.is_default`,
            [id, s.id, !!s.isDefault],
          );
        } catch (e) {
          if (e.code === '23503') throw errors.validation({ servers: `登録されていないサーバです: ${s.id}` });
          throw e;
        }
      }
      // 既定を変えた: テナントの既定に従っているトラックの演目も、一緒に移る（07 §4）
      const movedRows = await events.alignProgramServers(q, { tenantId: id });
      await c.audit('media_server.assign', { tenantId: id, targetType: 'tenant', targetId: id, details: { servers: list, ...(movedRows.length ? { movedPrograms: movedRows.length } : {}) } });
      return movedRows;
    });
    const mv = createProgramMoves(deps).after(movedRows, { tenantId: id });
    res.json({ ok: true, ...(mv.moved ? { moved: mv.moved, cut: mv.cut } : {}) });
  }));

  // テナントが使える IoT 番号（置き換え。1 つの番号は 1 テナントだけ）
  router.put('/tenants/:id/iot-numbers', perm('sys.iot_numbers'), asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    const nums = (req.body || {}).numbers;
    if (!Array.isArray(nums) || nums.some((n) => !Number.isInteger(n) || n < 1 || n > 1_000_000) || new Set(nums).size !== nums.length) {
      throw errors.validation({ numbers: '整数の配列（重複なし）' });
    }
    await tx(req, async (q, c) => {
      await tenantRow(q, id);
      try {
        await q('DELETE FROM tenant_iot_numbers WHERE tenant_id = $1 AND NOT (iot_number = ANY($2::int[]))', [id, nums]);
        for (const n of nums) {
          await q('INSERT INTO tenant_iot_numbers (tenant_id, iot_number) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, n]);
          const owner = await q('SELECT tenant_id FROM tenant_iot_numbers WHERE iot_number = $1', [n]);
          if (owner.rows.some((r) => r.tenant_id !== id)) throw errors.conflict(`IoT 番号 ${n} は別のテナントに割り当て済みです`);
        }
      } catch (e) {
        if (e.code === '23503') throw errors.conflict('外そうとした番号を使っている発表者モニターがあります');
        if (e.code === '23505') throw errors.conflict('別のテナントに割り当て済みの番号があります');
        throw e;
      }
      await c.audit('iot_number.assign', { tenantId: id, targetType: 'tenant', targetId: id, details: { numbers: nums } });
    });
    res.json({ ok: true });
  }));

  // ===== サーバの状態（メトリクス画面。07 §18。メモリに持っている、いまの値と直近 1 時間の推移）=====
  router.get('/metrics', perm('sys.metrics'), (req, res) => {
    if (!deps.metrics) throw new ApiError(503, 'METRICS_UNAVAILABLE', 'サーバの状態を採っていません');
    res.set('Cache-Control', 'no-store');
    res.json(deps.metrics.snapshot());
  });

  // ===== 中継サーバ =====
  router.get('/media-servers', perm('sys.media_servers'), asyncHandler(async (req, res) => {
    const rows = await media.listMediaServers((t, p) => pools.system.query(t, p));
    // 照合の応答（up: null はまだ照合していない）と、いま配信中の部屋の数（src/media）
    const runtime = deps.media;
    res.json({
      mediaServers: rows.map((r) => (runtime ? {
        ...r,
        state: {
          ...runtime.sync.health(r.id), live: runtime.liveState.liveCount(r.id),
          // サーバ合成（16 §7.2）: 合成プログラムが応答しているか・合成中のトラックの数・同じキーで複数動いているようか（multiple）・
          // 仕事のトラックごとの報告（tracks: fps と最後のエラー。合成プログラムの自己申告。応答が無い間は null）
          ...(runtime.compose && r.has_compose_key ? {
            compose: (({ alive, jobs, active, multiple, tracks }) => ({
              alive, jobs, active, multiple, tracks: tracks.map((t) => ({ trackId: t.trackId, label: t.label, fps: t.fps, lastError: t.lastError })),
            }))(runtime.compose.serverStatus(r.id)),
          } : {}),
        },
      } : r)),
    });
  }));

  router.post('/media-servers', perm('sys.media_servers'), asyncHandler(async (req, res) => {
    const row = await tx(req, async (q, c) => {
      const r = await media.addMediaServer(q, cipher, req.body || {});
      await c.audit('media_server.add', { targetType: 'media_server', targetId: r.id, details: { name: r.name, wsUrl: r.ws_url } });
      return r;
    });
    bus.emit('media_servers.changed', {});
    res.status(201).json({ mediaServer: row });
  }));

  router.patch('/media-servers/:id', perm('sys.media_servers'), asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    const row = await tx(req, async (q, c) => {
      const r = await media.updateMediaServer(q, cipher, id, req.body || {});
      if (!r) throw errors.notFound();
      const keys = Object.keys(req.body || {}).map((k) => (k === 'apiSecret' ? 'apiSecret(changed)' : k));
      await c.audit('media_server.update', { targetType: 'media_server', targetId: id, details: { keys } });
      return r;
    });
    bus.emit('media_servers.changed', {});
    res.json({ mediaServer: row });
  }));

  router.delete('/media-servers/:id', perm('sys.media_servers'), asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    await tx(req, async (q, c) => {
      if (!(await media.deleteMediaServer(q, id))) throw errors.notFound();
      await c.audit('media_server.delete', { targetType: 'media_server', targetId: id });
    });
    bus.emit('media_servers.changed', {});
    res.json({ ok: true });
  }));

  // 縮小変換のサービスキー（表示は 1 回。前のキーは無効になる。07 §9・§13）
  router.post('/media-servers/:id/preview-key', perm('sys.media_servers'), asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    const out = await tx(req, async (q, c) => {
      const r = await media.issuePreviewKey(q, id);
      if (!r) throw errors.notFound();
      await c.audit('media_server.preview_key', { targetType: 'media_server', targetId: id, details: { name: r.row.name } });
      return r;
    });
    bus.emit('media_servers.changed', {});
    res.json({ previewKey: out.key });
  }));

  // 合成プログラム（サーバ合成）のキー（表示は 1 回。前のキーは無効になる。消すと合成サーバでなくなる。16 §6.1）
  router.post('/media-servers/:id/compose-key', perm('sys.media_servers'), asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    const out = await tx(req, async (q, c) => {
      const r = await media.issueComposeKey(q, id);
      if (!r) throw errors.notFound();
      await c.audit('media_server.compose_key', { targetType: 'media_server', targetId: id, details: { name: r.row.name } });
      return r;
    });
    bus.emit('media_servers.changed', {});
    res.json({ composeKey: out.key });
  }));
  router.delete('/media-servers/:id/compose-key', perm('sys.media_servers'), asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    await tx(req, async (q, c) => {
      const row = await media.removeComposeKey(q, id);
      if (!row) throw errors.notFound();
      await c.audit('media_server.compose_key_removed', { targetType: 'media_server', targetId: id, details: { name: row.name } });
    });
    bus.emit('media_servers.changed', {});
    res.json({ ok: true });
  }));

  router.post('/media-servers/:id/test', perm('sys.media_servers'), asyncHandler(async (req, res) => {
    const row = await media.findMediaServer((t, p) => pools.system.query(t, p), idParam(req.params.id));
    if (!row) throw errors.notFound();
    let secret;
    try {
      secret = media.decryptSecret(cipher, row);
    } catch {
      return res.json({ ok: false, error: 'API Secret を復号できません（登録し直してください）' });
    }
    return res.json(await media.testMediaServer(row, secret));
  }));

  // ===== アカウント =====
  router.get('/users', perm('sys.users'), asyncHandler(async (req, res) => {
    const qtext = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 64) : '';
    const like = qtext.replace(/[\\%_]/g, (ch) => `\\${ch}`);
    const r = await pools.system.query(
      `SELECT u.id, u.nickname, u.email, u.email_idp_verified, u.is_server_admin, u.status, u.created_at, u.last_login_at,
              COALESCE((SELECT json_agg(json_build_object('slug', t.slug, 'status', m.status) ORDER BY t.slug)
                          FROM tenant_memberships m JOIN tenants t ON t.id = m.tenant_id WHERE m.user_id = u.id), '[]') AS memberships
         FROM users u
        WHERE $1 = '' OR u.nickname ILIKE '%' || $1 || '%' OR u.email LIKE '%' || lower($1) || '%'
        ORDER BY u.created_at LIMIT 200`,
      [like],
    );
    res.json({
      users: r.rows.map((u) => ({
        id: u.id, nickname: u.nickname, email: u.email, emailVerified: false, emailIdpVerified: u.email_idp_verified,
        isServerAdmin: u.is_server_admin, status: u.status,
        createdAt: u.created_at, lastLoginAt: u.last_login_at, memberships: u.memberships,
      })),
    });
  }));

  // 停止・再開（サーバ管理者は対象外。CLI で）
  router.patch('/users/:id', perm('sys.users'), asyncHandler(async (req, res) => {
    const id = idParam(req.params.id);
    const status = (req.body || {}).status;
    if (status !== 'active' && status !== 'disabled') throw errors.validation({ status: 'active か disabled' });
    const out = await tx(req, async (q, c) => {
      const u = (await q('SELECT id, is_server_admin, status FROM users WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!u) throw errors.notFound();
      if (u.is_server_admin) throw errors.forbidden('サーバ管理者は画面から停止できません（CLI で）');
      if (u.status === status) return { changed: false };
      await q('UPDATE users SET status = $2 WHERE id = $1', [id, status]);
      const revoked = status === 'disabled' ? await revokeUserSessions(q, id) : [];
      await c.audit(status === 'disabled' ? 'user.disable' : 'user.enable', { targetType: 'user', targetId: id, details: { revokedSessions: revoked.length } });
      return { changed: true };
    });
    if (out.changed && status === 'disabled') bus.emit('user.disabled', { userId: id });
    res.json({ status });
  }));

  router.post('/users/:id/recovery-link', perm('sys.users'), asyncHandler(async (req, res) => {
    const link = await issueFromAdmin(pools, {
      via: 'server_admin', issuer: req.auth.user, userId: idParam(req.params.id), publicOrigin: cfg.publicOrigin, ip: req.ip,
    });
    res.status(201).json({ url: link.url, expiresAt: link.expiresAt });
  }));

  // ===== サーバの設定 =====
  const loadSettings = async (q) => {
    const r = await q('SELECT key, value FROM server_settings WHERE key = ANY($1)', [Object.values(SETTING_KEYS).map(([k]) => k)]);
    const byKey = Object.fromEntries(r.rows.map((x) => [x.key, x.value]));
    return Object.fromEntries(Object.entries(SETTING_KEYS).map(([name, [key]]) => [name, typeof byKey[key] === 'string' ? byKey[key] : null]));
  };

  router.get('/settings', perm('sys.settings'), asyncHandler(async (req, res) => {
    res.json(await loadSettings((t, p) => pools.system.query(t, p)));
  }));

  router.patch('/settings', perm('sys.settings'), asyncHandler(async (req, res) => {
    const b = req.body || {};
    const details = {};
    const values = {};
    for (const [name, [key, opts]] of Object.entries(SETTING_KEYS)) {
      if (!(name in b)) continue;
      const v = b[name] === null ? null : text(b[name], opts);
      if (b[name] !== null && v === null) details[name] = `${opts.max} 文字まで${opts.min ? '（空は不可）' : ''}`;
      else values[key] = v;
    }
    check(details);
    const out = await tx(req, async (q, c) => {
      for (const [key, v] of Object.entries(values)) {
        if (v === null) await q('DELETE FROM server_settings WHERE key = $1', [key]);
        else {
          await q(
            `INSERT INTO server_settings (key, value, updated_by) VALUES ($1, $2, $3)
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
            [key, JSON.stringify(v), req.auth.user.id],
          );
        }
      }
      await c.audit('server.settings', { details: { keys: Object.keys(values) } });
      return loadSettings(q);
    });
    res.json(out);
  }));

  // ===== 外部 SSO（Google・GitHub。03 §9.1。2026-11-30）=====
  //   秘密（クライアント シークレット）は書き込むだけで返さない。変更・削除は本人確認（10 分以内）が要る。
  //   削除は連携している人がいないときだけ（いれば「使わない」にする。連携ごと消えてログインできなくなるのを防ぐ）
  const idpView = (kind, row) => ({
    kind,
    name: row ? row.display_name : sso.DEFS[kind].name,
    configured: !!row,
    enabled: row ? row.enabled : false,
    allowSignup: row ? row.allow_signup : true,
    clientId: row ? row.client_id : '',
    linked: row ? row.linked : 0,
    redirectUri: `${cfg.publicOrigin}/auth/sso/${kind}/callback`,
    updatedAt: row ? row.updated_at : null,
  });
  const kindParam = (value) => {
    if (!sso.KINDS.includes(value)) throw errors.notFound();
    return value;
  };

  router.get('/idps', perm('sys.idps'), asyncHandler(async (req, res) => {
    const rows = await sso.listProviders((t, v) => pools.system.query(t, v));
    const byKind = new Map(rows.map((r) => [r.kind, r]));
    res.json({ idps: sso.KINDS.map((k) => idpView(k, byKind.get(k))) });
  }));

  router.put('/idps/:kind', perm('sys.idps'), requireRecentAuth, asyncHandler(async (req, res) => {
    const kind = kindParam(req.params.kind);
    const b = req.body || {};
    const details = {};
    const v = {
      clientId: typeof b.clientId === 'string' ? b.clientId.trim() : '',
      enabled: b.enabled !== false,
      allowSignup: b.allowSignup !== false,
      displayName: null,
      secret: null,
    };
    if (!v.clientId || v.clientId.length > 255 || /\s/.test(v.clientId)) details.clientId = '1〜255 文字（空白なし）';
    if (typeof b.enabled !== 'boolean') details.enabled = 'true か false';
    if (typeof b.allowSignup !== 'boolean') details.allowSignup = 'true か false';
    if (typeof b.clientSecret === 'string' && b.clientSecret.trim()) {
      v.secret = b.clientSecret.trim();
      if (v.secret.length > 512 || /\s/.test(v.secret)) details.clientSecret = '512 文字まで（空白なし）';
    }
    const exists = (await pools.system.query('SELECT 1 FROM identity_providers WHERE kind = $1', [kind])).rowCount > 0;
    if (!exists && !v.secret && !details.clientSecret) details.clientSecret = '初めての設定では入れてください';
    if (Object.keys(details).length) throw errors.validation(details);
    await tx(req, async (q, { audit }) => {
      const r = await sso.saveProvider(q, cipher, kind, v);
      await audit(r.created ? 'sys.idp.create' : 'sys.idp.update', {
        targetType: 'idp', targetId: kind,
        details: { enabled: v.enabled, allowSignup: v.allowSignup, secretChanged: !!v.secret },
      });
    });
    const row = (await sso.listProviders((t, vals) => pools.system.query(t, vals))).find((x) => x.kind === kind);
    res.json({ idp: idpView(kind, row) });
  }));

  router.delete('/idps/:kind', perm('sys.idps'), requireRecentAuth, asyncHandler(async (req, res) => {
    const kind = kindParam(req.params.kind);
    await tx(req, async (q, { audit }) => {
      const r = await q(
        `SELECT p.id, (SELECT count(*)::int FROM external_identities x WHERE x.provider_id = p.id) AS linked
           FROM identity_providers p WHERE p.kind = $1 FOR UPDATE`,
        [kind],
      );
      if (!r.rowCount) throw errors.notFound();
      if (r.rows[0].linked > 0) {
        throw errors.conflict(`連携している人が ${r.rows[0].linked} 人います。止めるときは「使う」を外してください`);
      }
      await q('DELETE FROM identity_providers WHERE id = $1', [r.rows[0].id]);
      await audit('sys.idp.delete', { targetType: 'idp', targetId: kind });
    });
    res.json({ ok: true });
  }));

  return router;
}

module.exports = sysRoutes;
