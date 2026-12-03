'use strict';

// ログイン・登録・回復で「このブラウザにあった前のセッション」を失効させたとき、そのセッションで開いている
// Socket も切る。2026-12-01 の点検。仕様: doc/v2/03_accounts_auth.md §10（失効したら切断）・§17
//   共用の PC で A がログインしたままのタブを残し、同じブラウザで B がログイン・登録・回復をすると、A のセッションは
//   DB では失効するのに、A のタブの Socket は A の権限のまま残っていた（知らせ sessions.revoked を出していなかった）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { io: connect } = require('socket.io-client');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, newUser, makeInvite, login, signup } = require('../helpers/flows');
const { startFakeIdp } = require('../helpers/fake-idp');
const { issueRecoveryLink } = require('../../src/auth/recovery');
const { withSystem } = require('../../src/db/context');

const CLIENTS = {
  google: { clientId: 'google-client.apps.example', clientSecret: 'google-secret-123' },
  github: { clientId: 'Iv1.github-client', clientSecret: 'github-secret-456' },
};
const SID = '__Host-ltcs_sid';
const authnFactory = () => new SoftAuthenticator();

let idp;
let env;
let tA;
let seq = 0;
const sockets = [];

test.before(async () => {
  idp = await startFakeIdp(CLIENTS);
  env = await startTestApp({ socket: true, ssoOverrides: idp.overrides });
  tA = await seedTenant(env, 'demo', 'Demo');
  // Google を使えるようにする（登録した直後なので、本人確認は済んでいる）
  const sa = await newUser(env, authnFactory, { tenantId: tA, email: 'sa@example.com', nickname: 'サーバ管理者' });
  await env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [sa.userId]);
  const r = await sa.client.put('/api/sys/idps/google', { ...CLIENTS.google, enabled: true, allowSignup: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
});
test.after(async () => {
  for (const s of sockets) s.close();
  await env?.stop();
  await idp?.close();
});
test.beforeEach(() => env.deps.limiter.reset());

const user = (nickname) => {
  seq += 1;
  return newUser(env, authnFactory, { tenantId: tA, email: `x${seq}@example.com`, nickname });
};

/** そのブラウザ（クライアント）の今のセッションで、タブ（Socket）を 1 つ開く。 */
function openTab(client) {
  const socket = connect(env.base, {
    transports: ['websocket'], extraHeaders: { cookie: `${SID}=${client.cookie(SID)}`, origin: ORIGIN }, reconnection: false, forceNew: true,
  });
  sockets.push(socket);
  const tab = { socket, reason: null };
  socket.on('session:ended', (p) => { tab.reason = p && p.reason; });
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(tab));
    socket.once('connect_error', (e) => reject(new Error(`接続できません: ${e.message}`)));
  });
}

/** 切られるのを待って理由を返す（ms 以内に切られなければ null）。 */
async function endedReason(tab, ms = 2000) {
  const until = Date.now() + ms;
  while (tab.socket.connected && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  return tab.socket.connected ? null : tab.reason;
}

/** IdP でログインして戻る（start → 偽の IdP がコードを作る → 戻り）。 */
async function viaIdp(client, body, profile) {
  const s = await client.post('/api/auth/sso/google/start', body);
  assert.equal(s.status, 200, JSON.stringify(s.body));
  const { code, state } = idp.issueCode('google', s.body.url, profile);
  return client.get(`/auth/sso/google/callback?${new URLSearchParams({ code, state })}`);
}

test('パスキーでログイン: このブラウザにあった前の人のセッションの接続が切れる', async () => {
  const a = await user('前の人');
  const b = await user('次の人');
  const browser = a.client; // 共用の PC のブラウザ（A がログインしたまま）
  const elsewhere = env.client(); // A の別の端末（こちらは切らない）
  assert.equal((await login(elsewhere, a.authn)).status, 200);
  const tab = await openTab(browser);
  const far = await openTab(elsewhere);
  assert.equal((await login(browser, b.authn)).status, 200);
  assert.equal(await endedReason(tab), 'session_revoked');
  assert.ok(far.socket.connected, '前の人のほかの端末は切らない');
  assert.equal((await browser.get('/api/me')).body.user.nickname, '次の人');
  // 新しいセッションでは、ふつうにつながる
  assert.ok((await openTab(browser)).socket.connected);
});

test('招待から登録（パスキー）: このブラウザにあった前の人のセッションの接続が切れる', async () => {
  const a = await user('登録の前の人');
  const tab = await openTab(a.client);
  seq += 1;
  const { res } = await signup(a.client, authnFactory(), { token: (await makeInvite(env, tA)).token, email: `x${seq}@example.com`, nickname: '新しい人' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(await endedReason(tab), 'session_revoked');
});

test('回復リンク: このブラウザにあった別の人のセッションの接続も、本人のほかの端末の接続も切れる', async () => {
  const lost = await user('失くした人');
  const other = await user('別の人');
  const lostTab = await openTab(lost.client); // 本人の、ほかの端末
  const otherTab = await openTab(other.client); // このブラウザに残っていた、別の人
  const link = await withSystem(env.deps.pools.system, (q) => issueRecoveryLink(q, { publicOrigin: ORIGIN }, { userId: lost.userId, via: 'cli' }));
  const browser = other.client;
  const o = await browser.post('/api/auth/recovery/options', { token: link.url.split('/').pop() });
  assert.equal(o.status, 200, JSON.stringify(o.body));
  const done = await browser.post('/api/auth/recovery/complete', { flowId: o.body.flowId, response: authnFactory().register(o.body.options, { origin: ORIGIN }) });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.equal(await endedReason(otherTab), 'session_revoked');
  assert.equal(await endedReason(lostTab), 'session_revoked');
});

test('外部 SSO: 登録・ログインでも、このブラウザにあった前の人のセッションの接続が切れる', async () => {
  // 登録（招待から。IdP から戻った後、招待の画面で確かめて作る）
  const a = await user('SSO 登録の前の人');
  const tabA = await openTab(a.client);
  const profile = { sub: 'g-replace-1', email: 'sso-replace@gmail.com', name: 'SSO の人' };
  const { token } = await makeInvite(env, tA);
  assert.equal((await viaIdp(a.client, { intent: 'signup', invite: token }, profile)).status, 303);
  const made = await a.client.post('/api/auth/sso/signup/complete', { email: 'sso-replace@gmail.com', nickname: 'SSO の人', acceptTerms: true });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(await endedReason(tabA), 'session_revoked');

  // ログイン（連携済み）。始めたときのセッション（途中状態に控えたもの）も、戻ったときのセッションも失効させる
  const b = await user('SSO ログインの前の人');
  const tabB = await openTab(b.client);
  const res = await viaIdp(b.client, { intent: 'login' }, profile);
  assert.equal(res.status, 303);
  assert.equal(await endedReason(tabB), 'session_revoked');
  assert.equal((await b.client.get('/api/me')).body.user.nickname, 'SSO の人');
});
