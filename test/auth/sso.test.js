'use strict';

// 外部 SSO（Google・GitHub）。仕様: doc/v2/03_accounts_auth.md §3.2・§4・§8・§9・§11、05 §4.5、06 §2.1
//   偽の IdP（helpers/fake-idp.js）で、登録・ログイン・連携・解除・本人確認と、結び付けの Cookie・state・nonce・PKCE・
//   client secret を確かめる。Apple は実装しない（有料のため。03 §9）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser, makeInvite } = require('../helpers/flows');
const { createGuestLink } = require('../../src/auth/guests');
const { startFakeIdp } = require('../helpers/fake-idp');
const { issueRecoveryLink } = require('../../src/auth/recovery');
const { withSystem } = require('../../src/db/context');

const CLIENTS = {
  google: { clientId: 'google-client.apps.example', clientSecret: 'google-secret-123' },
  github: { clientId: 'Iv1.github-client', clientSecret: 'github-secret-456' },
};
const SSO = '__Host-ltcs_sso';

let idp;
let env;
let tA;
let sa;
let member;
let googleOnly; // Google で登録した人（パスキーなし）

const authnFactory = () => new SoftAuthenticator();
const one = async (text, params) => (await env.su.query(text, params)).rows[0];
const loc = (r) => r.headers.get('location');
/** 本人確認から 1 時間たった状態にする */
const staleAuth = (userId) => env.su.query("UPDATE sessions SET authed_at = now() - interval '1 hour' WHERE user_id = $1", [userId]);
/** いまのセッションでパスキーを足す（本人確認から 10 分以内のセッションで。03 §11） */
async function addPasskey(client, authn) {
  const o = await client.post('/api/me/passkeys/options');
  assert.equal(o.status, 200, JSON.stringify(o.body));
  const r = await client.post('/api/me/passkeys', { flowId: o.body.flowId, response: authn.register(o.body.options, { origin: ORIGIN }), label: '' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.passkey;
}
/** パスキーで本人確認を試みる（結果をそのまま返す） */
async function tryReauth(client, authn) {
  const o = await client.post('/api/auth/reauth/options', {});
  if (o.status !== 200) return o;
  return client.post('/api/auth/reauth/verify', { flowId: o.body.flowId, response: authn.login(o.body.options, { origin: ORIGIN }) });
}

/** パスキーで本人確認する（03 §11） */
async function reauth(u) {
  const o = await u.client.post('/api/auth/reauth/options', {});
  assert.equal(o.status, 200, JSON.stringify(o.body));
  const response = u.authn.login(o.body.options, { origin: ORIGIN });
  const v = await u.client.post('/api/auth/reauth/verify', { flowId: o.body.flowId, response });
  assert.equal(v.status, 200, JSON.stringify(v.body));
}

/**
 * IdP でログインして戻る: start → 偽の IdP がコードを作る → 戻り（GET の query）。
 * @returns {Promise<{res: object, url: URL}>} 戻りの応答と、IdP への認可の要求
 */
async function viaIdp(client, kind, body, profile, { mutate } = {}) {
  const s = await client.post(`/api/auth/sso/${kind}/start`, body);
  assert.equal(s.status, 200, JSON.stringify(s.body));
  const { code, state, url, iss } = idp.issueCode(kind, s.body.url, profile);
  const params = { code, state };
  if (iss) params.iss = iss; // GitHub は戻りに iss（RFC 9207）を付ける
  if (mutate) mutate(params);
  return { res: await client.get(`/auth/sso/${kind}/callback?${new URLSearchParams(params)}`), url };
}

test.before(async () => {
  idp = await startFakeIdp(CLIENTS);
  env = await startTestApp({ ssoOverrides: idp.overrides });
  tA = await seedTenant(env, 'demo', 'Demo');
  sa = await newUser(env, authnFactory, { tenantId: tA, email: 'sa@example.com', nickname: 'サーバ管理者' });
  await env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [sa.userId]);
  member = await newUser(env, authnFactory, { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
});
test.after(async () => {
  await env?.stop();
  await idp?.close();
});

test('サーバ管理: 2 社（Google・GitHub）の設定。秘密は返さない・変更には本人確認。Apple は無い', async () => {
  let r = await sa.client.get('/api/sys/idps');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.idps.map((x) => [x.kind, x.configured, x.redirectUri]), [
    ['google', false, `${ORIGIN}/auth/sso/google/callback`],
    ['github', false, `${ORIGIN}/auth/sso/github/callback`],
  ]);
  assert.equal((await member.client.get('/api/sys/idps')).status, 403);
  // 本人確認から 10 分を過ぎていたら断る → パスキーで確かめ直す
  await staleAuth(sa.userId);
  const body = { clientId: CLIENTS.google.clientId, clientSecret: CLIENTS.google.clientSecret, enabled: true, allowSignup: true };
  r = await sa.client.put('/api/sys/idps/google', body);
  assert.equal(r.status, 403);
  assert.equal(r.body.error.code, 'REAUTH_REQUIRED');
  await reauth(sa);
  r = await sa.client.put('/api/sys/idps/google', body);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.idp.configured, true);
  assert.ok(!JSON.stringify(r.body).includes(CLIENTS.google.clientSecret), '秘密は返さない');
  const row = await one("SELECT client_secret_enc FROM identity_providers WHERE kind = 'google'");
  assert.ok(!row.client_secret_enc.toString('latin1').includes(CLIENTS.google.clientSecret), '暗号化して保存');
  // 初めての設定で秘密が無い・形の誤り
  r = await sa.client.put('/api/sys/idps/github', { clientId: CLIENTS.github.clientId, enabled: true, allowSignup: true });
  assert.equal(r.status, 400);
  assert.ok(r.body.error.details.clientSecret);
  r = await sa.client.put('/api/sys/idps/github', { ...CLIENTS.github, enabled: true, allowSignup: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await sa.client.put('/api/sys/idps/github', { ...CLIENTS.github, clientSecret: 'has space', enabled: true, allowSignup: false });
  assert.equal(r.status, 400);
  assert.ok(r.body.error.details.clientSecret);
  // Apple は実装しない（有料のため。03 §9）: 設定も始めることもできない
  r = await sa.client.put('/api/sys/idps/apple', { clientId: 'com.example.lt.web', clientSecret: 'x', enabled: true, allowSignup: true });
  assert.equal(r.status, 404);
  assert.equal((await env.client().post('/api/auth/sso/apple/start', { intent: 'login' })).status, 404);
  // 秘密を省いた変更は、今の秘密のまま（後のログインが通ることで確かめる）
  r = await sa.client.put('/api/sys/idps/google', { clientId: CLIENTS.google.clientId, enabled: true, allowSignup: true });
  assert.equal(r.status, 200);
  // 画面のボタン用（ログイン不要）
  r = await env.client().get('/api/auth/sso/providers');
  assert.deepEqual(r.body.providers.map((p) => [p.kind, p.name, p.signup]), [['google', 'Google', true], ['github', 'GitHub', false]]);
  const a = await env.su.query("SELECT action FROM audit_logs WHERE action LIKE 'sys.idp.%' ORDER BY id");
  assert.deepEqual([...new Set(a.rows.map((x) => x.action))], ['sys.idp.create', 'sys.idp.update']);
});

test('Google: 招待から登録（初期値を確かめて作る・IdP で確認済みのメール）→ 別の端末でログイン', async () => {
  const { token } = await makeInvite(env, tA);
  const c = env.client();
  const profile = { sub: 'g-1001', email: 'Taro@Gmail.com', name: '山田 太郎' };
  const { res, url } = await viaIdp(c, 'google', { intent: 'signup', invite: token }, profile);
  // 認可の要求: PKCE（S256）・nonce・state・選ばせる・戻り先
  const q = url.searchParams;
  assert.equal(q.get('response_type'), 'code');
  assert.equal(q.get('scope'), 'openid email profile');
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.ok(q.get('nonce') && q.get('state'));
  assert.equal(q.get('prompt'), 'select_account');
  assert.equal(q.get('redirect_uri'), `${ORIGIN}/auth/sso/google/callback`);
  assert.equal(res.status, 303);
  assert.equal(loc(res), `/invite/${token}?sso=signup&idp=google`);
  // 招待の画面が読む初期値
  const pre = await c.get('/api/auth/sso/signup');
  assert.deepEqual(pre.body, { provider: { kind: 'google', name: 'Google' }, email: 'Taro@Gmail.com', emailVerified: true, nickname: '山田 太郎' });
  // 入力の誤りでは途中状態を消さない
  let r = await c.post('/api/auth/sso/signup/complete', { email: 'taro@gmail.com', nickname: '山田 太郎' });
  assert.equal(r.status, 400);
  r = await c.post('/api/auth/sso/signup/complete', { email: 'Taro@gmail.com', nickname: '山田 太郎', acceptTerms: true });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.next, '/t/demo');
  const me = await c.get('/api/me');
  assert.equal(me.body.user.email, 'taro@gmail.com');
  assert.equal(me.body.user.emailIdpVerified, true, 'IdP が確認済みと返したメールをそのまま使った');
  assert.equal(me.body.passkeyCount, 0);
  assert.equal(me.body.identityCount, 1);
  assert.equal(me.body.suggestSecondPasskey, true, 'ログイン方法が 1 つだけ');
  assert.equal((await c.get('/api/auth/sso/signup')).status, 404, '使った途中状態は残さない');
  // 別の端末で Google ログイン
  const c2 = env.client();
  const login = await viaIdp(c2, 'google', { intent: 'login' }, profile);
  assert.equal(login.res.status, 303);
  assert.equal(loc(login.res), '/t/demo');
  assert.equal((await c2.get('/api/me')).body.user.nickname, '山田 太郎');
  const s = await one("SELECT auth_method FROM sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1", [me.body.user.id]);
  assert.equal(s.auth_method, 'oidc');
  const ids = await c2.get('/api/me/identities');
  assert.deepEqual(ids.body.providers.map((p) => [p.kind, !!p.linked]), [['google', true], ['github', false]]);
  googleOnly = { client: c2, userId: me.body.user.id, profile };
});

test('ログインの守り: 未連携・停止中・結び付けの Cookie が無い・使い回し・ほかのブラウザ・state と nonce の誤り・取りやめ', async () => {
  // 未連携の IdP 利用者
  let r = (await viaIdp(env.client(), 'github', { intent: 'login' }, { sub: '777', emails: [] })).res;
  assert.equal(loc(r), '/login?sso=unlinked&idp=github');
  // 結び付けの Cookie が無い（ほかのブラウザで始めた流れを踏まされた）
  const attacker = env.client();
  const s = await attacker.post('/api/auth/sso/google/start', { intent: 'login' });
  const { code, state } = idp.issueCode('google', s.body.url, googleOnly.profile);
  const victim = env.client();
  r = await victim.get(`/auth/sso/google/callback?code=${code}&state=${state}`);
  assert.equal(loc(r), '/login?sso=expired&idp=google');
  assert.equal(victim.cookie('__Host-ltcs_sid'), undefined, 'ログインさせない');
  // 正しいブラウザでも、使い回しは断る（途中状態は 1 回だけ）
  const ok = env.client();
  const first = await viaIdp(ok, 'google', { intent: 'login' }, googleOnly.profile);
  assert.equal(loc(first.res), '/t/demo');
  const again = await ok.get(`/auth/sso/google/callback?code=x&state=${first.url.searchParams.get('state')}`);
  assert.equal(loc(again), '/login?sso=expired&idp=google');
  // state の誤り・nonce の誤り・aud の誤り
  r = (await viaIdp(env.client(), 'google', { intent: 'login' }, googleOnly.profile, { mutate: (p) => { p.state = 'x'.repeat(43); } })).res;
  assert.equal(loc(r), '/login?sso=failed&idp=google');
  idp.tamper.idToken = { nonce: 'wrong-nonce' };
  r = (await viaIdp(env.client(), 'google', { intent: 'login' }, googleOnly.profile)).res;
  assert.equal(loc(r), '/login?sso=failed&idp=google');
  idp.tamper.idToken = { aud: 'someone-else' };
  r = (await viaIdp(env.client(), 'google', { intent: 'login' }, googleOnly.profile)).res;
  assert.equal(loc(r), '/login?sso=failed&idp=google');
  // IdP で取りやめた
  r = (await viaIdp(env.client(), 'google', { intent: 'login', returnTo: '/account' }, googleOnly.profile, { mutate: (p) => { p.error = 'access_denied'; delete p.code; } })).res;
  assert.equal(loc(r), '/login?sso=cancelled&idp=google');
  // 停止中のアカウント
  await env.su.query("UPDATE users SET status = 'disabled' WHERE id = $1", [googleOnly.userId]);
  r = (await viaIdp(env.client(), 'google', { intent: 'login' }, googleOnly.profile)).res;
  assert.equal(loc(r), '/login?sso=disabled&idp=google');
  await env.su.query("UPDATE users SET status = 'active' WHERE id = $1", [googleOnly.userId]);
  // 戻り先（同じオリジンのパスだけ）
  r = (await viaIdp(env.client(), 'google', { intent: 'login', returnTo: '/account' }, googleOnly.profile)).res;
  assert.equal(loc(r), '/account');
  r = (await viaIdp(env.client(), 'google', { intent: 'login', returnTo: 'https://evil.example/' }, googleOnly.profile)).res;
  assert.equal(loc(r), '/t/demo');
  // 「..」「.」をたどると「//」で始まるもの（外のサイトになる）も捨てる（2026-12-01 の点検）
  for (const bad of ['/..//evil.example', '/.//evil.example', '/a/..//evil.example', '/%2e%2e//evil.example']) {
    r = (await viaIdp(env.client(), 'google', { intent: 'login', returnTo: bad }, googleOnly.profile)).res;
    assert.equal(loc(r), '/t/demo', bad);
  }
  // 途中状態に危ない戻り先が残っていても（直す前に始めた流れ）、戻りでもう一度確かめて捨てる
  const stale = env.client();
  const started = await stale.post('/api/auth/sso/google/start', { intent: 'login', returnTo: '/account' });
  const flowIdOf = stale.cookie(SSO).split('.')[0];
  await env.su.query(`UPDATE auth_flows SET payload = jsonb_set(payload, '{returnTo}', '"//evil.example"') WHERE id = $1`, [flowIdOf]);
  const issued = idp.issueCode('google', started.body.url, googleOnly.profile);
  r = await stale.get(`/auth/sso/google/callback?${new URLSearchParams({ code: issued.code, state: issued.state })}`);
  assert.equal(loc(r), '/t/demo');
  // 新規登録に使えない IdP（GitHub）・使えない招待
  const { token } = await makeInvite(env, tA);
  assert.equal((await env.client().post('/api/auth/sso/github/start', { intent: 'signup', invite: token })).status, 403);
  assert.equal((await env.client().post('/api/auth/sso/google/start', { intent: 'signup', invite: 'x'.repeat(43) })).status, 404);
  const failed = await env.su.query("SELECT details FROM audit_logs WHERE action = 'sso.login_failed'");
  assert.ok(failed.rows.some((x) => x.details.reason === 'unlinked') && failed.rows.some((x) => x.details.reason === 'disabled'));
  assert.ok(!JSON.stringify(failed.rows).includes('@'), 'メールアドレスは記録しない');
});

test('連携（GitHub）: 本人確認が要る。ほかのアカウントの連携は断る。解除と、最後のログイン方法の守り', async () => {
  const gh = { sub: '4242', login: 'octo', name: 'Octo Cat', emails: [{ email: 'octo@example.com', primary: true, verified: true }] };
  await staleAuth(member.userId);
  let r = await member.client.post('/api/auth/sso/github/start', { intent: 'link' });
  assert.equal(r.status, 403);
  assert.equal(r.body.error.code, 'REAUTH_REQUIRED');
  await reauth(member);
  const linked = await viaIdp(member.client, 'github', { intent: 'link' }, gh);
  assert.equal(linked.url.searchParams.get('scope'), 'read:user user:email');
  assert.equal(linked.url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(loc(linked.res), '/account?sso=linked&idp=github');
  let ids = await member.client.get('/api/me/identities');
  const ghRow = ids.body.providers.find((p) => p.kind === 'github');
  assert.equal(ghRow.linked.email, 'octo@example.com');
  assert.equal(ids.body.loginMethods, 2);
  // もう一度・ほかのアカウント
  r = (await viaIdp(member.client, 'github', { intent: 'link' }, gh)).res;
  assert.equal(loc(r), '/account?sso=already&idp=github');
  r = (await viaIdp(googleOnly.client, 'github', { intent: 'link' }, gh)).res;
  assert.equal(loc(r), '/account?sso=taken&idp=github');
  // GitHub でログインできる
  r = (await viaIdp(env.client(), 'github', { intent: 'login' }, gh)).res;
  assert.equal(loc(r), '/t/demo');
  // 解除: 本人確認が要る
  await staleAuth(member.userId);
  r = await member.client.delete(`/api/me/identities/${ghRow.linked.id}`);
  assert.equal(r.status, 403);
  await reauth(member);
  r = await member.client.delete(`/api/me/identities/${ghRow.linked.id}`);
  assert.equal(r.status, 200);
  assert.equal((await member.client.get('/api/me/identities')).body.loginMethods, 1);
  // SSO だけの人は、最後の連携を解除できない
  const gIds = await googleOnly.client.get('/api/me/identities');
  r = await googleOnly.client.delete(`/api/me/identities/${gIds.body.providers.find((p) => p.kind === 'google').linked.id}`);
  assert.equal(r.status, 409);
  // パスキーが 1 つでも、連携があればそのパスキーを消せる（ログイン方法は 2 つ）
  await viaIdp(member.client, 'github', { intent: 'link' }, gh);
  const pk = await member.client.get('/api/me/passkeys');
  r = await member.client.delete(`/api/me/passkeys/${pk.body.passkeys[0].id}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = (await viaIdp(env.client(), 'github', { intent: 'login' }, gh)).res;
  assert.equal(loc(r), '/t/demo', 'パスキーを消しても GitHub でログインできる');
  const a = await env.su.query("SELECT action FROM audit_logs WHERE action IN ('sso.link', 'sso.unlink')");
  assert.deepEqual(a.rows.map((x) => x.action).sort(), ['sso.link', 'sso.link', 'sso.unlink']);
});

test('結び付けの Cookie は SameSite=Lax。戻りは GET だけ（POST は受けない）。始めたセッションをログアウトしたら連携は通らない', async () => {
  await reauth(sa);
  const s = await sa.client.post('/api/auth/sso/google/start', { intent: 'link' });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  const set = s.setCookies.find((x) => x.startsWith(`${SSO}=`));
  assert.match(set, /^__Host-ltcs_sso=[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=Lax$/);
  const { code, state } = idp.issueCode('google', s.body.url, { sub: 'g-sa-1', email: 'sa@gmail.example' });
  // 別サイトからの POST（form_post）では受けない。途中状態も使わない
  const post = await sa.client.post('/auth/sso/google/callback', undefined, {
    raw: new URLSearchParams({ code, state }).toString(), contentType: 'application/x-www-form-urlencoded', csrf: false,
    headers: { origin: 'https://accounts.google.com' },
  });
  assert.equal(post.status, 404);
  // 始めたセッションをログアウトしてから戻る（結び付けの Cookie はある）→ 連携しない
  await sa.client.post('/api/auth/logout', {});
  assert.ok(sa.client.cookie(SSO));
  const r = await sa.client.get(`/auth/sso/google/callback?code=${code}&state=${state}`);
  assert.equal(loc(r), '/account?sso=expired&idp=google');
  assert.ok(!sa.client.cookie(SSO), '使い終わった結び付けの Cookie は消す');
  await reauthLogin(sa);
  const ids = await sa.client.get('/api/me/identities');
  assert.equal(ids.body.providers.find((p) => p.kind === 'google').linked, null);
});

/** ログアウトした sa をパスキーでログインし直す */
async function reauthLogin(u) {
  const o = await u.client.post('/api/auth/passkey/options', {});
  const response = u.authn.login(o.body.options, { origin: ORIGIN });
  const v = await u.client.post('/api/auth/passkey/verify', { flowId: o.body.flowId, response });
  assert.equal(v.status, 200, JSON.stringify(v.body));
}

test('本人確認: SSO だけの人は連携済みの SSO で（intent: reauth）。違う利用者の IdP では更新しない', async () => {
  await staleAuth(googleOnly.userId);
  const o = await googleOnly.client.post('/api/auth/reauth/options', {});
  assert.equal(o.status, 409);
  assert.equal(o.body.error.code, 'NO_PASSKEY');
  let r = (await viaIdp(googleOnly.client, 'google', { intent: 'reauth', returnTo: '/account' }, { sub: 'g-other' })).res;
  assert.equal(loc(r), '/account?sso=mismatch&idp=google');
  assert.equal((await googleOnly.client.get('/api/me/identities')).body.recentlyAuthed, false);
  r = (await viaIdp(googleOnly.client, 'google', { intent: 'reauth', returnTo: '/account' }, googleOnly.profile)).res;
  assert.equal(loc(r), '/account?sso=reauthed&idp=google');
  assert.equal((await googleOnly.client.get('/api/me/identities')).body.recentlyAuthed, true);
  // 本人確認は、ログインしていなければ始められない
  assert.equal((await env.client().post('/api/auth/sso/google/start', { intent: 'reauth' })).status, 401);
});

test('サーバ管理: 連携している人がいる IdP は消せない（使わないにする）。使わない IdP では始められない', async () => {
  await reauthLogin(sa).catch(() => {});
  await reauth(sa);
  let r = await sa.client.delete('/api/sys/idps/google');
  assert.equal(r.status, 409);
  r = await sa.client.put('/api/sys/idps/google', { clientId: CLIENTS.google.clientId, enabled: false, allowSignup: true });
  assert.equal(r.status, 200);
  assert.equal((await env.client().post('/api/auth/sso/google/start', { intent: 'login' })).status, 404);
  assert.deepEqual((await env.client().get('/api/auth/sso/providers')).body.providers.map((p) => p.kind), ['github']);
  // 使わない IdP でも、連携の一覧には残る（解除できる）
  const ids = await googleOnly.client.get('/api/me/identities');
  assert.deepEqual(ids.body.providers.find((p) => p.kind === 'google').enabled, false);
  r = await sa.client.put('/api/sys/idps/google', { clientId: CLIENTS.google.clientId, enabled: true, allowSignup: true });
  assert.equal(r.status, 200);
});

// ===== パスキーの追加には本人確認が要る（2026-12-01 の点検と利用者の判断）=====
//   盗んだセッションでパスキーを足されると、そのパスキーで本人確認が通り、ログインし直せば新しいセッションにもなる
//   （SSO の連携・IdP の設定の守り＝03 §11 を抜けられ、アカウントを握り続けられる）。追加そのものに本人確認を求める。

test('パスキーの追加: 本人確認から 10 分を過ぎたセッションでは足せない（盗んだセッションで足して、本人確認・ログインに使う手口を断つ）', async () => {
  const v = await newUser(env, authnFactory, { tenantId: tA, email: 'victim@example.com', nickname: '被害者' });
  const count = async () => (await one('SELECT count(*)::int AS n FROM passkeys WHERE user_id = $1', [v.userId])).n;
  const audits = async (action) => (await one('SELECT count(*)::int AS n FROM audit_logs WHERE actor_id = $1 AND action = $2', [v.userId, action])).n;
  // 登録の直後（本人確認から 10 分以内）に始めた追加でも、登録するときに 10 分を過ぎていれば断る
  const early = await v.client.post('/api/me/passkeys/options');
  assert.equal(early.status, 200, JSON.stringify(early.body));
  await staleAuth(v.userId);
  // 盗んだセッション（同じ Cookie）で、攻撃者が自分の認証器をパスキーとして足そうとする
  const thief = env.client();
  for (const [k, val] of v.client.jar) thief.jar.set(k, val);
  const evil = new SoftAuthenticator();
  let r = await thief.post('/api/me/passkeys/options');
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.equal(r.body.error.code, 'REAUTH_REQUIRED');
  r = await thief.post('/api/me/passkeys', { flowId: early.body.flowId, response: evil.register(early.body.options, { origin: ORIGIN }), label: '' });
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.equal(r.body.error.code, 'REAUTH_REQUIRED');
  assert.equal(await count(), 1, 'パスキーは増えていない');
  assert.equal(await audits('passkey.add'), 0);
  // 攻撃者は本人確認を通せない（被害者のパスキーを持っていない）。足せていないので、ログインもできない
  r = await tryReauth(thief, evil);
  assert.equal(r.status, 401, JSON.stringify(r.body));
  assert.equal((await thief.get('/api/me/identities')).body.recentlyAuthed, false);
  r = await thief.post('/api/auth/sso/github/start', { intent: 'link' });
  assert.equal(r.status, 403);
  assert.equal(r.body.error.code, 'REAUTH_REQUIRED');
  const guest = env.client();
  const lo = await guest.post('/api/auth/passkey/options', {});
  assert.equal(lo.status, 200, JSON.stringify(lo.body));
  const lv = await guest.post('/api/auth/passkey/verify', { flowId: lo.body.flowId, response: evil.login(lo.body.options, { origin: ORIGIN }) });
  assert.equal(lv.status, 401, JSON.stringify(lv.body));
  // 本人は、前からのパスキーで確かめれば足せる。足したパスキーは、本人確認にもログインにも使える
  await reauth(v);
  const second = new SoftAuthenticator();
  await addPasskey(v.client, second);
  assert.equal(await count(), 2);
  assert.equal(await audits('passkey.add'), 1);
  await staleAuth(v.userId);
  r = await tryReauth(v.client, second);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // 別のアカウントの人のパスキーは、これまでどおり断る
  r = await tryReauth(v.client, member.authn);
  assert.equal(r.status, 401);
});

test('パスキーの追加: SSO だけの人は連携済みの SSO で確かめてから。回復の直後は、そのまま足せる', async () => {
  // Google で登録した人（パスキーなし）。10 分を過ぎたら、SSO で確かめてから足す
  const c = env.client();
  assert.equal(loc((await viaIdp(c, 'google', { intent: 'login' }, googleOnly.profile)).res), '/t/demo');
  await staleAuth(googleOnly.userId);
  let r = await c.post('/api/me/passkeys/options');
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.equal(r.body.error.code, 'REAUTH_REQUIRED');
  // パスキーが無いので、本人確認は SSO で（画面は NO_PASSKEY を受けて連携済みの SSO へ進む）
  r = await c.post('/api/auth/reauth/options', {});
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.error.code, 'NO_PASSKEY');
  r = (await viaIdp(c, 'google', { intent: 'reauth', returnTo: '/account' }, googleOnly.profile)).res;
  assert.equal(loc(r), '/account?sso=reauthed&idp=google');
  const added = new SoftAuthenticator();
  await addPasskey(c, added);
  // 足したパスキーは、以後の本人確認とログインに使える
  await staleAuth(googleOnly.userId);
  assert.equal((await tryReauth(c, added)).status, 200);
  const again = env.client();
  await reauthLogin({ client: again, authn: added });
  assert.equal((await tryReauth(again, added)).status, 200);

  // 回復リンクで入り直した直後（本人確認から 10 分以内）は、そのまま 2 つ目を足せる
  const u = await newUser(env, authnFactory, { tenantId: tA, email: 'lost2@example.com', nickname: '失くした人' });
  const link = await withSystem(env.deps.pools.system, (q) => issueRecoveryLink(q, { publicOrigin: ORIGIN }, { userId: u.userId, via: 'cli' }));
  const rc = env.client();
  const fresh = new SoftAuthenticator();
  const ro = await rc.post('/api/auth/recovery/options', { token: link.token });
  assert.equal(ro.status, 200, JSON.stringify(ro.body));
  r = await rc.post('/api/auth/recovery/complete', { flowId: ro.body.flowId, response: fresh.register(ro.body.options, { origin: ORIGIN }) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const later = new SoftAuthenticator();
  await addPasskey(rc, later);
  assert.equal((await tryReauth(rc, fresh)).status, 200);
  assert.equal((await tryReauth(rc, later)).status, 200);
});

test('引き換えの失敗: IdP の返した誤りの種類（error・error_description）をログに残す。トークンなどほかの値は書かない（2026-12-02）', async () => {
  const warns = [];
  const original = env.deps.log.warn;
  env.deps.log.warn = (msg) => warns.push(String(msg));
  try {
    // GitHub は誤りも HTTP 200 の本文で返す（ライブラリは「トークンが無い」としか言わない）
    idp.tamper.githubToken = {
      status: 200,
      body: { error: 'unverified_user_email', error_description: 'The user must have a verified primary email.', error_uri: 'https://docs.github.com/x', access_token_hint: 'secret-should-not-appear' },
    };
    let r = (await viaIdp(env.client(), 'github', { intent: 'login' }, { sub: '778', emails: [] })).res;
    assert.equal(loc(r), '/login?sso=failed&idp=github');
    assert.equal(warns.length, 1, JSON.stringify(warns));
    assert.match(warns[0], /^\[sso\] github の引き換えに失敗しました: OAUTH_INVALID_RESPONSE .* \[unverified_user_email: The user must have a verified primary email\.\]$/);
    assert.doesNotMatch(warns[0], /secret-should-not-appear|docs\.github\.com/);
    // HTTP の状態で誤りを返す場合（ほかの IdP の作法）も同じ形で残す
    idp.tamper.githubToken = { status: 400, body: { error: 'invalid_grant' } };
    r = (await viaIdp(env.client(), 'github', { intent: 'login' }, { sub: '778', emails: [] })).res;
    assert.equal(loc(r), '/login?sso=failed&idp=github');
    assert.equal(warns.length, 2, JSON.stringify(warns));
    assert.match(warns[1], /\[invalid_grant\]$/);
    // 誤りの種類が無い応答（壊れた本文）では、足すものは無い。トークンの値は書かない
    idp.tamper.githubToken = { status: 200, body: { access_token: 'tok-should-not-appear', token_type: 42 } };
    r = (await viaIdp(env.client(), 'github', { intent: 'login' }, { sub: '778', emails: [] })).res;
    assert.equal(loc(r), '/login?sso=failed&idp=github');
    assert.equal(warns.length, 3, JSON.stringify(warns));
    assert.equal(warns[2], '[sso] github の引き換えに失敗しました: OAUTH_INVALID_RESPONSE invalid response encountered ("response" body "token_type" property must be a string)');
    assert.doesNotMatch(warns[2], /tok-should-not-appear/);
    // 戻りの iss（RFC 9207）が GitHub のものでなければ、引き換えの前に断る。理由（値を含まない固定の文）をログに残す
    r = (await viaIdp(env.client(), 'github', { intent: 'login' }, { sub: '778', emails: [] }, { mutate: (p) => { p.iss = 'https://evil.example'; } })).res;
    assert.equal(loc(r), '/login?sso=failed&idp=github');
    assert.equal(warns.length, 4, JSON.stringify(warns));
    assert.equal(warns[3], '[sso] github の引き換えに失敗しました: OAUTH_INVALID_RESPONSE invalid response encountered (unexpected "iss" (issuer) response parameter value)');
    assert.doesNotMatch(warns[3], /evil\.example/);
    // GitHub の本物の iss（https://github.com/login/oauth）が付いた戻りは通る（2026-12-02 の本番の失敗の原因。viaIdp は付けて送る）
    r = (await viaIdp(env.client(), 'github', { intent: 'login' }, { sub: '778', emails: [] })).res;
    assert.equal(loc(r), '/login?sso=unlinked&idp=github');
    assert.equal(warns.length, 4, JSON.stringify(warns));
  } finally {
    env.deps.log.warn = original;
    idp.tamper.githubToken = null;
  }
});

test('ゲスト参加リンクから外部 SSO で登録（アカウントでの参加を受けるリンクだけ。03 §7.1）: 戻る画面は /g/…、行き先は大会ページ。連携済みの人はログインして画面へ戻る', async () => {
  const ev = await seedEvent(env, tA, { slug: 'Ev_Sso', title: 'SSO の大会' });
  const deps = { cipher: env.deps.cipher, publicOrigin: ORIGIN };
  const auto = await createGuestLink(env.sys, deps, { tenantId: tA, eventId: ev.eventId, accountMode: 'auto' });
  const guestOnly = await createGuestLink(env.sys, deps, { tenantId: tA, eventId: ev.eventId });
  // ゲスト参加だけのリンクからは始められない（登録の入口ではない）
  assert.equal((await env.client().post('/api/auth/sso/google/start', { intent: 'signup', guestLink: guestOnly.token })).status, 404);

  const c = env.client();
  const profile = { sub: 'g-2002', email: 'venue@gmail.com', name: '会場 花子' };
  const { res } = await viaIdp(c, 'google', { intent: 'signup', guestLink: auto.token }, profile);
  assert.equal(res.status, 303);
  assert.equal(loc(res), `/g/${auto.token}?sso=signup&idp=google`);
  const pre = await c.get('/api/auth/sso/signup');
  assert.deepEqual([pre.body.email, pre.body.nickname], ['venue@gmail.com', '会場 花子']);
  const r = await c.post('/api/auth/sso/signup/complete', { email: 'venue@gmail.com', nickname: '花子', acceptTerms: true });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(r.body, { next: '/t/demo/Ev_Sso', membership: { tenant: { slug: 'demo', name: 'Demo' }, status: 'active' } });
  const me = await c.get('/api/me');
  const m = await one('SELECT status, invite_id, guest_link_id FROM tenant_memberships WHERE user_id = $1', [me.body.user.id]);
  assert.deepEqual(m, { status: 'active', invite_id: null, guest_link_id: auto.link.id });
  assert.equal((await one('SELECT use_count FROM guest_links WHERE id = $1', [auto.link.id])).use_count, 1);
  const audit = (await env.su.query('SELECT action, details FROM audit_logs WHERE actor_id = $1 ORDER BY id', [me.body.user.id])).rows;
  assert.deepEqual(audit.map((a) => [a.action, a.details.guestLinkId]), [['user.signup', auto.link.id], ['member.join', auto.link.id]]);

  // 連携済みの人が、別の端末でリンクの「登録」を押した: そのアカウントでログインして、リンクの画面へ戻る
  const c2 = env.client();
  const again = await viaIdp(c2, 'google', { intent: 'signup', guestLink: auto.token }, profile);
  assert.equal(loc(again.res), `/g/${auto.token}`);
  assert.equal((await c2.get(`/api/guest-links/${auto.token}`)).body.next, '/t/demo/Ev_Sso');

  // 失敗したときも、リンクの画面へ戻す
  const c3 = env.client();
  const s = await c3.post('/api/auth/sso/google/start', { intent: 'signup', guestLink: auto.token });
  const { code, state } = idp.issueCode('google', s.body.url, { sub: 'g-3003', email: 'x@gmail.com', name: 'X' });
  const bad = await c3.get(`/auth/sso/google/callback?${new URLSearchParams({ code, state: `${state}x` })}`);
  assert.equal(loc(bad).split('?')[0], `/g/${auto.token}`);
});
