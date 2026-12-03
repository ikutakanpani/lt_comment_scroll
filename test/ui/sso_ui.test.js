'use strict';

// 外部 SSO の画面: ログインのボタン・招待からの登録（IdP から戻った後の確認）・アカウント設定の連携と解除（本人確認）。
// 仕様: doc/v2/09_portal_pwa.md §2.1・§2.2・§2.11、03_accounts_auth.md §3.2・§9・§11

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, newUser, makeInvite } = require('../helpers/flows');
const { startFakeIdp } = require('../helpers/fake-idp');
const { openPage, until, click } = require('../helpers/ui');

const CLIENTS = {
  google: { clientId: 'google-client.apps.example', clientSecret: 'google-secret-123' },
  github: { clientId: 'Iv1.github-client', clientSecret: 'github-secret-456' },
};

let idp;
let env;
let tA;
let member;
let sa;

const btnText = (page, text) => page.$$('button').find((b) => b.textContent === text);
/** 本人確認から 1 時間たった状態にする */
async function staleAuth(userId) {
  await env.su.query("UPDATE sessions SET authed_at = now() - interval '1 hour' WHERE user_id = $1", [userId]);
}

test.before(async () => {
  idp = await startFakeIdp(CLIENTS);
  env = await startTestApp({ ssoOverrides: idp.overrides, pages: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  sa = await newUser(env, () => new SoftAuthenticator(), { tenantId: tA, email: 'sa@example.com', nickname: 'サーバ管理者' });
  await env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [sa.userId]);
  for (const [kind, body] of [
    ['google', { ...CLIENTS.google, allowSignup: true }],
    ['github', { ...CLIENTS.github, allowSignup: false }],
  ]) {
    const r = await sa.client.put(`/api/sys/idps/${kind}`, { ...body, enabled: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  member = await newUser(env, () => new SoftAuthenticator(), { tenantId: tA, email: 'm@example.com', nickname: 'メンバー' });
});
test.after(async () => {
  await env?.stop();
  await idp?.close();
});

test('ログイン: 各社のボタン（ロゴ・決まりの文言）。押すと IdP へ移る。戻りの知らせ（未連携）を出して URL から消す', async () => {
  let page = await openPage(env, env.client(), '/login?returnTo=%2Faccount', { html: 'auth.html', script: 'auth.js' });
  try {
    await until(() => page.$$('.sso-list .btn.sso').length === 2, { msg: 'SSO のボタン' });
    assert.deepEqual(page.$$('.btn.sso').map((b) => b.textContent), ['Google でログイン', 'GitHub でログイン']);
    assert.equal(page.$('.btn.sso.google img').getAttribute('src'), '/icons/sso/google.svg');
    click(page, page.$('.btn.sso.google'));
    await until(() => page.navigations.length === 1, { msg: 'IdP へ' });
    const u = new URL(page.navigations[0]);
    assert.equal(`${u.origin}${u.pathname}`, `${idp.base}/google/authorize`);
    assert.equal(u.searchParams.get('client_id'), CLIENTS.google.clientId);
  } finally {
    page.close();
  }
  page = await openPage(env, env.client(), '/login?sso=unlinked&idp=github', { html: 'auth.html', script: 'auth.js' });
  try {
    await until(() => !page.$('#a-msg').classList.contains('hidden'), { msg: '知らせ' });
    assert.match(page.text('#a-msg'), /この GitHub のアカウントは、まだ連携されていません/);
    assert.equal(page.window.location.search, '', '再読み込みで同じ知らせを出さない');
  } finally {
    page.close();
  }
});

test('招待: 新規登録に使える IdP のボタン。IdP から戻ったら初期値を確かめて登録する', async () => {
  const { token } = await makeInvite(env, tA);
  let page = await openPage(env, env.client(), `/invite/${token}`, { html: 'auth.html', script: 'auth.js' });
  try {
    await until(() => page.$$('.sso-list .btn.sso').length === 1, { msg: '登録のボタン' });
    assert.deepEqual(page.$$('.btn.sso').map((b) => b.textContent), ['Google で登録'], 'GitHub は新規登録に使わない設定');
  } finally {
    page.close();
  }
  // IdP で認証して戻る（API で）→ 招待の画面（?sso=signup）
  const c = env.client();
  const s = await c.post('/api/auth/sso/google/start', { intent: 'signup', invite: token });
  const { code, state } = idp.issueCode('google', s.body.url, { sub: 'g-ui-1', email: 'hanako@example.com', name: '花子' });
  const back = await c.get(`/auth/sso/google/callback?code=${code}&state=${state}`);
  assert.equal(back.headers.get('location'), `/invite/${token}?sso=signup&idp=google`);
  page = await openPage(env, c, back.headers.get('location'), { html: 'auth.html', script: 'auth.js' });
  try {
    await until(() => btnText(page, '登録する'), { msg: '確認の画面' });
    assert.match(page.text('.sso-who'), /Google のアカウントで登録します/);
    const [email, nick] = page.$$('#a-body input:not([type="checkbox"])');
    assert.equal(email.value, 'hanako@example.com');
    assert.equal(nick.value, '花子');
    assert.match(page.text('#a-body'), /Google で確認済みのアドレスです/);
    click(page, btnText(page, '登録する'));
    await until(() => /同意が必要/.test(page.text('#a-msg')), { msg: '同意の確認' });
    page.$('#a-body input[type="checkbox"]').checked = true;
    click(page, btnText(page, '登録する'));
    await until(() => page.navigations.length === 1, { msg: '登録' });
    assert.equal(page.navigations[0], '/t/demo');
  } finally {
    page.close();
  }
  assert.equal((await c.get('/api/me')).body.user.nickname, '花子');
});

test('アカウント設定: 連携する（本人確認から 10 分を過ぎていればパスキーで確かめてから IdP へ）・連携中の表示・解除', async () => {
  await staleAuth(member.userId);
  let page = await openPage(env, member.client, '/account', { html: 'account.html', script: 'account.js', authn: member.authn });
  try {
    await until(() => page.$$('#ac-sso li').length === 2, { msg: '連携の一覧' });
    assert.ok(!page.$('#sso').classList.contains('hidden'));
    const row = page.$('#ac-sso li[data-idp="github"]');
    assert.match(row.textContent, /GitHub: 連携していません/);
    click(page, [...row.querySelectorAll('button')].find((b) => b.textContent === '連携する'));
    await until(() => page.navigations.length === 1, { msg: '本人確認の後に IdP へ' });
    assert.ok(page.navigations[0].startsWith(`${idp.base}/github/login/oauth/authorize?`));
  } finally {
    page.close();
  }
  // IdP から戻った（API で）→ 連携中
  const s = await member.client.post('/api/auth/sso/github/start', { intent: 'link' });
  const { code, state, iss } = idp.issueCode('github', s.body.url, { sub: '5151', login: 'm', emails: [{ email: 'm@github.example', primary: true, verified: true }] });
  const back = await member.client.get(`/auth/sso/github/callback?${new URLSearchParams({ code, state, iss })}`);
  page = await openPage(env, member.client, back.headers.get('location'), { html: 'account.html', script: 'account.js', authn: member.authn });
  try {
    await until(() => /GitHub を連携しました/.test(page.text('#ac-msg')), { msg: '連携の知らせ' });
    await until(() => /GitHub: 連携中（m@github\.example）/.test(page.text('#ac-sso')), { msg: '連携中' });
    const row = page.$('#ac-sso li[data-idp="github"]');
    click(page, [...row.querySelectorAll('button')].find((b) => b.textContent === '解除'));
    await until(() => /連携を解除しました/.test(page.text('#ac-msg')), { msg: '解除' });
    await until(() => /GitHub: 連携していません/.test(page.text('#ac-sso')), { msg: '一覧の更新' });
  } finally {
    page.close();
  }
});

test('サーバ管理の外部 SSO: 2 社のカード（リダイレクト URI・秘密は出さない）。保存は本人確認（パスキー）の後', async () => {
  await staleAuth(sa.userId);
  const page = await openPage(env, sa.client, '/sys#sso', { html: 'sys.html', script: 'sys.js', authn: sa.authn });
  try {
    await until(() => page.$$('#s-sso [data-idp]').length === 2, { msg: '2 社のカード' });
    assert.deepEqual(page.$$('#s-sso [data-idp]').map((c) => c.getAttribute('data-idp')), ['google', 'github']);
    assert.ok(!page.$('#tab-sso').classList.contains('hidden'), '#sso の区分を開く');
    const card = page.$('#s-sso [data-idp="github"]');
    assert.match(card.textContent, /使用中/);
    assert.equal(card.querySelector('.row input.mono').value, 'https://lt.example.test/auth/sso/github/callback');
    assert.ok(!page.text('#s-sso').includes(CLIENTS.github.clientSecret), '秘密は出さない');
    assert.equal(card.querySelector('[data-field="clientSecret"]').value, '');
    // 新規登録に使うへ変えて保存（10 分を過ぎているので、パスキーで本人確認してから送る）
    const signup = [...card.querySelectorAll('label.check')].find((l) => /新規登録/.test(l.textContent)).querySelector('input');
    assert.equal(signup.checked, false);
    signup.checked = true;
    click(page, card.querySelector('[data-save="github"]'));
    await until(() => /GitHub を保存しました/.test(page.text('#s-msg')), { msg: '保存' });
  } finally {
    page.close();
  }
  const row = (await env.su.query("SELECT allow_signup FROM identity_providers WHERE kind = 'github'")).rows[0];
  assert.equal(row.allow_signup, true);
  const a = await env.su.query("SELECT action FROM audit_logs WHERE action = 'auth.reauth'");
  assert.ok(a.rowCount >= 1, '本人確認の記録');
});

test('アカウント設定: パスキーの追加は、本人確認から 10 分を過ぎていれば前からのパスキーで確かめてから', async () => {
  // 2026-12-01 の点検と利用者の判断: 盗んだセッションでパスキーを足せないようにする
  const u = await newUser(env, () => new SoftAuthenticator(), { tenantId: tA, email: 'late@example.com', nickname: '後から足す人' });
  await staleAuth(u.userId);
  const audits = async (action) => (await env.su.query('SELECT 1 FROM audit_logs WHERE actor_id = $1 AND action = $2', [u.userId, action])).rowCount;
  // 前からのパスキーを持たない（盗んだセッションの）ブラウザ: 本人確認を通せず、足せない
  let page = await openPage(env, u.client, '/account', { html: 'account.html', script: 'account.js', authn: new SoftAuthenticator() });
  try {
    await until(() => page.$$('#ac-passkeys li').length === 1, { msg: 'パスキーの一覧' });
    click(page, page.$('#ac-add'));
    await until(() => page.text('#ac-msg') !== '', { msg: '断られる' });
    assert.equal(page.$$('#ac-passkeys li').length, 1);
  } finally {
    page.close();
  }
  assert.equal(await audits('passkey.add'), 0);
  assert.equal(await audits('auth.reauth'), 0);
  // 本人のブラウザ: 前からのパスキーで確かめてから、続けて追加する（押すのは 1 回）
  page = await openPage(env, u.client, '/account', { html: 'account.html', script: 'account.js', authn: u.authn });
  try {
    await until(() => page.$$('#ac-passkeys li').length === 1, { msg: 'パスキーの一覧' });
    click(page, page.$('#ac-add'));
    await until(() => page.$$('#ac-passkeys li').length === 2, { msg: '本人確認の後に追加' });
    assert.equal(page.text('#ac-msg'), 'パスキーを追加しました。');
    assert.deepEqual(page.navigations, []);
  } finally {
    page.close();
  }
  assert.equal(await audits('auth.reauth'), 1);
  assert.equal(await audits('passkey.add'), 1);
});

test('アカウント設定: SSO だけの人がパスキーを足すときは、10 分を過ぎていれば連携済みの SSO の本人確認へ進む', async () => {
  // Google で登録（パスキーなし）
  const { token } = await makeInvite(env, tA);
  const c = env.client();
  const s = await c.post('/api/auth/sso/google/start', { intent: 'signup', invite: token });
  const { code, state } = idp.issueCode('google', s.body.url, { sub: 'g-ui-2', email: 'jiro@example.com', name: '次郎' });
  await c.get(`/auth/sso/google/callback?code=${code}&state=${state}`);
  const done = await c.post('/api/auth/sso/signup/complete', { email: 'jiro@example.com', nickname: '次郎', acceptTerms: true });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  const userId = (await c.get('/api/me')).body.user.id;
  const passkeys = async () => (await env.su.query('SELECT 1 FROM passkeys WHERE user_id = $1', [userId])).rowCount;
  await staleAuth(userId);
  let page = await openPage(env, c, '/account', { html: 'account.html', script: 'account.js', authn: new SoftAuthenticator() });
  try {
    await until(() => page.$$('#ac-sso li').length === 2, { msg: '連携の一覧' });
    click(page, page.$('#ac-add'));
    await until(() => page.navigations.length === 1, { msg: '連携済みの SSO で本人確認へ' });
    const u = new URL(page.navigations[0]);
    assert.equal(`${u.origin}${u.pathname}`, `${idp.base}/google/authorize`);
  } finally {
    page.close();
  }
  assert.equal(await passkeys(), 0, 'まだ足されていない');
  // IdP で確かめて戻った後（10 分以内）は、そのまま足せる
  const started = await c.post('/api/auth/sso/google/start', { intent: 'reauth', returnTo: '/account#sso' });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const back = idp.issueCode('google', started.body.url, { sub: 'g-ui-2', email: 'jiro@example.com', name: '次郎' });
  await c.get(`/auth/sso/google/callback?code=${back.code}&state=${back.state}`);
  page = await openPage(env, c, '/account', { html: 'account.html', script: 'account.js', authn: new SoftAuthenticator() });
  try {
    await until(() => page.$$('#ac-sso li').length === 2, { msg: '連携の一覧' });
    click(page, page.$('#ac-add'));
    await until(() => page.$$('#ac-passkeys li').length === 1, { msg: '本人確認の後は、そのまま追加' });
    assert.deepEqual(page.navigations, []);
  } finally {
    page.close();
  }
  assert.equal(await passkeys(), 1);
});
