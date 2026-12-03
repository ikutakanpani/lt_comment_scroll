'use strict';

// /api/me/*: 本人のアカウント。仕様: doc/v2/06_api_realtime.md §2.1、03_accounts_auth.md §8・§10・§12
//   GET・PATCH /api/me、パスキー（一覧・追加・名前・削除）、ログイン中の端末（一覧・個別・全部）、
//   テナントからの脱退、退会（第 1 段階はニックネームの入力で確認）。
//   第 1 段階は再認証を求めない（[03] §11。第 2 段階で REAUTH_REQUIRED を足す）。

const express = require('express');
const { asyncHandler, errors, ApiError } = require('./errors');
const { withSystem, withTenant, UUID_RE } = require('../db/context');
const { createFlow, consumeFlow } = require('../auth/flows');
const passkeys = require('../auth/passkeys');
const sessions = require('../auth/sessions');
const account = require('../auth/account');
const { requireUser } = require('../auth/middleware');
const { NAMES, clearCookie } = require('../auth/cookies');
const { normalizeEmail, normalizeNickname, normalizeLabel } = require('../auth/validate');
const { record, actors } = require('../services/audit');
const { loadPrincipal } = require('../authz/resolve');
const { summarize, authorize } = require('../authz/authorize');
const members = require('../domain/members');
const sso = require('../auth/sso');
const { recentlyAuthed, reauthRequired, requireRecentAuth } = require('../auth/reauth');
const events = require('../domain/events');

const TENANT_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
const EVENT_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/; // resolve.js と同じ
const OPERATOR_PERMS = ['event.manage', 'event.moderate', 'event.operate'];
const enc = encodeURIComponent;

/** 開催中（公開中で開始〜終了の間、または日時が無い）。portalRoutes の分け方と同じ（09 §2.6） */
function isLive(e, now) {
  if (e.status !== 'published') return false;
  if (e.ends_at && new Date(e.ends_at).getTime() <= now) return false;
  if (e.starts_at && new Date(e.starts_at).getTime() > now) return false;
  return true;
}

function meRoutes({ pools, cfg, bus }) {
  const router = express.Router();
  const sys = pools.system;
  const sq = (text, params) => sys.query(text, params);
  const uuidParam = (value) => {
    if (typeof value !== 'string' || !UUID_RE.test(value)) throw errors.notFound();
    return value;
  };

  router.use(requireUser);

  // 自分の情報＋画面で使う権限の要約（サーバの権限と、テナントごとのテナント単位の権限）
  const meWithPermissions = async (user) => {
    const me = await account.getMe(sq, user);
    const principal = await loadPrincipal(sq, user);
    me.permissions = summarize(principal, me.memberships.map((m) => m.tenant));
    return me;
  };

  router.get('/', asyncHandler(async (req, res) => {
    res.json(await meWithPermissions(req.auth.user));
  }));

  router.patch('/', asyncHandler(async (req, res) => {
    const body = req.body || {};
    const patch = {};
    const details = {};
    if ('nickname' in body) {
      const n = normalizeNickname(body.nickname);
      if (n) patch.nickname = n;
      else details.nickname = '1〜32 文字';
    }
    if ('email' in body) {
      const e = normalizeEmail(body.email);
      if (e) patch.email = e;
      else details.email = 'メールアドレスの形式で、254 文字まで';
    }
    if ('lastTenant' in body) {
      if (body.lastTenant === null) patch.lastTenant = null;
      else if (typeof body.lastTenant === 'string' && TENANT_SLUG_RE.test(body.lastTenant)) patch.lastTenant = body.lastTenant;
      else details.lastTenant = 'テナントの slug';
    }
    if (Object.keys(details).length) throw errors.validation(details);
    const user = req.auth.user;
    const fresh = await withSystem(sys, async (q) => {
      const changed = await account.updateMe(q, user.id, patch);
      const fields = changed.filter((f) => f !== 'lastTenant');
      if (fields.length) {
        await record(q, {
          actor: actors.user({ id: user.id, nickname: patch.nickname ?? user.nickname }),
          action: 'user.update', targetType: 'user', targetId: user.id, details: { fields }, ip: req.ip,
        });
      }
      return account.loadUser(q, user.id);
    });
    res.json(await meWithPermissions(fresh));
  }));

  // ===== パスキー =====
  // 共通の枠（スマホは下のタブ・PC は左のメニュー）の中身。仕様: doc/v2/09_portal_pwa.md §3.1・06 §2.1
  //   tenant: 開いているテナント（無ければ前回のテナント、所属が 1 つならそれ）。event: 開いている大会の slug。
  //   見せるのは、その人が開ける画面だけ（守りは各画面・API。ここは入口を出し分けるだけ）。
  router.get('/nav', asyncHandler(async (req, res) => {
    const user = req.auth.user;
    const me = await account.getMe(sq, user);
    const principal = await loadPrincipal(sq, user);
    const active = me.memberships.filter((m) => m.status === 'active' && m.tenant.status === 'active');
    const wantTenant = typeof req.query.tenant === 'string' && TENANT_SLUG_RE.test(req.query.tenant) ? req.query.tenant : null;
    const wantEvent = typeof req.query.event === 'string' && EVENT_SLUG_RE.test(req.query.event) ? req.query.event.toLowerCase() : null;
    const picked = wantTenant
      ? active.find((m) => m.tenant.slug === wantTenant)
      : active.find((m) => m.tenant.slug === me.lastTenant) || (active.length === 1 ? active[0] : null);
    const site = (await pools.app.query("SELECT value FROM server_settings WHERE key = 'site_title'")).rows[0];
    const out = {
      site: site && typeof site.value === 'string' && site.value ? site.value : null,
      user: { nickname: user.nickname, serverAdmin: !!user.isServerAdmin },
      tenantCount: active.length,
      tenant: null,
    };
    if (!picked) return res.json(out);
    const tenant = picked.tenant;
    const base = `/t/${enc(tenant.slug)}`;
    out.tenant = { slug: tenant.slug, name: tenant.name, url: base };
    out.tenantAdmin = authorize(principal, 'tenant.members', { tenant }).ok;
    await withTenant(pools.app, { tenantId: tenant.id, userId: user.id }, async (q) => {
      if (out.tenantAdmin) out.pendingCount = await members.pendingCount(q);
      const now = Date.now();
      const resOf = (e) => ({ tenant, event: { id: e.id, slug: e.slug, title: e.title, status: e.status } });
      const visible = (await events.listEvents(q)).filter((e) => authorize(principal, 'event.view', resOf(e)).ok);
      const item = (e) => ({ slug: e.slug, title: e.title, url: `${base}/${enc(e.slug)}` });
      out.events = visible.filter((e) => isLive(e, now)).slice(0, 5).map(item);
      out.staffEvents = visible
        .filter((e) => e.status !== 'archived' && OPERATOR_PERMS.some((id) => authorize(principal, id, resOf(e)).ok))
        .slice(0, 10).map(item);
      const ev = wantEvent ? visible.find((e) => e.slug.toLowerCase() === wantEvent) : null;
      if (ev) {
        const r = resOf(ev);
        const eventBase = `${base}/${enc(ev.slug)}`;
        const tracks = (await q('SELECT id, slug, name FROM tracks WHERE event_id = $1 ORDER BY sort_order, created_at', [ev.id])).rows;
        // 一般参加者への映像の公開（実効の値。07 §17）。映像を見られない人には「視聴」の入口を出さない（watch。2026-11-30）
        const video = await events.viewerVideoOfTracks(q, { eventId: ev.id });
        out.event = {
          ...item(ev),
          status: ev.status,
          manage: authorize(principal, 'event.manage', r).ok,
          moderate: authorize(principal, 'event.moderate', r).ok,
          tracks: tracks.map((t) => {
            const operate = authorize(principal, 'event.operate', { ...r, track: { id: t.id, slug: t.slug } }).ok;
            return {
              slug: t.slug,
              name: t.name,
              url: `${eventBase}/tr/${enc(t.slug)}`,
              operate,
              watch: video.get(t.id) !== false || operate, // 映像を公開しないトラックでも、運営は見られる
            };
          }),
        };
      }
      // 自分の演目（終わっていない大会。portalRoutes の my-programs と同じ絞り方）
      const mine = (await q(
        `SELECT p.id, e.slug AS event_slug
           FROM role_assignments r JOIN programs p ON p.id = r.program_id JOIN events e ON e.id = p.event_id
          WHERE r.role = 'presenter' AND r.user_id = $1 AND e.status <> 'archived'
          ORDER BY p.scheduled_at NULLS LAST, e.created_at DESC, p.sort_order`,
        [user.id],
      )).rows;
      if (mine.length) {
        out.presenting = {
          count: mine.length,
          url: mine.length === 1 ? `${base}/${enc(mine[0].event_slug)}/p/${enc(mine[0].id)}/present` : `${base}#h-mine-box`,
        };
      }
    });
    res.json(out);
  }));

  // ===== 外部 SSO の連携（03 §9.2。2026-11-30）=====
  //   一覧: 有効な IdP と、自分の連携（IdP 上のメール・日時）。解除は本人確認（10 分以内）が要り、最後のログイン方法は消せない
  router.get('/identities', asyncHandler(async (req, res) => {
    const user = req.auth.user;
    const [providers, mine, methods] = await Promise.all([
      sso.listProviders(sq), sso.listIdentities(sq, user.id), sso.loginMethodCount(sq, user.id),
    ]);
    const byKind = new Map(mine.map((x) => [x.kind, x]));
    res.json({
      providers: providers.filter((p) => p.enabled || byKind.has(p.kind)).map((p) => {
        const x = byKind.get(p.kind);
        return {
          kind: p.kind, name: p.display_name, enabled: p.enabled,
          linked: x ? { id: x.id, email: x.email, createdAt: x.created_at, lastUsedAt: x.last_used_at } : null,
        };
      }),
      loginMethods: methods,
      recentlyAuthed: recentlyAuthed(req.auth),
    });
  }));

  router.delete('/identities/:id', asyncHandler(async (req, res) => {
    const id = uuidParam(req.params.id);
    const user = req.auth.user;
    if (!recentlyAuthed(req.auth)) throw reauthRequired();
    await withSystem(sys, async (q) => {
      await q('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [user.id]); // 同時の解除・削除で 0 にならないように
      const r = await q(
        `SELECT x.id, p.kind FROM external_identities x JOIN identity_providers p ON p.id = x.provider_id
          WHERE x.id = $1 AND x.user_id = $2`,
        [id, user.id],
      );
      if (!r.rowCount) throw errors.notFound();
      if ((await sso.loginMethodCount(q, user.id)) <= 1) {
        throw new ApiError(409, 'CONFLICT', '最後のログイン方法は解除できません（先にパスキーを登録してください）');
      }
      await q('DELETE FROM external_identities WHERE id = $1', [id]);
      await record(q, { actor: actors.user(user), action: 'sso.unlink', targetType: 'user', targetId: user.id, details: { idp: r.rows[0].kind }, ip: req.ip });
    });
    res.json({ ok: true });
  }));

  router.get('/passkeys', asyncHandler(async (req, res) => {
    res.json({ passkeys: await account.listPasskeys(sq, req.auth.user.id) });
  }));

  // 追加は 2 段階（options → 登録）。06 の表の POST /api/me/passkeys の前段
  //   どちらも、10 分以内に本人確認したセッションでだけ（03 §11。2026-12-01 の点検と利用者の判断: 盗んだセッションで
  //   パスキーを足されると、そのパスキーでログインし直して本人確認の守りを抜けられ、アカウントを握り続けられる）
  router.post('/passkeys/options', requireRecentAuth, asyncHandler(async (req, res) => {
    const user = req.auth.user;
    const exclude = await sys.query('SELECT credential_id, transports FROM passkeys WHERE user_id = $1', [user.id]);
    const options = await passkeys.registrationOptions(cfg, {
      userId: user.id, email: user.email, nickname: user.nickname, exclude: exclude.rows,
    });
    const flowId = await createFlow(sq, 'passkey_register', { userId: user.id, challenge: options.challenge }, passkeys.REGISTER_TTL_SEC);
    res.json({ flowId, options });
  }));

  router.post('/passkeys', requireRecentAuth, asyncHandler(async (req, res) => {
    const { flowId, response, label } = req.body || {};
    const name = normalizeLabel(label);
    if (name === null) throw errors.validation({ label: '64 文字まで' });
    const user = req.auth.user;
    const flow = await consumeFlow(sq, flowId, 'passkey_register');
    if (!flow || flow.userId !== user.id) {
      throw new ApiError(400, 'VALIDATION_ERROR', '時間切れです。もう一度お試しください', { flowId: 'expired' });
    }
    const reg = await passkeys.verifyRegistration(cfg, response, flow.challenge);
    const id = await withSystem(sys, async (q) => {
      const pid = await passkeys.insertPasskey(q, user.id, reg, name);
      await record(q, { actor: actors.user(user), action: 'passkey.add', targetType: 'passkey', targetId: pid, ip: req.ip });
      return pid;
    });
    const list = await account.listPasskeys(sq, user.id);
    res.status(201).json({ passkey: list.find((p) => p.id === id) });
  }));

  router.patch('/passkeys/:id', asyncHandler(async (req, res) => {
    const id = uuidParam(req.params.id);
    const name = normalizeLabel((req.body || {}).label);
    if (!name) throw errors.validation({ label: '1〜64 文字' });
    const user = req.auth.user;
    await withSystem(sys, async (q) => {
      await account.renamePasskey(q, user.id, id, name);
      await record(q, { actor: actors.user(user), action: 'passkey.rename', targetType: 'passkey', targetId: id, ip: req.ip });
    });
    res.json({ ok: true });
  }));

  router.delete('/passkeys/:id', asyncHandler(async (req, res) => {
    const id = uuidParam(req.params.id);
    const user = req.auth.user;
    await withSystem(sys, async (q) => {
      await account.deletePasskey(q, user.id, id);
      await record(q, { actor: actors.user(user), action: 'passkey.delete', targetType: 'passkey', targetId: id, ip: req.ip });
    });
    res.json({ ok: true });
  }));

  // ===== ログイン中の端末 =====
  router.get('/sessions', asyncHandler(async (req, res) => {
    const rows = await sessions.listSessions(sq, req.auth.user.id);
    const current = req.auth.session.tokenHash;
    res.json({
      sessions: rows.map((s) => ({
        id: sessions.publicId(s.token_hash),
        current: Buffer.from(s.token_hash).equals(current),
        method: s.auth_method,
        createdAt: s.created_at,
        lastSeenAt: s.last_seen_at,
        ip: sessions.maskIp(s.ip),
        browser: sessions.describeUserAgent(s.user_agent),
      })),
    });
  }));

  router.delete('/sessions/:id', asyncHandler(async (req, res) => {
    const user = req.auth.user;
    const hash = await withSystem(sys, async (q) => {
      const h = await sessions.revokeSessionById(q, user.id, req.params.id);
      if (!h) throw errors.notFound();
      await record(q, { actor: actors.user(user), action: 'session.revoke', ip: req.ip });
      return h;
    });
    bus.emit('sessions.revoked', { userId: user.id, tokenHashes: [hash] });
    if (hash.equals(req.auth.session.tokenHash)) clearCookie(res, NAMES.session);
    res.json({ ok: true });
  }));

  // 全端末からログアウト（この端末も）
  router.delete('/sessions', asyncHandler(async (req, res) => {
    const user = req.auth.user;
    const revoked = await withSystem(sys, async (q) => {
      const list = await sessions.revokeUserSessions(q, user.id);
      await record(q, { actor: actors.user(user), action: 'session.revoke_all', details: { count: list.length }, ip: req.ip });
      return list;
    });
    bus.emit('sessions.revoked', { userId: user.id, tokenHashes: revoked });
    clearCookie(res, NAMES.session);
    res.json({ ok: true, revoked: revoked.length });
  }));

  // ===== テナントからの脱退 =====
  router.post('/tenants/:tenant/leave', asyncHandler(async (req, res) => {
    const slug = req.params.tenant;
    if (!TENANT_SLUG_RE.test(slug)) throw errors.notFound();
    const user = req.auth.user;
    const out = await withSystem(sys, async (q) => {
      const r = await account.leaveTenant(q, user.id, slug);
      await record(q, {
        tenantId: r.tenantId, actor: actors.user(user), action: 'member.leave', targetType: 'user', targetId: user.id,
        details: { previousStatus: r.status }, ip: req.ip,
      });
      return r;
    });
    bus.emit('membership.changed', { tenantId: out.tenantId, userId: user.id });
    res.json({ ok: true });
  }));

  // ===== 退会（第 1 段階はニックネームの入力で確かめる）=====
  router.delete('/', asyncHandler(async (req, res) => {
    const user = req.auth.user;
    const confirm = (req.body || {}).confirm;
    if (typeof confirm !== 'string' || confirm.trim().normalize('NFC') !== user.nickname) {
      throw errors.validation({ confirm: '確認のため、いまのニックネームを入力してください' });
    }
    await withSystem(sys, async (q) => {
      const r = await account.deleteAccount(q, user.id);
      await record(q, {
        actor: actors.user({ id: user.id, nickname: r.nickname }), action: 'user.delete',
        targetType: 'user', targetId: user.id, ip: req.ip,
      });
    });
    bus.emit('user.deleted', { userId: user.id });
    clearCookie(res, NAMES.session);
    res.json({ ok: true });
  }));

  return router;
}

module.exports = meRoutes;
