'use strict';

// ゲスト参加リンクと回復リンク（実 PostgreSQL・実 HTTP）。
// 仕様: doc/v2/03_accounts_auth.md §7・§12.2、06_api_realtime.md §2.1・§2.2

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, makeInvite, login, newUser } = require('../helpers/flows');
const { createGuestLink, revokeGuestLink, listGuestLinks } = require('../../src/auth/guests');
const { DEFAULT_POSTER_NOTICE } = require('../../src/domain/tenants');
const { issueRecoveryLink } = require('../../src/auth/recovery');
const { withSystem } = require('../../src/db/context');

const GID = '__Host-ltcs_gid';
const SID = '__Host-ltcs_sid';
const DAY = 86_400_000;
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
const issue = (opts) => withSystem(env.deps.pools.system, (q) => issueRecoveryLink(q, { publicOrigin: ORIGIN }, opts));

// ===================== ゲスト =====================

test('ゲストリンクの作成: 期限の既定は大会の終了日時（最長 30 日）・URL の再表示', async () => {
  const endsAt = new Date(Date.now() + 3 * DAY);
  const ev = await seedEvent(env, tenantA, { endsAt });
  const { link, token, url } = await guestLink(tenantA, ev.eventId, { label: '会場' });
  assert.equal(url, `${ORIGIN}/g/${token}`);
  assert.equal(new Date(link.expiresAt).getTime(), endsAt.getTime());
  const far = await seedEvent(env, tenantA, { endsAt: new Date(Date.now() + 90 * DAY) });
  const capped = await guestLink(tenantA, far.eventId);
  assert.ok(new Date(capped.link.expiresAt).getTime() <= Date.now() + 30 * DAY + 1000);
  const noEnd = await seedEvent(env, tenantA);
  const def = await guestLink(tenantA, noEnd.eventId);
  assert.ok(Math.abs(new Date(def.link.expiresAt).getTime() - (Date.now() + DAY)) < 5000);
  await assert.rejects(guestLink(tenantA, noEnd.eventId, { expiresInDays: 31 }), (e) => e.code === 'VALIDATION_ERROR');
  await assert.rejects(guestLink(tenantB, ev.eventId), (e) => e.code === 'NOT_FOUND'); // 別テナントの大会
  const listed = await listGuestLinks(env.sys, linkDeps(), tenantA, ev.eventId);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].url, url);
  assert.equal(listed[0].status, 'active');
});

test('ゲストの参加: 確認（注意書き）→ ニックネーム → Cookie・使用回数・同じブラウザは 1 人', async () => {
  await env.su.query(
    "INSERT INTO server_settings (key, value) VALUES ('default_poster_notice', '\"サーバの注意書き\"') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
  );
  const ev = await seedEvent(env, tenantA, { slug: 'Ev_Guest', title: 'ゲスト大会' });
  const { token, link } = await guestLink(tenantA, ev.eventId, { maxUses: 2 });
  const c = env.client();
  const info = await c.get(`/api/guest-links/${token}`);
  assert.equal(info.status, 200);
  assert.deepEqual(info.body, {
    tenant: { name: 'Demo' }, event: { title: 'ゲスト大会', ended: false }, notice: 'サーバの注意書き',
    // 入口の組み合わせ（既定はゲスト参加だけ。03 §7.1）
    guest: true, account: 'none', loggedIn: false, membership: null, me: null,
    member: false, joined: false, next: null, eventPath: null,
  });
  // 大会 → テナント → サーバの順
  await env.su.query(`UPDATE tenants SET settings = '{"posterNotice":"テナントの注意書き"}' WHERE id = $1`, [tenantA]);
  assert.equal((await c.get(`/api/guest-links/${token}`)).body.notice, 'テナントの注意書き');
  await env.su.query(`UPDATE events SET settings = '{"posterNotice":"大会の注意書き"}' WHERE id = $1`, [ev.eventId]);
  assert.equal((await c.get(`/api/guest-links/${token}`)).body.notice, '大会の注意書き');
  await env.su.query("UPDATE tenants SET settings = '{}' WHERE id = $1", [tenantA]);
  // どれも決めていなければ組み込みの既定（v1 の文言。大会ページと同じ。2026-12-01）
  await env.su.query("UPDATE events SET settings = '{}' WHERE id = $1", [ev.eventId]);
  await env.su.query("DELETE FROM server_settings WHERE key = 'default_poster_notice'");
  assert.equal((await c.get(`/api/guest-links/${token}`)).body.notice, DEFAULT_POSTER_NOTICE);

  const bad = await c.post(`/api/guest-links/${token}/join`, { nickname: '' });
  assert.equal(bad.status, 400);
  assert.deepEqual(Object.keys(bad.body.error.details).sort(), ['acceptTerms', 'nickname']);
  const j = await c.post(`/api/guest-links/${token}/join`, { nickname: ' ゲスト1 ', acceptTerms: true });
  assert.equal(j.status, 201, JSON.stringify(j.body));
  assert.equal(j.body.next, '/t/demo/Ev_Guest');
  assert.equal(j.body.guest.nickname, 'ゲスト1');
  const sc = j.setCookies.find((s) => s.startsWith(`${GID}=`));
  assert.match(sc, /; Path=\/; Max-Age=\d+; Secure; HttpOnly; SameSite=Lax$/);
  const maxAge = Number(sc.match(/Max-Age=(\d+)/)[1]);
  assert.ok(Math.abs(maxAge - (new Date(link.expiresAt).getTime() - Date.now()) / 1000) < 5);
  // 同じブラウザでもう一度 → 同じゲスト（数えない）
  const again = await c.post(`/api/guest-links/${token}/join`, { nickname: '別名', acceptTerms: true });
  assert.equal(again.status, 200);
  assert.equal(again.body.guest.id, j.body.guest.id);
  assert.equal((await c.get(`/api/guest-links/${token}`)).body.joined, true);
  assert.equal((await env.su.query('SELECT use_count FROM guest_links WHERE id = $1', [link.id])).rows[0].use_count, 1);
  const g = (await env.su.query('SELECT nickname, expires_at, ip FROM guests WHERE id = $1', [j.body.guest.id])).rows[0];
  assert.equal(g.nickname, 'ゲスト1');
  assert.equal(new Date(g.expires_at).getTime(), new Date(link.expiresAt).getTime());

  // 2 人目で使い切り → 3 人目は 404
  assert.equal((await env.client().post(`/api/guest-links/${token}/join`, { nickname: 'ゲスト2', acceptTerms: true })).status, 201);
  const third = env.client();
  assert.equal((await third.post(`/api/guest-links/${token}/join`, { nickname: 'ゲスト3', acceptTerms: true })).status, 404);
  assert.equal((await third.get(`/api/guest-links/${token}`)).status, 404);
  // 使い切った後でも、入っているゲストはそのまま
  assert.equal((await c.patch('/api/guest/me', { nickname: '改名' })).status, 200);
});

test('ゲスト本人: ニックネームの変更・退出・リンクの失効で締め出される', async () => {
  const ev = await seedEvent(env, tenantA);
  const { token, link } = await guestLink(tenantA, ev.eventId);
  const c = env.client();
  const j = await c.post(`/api/guest-links/${token}/join`, { nickname: 'ゲスト', acceptTerms: true });
  const r = await c.patch('/api/guest/me', { nickname: '新しい名前' });
  assert.deepEqual(r.body, { guest: { id: j.body.guest.id, nickname: '新しい名前' } });
  assert.equal((await c.patch('/api/guest/me', { nickname: 'x'.repeat(33) })).status, 400);
  assert.equal((await env.client().patch('/api/guest/me', { nickname: 'x' })).status, 401);

  const out = await c.post('/api/guest/leave');
  assert.equal(out.status, 200);
  assert.equal(c.cookie(GID), undefined);
  assert.equal((await c.patch('/api/guest/me', { nickname: 'x' })).status, 401);

  // 失効: そのリンクのゲストは全員締め出す
  const c2 = env.client();
  const j2 = await c2.post(`/api/guest-links/${token}/join`, { nickname: '残る人', acceptTerms: true });
  assert.equal(j2.status, 201);
  const res = await revokeGuestLink(env.sys, tenantA, link.id);
  assert.deepEqual(res.guestIds, [j2.body.guest.id]);
  assert.equal((await c2.patch('/api/guest/me', { nickname: 'x' })).status, 401);
  assert.equal((await env.client().get(`/api/guest-links/${token}`)).status, 404);
  assert.equal(await revokeGuestLink(env.sys, tenantB, link.id), null); // 別テナントからは触れない
});

test('ゲストリンクが使えない: 下書きの大会・テナント停止中・期限切れ。終了した大会は閲覧のために入れる', async () => {
  const draft = await seedEvent(env, tenantA, { status: 'draft' });
  const d = await guestLink(tenantA, draft.eventId);
  assert.equal((await env.client().get(`/api/guest-links/${d.token}`)).status, 404);
  assert.equal((await env.client().post(`/api/guest-links/${d.token}/join`, { nickname: 'a', acceptTerms: true })).status, 404);

  const archived = await seedEvent(env, tenantA, { status: 'archived' });
  const a = await guestLink(tenantA, archived.eventId);
  assert.equal((await env.client().get(`/api/guest-links/${a.token}`)).body.event.ended, true);
  assert.equal((await env.client().post(`/api/guest-links/${a.token}/join`, { nickname: 'a', acceptTerms: true })).status, 201);

  const exp = await guestLink(tenantA, archived.eventId);
  await env.su.query("UPDATE guest_links SET expires_at = now() - interval '1 second' WHERE id = $1", [exp.link.id]);
  assert.equal((await env.client().get(`/api/guest-links/${exp.token}`)).status, 404);

  const t = await seedTenant(env, 'stopped', 'Stopped');
  const ev = await seedEvent(env, t);
  const s = await guestLink(t, ev.eventId);
  const c = env.client();
  assert.equal((await c.post(`/api/guest-links/${s.token}/join`, { nickname: 'a', acceptTerms: true })).status, 201);
  await env.su.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [t]);
  assert.equal((await env.client().get(`/api/guest-links/${s.token}`)).status, 404);
  assert.equal((await c.patch('/api/guest/me', { nickname: 'x' })).status, 401); // 入っていたゲストも使えない
});

test('メンバーがゲストリンクを開くと、ゲストにせず大会ページへ。別の大会のリンクではゲストを入れ替える', async () => {
  const ev = await seedEvent(env, tenantA, { slug: 'member-ev' });
  const { token } = await guestLink(tenantA, ev.eventId);
  const { client } = await newUser(env, authnFactory, { tenantId: tenantA, email: 'm@example.com', nickname: 'メンバー' });
  const info = await client.get(`/api/guest-links/${token}`);
  assert.equal(info.body.member, true);
  assert.equal(info.body.next, '/t/demo/member-ev');
  const j = await client.post(`/api/guest-links/${token}/join`, {});
  assert.equal(j.status, 200);
  assert.deepEqual(j.body, { next: '/t/demo/member-ev', member: true, guest: null });
  assert.equal(client.cookie(GID), undefined);

  // ゲストが別の大会のリンクを開いて入る → 前のゲストは終わる
  const ev2 = await seedEvent(env, tenantA);
  const l2 = await guestLink(tenantA, ev2.eventId);
  const g = env.client();
  const first = await g.post(`/api/guest-links/${token}/join`, { nickname: '一つ目', acceptTerms: true });
  const second = await g.post(`/api/guest-links/${l2.token}/join`, { nickname: '二つ目', acceptTerms: true });
  assert.equal(second.status, 201);
  assert.notEqual(second.body.guest.id, first.body.guest.id);
  const old = (await env.su.query('SELECT revoked_at FROM guests WHERE id = $1', [first.body.guest.id])).rows[0];
  assert.ok(old.revoked_at);
});

// ===================== 回復リンク =====================

test('回復リンクの発行の対象: テナント管理者は「自テナントだけに所属する一般のメンバー」だけ', async () => {
  const admin = await newUser(env, authnFactory, { tenantId: tenantA, email: 'ta@example.com', nickname: 'テナント管理者' });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tenantA, admin.userId]);
  const only = await newUser(env, authnFactory, { tenantId: tenantA, email: 'only@example.com', nickname: '一般' });
  const multi = await newUser(env, authnFactory, { tenantId: tenantA, email: 'multi@example.com', nickname: '掛け持ち' });
  // 別テナントでは申請中なだけでも対象外
  await multi.client.post(`/api/invites/${(await makeInvite(env, tenantB, { approvalMode: 'manual' })).token}/accept`);
  const pending = await newUser(env, authnFactory, { tenantId: tenantA, email: 'pend@example.com', nickname: '申請中', approvalMode: 'manual' });
  const outsider = await newUser(env, authnFactory, { tenantId: tenantB, email: 'out@example.com', nickname: '部外者' });
  const sa = await newUser(env, authnFactory, { tenantId: tenantA, email: 'sa@example.com', nickname: 'サーバ管理者' });
  await env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [sa.userId]);

  const asTA = (userId) => issue({ userId, via: 'tenant_admin', issuerId: admin.userId, tenantId: tenantA });
  const ok = await asTA(only.userId);
  assert.match(ok.url, /^https:\/\/lt\.example\.test\/recover\/[A-Za-z0-9_-]{43}$/);
  assert.ok(Math.abs(new Date(ok.expiresAt).getTime() - (Date.now() + DAY)) < 5000);
  for (const target of [multi, pending, admin, sa]) {
    await assert.rejects(asTA(target.userId), (e) => e.code === 'RECOVERY_NOT_ALLOWED' && e.status === 403, target.userId);
  }
  await assert.rejects(asTA(outsider.userId), (e) => e.code === 'NOT_FOUND'); // 自テナントのメンバーでない人は見えない

  // サーバ管理者（画面）: サーバ管理者以外の全員。CLI: 全員
  assert.ok((await issue({ userId: multi.userId, via: 'server_admin', issuerId: sa.userId })).url);
  await assert.rejects(issue({ userId: sa.userId, via: 'server_admin', issuerId: sa.userId }), (e) => e.code === 'RECOVERY_NOT_ALLOWED');
  assert.ok((await issue({ userId: sa.userId, via: 'cli' })).url);
  // 停止中のアカウントには出さない
  await env.su.query("UPDATE users SET status = 'disabled' WHERE id = $1", [outsider.userId]);
  await assert.rejects(issue({ userId: outsider.userId, via: 'cli' }), (e) => e.code === 'RECOVERY_NOT_ALLOWED');
  const rows = (await env.su.query('SELECT issued_via, issued_by, tenant_id FROM recovery_tokens WHERE user_id = $1', [only.userId])).rows;
  assert.deepEqual(rows, [{ issued_via: 'tenant_admin', issued_by: admin.userId, tenant_id: tenantA }]);
});

test('回復リンクを使う: 確認 → 新しいパスキー → ほかのセッションを失効 → 1 回限り', async () => {
  const user = await newUser(env, authnFactory, { tenantId: tenantA, email: 'lost@example.com', nickname: '失くした人' });
  await user.client.post(`/api/invites/${(await makeInvite(env, tenantB)).token}/accept`);
  const otherDevice = env.client();
  assert.equal((await login(otherDevice, user.authn)).status, 200);
  const old = await issue({ userId: user.userId, via: 'cli' });
  const link = await issue({ userId: user.userId, via: 'cli' }); // 出し直すと古いものは無効
  const oldToken = old.url.split('/').pop();
  const token = link.url.split('/').pop();

  const browser = env.client();
  assert.equal((await browser.post('/api/auth/recovery/options', { token: oldToken })).status, 404);
  const o = await browser.post('/api/auth/recovery/options', { token });
  assert.equal(o.status, 200, JSON.stringify(o.body));
  assert.deepEqual(o.body.account, { nickname: '失くした人', tenants: ['Demo', 'Other'] });
  // 確認の表示にはメールアドレスを出さない（WebAuthn の user.name には入る。認証器が表示に使う）
  assert.ok(!JSON.stringify(o.body.account).includes('lost@example.com'));
  assert.equal(o.body.options.user.name, 'lost@example.com');
  assert.equal(o.body.options.excludeCredentials.length, 1);

  const revoked = [];
  const on = (e) => revoked.push(e);
  env.deps.bus.on('sessions.revoked', on);
  const fresh = new SoftAuthenticator();
  const done = await browser.post('/api/auth/recovery/complete', { flowId: o.body.flowId, response: fresh.register(o.body.options, { origin: ORIGIN }) });
  env.deps.bus.off('sessions.revoked', on);
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.equal(done.body.next, '/account?recovered=1');
  assert.ok(browser.cookie(SID));
  // ほかのセッションは失効
  assert.equal((await user.client.get('/api/me')).status, 401);
  assert.equal((await otherDevice.get('/api/me')).status, 401);
  assert.equal(revoked.length, 1);
  assert.equal(revoked[0].tokenHashes.length, 2);
  // 新しいパスキーでログインできる・古いものも残る（アカウント設定で消すよう促す）
  const me = await browser.get('/api/me');
  assert.equal(me.body.passkeyCount, 2);
  assert.equal((await login(env.client(), fresh)).status, 200);
  const s = (await env.su.query("SELECT count(*)::int AS n FROM sessions WHERE user_id = $1 AND auth_method = 'recovery'", [user.userId])).rows[0].n;
  assert.equal(s, 1);
  // 1 回限り
  assert.equal((await env.client().post('/api/auth/recovery/options', { token })).status, 404);
  const audit = (await env.su.query("SELECT details FROM audit_logs WHERE actor_id = $1 AND action = 'recovery.use'", [user.userId])).rows;
  assert.equal(audit.length, 1);
  assert.equal(audit[0].details.issuedVia, 'cli');
  assert.equal(audit[0].details.revokedSessions, 2);
});

test('回復リンク: 期限切れ・完了の前に出し直されたもの・停止中は使えない・照合は 10 回/時', async () => {
  const user = await newUser(env, authnFactory, { tenantId: tenantA, email: 'exp@example.com', nickname: '期限' });
  const a = await issue({ userId: user.userId, via: 'cli' });
  await env.su.query("UPDATE recovery_tokens SET expires_at = now() - interval '1 second' WHERE id = $1", [a.id]);
  assert.equal((await env.client().post('/api/auth/recovery/options', { token: a.token })).status, 404);

  // options の後に出し直された → 完了できない
  const b = await issue({ userId: user.userId, via: 'cli' });
  const c = env.client();
  const o = await c.post('/api/auth/recovery/options', { token: b.token });
  await issue({ userId: user.userId, via: 'cli' });
  const done = await c.post('/api/auth/recovery/complete', { flowId: o.body.flowId, response: new SoftAuthenticator().register(o.body.options, { origin: ORIGIN }) });
  assert.equal(done.status, 404);
  assert.equal((await user.client.get('/api/me')).status, 200); // 何も起きていない

  const d = await issue({ userId: user.userId, via: 'cli' });
  await env.su.query("UPDATE users SET status = 'disabled' WHERE id = $1", [user.userId]);
  assert.equal((await env.client().post('/api/auth/recovery/options', { token: d.token })).status, 404);
  await env.su.query("UPDATE users SET status = 'active' WHERE id = $1", [user.userId]);

  env.deps.limiter.reset();
  const brute = env.client({ ip: '192.0.2.99' });
  for (let i = 0; i < 10; i += 1) assert.equal((await brute.post('/api/auth/recovery/options', { token: 'q'.repeat(43) })).status, 404);
  assert.equal((await brute.post('/api/auth/recovery/options', { token: 'q'.repeat(43) })).status, 429);
});

// ===================== 回復リンク: 使うときの確かめ直し（2026-12-01 の点検）=====================
//   条件を確かめるのが発行のときだけだったので、発行の後に対象がほかのテナントに入る・管理者になる、発行者が管理者で
//   なくなる、などの後でも 24 時間は使えていた（1 つのテナントの管理者が、別のテナントでのその人の立場まで取れる）。

let seq = 0;
/** テナントと、そのテナント管理者・一般のメンバーを作る */
async function recoveryCast() {
  seq += 1;
  env.deps.limiter.reset();
  const slug = `rc${seq}`;
  const tenantId = await seedTenant(env, slug, `RC${seq}`);
  const admin = await newUser(env, authnFactory, { tenantId, email: `rc${seq}-admin@example.com`, nickname: `管理者${seq}` });
  await env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tenantId, admin.userId]);
  const target = await newUser(env, authnFactory, { tenantId, email: `rc${seq}-target@example.com`, nickname: `対象${seq}` });
  return { slug, tenantId, admin, target };
}
const rejects = async (userId) => (await env.su.query(
  "SELECT tenant_id, actor_kind, target_id, details FROM audit_logs WHERE action = 'recovery.reject' AND target_id = $1 ORDER BY id", [userId],
)).rows;
const tokenRow = async (id) => (await env.su.query('SELECT used_at, revoked_at FROM recovery_tokens WHERE id = $1', [id])).rows[0];
const passkeyCount = async (userId) => (await env.su.query('SELECT count(*)::int AS n FROM passkeys WHERE user_id = $1', [userId])).rows[0].n;
/** 使えないリンクの応答（理由は出さない） */
function assertUnavailable(res, label) {
  assert.equal(res.status, 404, `${label}: ${JSON.stringify(res.body)}`);
  assert.deepEqual(res.body, { error: { code: 'NOT_FOUND', message: 'このリンクは使えません' } }, label);
}

test('テナント管理者・サーバ管理者が出した回復リンクは、条件が変わっていなければ使える', async () => {
  const { tenantId, admin, target } = await recoveryCast();
  const link = await issue({ userId: target.userId, via: 'tenant_admin', issuerId: admin.userId, tenantId });
  const c = env.client();
  const o = await c.post('/api/auth/recovery/options', { token: link.token });
  assert.equal(o.status, 200, JSON.stringify(o.body));
  const fresh = new SoftAuthenticator();
  const done = await c.post('/api/auth/recovery/complete', { flowId: o.body.flowId, response: fresh.register(o.body.options, { origin: ORIGIN }) });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.equal(await passkeyCount(target.userId), 2);
  assert.deepEqual(await rejects(target.userId), []);

  // サーバ管理者（画面）が出したもの: 対象がいくつのテナントに居ても・テナント管理者でも使える
  const sa = await newUser(env, authnFactory, { tenantId, email: `rc${seq}-sa@example.com`, nickname: 'サーバ管理者' });
  await env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [sa.userId]);
  await admin.client.post(`/api/invites/${(await makeInvite(env, tenantB)).token}/accept`);
  const l2 = await issue({ userId: admin.userId, via: 'server_admin', issuerId: sa.userId });
  const c2 = env.client();
  const o2 = await c2.post('/api/auth/recovery/options', { token: l2.token });
  assert.equal(o2.status, 200, JSON.stringify(o2.body));
  const d2 = await c2.post('/api/auth/recovery/complete', { flowId: o2.body.flowId, response: new SoftAuthenticator().register(o2.body.options, { origin: ORIGIN }) });
  assert.equal(d2.status, 201, JSON.stringify(d2.body));
});

test('テナント管理者が出した回復リンク: 発行の後に対象・発行者・テナントの条件が外れたら使えない（理由は出さず、失効させて監査ログに残す）', async () => {
  const cases = [
    ['対象がほかのテナントに参加した', 'target_other_tenant',
      async ({ target }) => { assert.equal((await target.client.post(`/api/invites/${(await makeInvite(env, tenantB)).token}/accept`)).status, 200); }],
    ['対象がほかのテナントに申請した（承認待ち）', 'target_other_tenant',
      async ({ target }) => { assert.equal((await target.client.post(`/api/invites/${(await makeInvite(env, tenantB, { approvalMode: 'manual' })).token}/accept`)).status, 200); }],
    ['対象がテナント管理者になった', 'target_tenant_admin',
      ({ tenantId, target }) => env.su.query("INSERT INTO role_assignments (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')", [tenantId, target.userId])],
    ['対象がサーバ管理者になった', 'target_server_admin',
      ({ target }) => env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [target.userId])],
    ['対象がテナントから外れた', 'target_not_member',
      ({ tenantId, target }) => env.su.query('DELETE FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2', [tenantId, target.userId])],
    ['対象が参加禁止になった', 'target_not_active',
      ({ tenantId, target }) => env.su.query("UPDATE tenant_memberships SET status = 'banned' WHERE tenant_id = $1 AND user_id = $2", [tenantId, target.userId])],
    ['発行者がテナント管理者でなくなった', 'issuer_not_admin',
      ({ tenantId, admin }) => env.su.query("DELETE FROM role_assignments WHERE tenant_id = $1 AND user_id = $2 AND role = 'tenant_admin'", [tenantId, admin.userId])],
    ['発行者がテナントから外れた', 'issuer_not_admin',
      async ({ tenantId, admin }) => {
        await env.su.query('DELETE FROM role_assignments WHERE tenant_id = $1 AND user_id = $2', [tenantId, admin.userId]);
        await env.su.query('DELETE FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2', [tenantId, admin.userId]);
      }],
    ['発行者のアカウントが停止された', 'issuer_not_admin',
      ({ admin }) => env.su.query("UPDATE users SET status = 'disabled' WHERE id = $1", [admin.userId])],
    ['発行者が退会した', 'issuer_gone',
      ({ admin }) => env.su.query('DELETE FROM users WHERE id = $1', [admin.userId])],
    ['テナントが停止された', 'tenant_inactive',
      ({ tenantId }) => env.su.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [tenantId])],
    ['テナントが削除された', 'tenant_gone',
      ({ tenantId }) => env.su.query('DELETE FROM tenants WHERE id = $1', [tenantId])],
  ];
  for (const [label, reason, change] of cases) {
    const cast = await recoveryCast();
    const link = await issue({ userId: cast.target.userId, via: 'tenant_admin', issuerId: cast.admin.userId, tenantId: cast.tenantId });
    await change(cast);
    env.deps.limiter.reset();
    const c = env.client({ ip: '192.0.2.7' });
    assertUnavailable(await c.post('/api/auth/recovery/options', { token: link.token }), label);
    // 何も起きていない: パスキーは増えず、本人のログインもそのまま
    assert.equal(await passkeyCount(cast.target.userId), 1, label);
    assert.equal((await cast.target.client.get('/api/me')).status, 200, label);
    // リンクは失効し、監査ログに 1 件だけ残る（開き直しても増えない）
    const row = await tokenRow(link.id);
    assert.ok(row.revoked_at && !row.used_at, label);
    assertUnavailable(await c.post('/api/auth/recovery/options', { token: link.token }), `${label}（2 度目）`);
    const logged = await rejects(cast.target.userId);
    assert.equal(logged.length, 1, label);
    assert.equal(logged[0].actor_kind, 'system', label);
    assert.equal(logged[0].details.reason, reason, label);
    assert.equal(logged[0].details.recoveryId, link.id, label);
    assert.equal(logged[0].details.issuedVia, 'tenant_admin', label);
    assert.equal(logged[0].details.step, 'options', label);
    assert.ok(!JSON.stringify(logged[0].details).includes('@'), 'メールアドレスは記録しない');
  }
});

test('回復リンク: 画面を開いた後（options の後）に条件が外れても、完了（complete）で確かめ直して断る', async () => {
  const cases = [
    ['対象がほかのテナントに参加した', 'target_other_tenant',
      async ({ target }) => { assert.equal((await target.client.post(`/api/invites/${(await makeInvite(env, tenantB)).token}/accept`)).status, 200); }],
    ['発行者がテナント管理者でなくなった', 'issuer_not_admin',
      ({ tenantId, admin }) => env.su.query("DELETE FROM role_assignments WHERE tenant_id = $1 AND user_id = $2 AND role = 'tenant_admin'", [tenantId, admin.userId])],
  ];
  for (const [label, reason, change] of cases) {
    const cast = await recoveryCast();
    // 点検の手順のとおり、テナント管理者が管理画面の API で出して手元に残す
    const issued = await cast.admin.client.post(`/api/t/${cast.slug}/admin/members/${cast.target.userId}/recovery-link`);
    assert.equal(issued.status, 201, JSON.stringify(issued.body));
    const link = {
      token: issued.body.url.split('/').pop(),
      id: (await env.su.query('SELECT id FROM recovery_tokens WHERE user_id = $1', [cast.target.userId])).rows[0].id,
    };
    const c = env.client();
    const o = await c.post('/api/auth/recovery/options', { token: link.token });
    assert.equal(o.status, 200, JSON.stringify(o.body));
    await change(cast);
    const revoked = [];
    const on = (e) => revoked.push(e);
    env.deps.bus.on('sessions.revoked', on);
    const done = await c.post('/api/auth/recovery/complete', { flowId: o.body.flowId, response: new SoftAuthenticator().register(o.body.options, { origin: ORIGIN }) });
    env.deps.bus.off('sessions.revoked', on);
    assertUnavailable(done, label);
    assert.equal(c.cookie(SID), undefined, label);
    assert.equal(await passkeyCount(cast.target.userId), 1, label);
    assert.equal((await cast.target.client.get('/api/me')).status, 200, `${label}: 本人のログインはそのまま`);
    assert.deepEqual(revoked, [], label);
    const row = await tokenRow(link.id);
    assert.ok(row.revoked_at && !row.used_at, label);
    const logged = await rejects(cast.target.userId);
    assert.equal(logged.length, 1, label);
    assert.equal(logged[0].tenant_id, cast.tenantId, label);
    assert.deepEqual(logged[0].details, { recoveryId: link.id, issuedVia: 'tenant_admin', issuedBy: cast.admin.userId, reason, step: 'complete' }, label);
    const used = await env.su.query("SELECT 1 FROM audit_logs WHERE action = 'recovery.use' AND target_id = $1", [cast.target.userId]);
    assert.equal(used.rowCount, 0, label);
  }
});

test('サーバ管理者（画面）が出した回復リンク: 対象がサーバ管理者になった・発行者がサーバ管理者でなくなった後は使えない。CLI のリンクはそのまま', async () => {
  const cases = [
    ['対象がサーバ管理者になった', 'target_server_admin', ({ target }) => env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [target.userId])],
    ['発行者がサーバ管理者でなくなった', 'issuer_not_admin', ({ sa }) => env.su.query('UPDATE users SET is_server_admin = false WHERE id = $1', [sa.userId])],
    ['発行者のアカウントが停止された', 'issuer_not_admin', ({ sa }) => env.su.query("UPDATE users SET status = 'disabled' WHERE id = $1", [sa.userId])],
    ['発行者が退会した', 'issuer_gone', ({ sa }) => env.su.query('DELETE FROM users WHERE id = $1', [sa.userId])],
  ];
  for (const [label, reason, change] of cases) {
    const cast = await recoveryCast();
    cast.sa = await newUser(env, authnFactory, { tenantId: cast.tenantId, email: `rc${seq}-sa@example.com`, nickname: 'サーバ管理者' });
    await env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [cast.sa.userId]);
    const link = await issue({ userId: cast.target.userId, via: 'server_admin', issuerId: cast.sa.userId });
    await change(cast);
    env.deps.limiter.reset();
    assertUnavailable(await env.client().post('/api/auth/recovery/options', { token: link.token }), label);
    const logged = await rejects(cast.target.userId);
    assert.equal(logged.length, 1, label);
    assert.equal(logged[0].tenant_id, null, label);
    assert.equal(logged[0].details.reason, reason, label);
    assert.equal(logged[0].details.issuedVia, 'server_admin', label);
    assert.ok((await tokenRow(link.id)).revoked_at, label);
  }
  // CLI が出したリンク（発行者なし）は、対象がサーバ管理者になっても・ほかのテナントに入っても使える
  const cast = await recoveryCast();
  const link = await issue({ userId: cast.target.userId, via: 'cli' });
  await env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [cast.target.userId]);
  await cast.target.client.post(`/api/invites/${(await makeInvite(env, tenantB)).token}/accept`);
  env.deps.limiter.reset();
  const c = env.client();
  const o = await c.post('/api/auth/recovery/options', { token: link.token });
  assert.equal(o.status, 200, JSON.stringify(o.body));
  const done = await c.post('/api/auth/recovery/complete', { flowId: o.body.flowId, response: new SoftAuthenticator().register(o.body.options, { origin: ORIGIN }) });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.deepEqual(await rejects(cast.target.userId), []);
});
