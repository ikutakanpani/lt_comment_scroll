'use strict';

// 登録（招待リンク）・ログイン（パスキー）・セッション・CSRF・レート制限・招待の受け入れ（実 PostgreSQL・実 HTTP）。
// 仕様: doc/v2/03_accounts_auth.md §3〜§5・§8・§10・§13

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, makeInvite, signup, login, newUser, userIdFromOptions } = require('../helpers/flows');
const { RULES } = require('../../src/auth/rateLimit');

const ICLOUD = 'fbfc3007-154e-4ecc-8c0b-6e020557d7bd';
const SID = '__Host-ltcs_sid';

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

const authnFactory = () => new SoftAuthenticator();

test('招待リンクの確認: 使えるものはテナント名と承認方式、使えないものは理由を出さず 404', async () => {
  const c = env.client();
  const ok = await makeInvite(env, tenantA, { approvalMode: 'manual', label: '12 月 LT' });
  const r = await c.get(`/api/invites/${ok.token}`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { kind: 'member', tenant: { slug: 'demo', name: 'Demo' }, approval: 'manual', loggedIn: false, membership: null, account: null });
  assert.equal(ok.url, `${ORIGIN}/invite/${ok.token}`);

  const revoked = await makeInvite(env, tenantA);
  await env.su.query('UPDATE invites SET revoked_at = now() WHERE id = $1', [revoked.invite.id]);
  const expired = await makeInvite(env, tenantA);
  await env.su.query("UPDATE invites SET expires_at = now() - interval '1 second' WHERE id = $1", [expired.invite.id]);
  const used = await makeInvite(env, tenantA, { maxUses: 1 });
  await env.su.query('UPDATE invites SET use_count = 1 WHERE id = $1', [used.invite.id]);
  const susp = await seedTenant(env, 'susp', 'Suspended');
  const suspInv = await makeInvite(env, susp);
  await env.su.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [susp]);
  for (const token of [revoked.token, expired.token, used.token, suspInv.token, 'x'.repeat(43), 'short']) {
    const res = await c.get(`/api/invites/${token}`);
    assert.equal(res.status, 404, token);
    assert.deepEqual(res.body, { error: { code: 'NOT_FOUND', message: 'このリンクは使えません' } });
  }
});

test('自動承認の招待で登録: アカウント・パスキー・所属（有効）・セッション・監査ログ', async () => {
  const { token, invite } = await makeInvite(env, tenantA, { approvalMode: 'auto', maxUses: 5 });
  const c = env.client();
  const authn = new SoftAuthenticator({ aaguid: ICLOUD, backupEligible: true, backedUp: true });

  const o = await c.post('/api/auth/signup/options', { invite: token, email: ' Hanako@Example.COM ', nickname: ' はなこ ', acceptTerms: true });
  assert.equal(o.status, 200);
  assert.equal(o.body.options.rp.id, 'lt.example.test');
  assert.equal(o.body.options.user.name, 'hanako@example.com');
  assert.equal(o.body.options.user.displayName, 'はなこ');
  assert.equal(o.body.options.authenticatorSelection.residentKey, 'required');
  assert.equal(o.body.options.authenticatorSelection.userVerification, 'required');
  assert.deepEqual(o.body.options.pubKeyCredParams.map((p) => p.alg), [-7, -8, -257]);
  // options だけでは使用回数を数えない
  assert.equal((await env.su.query('SELECT use_count FROM invites WHERE id = $1', [invite.id])).rows[0].use_count, 0);

  const response = authn.register(o.body.options, { origin: ORIGIN });
  const res = await c.post('/api/auth/signup/complete', { flowId: o.body.flowId, response });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.deepEqual(res.body, { next: '/t/demo', membership: { tenant: { slug: 'demo', name: 'Demo' }, status: 'active' } });
  const sc = res.setCookies.find((s) => s.startsWith(`${SID}=`));
  assert.match(sc, /^__Host-ltcs_sid=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=7776000; Secure; HttpOnly; SameSite=Lax$/);

  const userId = userIdFromOptions(o.body.options);
  const u = (await env.su.query('SELECT * FROM users WHERE id = $1', [userId])).rows[0];
  assert.equal(u.email, 'hanako@example.com');
  assert.equal(u.nickname, 'はなこ');
  assert.ok(u.terms_accepted_at);
  assert.equal(u.last_tenant_id, tenantA);
  const pk = (await env.su.query('SELECT * FROM passkeys WHERE user_id = $1', [userId])).rows;
  assert.equal(pk.length, 1);
  assert.equal(pk[0].label, 'iCloud キーチェーン');
  assert.equal(pk[0].backup_eligible, true);
  assert.equal(pk[0].backed_up, true);
  const m = (await env.su.query('SELECT status, invite_id, decided_at FROM tenant_memberships WHERE user_id = $1', [userId])).rows;
  assert.deepEqual(m.map((x) => [x.status, x.invite_id]), [['active', invite.id]]);
  assert.ok(m[0].decided_at);
  assert.equal((await env.su.query('SELECT use_count FROM invites WHERE id = $1', [invite.id])).rows[0].use_count, 1);
  const s = (await env.su.query('SELECT auth_method, ip, user_agent FROM sessions WHERE user_id = $1', [userId])).rows;
  assert.equal(s.length, 1);
  assert.equal(s[0].auth_method, 'passkey');
  const audit = (await env.su.query('SELECT action, tenant_id FROM audit_logs WHERE actor_id = $1 ORDER BY id', [userId])).rows;
  assert.deepEqual(audit.map((a) => a.action), ['user.signup', 'member.join']);
  assert.ok(audit.every((a) => a.tenant_id === tenantA));
  // 監査ログにメールアドレスを載せない
  const raw = JSON.stringify((await env.su.query('SELECT * FROM audit_logs WHERE actor_id = $1', [userId])).rows);
  assert.ok(!raw.includes('hanako@example.com'));

  const me = await c.get('/api/me');
  assert.equal(me.status, 200);
  assert.equal(me.body.user.id, userId);
  assert.equal(me.body.user.emailVerified, false);
  assert.equal(me.body.memberships[0].status, 'active');
  assert.equal(me.body.lastTenant, 'demo');
  assert.equal(me.body.passkeyCount, 1);
  assert.equal(me.body.suggestSecondPasskey, true);
});

test('承認制の招待で登録すると申請中になり、行き先はポータル', async () => {
  const { token } = await makeInvite(env, tenantA, { approvalMode: 'manual' });
  const c = env.client();
  const { userId, res } = await signup(c, authnFactory(), { token, email: 'pending@example.com', nickname: '申請者' });
  assert.equal(res.status, 201);
  assert.equal(res.body.next, '/portal');
  assert.equal(res.body.membership.status, 'pending');
  const m = (await env.su.query('SELECT status, decided_at FROM tenant_memberships WHERE user_id = $1', [userId])).rows[0];
  assert.equal(m.status, 'pending');
  assert.equal(m.decided_at, null);
  const audit = (await env.su.query('SELECT action FROM audit_logs WHERE actor_id = $1 ORDER BY id', [userId])).rows;
  assert.deepEqual(audit.map((a) => a.action), ['user.signup', 'member.request']);
});

test('登録の入力の誤りは項目ごとに返す・使えない招待は 404', async () => {
  const { token } = await makeInvite(env, tenantA);
  const c = env.client();
  const bad = await c.post('/api/auth/signup/options', { invite: token, email: 'not-an-email', nickname: 'x'.repeat(33) });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'VALIDATION_ERROR');
  assert.deepEqual(Object.keys(bad.body.error.details).sort(), ['acceptTerms', 'email', 'nickname']);
  const nf = await c.post('/api/auth/signup/options', { invite: 'y'.repeat(43), email: 'a@example.com', nickname: 'a', acceptTerms: true });
  assert.equal(nf.status, 404);
});

test('使用回数の上限: 途中で使い切られたら、完了の時点で断る（アカウントも作らない）', async () => {
  const { token, invite } = await makeInvite(env, tenantA, { maxUses: 1 });
  const c1 = env.client();
  const c2 = env.client();
  const a1 = authnFactory();
  const a2 = authnFactory();
  const o1 = await c1.post('/api/auth/signup/options', { invite: token, email: 'first@example.com', nickname: '一人目', acceptTerms: true });
  const o2 = await c2.post('/api/auth/signup/options', { invite: token, email: 'second@example.com', nickname: '二人目', acceptTerms: true });
  assert.equal(o1.status, 200);
  assert.equal(o2.status, 200);
  const r1 = await c1.post('/api/auth/signup/complete', { flowId: o1.body.flowId, response: a1.register(o1.body.options, { origin: ORIGIN }) });
  assert.equal(r1.status, 201);
  const r2 = await c2.post('/api/auth/signup/complete', { flowId: o2.body.flowId, response: a2.register(o2.body.options, { origin: ORIGIN }) });
  assert.equal(r2.status, 404);
  assert.equal((await env.su.query('SELECT count(*)::int AS n FROM users WHERE id = $1', [userIdFromOptions(o2.body.options)])).rows[0].n, 0);
  assert.equal((await env.su.query('SELECT use_count FROM invites WHERE id = $1', [invite.id])).rows[0].use_count, 1);
  assert.equal(r2.setCookies.length, 0);
});

test('登録の完了: 同じ flow は 2 度使えない・UV が無い応答は断る', async () => {
  const { token } = await makeInvite(env, tenantA);
  const c = env.client();
  const authn = authnFactory();
  const o = await c.post('/api/auth/signup/options', { invite: token, email: 'uv@example.com', nickname: 'UV', acceptTerms: true });
  const noUv = await c.post('/api/auth/signup/complete', { flowId: o.body.flowId, response: authn.register(o.body.options, { origin: ORIGIN, uv: false }) });
  assert.equal(noUv.status, 400);
  assert.equal(noUv.body.error.details.passkey, 'invalid');
  // 失敗した flow は消えている（同じチャレンジを使い回せない）
  const again = await c.post('/api/auth/signup/complete', { flowId: o.body.flowId, response: authn.register(o.body.options, { origin: ORIGIN }) });
  assert.equal(again.status, 400);
  assert.equal(again.body.error.details.flowId, 'expired');
  assert.equal((await env.su.query("SELECT count(*)::int AS n FROM users WHERE email = 'uv@example.com'")).rows[0].n, 0);
  // origin 違い（別のサイトで作ったパスキー）も断る
  const o2 = await c.post('/api/auth/signup/options', { invite: token, email: 'uv@example.com', nickname: 'UV', acceptTerms: true });
  const evil = await c.post('/api/auth/signup/complete', { flowId: o2.body.flowId, response: authn.register(o2.body.options, { origin: 'https://evil.example' }) });
  assert.equal(evil.status, 400);
});

test('パスキーでログイン: 新しいトークン・古いトークンは失効・行き先・監査ログ', async () => {
  const { client, authn, userId } = await newUser(env, authnFactory, { tenantId: tenantA, email: 'login@example.com', nickname: 'ログイン' });
  const before = client.cookie(SID);
  const r = await login(client, authn);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.next, '/t/demo'); // 有効な所属が 1 つ
  const after = client.cookie(SID);
  assert.ok(after && after !== before);
  // 古いトークンは使えない
  const old = env.client();
  old.jar.set(SID, before);
  assert.equal((await old.get('/api/me')).status, 401);
  assert.equal((await client.get('/api/me')).status, 200);
  // 安全な returnTo は使い、危ないものは捨てる
  assert.equal((await login(client, authn, { returnTo: '/t/demo/abc' })).body.next, '/t/demo/abc');
  assert.equal((await login(client, authn, { returnTo: '//evil.example/x' })).body.next, '/t/demo');
  assert.equal((await login(client, authn, { returnTo: 'https://evil.example/' })).body.next, '/t/demo');
  // 「..」「.」をたどると「//」で始まるもの（外のサイトになる）も捨てる（2026-12-01 の点検）
  for (const bad of ['/..//evil.example', '/.//evil.example', '/a/..//evil.example', '/%2e%2e//evil.example']) {
    assert.equal((await login(client, authn, { returnTo: bad })).body.next, '/t/demo', bad);
  }
  // 招待の「ログインして参加」: ログインの後は招待画面へ戻る（[03] §3.3）。回復・ゲストのリンクへは戻さない
  assert.equal((await login(client, authn, { returnTo: '/invite/abc' })).body.next, '/invite/abc');
  assert.equal((await login(client, authn, { returnTo: '/recover/abc' })).body.next, '/t/demo');
  const pk = (await env.su.query('SELECT sign_count, last_used_at FROM passkeys WHERE user_id = $1', [userId])).rows[0];
  assert.equal(Number(pk.sign_count), 10);
  assert.ok(pk.last_used_at);
  const actions = (await env.su.query("SELECT count(*)::int AS n FROM audit_logs WHERE actor_id = $1 AND action = 'auth.login'", [userId])).rows[0].n;
  assert.equal(actions, 10);
  // 2 つのテナントに所属したらポータルへ
  const inv = await makeInvite(env, tenantB);
  assert.equal((await client.post(`/api/invites/${inv.token}/accept`)).status, 200);
  assert.equal((await login(client, authn)).body.next, '/portal');
});

test('ログインの失敗: 未登録・origin 違い・UV なし・flow の使い回し・userHandle の食い違い', async () => {
  const { client, authn } = await newUser(env, authnFactory, { tenantId: tenantA, email: 'fail@example.com', nickname: '失敗' });
  const stranger = new SoftAuthenticator();
  const other = await newUser(env, authnFactory, { tenantId: tenantA, email: 'other@example.com', nickname: '他人' });

  // 未登録のパスキー（別の認証器で作った鍵）
  const o0 = await client.post('/api/auth/passkey/options', {});
  stranger.register({ rp: { id: 'lt.example.test' }, user: { id: Buffer.alloc(16).toString('base64url') }, challenge: 'x' }, { origin: ORIGIN });
  const unknown = await client.post('/api/auth/passkey/verify', { flowId: o0.body.flowId, response: stranger.login(o0.body.options, { origin: ORIGIN }) });
  assert.equal(unknown.status, 401);

  const o1 = await client.post('/api/auth/passkey/options', {});
  assert.equal(o1.body.options.userVerification, 'required');
  assert.deepEqual(o1.body.options.allowCredentials, []);
  const badOrigin = await client.post('/api/auth/passkey/verify', { flowId: o1.body.flowId, response: authn.login(o1.body.options, { origin: 'https://evil.example' }) });
  assert.equal(badOrigin.status, 401);
  // 失敗しても flow は消える
  const replay = await client.post('/api/auth/passkey/verify', { flowId: o1.body.flowId, response: authn.login(o1.body.options, { origin: ORIGIN }) });
  assert.equal(replay.status, 400);

  const o2 = await client.post('/api/auth/passkey/options', {});
  assert.equal((await client.post('/api/auth/passkey/verify', { flowId: o2.body.flowId, response: authn.login(o2.body.options, { origin: ORIGIN, uv: false }) })).status, 401);

  // 自分のパスキーで、他人の userHandle を名乗る
  const o3 = await client.post('/api/auth/passkey/options', {});
  const forged = authn.login(o3.body.options, { origin: ORIGIN, userHandle: Buffer.from(other.userId.replace(/-/g, ''), 'hex').toString('base64url') });
  assert.equal((await client.post('/api/auth/passkey/verify', { flowId: o3.body.flowId, response: forged })).status, 401);

  // 別の flow のチャレンジに署名したもの
  const o4 = await client.post('/api/auth/passkey/options', {});
  const o5 = await client.post('/api/auth/passkey/options', {});
  assert.equal((await client.post('/api/auth/passkey/verify', { flowId: o4.body.flowId, response: authn.login(o5.body.options, { origin: ORIGIN }) })).status, 401);

  // 形の壊れた要求
  const o6 = await client.post('/api/auth/passkey/options', {});
  assert.equal((await client.post('/api/auth/passkey/verify', { flowId: o6.body.flowId, response: { id: 'x' } })).status, 401);
  assert.equal((await client.post('/api/auth/passkey/verify', { flowId: 'not-a-uuid', response: {} })).status, 400);
});

test('署名回数: 前回以下なら拒否して記録（複製の疑い）・同期型の 0 のままは通す', async () => {
  const { client, authn, userId } = await newUser(env, authnFactory, { tenantId: tenantA, email: 'clone@example.com', nickname: '複製' });
  assert.equal((await login(client, authn, { signCount: 10 })).status, 200);
  const r = await login(client, authn, { signCount: 10 });
  assert.equal(r.status, 401);
  const r2 = await login(client, authn, { signCount: 5 });
  assert.equal(r2.status, 401);
  const audit = (await env.su.query("SELECT details FROM audit_logs WHERE actor_id = $1 AND action = 'passkey.counter_regressed' ORDER BY id", [userId])).rows;
  assert.deepEqual(audit.map((a) => [a.details.stored, a.details.received]), [[10, 10], [10, 5]]);
  assert.equal((await login(client, authn, { signCount: 11 })).status, 200);

  // 同期型（回数を使わない）: 0 のままで何度でも
  const synced = await newUser(env, () => new SoftAuthenticator({ backupEligible: true, backedUp: true }), { tenantId: tenantA, email: 'sync@example.com', nickname: '同期' });
  for (let i = 0; i < 3; i += 1) assert.equal((await login(synced.client, synced.authn, { signCount: 0 })).status, 200);
});

test('停止中のアカウントはログインできず、既存のセッションも使えない', async () => {
  const { client, authn, userId } = await newUser(env, authnFactory, { tenantId: tenantA, email: 'disabled@example.com', nickname: '停止' });
  await env.su.query("UPDATE users SET status = 'disabled' WHERE id = $1", [userId]);
  assert.equal((await client.get('/api/me')).status, 401);
  const r = await login(client, authn);
  assert.equal(r.status, 403);
  assert.equal(r.body.error.message, 'このアカウントは停止されています');
});

test('ログアウト: Cookie を消し、セッションを失効・記録・通知', async () => {
  const { client, userId } = await newUser(env, authnFactory, { tenantId: tenantA, email: 'logout@example.com', nickname: 'ログアウト' });
  const token = client.cookie(SID);
  const seen = [];
  const onRevoked = (e) => seen.push(e);
  env.deps.bus.on('sessions.revoked', onRevoked);
  const r = await client.post('/api/auth/logout');
  env.deps.bus.off('sessions.revoked', onRevoked);
  assert.equal(r.status, 200);
  assert.match(r.setCookies[0], /^__Host-ltcs_sid=; Path=\/; Max-Age=0;/);
  assert.equal(client.cookie(SID), undefined);
  const again = env.client();
  again.jar.set(SID, token);
  assert.equal((await again.get('/api/me')).status, 401);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].userId, userId);
  assert.equal((await env.su.query("SELECT count(*)::int AS n FROM audit_logs WHERE actor_id = $1 AND action = 'auth.logout'", [userId])).rows[0].n, 1);
  // ログインしていなくても成功（何度押してもよい）
  assert.equal((await env.client().post('/api/auth/logout')).status, 200);
});

test('セッションの期限: 無操作 30 日・最長 90 日・最終利用の更新は 5 分に 1 回', async () => {
  const { client, userId } = await newUser(env, authnFactory, { tenantId: tenantA, email: 'expiry@example.com', nickname: '期限' });
  const row = async () => (await env.su.query(
    'SELECT last_seen_at, expires_at, created_at FROM sessions WHERE user_id = $1 AND revoked_at IS NULL', [userId],
  )).rows[0];
  const first = await row();
  // 5 分以内は更新しない
  await client.get('/api/me');
  assert.deepEqual((await row()).last_seen_at, first.last_seen_at);
  // 古くなったら更新し、期限を延ばす（ただし作成から 90 日まで）
  await env.su.query(
    `UPDATE sessions SET created_at = now() - interval '89 days 23 hours', last_seen_at = now() - interval '10 minutes',
            expires_at = now() + interval '1 day' WHERE user_id = $1`, [userId],
  );
  assert.equal((await client.get('/api/me')).status, 200);
  const touched = await row();
  assert.ok(touched.last_seen_at > first.last_seen_at);
  const cap = new Date(touched.created_at).getTime() + 90 * 86400_000;
  assert.ok(Math.abs(new Date(touched.expires_at).getTime() - cap) < 1000);
  // 期限を過ぎたら 401
  await env.su.query("UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = $1", [userId]);
  assert.equal((await client.get('/api/me')).status, 401);
});

test('CSRF: 独自ヘッダ・JSON・自オリジンが揃わない状態変更は 403（機器向けは対象外）', async () => {
  const c = env.client();
  const ok = await c.post('/api/auth/passkey/options', {});
  assert.equal(ok.status, 200);
  const noHeader = await c.post('/api/auth/passkey/options', {}, { csrf: false, headers: { origin: ORIGIN } });
  assert.equal(noHeader.status, 403);
  const foreign = await c.post('/api/auth/passkey/options', {}, { headers: { origin: 'https://evil.example' } });
  assert.equal(foreign.status, 403);
  const form = await c.post('/api/auth/passkey/options', undefined, { raw: 'a=1', contentType: 'application/x-www-form-urlencoded' });
  assert.equal(form.status, 403);
  const text = await c.post('/api/auth/passkey/options', undefined, { raw: '{}', contentType: 'text/plain' });
  assert.equal(text.status, 403);
  // Origin が無いときは Sec-Fetch-Site で判断
  const noOrigin = env.client({ origin: null });
  assert.equal((await noOrigin.post('/api/auth/passkey/options', {})).status, 403);
  assert.equal((await noOrigin.post('/api/auth/passkey/options', {}, { headers: { 'sec-fetch-site': 'same-origin' } })).status, 200);
  assert.equal((await noOrigin.post('/api/auth/passkey/options', {}, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  // 機器向けのパスは CSRF の対象外（キーが無いので 403 になるが、CSRF の拒否ではない）
  const kiosk = await c.post('/api/kiosk/resolve', undefined, { csrf: false, raw: 'x', contentType: 'text/plain' });
  assert.equal(kiosk.status, 403);
  assert.doesNotMatch(kiosk.body.error.message, /X-LTCS|Content-Type|別のサイト/);
  // GET は対象外
  assert.equal((await c.get('/api/me')).status, 401);
  // 壊れた JSON
  const broken = await c.post('/api/auth/passkey/options', undefined, { raw: '{bad' });
  assert.equal(broken.status, 400);
});

test('レート制限: ログイン・招待の確認（IP ごと。会場の Wi-Fi を見込んで 300 回/分）', async () => {
  const a = env.client({ ip: '198.51.100.7' });
  const b = env.client({ ip: '198.51.100.8' });
  assert.equal(RULES.login.limit, 300);
  assert.equal(RULES.linkCheck.limit, 300);
  for (let i = 0; i < RULES.login.limit; i += 1) assert.equal((await a.post('/api/auth/passkey/options', {})).status, 200);
  const over = await a.post('/api/auth/passkey/options', {});
  assert.equal(over.status, 429);
  assert.equal(over.body.error.code, 'RATE_LIMITED');
  assert.ok(Number(over.headers.get('retry-after')) > 0);
  assert.equal((await b.post('/api/auth/passkey/options', {})).status, 200);

  for (let i = 0; i < RULES.linkCheck.limit; i += 1) assert.equal((await a.get(`/api/invites/${'z'.repeat(43)}`)).status, 404);
  assert.equal((await a.get(`/api/invites/${'z'.repeat(43)}`)).status, 429);
});

test('ログイン済みの人が招待を受ける: 自動・承認制・すでにメンバー・却下からの再申請・参加禁止', async () => {
  const { client, userId } = await newUser(env, authnFactory, { tenantId: tenantA, email: 'accept@example.com', nickname: '受ける' });
  const manual = await makeInvite(env, tenantB, { approvalMode: 'manual' });
  // 確認の画面では、ログイン中であることとテナントでの状態を返す
  const info = await client.get(`/api/invites/${manual.token}`);
  assert.equal(info.body.loggedIn, true);
  assert.equal(info.body.membership, null);
  // ログイン中のアカウント（共用の端末で別の人のまま参加しないよう、画面に出す。本人のニックネームだけ）
  assert.deepEqual(info.body.account, { nickname: '受ける' });
  const r = await client.post(`/api/invites/${manual.token}/accept`);
  assert.deepEqual(r.body, { status: 'pending', tenant: { slug: 'other', name: 'Other' }, next: '/portal' });
  // もう一度押しても数えない
  const r2 = await client.post(`/api/invites/${manual.token}/accept`);
  assert.equal(r2.body.status, 'pending');
  assert.equal((await env.su.query('SELECT use_count FROM invites WHERE id = $1', [manual.invite.id])).rows[0].use_count, 1);
  // 却下 → 別のリンクから申請し直せる（自動承認なら有効）
  await env.su.query("UPDATE tenant_memberships SET status = 'rejected' WHERE tenant_id = $1 AND user_id = $2", [tenantB, userId]);
  const auto = await makeInvite(env, tenantB, { approvalMode: 'auto' });
  const r3 = await client.post(`/api/invites/${auto.token}/accept`);
  assert.deepEqual(r3.body, { status: 'active', tenant: { slug: 'other', name: 'Other' }, next: '/t/other' });
  assert.equal((await env.su.query('SELECT last_tenant_id FROM users WHERE id = $1', [userId])).rows[0].last_tenant_id, tenantB);
  // すでに有効なメンバー
  const r4 = await client.post(`/api/invites/${auto.token}/accept`);
  assert.equal(r4.body.status, 'active');
  assert.equal((await env.su.query('SELECT use_count FROM invites WHERE id = $1', [auto.invite.id])).rows[0].use_count, 1);
  // 参加禁止は再申請できない
  await env.su.query("UPDATE tenant_memberships SET status = 'banned' WHERE tenant_id = $1 AND user_id = $2", [tenantB, userId]);
  const r5 = await client.post(`/api/invites/${(await makeInvite(env, tenantB)).token}/accept`);
  assert.equal(r5.status, 403);
  // ログインしていなければ 401
  assert.equal((await env.client().post(`/api/invites/${auto.token}/accept`)).status, 401);
});

test('知らない API は JSON の 404', async () => {
  const r = await env.client().get('/api/nope');
  assert.equal(r.status, 404);
  assert.equal(r.body.error.code, 'NOT_FOUND');
});
