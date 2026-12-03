'use strict';

// ゲスト参加リンクの入口の組み合わせ（ゲスト参加 × アカウントでの参加。実 PostgreSQL・実 HTTP）。
// 仕様: doc/v2/03_accounts_auth.md §7.1、06_api_realtime.md §2.2・§2.4
//   リンクごとに「ゲスト参加（する・しない）」と「アカウントでの参加（none・manual＝承認制・auto＝自動承認）」を持つ。
//   アカウントでの参加は、招待リンクと同じくテナントの所属を作る（新規登録・ログイン済みの人の参加）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, login, newUser, userIdFromOptions } = require('../helpers/flows');
const { createGuestLink, updateGuestLink, revokeGuestLink } = require('../../src/auth/guests');
const { listMembers } = require('../../src/domain/members');

const GID = '__Host-ltcs_gid';
const authnFactory = () => new SoftAuthenticator();

let env;
let tenantA;
let tenantB;

test.before(async () => {
  env = await startTestApp();
  tenantA = await seedTenant(env, 'demo', 'Demo');
  tenantB = await seedTenant(env, 'other', 'Other');
});
test.after(async () => {
  await env?.stop();
});
test.beforeEach(() => env.deps.limiter.reset());

const linkDeps = () => ({ cipher: env.deps.cipher, publicOrigin: ORIGIN });
const guestLink = (tenantId, eventId, opts = {}) => createGuestLink(env.sys, linkDeps(), { tenantId, eventId, ...opts });
const useCount = async (id) => (await env.su.query('SELECT use_count FROM guest_links WHERE id = $1', [id])).rows[0].use_count;
const membership = async (tenantId, userId) => (await env.su.query(
  'SELECT status, invite_id, guest_link_id FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId],
)).rows[0] || null;

/** ゲスト参加リンクから、パスキーで登録する */
async function signupVia(client, authn, token, { email = 'new@example.com', nickname = '新規' } = {}) {
  const o = await client.post('/api/auth/signup/options', { guestLink: token, email, nickname, acceptTerms: true });
  if (o.status !== 200) return { res: o, userId: null };
  const response = authn.register(o.body.options, { origin: ORIGIN });
  const res = await client.post('/api/auth/signup/complete', { flowId: o.body.flowId, response });
  return { res, userId: userIdFromOptions(o.body.options) };
}

test('作成と変更: 既定はゲスト参加だけ。組み合わせを選べる。どちらも受けないリンクは作れない', async () => {
  const ev = await seedEvent(env, tenantA);
  const def = await guestLink(tenantA, ev.eventId);
  assert.equal(def.link.guestEnabled, true);
  assert.equal(def.link.accountMode, 'none');
  const both = await guestLink(tenantA, ev.eventId, { accountMode: 'auto' });
  assert.deepEqual([both.link.guestEnabled, both.link.accountMode], [true, 'auto']);
  const only = await guestLink(tenantA, ev.eventId, { guestEnabled: false, accountMode: 'manual' });
  assert.deepEqual([only.link.guestEnabled, only.link.accountMode], [false, 'manual']);
  await assert.rejects(guestLink(tenantA, ev.eventId, { guestEnabled: false }), (e) => e.code === 'VALIDATION_ERROR');
  await assert.rejects(guestLink(tenantA, ev.eventId, { accountMode: 'open' }), (e) => e.code === 'VALIDATION_ERROR');
  await assert.rejects(guestLink(tenantA, ev.eventId, { guestEnabled: 'yes' }), (e) => e.code === 'VALIDATION_ERROR');

  // 変更: 送った方だけ変わる。URL・期限・回数はそのまま
  const up = await updateGuestLink(env.sys, linkDeps(), tenantA, def.link.id, { accountMode: 'manual' });
  assert.deepEqual([up.link.guestEnabled, up.link.accountMode], [true, 'manual']);
  assert.deepEqual(up.before, { guestEnabled: true, accountMode: 'none' });
  assert.equal(up.link.url, def.url);
  assert.equal(new Date(up.link.expiresAt).getTime(), new Date(def.link.expiresAt).getTime());
  // どちらも受けない形にはできない・別テナントのリンクは見つからない・失効したリンクは変えられない
  await assert.rejects(updateGuestLink(env.sys, linkDeps(), tenantA, both.link.id, { guestEnabled: false, accountMode: 'none' }), (e) => e.code === 'VALIDATION_ERROR');
  assert.equal(await updateGuestLink(env.sys, linkDeps(), tenantB, def.link.id, { accountMode: 'auto' }), null);
  await revokeGuestLink(env.sys, tenantA, only.link.id);
  await assert.rejects(updateGuestLink(env.sys, linkDeps(), tenantA, only.link.id, { accountMode: 'auto' }), (e) => e.code === 'CONFLICT');
});

test('ゲスト参加だけのリンク（既定）: アカウントでは参加できない（登録・ログイン済みの参加・外部 SSO の登録とも）', async () => {
  const ev = await seedEvent(env, tenantA);
  const { token, link } = await guestLink(tenantA, ev.eventId);
  const c = env.client();
  assert.equal((await c.get(`/api/guest-links/${token}`)).body.account, 'none');
  const { res } = await signupVia(c, authnFactory(), token);
  assert.equal(res.status, 404); // 登録の入口としては「使えないリンク」
  const other = await newUser(env, authnFactory, { tenantId: tenantB, email: 'outsider@example.com', nickname: 'よその人' });
  const r = await other.client.post(`/api/guest-links/${token}/accept`);
  assert.equal(r.status, 403);
  assert.equal(await membership(tenantA, other.userId), null);
  assert.equal(await useCount(link.id), 0);
  // ログインしていなければ 401
  assert.equal((await env.client().post(`/api/guest-links/${token}/accept`)).status, 401);
});

test('自動承認: 新規登録するとメンバーになり、行き先は大会ページ。所属にリンクを残し、使用回数を数える', async () => {
  const ev = await seedEvent(env, tenantA, { slug: 'Ev_Auto', title: '自動の大会' });
  const { token, link } = await guestLink(tenantA, ev.eventId, { accountMode: 'auto', label: '会場 QR' });
  const c = env.client();
  const info = await c.get(`/api/guest-links/${token}`);
  assert.deepEqual([info.body.guest, info.body.account, info.body.loggedIn, info.body.next], [true, 'auto', false, null]);

  const { res, userId } = await signupVia(c, authnFactory(), token, { email: 'auto@example.com', nickname: '自動さん' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.deepEqual(res.body, { next: '/t/demo/Ev_Auto', membership: { tenant: { slug: 'demo', name: 'Demo' }, status: 'active' } });
  assert.deepEqual(await membership(tenantA, userId), { status: 'active', invite_id: null, guest_link_id: link.id });
  assert.equal(await useCount(link.id), 1);
  const audit = (await env.su.query('SELECT action, details FROM audit_logs WHERE actor_id = $1 ORDER BY id', [userId])).rows;
  assert.deepEqual(audit.map((a) => a.action), ['user.signup', 'member.join']);
  assert.deepEqual(audit.map((a) => a.details.guestLinkId), [link.id, link.id]);
  // 開き直すと、メンバーなので大会ページへ
  const again = await c.get(`/api/guest-links/${token}`);
  assert.deepEqual([again.body.member, again.body.next], [true, '/t/demo/Ev_Auto']);
  // 大会ページを開ける（メンバーとして）
  assert.equal((await c.get('/api/t/demo/e/Ev_Auto')).status, 200);
  // メンバーの一覧に、使ったリンクの名前が出る
  const m = (await listMembers(env.sys, {})).find((x) => x.userId === userId);
  assert.equal(m.guestLinkLabel, '会場 QR');
  assert.equal(m.inviteLabel, null);
});

test('承認制: 新規登録すると申請中。承認を待つ間はゲストで入れる。承認の後はメンバーとして入る', async () => {
  const ev = await seedEvent(env, tenantA, { slug: 'Ev_Manual' });
  const { token, link } = await guestLink(tenantA, ev.eventId, { accountMode: 'manual' });
  const c = env.client();
  const { res, userId } = await signupVia(c, authnFactory(), token, { email: 'wait@example.com', nickname: '待つ人' });
  assert.equal(res.status, 201);
  assert.equal(res.body.membership.status, 'pending');
  assert.equal(res.body.next, '/portal');
  assert.deepEqual(await membership(tenantA, userId), { status: 'pending', invite_id: null, guest_link_id: link.id });
  const audit = (await env.su.query('SELECT action FROM audit_logs WHERE actor_id = $1 ORDER BY id', [userId])).rows;
  assert.deepEqual(audit.map((a) => a.action), ['user.signup', 'member.request']);

  // 画面: ログイン済み・申請中。大会ページへは送らない
  const info = await c.get(`/api/guest-links/${token}`);
  assert.deepEqual([info.body.loggedIn, info.body.membership, info.body.member, info.body.next], [true, 'pending', false, null]);
  assert.deepEqual(info.body.me, { nickname: '待つ人' });
  // 申請中は大会を開けない
  assert.equal((await c.get('/api/t/demo/e/Ev_Manual')).status, 403);
  // 承認を待つ間、ゲストで入れる
  const j = await c.post(`/api/guest-links/${token}/join`, { nickname: '待つ人（ゲスト）', acceptTerms: true });
  assert.equal(j.status, 201);
  assert.ok(c.cookie(GID));
  assert.equal(await useCount(link.id), 2); // 登録で 1、ゲストで 1
  const asGuest = await c.get('/api/t/demo/e/Ev_Manual');
  assert.equal(asGuest.status, 200);
  assert.equal(asGuest.body.viewer.kind, 'guest');
  // アカウントでの参加を受けるリンクでは、参加済みのゲストも画面に残る（大会ページへの道は eventPath）
  const stay = await c.get(`/api/guest-links/${token}`);
  assert.deepEqual([stay.body.joined, stay.body.next, stay.body.eventPath], [true, null, '/t/demo/Ev_Manual']);

  // 承認されると、メンバーとして入る
  await env.su.query("UPDATE tenant_memberships SET status = 'active', decided_at = now() WHERE tenant_id = $1 AND user_id = $2", [tenantA, userId]);
  const after = await c.get(`/api/guest-links/${token}`);
  assert.deepEqual([after.body.member, after.body.next], [true, '/t/demo/Ev_Manual']);
  const asMember = await c.get('/api/t/demo/e/Ev_Manual');
  assert.notEqual(asMember.body.viewer.kind, 'guest');
});

test('ログイン済みの人の参加: 自動・承認制・すでに申請中・却下からの再申請・参加禁止。ログインの戻り先はこの画面', async () => {
  const ev = await seedEvent(env, tenantB, { slug: 'Ev_Other' });
  const manual = await guestLink(tenantB, ev.eventId, { accountMode: 'manual' });
  const auto = await guestLink(tenantB, ev.eventId, { accountMode: 'auto', guestEnabled: false });
  const { client, authn, userId } = await newUser(env, authnFactory, { tenantId: tenantA, email: 'have@example.com', nickname: '持ってる人' });

  // ログインの戻り先に、ゲスト参加リンクの画面を指定できる（03 §7.1）
  const fresh = env.client();
  const back = await login(fresh, authn, { returnTo: `/g/${manual.token}` });
  assert.equal(back.body.next, `/g/${manual.token}`);

  const info = await client.get(`/api/guest-links/${manual.token}`);
  assert.deepEqual([info.body.loggedIn, info.body.membership, info.body.account], [true, null, 'manual']);
  const r = await client.post(`/api/guest-links/${manual.token}/accept`);
  assert.deepEqual(r.body, { status: 'pending', next: null });
  assert.deepEqual(await membership(tenantB, userId), { status: 'pending', invite_id: null, guest_link_id: manual.link.id });
  // もう一度押しても数えない
  assert.equal((await client.post(`/api/guest-links/${manual.token}/accept`)).body.status, 'pending');
  assert.equal(await useCount(manual.link.id), 1);
  // 却下 → 自動承認のリンクから申請し直すと有効。行き先は大会ページ
  await env.su.query("UPDATE tenant_memberships SET status = 'rejected' WHERE tenant_id = $1 AND user_id = $2", [tenantB, userId]);
  const r2 = await client.post(`/api/guest-links/${auto.token}/accept`);
  assert.deepEqual(r2.body, { status: 'active', next: '/t/other/Ev_Other' });
  assert.deepEqual(await membership(tenantB, userId), { status: 'active', invite_id: null, guest_link_id: auto.link.id });
  assert.equal((await env.su.query('SELECT last_tenant_id FROM users WHERE id = $1', [userId])).rows[0].last_tenant_id, tenantB);
  const audit = (await env.su.query("SELECT action, details FROM audit_logs WHERE actor_id = $1 AND action LIKE 'member.%' AND tenant_id = $2 ORDER BY id", [userId, tenantB])).rows;
  assert.deepEqual(audit.map((a) => [a.action, a.details.guestLinkId]), [['member.request', manual.link.id], ['member.join', auto.link.id]]);
  // 参加禁止は再申請できない
  await env.su.query("UPDATE tenant_memberships SET status = 'banned' WHERE tenant_id = $1 AND user_id = $2", [tenantB, userId]);
  assert.equal((await client.post(`/api/guest-links/${auto.token}/accept`)).status, 403);
});

test('アカウントだけのリンク: ゲストとしては入れない', async () => {
  const ev = await seedEvent(env, tenantA);
  const { token, link } = await guestLink(tenantA, ev.eventId, { guestEnabled: false, accountMode: 'auto' });
  const c = env.client();
  const info = await c.get(`/api/guest-links/${token}`);
  assert.deepEqual([info.body.guest, info.body.account], [false, 'auto']);
  const j = await c.post(`/api/guest-links/${token}/join`, { nickname: 'ゲスト', acceptTerms: true });
  assert.equal(j.status, 403);
  assert.equal(c.cookie(GID), undefined);
  assert.equal(await useCount(link.id), 0);
});

test('使用回数の上限と失効: 登録の途中で使い切られた・失効したら、完了の時点で断る（アカウントも作らない）。入口をやめた後も同じ', async () => {
  const ev = await seedEvent(env, tenantA);
  const { token, link } = await guestLink(tenantA, ev.eventId, { accountMode: 'auto', maxUses: 1 });
  const a = env.client();
  const b = env.client();
  const authnA = authnFactory();
  const oa = await a.post('/api/auth/signup/options', { guestLink: token, email: 'a1@example.com', nickname: 'A', acceptTerms: true });
  assert.equal(oa.status, 200);
  // その間に、別の人がゲストで入って使い切る
  assert.equal((await b.post(`/api/guest-links/${token}/join`, { nickname: 'B', acceptTerms: true })).status, 201);
  const ra = await a.post('/api/auth/signup/complete', { flowId: oa.body.flowId, response: authnA.register(oa.body.options, { origin: ORIGIN }) });
  assert.equal(ra.status, 404);
  assert.equal((await env.su.query("SELECT count(*)::int AS n FROM users WHERE email = 'a1@example.com'")).rows[0].n, 0);
  assert.equal(await useCount(link.id), 1);

  // 入口をやめた（アカウントでの参加を受けない）後は、途中の登録も通らない
  const l2 = await guestLink(tenantA, ev.eventId, { accountMode: 'auto' });
  const c = env.client();
  const authnC = authnFactory();
  const oc = await c.post('/api/auth/signup/options', { guestLink: l2.token, email: 'c1@example.com', nickname: 'C', acceptTerms: true });
  await updateGuestLink(env.sys, linkDeps(), tenantA, l2.link.id, { accountMode: 'none' });
  const rc = await c.post('/api/auth/signup/complete', { flowId: oc.body.flowId, response: authnC.register(oc.body.options, { origin: ORIGIN }) });
  assert.equal(rc.status, 404);
  assert.equal((await env.su.query("SELECT count(*)::int AS n FROM users WHERE email = 'c1@example.com'")).rows[0].n, 0);
});

test('管理の API: 作るときに入口を選ぶ・後から変える（テナント管理者だけ。監査ログ）。大会の管理の一覧にも入口が出る', async () => {
  const ev = await seedEvent(env, tenantA, { slug: 'Ev_Admin' });
  const ta = await newUser(env, authnFactory, { tenantId: tenantA, email: 'ta@example.com', nickname: 'テナント管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tenantA, ta.userId]);
  const ea = await newUser(env, authnFactory, { tenantId: tenantA, email: 'ea@example.com', nickname: '大会管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role, event_id) VALUES ($1, $2, 'event_admin', $3)", [tenantA, ea.userId, ev.eventId]);

  const made = await ta.client.post('/api/t/demo/admin/guest-links', { eventId: ev.eventId, label: '会場', accountMode: 'manual' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual([made.body.guestLink.guestEnabled, made.body.guestLink.accountMode], [true, 'manual']);
  const id = made.body.guestLink.id;
  assert.equal((await ta.client.post('/api/t/demo/admin/guest-links', { eventId: ev.eventId, guestEnabled: false })).status, 400);

  const up = await ta.client.patch(`/api/t/demo/admin/guest-links/${id}`, { guestEnabled: false, accountMode: 'auto' });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.deepEqual([up.body.guestLink.guestEnabled, up.body.guestLink.accountMode, up.body.guestLink.url], [false, 'auto', made.body.guestLink.url]);
  // 同じ値をもう一度送っても、記録は増えない
  assert.equal((await ta.client.patch(`/api/t/demo/admin/guest-links/${id}`, { accountMode: 'auto' })).status, 200);
  assert.equal((await ta.client.patch(`/api/t/demo/admin/guest-links/${id}`, { accountMode: 'none' })).status, 400, 'どちらも受けない形にはできない');
  assert.equal((await ta.client.patch(`/api/t/demo/admin/guest-links/${id}`, { accountMode: 'x' })).status, 400);
  // 大会管理者は作れない・変えられない（メンバーを増やす入口はテナント管理者だけ。D-13）
  assert.equal((await ea.client.patch(`/api/t/demo/admin/guest-links/${id}`, { accountMode: 'manual' })).status, 403);
  assert.equal((await ea.client.post('/api/t/demo/admin/guest-links', { eventId: ev.eventId, accountMode: 'auto' })).status, 403);
  const audit = (await env.su.query("SELECT action, details FROM audit_logs WHERE target_id = $1 AND action LIKE 'guest_link.%' ORDER BY id", [id])).rows;
  assert.deepEqual(audit.map((a) => a.action), ['guest_link.create', 'guest_link.update']);
  assert.deepEqual([audit[0].details.guestEnabled, audit[0].details.accountMode], [true, 'manual']);
  assert.deepEqual(audit[1].details, { guestEnabled: false, accountMode: 'auto', before: { guestEnabled: true, accountMode: 'manual' } });
  // 一覧
  const list = await ta.client.get(`/api/t/demo/admin/guest-links?eventId=${ev.eventId}`);
  assert.deepEqual(list.body.guestLinks.map((l) => [l.label, l.guestEnabled, l.accountMode]), [['会場', false, 'auto']]);
  const manage = await ea.client.get('/api/t/demo/e/Ev_Admin/manage');
  assert.deepEqual(manage.body.guestLinks.map((l) => [l.label, l.guestEnabled, l.accountMode]), [['会場', false, 'auto']]);

  // 承認待ちの一覧に、使ったリンクの名前が出る
  await ta.client.patch(`/api/t/demo/admin/guest-links/${id}`, { accountMode: 'manual' });
  const token = made.body.guestLink.url.split('/').pop();
  const { userId } = await signupVia(env.client(), authnFactory(), token, { email: 'apply@example.com', nickname: '申請する人' });
  const members = await ta.client.get('/api/t/demo/admin/members');
  const row = members.body.members.find((m) => m.userId === userId);
  assert.deepEqual([row.status, row.guestLinkLabel, row.inviteLabel], ['pending', '会場', null]);
  assert.equal(members.body.members.find((m) => m.userId === ea.userId).guestLinkLabel, null, '招待リンクから入った人は null');
});

test('リンクを消しても（大会の削除）、所属は残る（使ったリンクの欄だけ空になる）', async () => {
  const ev = await seedEvent(env, tenantA, { slug: 'Ev_Gone' });
  const { token } = await guestLink(tenantA, ev.eventId, { accountMode: 'auto' });
  const { res, userId } = await signupVia(env.client(), authnFactory(), token, { email: 'stay@example.com', nickname: '残る人' });
  assert.equal(res.status, 201);
  await env.su.query('DELETE FROM events WHERE id = $1', [ev.eventId]);
  assert.deepEqual(await membership(tenantA, userId), { status: 'active', invite_id: null, guest_link_id: null });
});
