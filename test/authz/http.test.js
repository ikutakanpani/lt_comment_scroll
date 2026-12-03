'use strict';

// 権限の判定を実際の DB・HTTP で: リソースの解決・API の保護（401/403/404）・テナント越え・ページの保護・権限の要約。
// 仕様: doc/v2/04_roles_permissions.md §7・§8、06_api_realtime.md §1

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, makeInvite, newUser } = require('../helpers/flows');
const { createGuestLink } = require('../../src/auth/guests');
const resolve = require('../../src/authz/resolve');
const { ORIGIN } = require('../helpers/app');

const authnFactory = () => new SoftAuthenticator();

let env;
let tA;
let tB;
let evA; // テナント A の公開中の大会
let evDraft; // テナント A の下書きの大会
let evB; // テナント B の大会

// 試験用のルート（W5 以降の本物の API と同じ使い方）
function extend(app) {
  const { authz } = app.locals;
  const ok = (req, res) => res.json({ ok: true, principal: req.principal.kind, resource: req.resource });
  app.get('/api/x/t/:tenant', authz.requirePermission('tenant.view'), ok);
  app.get('/api/x/t/:tenant/members', authz.requirePermission('tenant.members'), ok);
  app.get('/api/x/t/:tenant/e/:event', authz.requirePermission('event.view'), ok);
  app.get('/api/x/t/:tenant/e/:event/manage', authz.requirePermission('event.manage'), ok);
  app.get('/api/x/t/:tenant/e/:event/tr/:track/operate', authz.requirePermission('event.operate'), ok);
  app.get('/api/x/t/:tenant/e/:event/p/:program/publish', authz.requirePermission('program.publish'), ok);
  app.get('/api/x/sys', authz.requirePermission('sys.settings'), ok);
  // ページ
  app.get('/portal', authz.requireLoginPage, (req, res) => res.send('portal'));
  app.get('/t/:tenant/:event', authz.requirePagePermission('event.view'), (req, res) => res.send(`event ${req.resource.event.slug}`));
  app.get('/t/:tenant/:event/manage', authz.requirePagePermission('event.manage', undefined, { allowGuest: false }), (req, res) => res.send('manage'));
}

test.before(async () => {
  env = await startTestApp({ extend });
  tA = await seedTenant(env, 'demo', 'Demo');
  tB = await seedTenant(env, 'other', 'Other');
  evA = await seedEvent(env, tA, { slug: 'Ev_A1' });
  evDraft = await seedEvent(env, tA, { slug: 'draft-1', status: 'draft' });
  evB = await seedEvent(env, tB, { slug: 'ev-b' });
});
test.after(async () => {
  await env?.stop();
});
test.beforeEach(() => env.deps.limiter.reset());

const grant = (tenantId, userId, role, extra = {}) => env.su.query(
  'INSERT INTO role_assignments (tenant_id, user_id, role, event_id, program_id) VALUES ($1, $2, $3, $4, $5)',
  [tenantId, userId, role, extra.eventId || null, extra.programId || null],
);

test('リソースの解決: slug（大会は大文字小文字を区別しない）・ID・形の違う値', async () => {
  const q = env.sys;
  assert.equal((await resolve.resolveTenant(q, 'demo')).tenant.id, tA);
  assert.equal(await resolve.resolveTenant(q, 'DEMO'), null);
  assert.equal(await resolve.resolveTenant(q, "x'; DROP TABLE"), null);
  const e = await resolve.resolveEvent(q, 'demo', 'ev_a1');
  assert.equal(e.event.id, evA.eventId);
  assert.equal(e.event.slug, 'Ev_A1');
  assert.equal(e.tenant.slug, 'demo');
  assert.equal(await resolve.resolveEvent(q, 'other', 'Ev_A1'), null); // 別テナントの大会は引けない
  const tr = await resolve.resolveTrack(q, 'demo', 'Ev_A1', 'main');
  assert.equal(tr.track.id, evA.trackId);
  const p = await resolve.resolveProgram(q, 'demo', 'Ev_A1', evA.programId);
  assert.deepEqual(p.program, { id: evA.programId, title: '演目', status: 'open', trackId: evA.trackId });
  assert.equal(await resolve.resolveProgram(q, 'demo', 'Ev_A1', evB.programId), null); // 別の大会の演目
  assert.equal(await resolve.resolveProgram(q, 'demo', 'Ev_A1', 'not-a-uuid'), null);
  const byId = await resolve.resolveByProgramId(q, evB.programId);
  assert.equal(byId.tenant.id, tB);
  assert.equal(byId.event.id, evB.eventId);
  assert.equal(byId.program.trackId, evB.trackId);
  assert.equal((await resolve.resolveByTrackId(q, evA.trackId)).event.id, evA.eventId);
  assert.equal((await resolve.resolveByEventId(q, evDraft.eventId)).event.status, 'draft');
});

test('API の保護: 未ログイン 401・見えないもの 404・見えるが許されない 403・許される 200', async () => {
  assert.equal((await env.client().get('/api/x/t/demo')).status, 401);
  const mem = await newUser(env, authnFactory, { tenantId: tA, email: 'mem@example.com', nickname: '聴講者' });
  const c = mem.client;
  assert.equal((await c.get('/api/x/t/demo')).status, 200);
  assert.equal((await c.get('/api/x/t/demo/members')).status, 403);
  assert.equal((await c.get('/api/x/t/demo/e/Ev_A1')).status, 200);
  assert.equal((await c.get('/api/x/t/demo/e/ev_a1')).body.resource.event.slug, 'Ev_A1');
  assert.equal((await c.get('/api/x/t/demo/e/Ev_A1/manage')).status, 403);
  assert.equal((await c.get('/api/x/t/demo/e/draft-1')).status, 404); // 下書きは見えない
  assert.equal((await c.get('/api/x/t/demo/e/nope')).status, 404);
  assert.equal((await c.get('/api/x/sys')).status, 403);
  // テナント越え: 別テナントのものは、ある・ないに関わらず 404
  for (const path of ['/api/x/t/other', '/api/x/t/other/members', '/api/x/t/other/e/ev-b', '/api/x/t/other/e/ev-b/manage',
    '/api/x/t/other/e/ev-b/tr/main/operate', `/api/x/t/other/e/ev-b/p/${evB.programId}/publish`, '/api/x/t/nope']) {
    const r = await c.get(path);
    assert.equal(r.status, 404, path);
    assert.equal(r.body.error.code, 'NOT_FOUND');
  }
  // 自テナントの演目でも、別の大会のパスでは引けない
  assert.equal((await c.get(`/api/x/t/demo/e/Ev_A1/p/${evB.programId}/publish`)).status, 404);
});

test('ロールで変わる: テナント管理者・大会管理者・発表者', async () => {
  const ta = await newUser(env, authnFactory, { tenantId: tA, email: 'ta@example.com', nickname: '管理者' });
  await grant(tA, ta.userId, 'tenant_admin');
  assert.equal((await ta.client.get('/api/x/t/demo/members')).status, 200);
  assert.equal((await ta.client.get('/api/x/t/demo/e/draft-1')).status, 200);
  assert.equal((await ta.client.get('/api/x/t/demo/e/Ev_A1/tr/main/operate')).status, 200);
  assert.equal((await ta.client.get('/api/x/t/other/members')).status, 404);

  const ea = await newUser(env, authnFactory, { tenantId: tA, email: 'ea@example.com', nickname: '大会管理者' });
  await grant(tA, ea.userId, 'event_admin', { eventId: evA.eventId });
  assert.equal((await ea.client.get('/api/x/t/demo/e/Ev_A1/manage')).status, 200);
  assert.equal((await ea.client.get('/api/x/t/demo/e/draft-1/manage')).status, 404);
  assert.equal((await ea.client.get('/api/x/t/demo/members')).status, 403);

  const pr = await newUser(env, authnFactory, { tenantId: tA, email: 'pr@example.com', nickname: '発表者' });
  await grant(tA, pr.userId, 'presenter', { eventId: evA.eventId, programId: evA.programId });
  assert.equal((await pr.client.get(`/api/x/t/demo/e/Ev_A1/p/${evA.programId}/publish`)).status, 200);
  assert.equal((await pr.client.get('/api/x/t/demo/e/Ev_A1/manage')).status, 403);
  // 権限は要求ごとに DB から読む（解除はすぐ効く）
  await env.su.query("DELETE FROM role_assignments WHERE user_id = $1 AND role = 'presenter'", [pr.userId]);
  assert.equal((await pr.client.get(`/api/x/t/demo/e/Ev_A1/p/${evA.programId}/publish`)).status, 403);
});

test('承認待ちは MEMBERSHIP_PENDING・テナント停止中は TENANT_SUSPENDED', async () => {
  const p = await newUser(env, authnFactory, { tenantId: tA, email: 'p@example.com', nickname: '承認待ち', approvalMode: 'manual' });
  const r = await p.client.get('/api/x/t/demo/e/Ev_A1');
  assert.equal(r.status, 403);
  assert.equal(r.body.error.code, 'MEMBERSHIP_PENDING');
  const t = await seedTenant(env, 'paused', 'Paused');
  await seedEvent(env, t, { slug: 'ev-p' });
  const m = await newUser(env, authnFactory, { tenantId: t, email: 'pm@example.com', nickname: '停止中の人' });
  await env.su.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [t]);
  const s = await m.client.get('/api/x/t/paused/e/ev-p');
  assert.equal(s.status, 403);
  assert.equal(s.body.error.code, 'TENANT_SUSPENDED');
});

test('ゲスト: 自分の大会だけ見える。ログインしているメンバーは利用者として判定', async () => {
  const { token } = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: evA.eventId });
  const g = env.client();
  assert.equal((await g.post(`/api/guest-links/${token}/join`, { nickname: 'ゲスト', acceptTerms: true })).status, 201);
  const r = await g.get('/api/x/t/demo/e/Ev_A1');
  assert.equal(r.status, 200);
  assert.equal(r.body.principal, 'guest');
  assert.equal((await g.get('/api/x/t/demo')).status, 404); // テナントのホームは見えない
  assert.equal((await g.get('/api/x/t/demo/e/Ev_A1/manage')).status, 403);
  assert.equal((await g.get('/api/x/t/other/e/ev-b')).status, 404);
  // ゲストのまま別テナントのメンバーとしてログイン: 大会 A はゲストとして見える
  const other = await newUser(env, authnFactory, { tenantId: tB, email: 'gb@example.com', nickname: '別テナント' });
  g.jar.set('__Host-ltcs_sid', other.client.cookie('__Host-ltcs_sid'));
  const both = await g.get('/api/x/t/demo/e/Ev_A1');
  assert.equal(both.status, 200);
  assert.equal(both.body.principal, 'guest');
  assert.equal((await g.get('/api/x/t/other/e/ev-b')).body.principal, 'user');
});

test('ページの保護: 未ログインはログインへ・見られないものは 404・承認待ちはポータルへ', async () => {
  const anon = env.client();
  const r = await anon.get('/t/demo/Ev_A1?x=1');
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), `/login?returnTo=${encodeURIComponent('/t/demo/Ev_A1?x=1')}`);
  assert.equal((await anon.get('/portal')).headers.get('location'), '/login?returnTo=%2Fportal');

  const mem = await newUser(env, authnFactory, { tenantId: tA, email: 'page@example.com', nickname: 'ページ' });
  assert.equal((await mem.client.get('/t/demo/Ev_A1')).status, 200);
  assert.equal((await mem.client.get('/portal')).status, 200);
  const hidden = await mem.client.get('/t/demo/draft-1');
  assert.equal(hidden.status, 404);
  assert.match(hidden.headers.get('content-type'), /text\/html/);
  assert.equal((await mem.client.get('/t/demo/Ev_A1/manage')).status, 404); // 許されないページも 404
  assert.equal((await mem.client.get('/t/other/ev-b')).status, 404);

  const p = await newUser(env, authnFactory, { tenantId: tA, email: 'pp@example.com', nickname: '承認待ち', approvalMode: 'manual' });
  const pr = await p.client.get('/t/demo/Ev_A1');
  assert.equal(pr.status, 302);
  assert.equal(pr.headers.get('location'), '/portal');

  // ゲストを許さないページは、ゲストだけならログインへ
  const { token } = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: evA.eventId });
  const g = env.client();
  await g.post(`/api/guest-links/${token}/join`, { nickname: 'ゲスト', acceptTerms: true });
  assert.equal((await g.get('/t/demo/Ev_A1')).status, 200);
  assert.equal((await g.get('/t/demo/Ev_A1/manage')).status, 302);
});

test('GET /api/me に権限の要約', async () => {
  const u = await newUser(env, authnFactory, { tenantId: tA, email: 'sum@example.com', nickname: '要約' });
  await grant(tA, u.userId, 'tenant_admin');
  await u.client.post(`/api/invites/${(await makeInvite(env, tB)).token}/accept`);
  await env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [u.userId]);
  const me = await u.client.get('/api/me');
  assert.deepEqual(me.body.permissions.sys, ['sys.settings', 'sys.tenants', 'sys.media_servers', 'sys.iot_numbers', 'sys.users', 'sys.idps', 'sys.metrics']);
  assert.ok(me.body.permissions.tenants.demo.includes('tenant.members'));
  assert.deepEqual(me.body.permissions.tenants.other, ['tenant.view']);
});
