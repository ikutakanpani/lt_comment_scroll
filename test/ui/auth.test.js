'use strict';

// 画面: 入口（ログイン・招待・ゲスト参加・回復。public/auth.html・js/auth.js）・ポータル・アカウント設定。
// 実物の画面の JS を jsdom で動かし、パスキーは偽の認証器（helpers/webauthn.js）で答える。
// 仕様: doc/v2/09_portal_pwa.md §2.1〜§2.5・§2.11、03 §3〜§8・§12

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, makeInvite, newUser, login } = require('../helpers/flows');
const { openPage, until, click } = require('../helpers/ui');
const { createGuestLink } = require('../../src/auth/guests');
const { issueRecoveryLink } = require('../../src/auth/recovery');
const { withSystem } = require('../../src/db/context');

let env;
let tA;
let ev;
const authn = new SoftAuthenticator();
let userClient = null;

test.before(async () => {
  env = await startTestApp({ socket: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
});
test.after(async () => {
  await env?.stop();
});

const buttonOf = (page, text) => page.$$('button').find((b) => b.textContent === text);
const fill = (page, label, value) => {
  const f = page.$$('label.field').find((l) => l.querySelector('span').textContent.startsWith(label));
  f.querySelector('input').value = value;
};

test('招待 → 新規登録（メールアドレス・ニックネーム・規約 → パスキー）→ テナントのホームへ。使えないリンクは理由を出さない', async () => {
  const { token } = await makeInvite(env, tA);
  userClient = env.client();
  const page = await openPage(env, userClient, `/invite/${token}`, { html: 'auth.html', script: 'auth.js', authn });
  try {
    await until(() => page.text('#a-title') === '招待', { msg: '招待' });
    assert.match(page.text('#a-body'), /「Demo」への招待です/);
    assert.ok(buttonOf(page, 'アカウントをお持ちの方: ログインして参加'), 'ログインして参加を目立たせる');
    fill(page, 'メールアドレス', 'new@example.com');
    fill(page, 'ニックネーム', '新人');
    click(page, buttonOf(page, 'パスキーを作って登録'));
    await until(() => page.text('#a-msg') === '利用規約とプライバシーポリシーへの同意が必要です。', { msg: '同意の確認' });
    page.$('#a-body input[type=checkbox]').checked = true;
    click(page, buttonOf(page, 'パスキーを作って登録'));
    await until(() => page.navigations.length === 1, { msg: '登録' });
    assert.equal(page.navigations[0], '/t/demo');
  } finally {
    page.close();
  }
  const me = await userClient.get('/api/me');
  assert.deepEqual([me.status, me.body.user.nickname, me.body.passkeyCount], [200, '新人', 1]);
  const bad = await openPage(env, env.client(), '/invite/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', { html: 'auth.html', script: 'auth.js' });
  try {
    await until(() => bad.text('#a-title') === 'このリンクは使えません', { msg: '使えないリンク' });
  } finally {
    bad.close();
  }
});

test('ログイン: パスキーでログインして戻り先へ。失くしたときの案内（メールは使わない）', async () => {
  const c = env.client();
  const page = await openPage(env, c, '/login?returnTo=%2Ft%2Fdemo%2Flt1', { html: 'auth.html', script: 'auth.js', authn });
  try {
    await until(() => buttonOf(page, 'パスキーでログイン'), { msg: 'ログインの画面' });
    click(page, buttonOf(page, 'パスキーを失くした'));
    assert.match(page.text('#a-body'), /回復リンク/);
    click(page, buttonOf(page, 'パスキーでログイン'));
    await until(() => page.navigations.length === 1, { msg: 'ログイン' });
    assert.equal(page.navigations[0], '/t/demo/lt1');
  } finally {
    page.close();
  }
  assert.equal((await c.get('/api/me')).status, 200);
});

test('ログイン: 外のサイトになる戻り先（「..」をたどると「//」で始まる）へは移らない。サーバの応答が外を指していても移らない', async () => {
  // 2026-12-01 の点検: /login?returnTo=/..//evil.example で、ログインの直後に https://evil.example へ移っていた
  const c = env.client();
  const page = await openPage(env, c, `/login?returnTo=${encodeURIComponent('/..//evil.example')}`, { html: 'auth.html', script: 'auth.js', authn });
  try {
    await until(() => buttonOf(page, 'パスキーでログイン'), { msg: 'ログインの画面' });
    click(page, buttonOf(page, 'パスキーでログイン'));
    await until(() => page.navigations.length === 1, { msg: 'ログイン' });
    assert.equal(page.navigations[0], '/t/demo', '戻り先を捨てて、いつもの行き先へ');
  } finally {
    page.close();
  }
  // 画面の側でも確かめる（多層の守り）: 応答の next が外を指していたら、ポータルへ
  for (const evil of ['//evil.example', '/..//evil.example', 'https://evil.example/', '/\\evil.example']) {
    const setup = (w) => {
      const real = w.fetch;
      w.fetch = async (input, init) => {
        const res = await real(input, init);
        if (!String(input).includes('/api/auth/passkey/verify')) return res;
        return new Response(JSON.stringify({ next: evil }), { status: 200, headers: { 'content-type': 'application/json' } });
      };
    };
    const p2 = await openPage(env, env.client(), '/login', { html: 'auth.html', script: 'auth.js', authn, setup });
    try {
      await until(() => buttonOf(p2, 'パスキーでログイン'), { msg: 'ログインの画面' });
      click(p2, buttonOf(p2, 'パスキーでログイン'));
      await until(() => p2.navigations.length === 1, { msg: 'ログイン' });
      assert.equal(p2.navigations[0], '/portal', evil);
    } finally {
      p2.close();
    }
  }
});

test('ゲスト参加: ニックネームと規約 → 大会ページ。参加済みのブラウザはそのまま大会ページへ', async () => {
  const link = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.eventId });
  const token = link.url.split('/').pop();
  const g = env.client();
  const page = await openPage(env, g, `/g/${token}`, { html: 'auth.html', script: 'auth.js' });
  try {
    await until(() => page.text('#a-title') === 'LT 大会', { msg: '大会名' });
    fill(page, 'ニックネーム', 'ゲスト太郎');
    page.$('#a-body input[type=checkbox]').checked = true;
    click(page, buttonOf(page, '参加する'));
    await until(() => page.navigations.length === 1, { msg: '参加' });
    assert.equal(page.navigations[0], '/t/demo/lt1');
  } finally {
    page.close();
  }
  const again = await openPage(env, g, `/g/${token}`, { html: 'auth.html', script: 'auth.js' });
  try {
    await until(() => again.navigations[0] === '/t/demo/lt1', { msg: '参加済み' });
  } finally {
    again.close();
  }
});

// ---------- ゲスト参加リンクの入口の組み合わせ（03 §7.1）----------
const guestLinkOf = async (opts) => {
  const link = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.eventId, ...opts });
  return link.token;
};
const openGuest = (client, token, opts = {}) => openPage(env, client, `/g/${token}`, { html: 'auth.html', script: 'auth.js', ...opts });

test('ゲスト参加リンク（ゲスト参加だけ）: ゲストの欄と「ログイン」だけ。新規登録は出さない。ログインはこの画面へ戻る', async () => {
  const token = await guestLinkOf();
  const page = await openGuest(env.client(), token);
  try {
    await until(() => buttonOf(page, '参加する'), { msg: 'ゲストの欄' });
    assert.deepEqual(page.$$('#a-body h2').map((h) => h.textContent), ['ゲストで参加（この大会だけ）', 'アカウントをお持ちの方']);
    assert.equal(buttonOf(page, 'パスキーを作って登録'), undefined);
    assert.equal(buttonOf(page, 'アカウントを作る'), undefined);
    assert.equal(page.$('#a-body .signup-body'), null);
    click(page, buttonOf(page, 'ログイン'));
    await until(() => page.navigations.length === 1, { msg: 'ログインへ' });
    assert.equal(page.navigations[0], `/login?returnTo=${encodeURIComponent(`/g/${token}`)}`);
  } finally {
    page.close();
  }
});

test('ゲスト参加リンク（ゲスト参加＋アカウント・自動承認）: 新規登録の欄は畳んである。登録すると大会ページへ', async () => {
  const token = await guestLinkOf({ accountMode: 'auto' });
  const c = env.client();
  const page = await openGuest(c, token, { authn: new SoftAuthenticator() });
  try {
    await until(() => buttonOf(page, '参加する'), { msg: 'ゲストの欄' });
    assert.deepEqual(page.$$('#a-body h2').map((h) => h.textContent), ['ゲストで参加（この大会だけ）', 'アカウントで参加']);
    assert.ok(buttonOf(page, 'ログイン'));
    const fold = page.$('#a-body .signup-body');
    const open = buttonOf(page, 'アカウントを作る');
    assert.ok(fold.classList.contains('hidden'), '新規登録の欄は畳んである');
    assert.equal(open.getAttribute('aria-expanded'), 'false');
    click(page, open);
    assert.ok(!fold.classList.contains('hidden'));
    assert.equal(open.getAttribute('aria-expanded'), 'true');
    assert.ok(!/管理者の承認/.test(page.text('#a-body')), '自動承認では、承認の案内を出さない');
    const inputs = (label) => [...fold.querySelectorAll('label.field')].find((l) => l.querySelector('span').textContent.startsWith(label)).querySelector('input');
    inputs('メールアドレス').value = 'venue@example.com';
    inputs('ニックネーム').value = '会場の人';
    fold.querySelector('input[type=checkbox]').checked = true;
    click(page, buttonOf(page, 'パスキーを作って登録'));
    await until(() => page.navigations.length === 1, { msg: '登録' });
    assert.equal(page.navigations[0], '/t/demo/lt1');
  } finally {
    page.close();
  }
  const me = await c.get('/api/me');
  assert.deepEqual([me.body.user.nickname, me.body.memberships[0].status], ['会場の人', 'active']);
});

test('ゲスト参加リンク（アカウントだけ・承認制）: ゲストの欄は出ない。登録すると承認待ちで、この画面に残る', async () => {
  const token = await guestLinkOf({ guestEnabled: false, accountMode: 'manual' });
  const c = env.client();
  let page = await openGuest(c, token, { authn: new SoftAuthenticator() });
  try {
    await until(() => buttonOf(page, 'パスキーを作って登録'), { msg: '新規登録の欄' });
    assert.deepEqual(page.$$('#a-body h2').map((h) => h.textContent), ['アカウントで参加']);
    assert.equal(buttonOf(page, '参加する'), undefined);
    assert.equal(buttonOf(page, 'アカウントを作る'), undefined, '畳まない');
    assert.ok(!page.$('#a-body .signup-body').classList.contains('hidden'));
    assert.match(page.text('#a-body'), /アカウントでの参加は、管理者の承認の後になります。/);
    fill(page, 'メールアドレス', 'apply@example.com');
    fill(page, 'ニックネーム', '申請の人');
    page.$('#a-body input[type=checkbox]').checked = true;
    click(page, buttonOf(page, 'パスキーを作って登録'));
    await until(() => page.navigations.length === 1, { msg: '登録' });
    assert.equal(page.navigations[0], `/g/${token}`, '承認待ちは、この画面に残る');
  } finally {
    page.close();
  }
  page = await openGuest(c, token);
  try {
    await until(() => /参加を申し込んでいます。管理者の承認をお待ちください。/.test(page.text('#a-body')), { msg: '承認待ち' });
    assert.match(page.text('#a-body'), /ログイン中: 申請の人/);
    assert.equal(buttonOf(page, 'このアカウントで参加する'), undefined);
    assert.equal(buttonOf(page, 'パスキーを作って登録'), undefined);
    assert.ok(buttonOf(page, 'ポータルへ'));
  } finally {
    page.close();
  }
});

test('ゲスト参加リンク: ログイン済みの人（メンバーでない）は「このアカウントで参加する」。承認待ちの間はゲストで入れる', async () => {
  const tC = await seedTenant(env, 'third', 'Third');
  const evC = await seedEvent(env, tC, { slug: 'ltc', title: '別テナントの大会' });
  const link = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tC, eventId: evC.eventId, accountMode: 'manual' });
  const { client, userId } = await newUser(env, () => new SoftAuthenticator(), { tenantId: tA, email: 'have@example.com', nickname: '持ってる人' });
  let page = await openGuest(client, link.token);
  try {
    await until(() => buttonOf(page, 'このアカウントで参加する'), { msg: 'ログイン済みの画面' });
    assert.match(page.text('#a-body'), /ログイン中: 持ってる人/);
    assert.equal(buttonOf(page, 'ログイン'), undefined);
    assert.equal(buttonOf(page, 'パスキーを作って登録'), undefined);
    assert.ok(buttonOf(page, '参加する'), 'ゲストの欄もある');
    click(page, buttonOf(page, 'このアカウントで参加する'));
    await until(() => page.navigations.length === 1, { msg: '申請' });
    assert.equal(page.navigations[0], `/g/${link.token}`);
  } finally {
    page.close();
  }
  assert.equal((await env.su.query('SELECT status FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2', [tC, userId])).rows[0].status, 'pending');
  page = await openGuest(client, link.token);
  try {
    await until(() => buttonOf(page, '承認を待つ間、ゲストで参加する'), { msg: '承認待ちの画面' });
    fill(page, 'ニックネーム', '待つゲスト');
    page.$('#a-body input[type=checkbox]').checked = true;
    click(page, buttonOf(page, '承認を待つ間、ゲストで参加する'));
    await until(() => page.navigations.length === 1, { msg: 'ゲストで参加' });
    assert.equal(page.navigations[0], '/t/third/ltc');
  } finally {
    page.close();
  }
  // ゲストのまま開き直す: 大会ページへの道を出す（画面には残る）
  page = await openGuest(client, link.token);
  try {
    await until(() => buttonOf(page, '大会ページへ（ゲストのまま）'), { msg: '参加済みのゲスト' });
    assert.equal(page.navigations.length, 0);
  } finally {
    page.close();
  }
});

test('回復: 「あなたのアカウントですか」→ 新しいパスキー → アカウント設定へ（回復の案内）。新しいパスキーでログインできる', async () => {
  const me = (await userClient.get('/api/me')).body;
  const { url } = await withSystem(env.deps.pools.system, (q) => issueRecoveryLink(q, { publicOrigin: ORIGIN }, { userId: me.user.id, via: 'cli' }));
  const fresh = new SoftAuthenticator();
  const c = env.client();
  const page = await openPage(env, c, `/recover/${url.split('/').pop()}`, { html: 'auth.html', script: 'auth.js', authn: fresh });
  try {
    await until(() => /「新人」（Demo）のアカウントですか/.test(page.text('#a-body')), { msg: '本人の確認' });
    click(page, buttonOf(page, '新しいパスキーを登録'));
    await until(() => page.navigations[0] === '/account?recovered=1', { msg: '回復' });
  } finally {
    page.close();
  }
  assert.equal((await userClient.get('/api/me')).status, 401, 'ほかの端末のログインは解除');
  userClient = c;
  const acc = await openPage(env, c, '/account?recovered=1', { html: 'account.html', script: 'account.js', authn: fresh });
  try {
    await until(() => !acc.$('#ac-recovered').classList.contains('hidden'), { msg: '回復の案内' });
    await until(() => acc.$$('#ac-passkeys li').length === 2, { msg: 'パスキーの一覧' });
    await until(() => acc.$$('#ac-sessions li').length === 1, { msg: '端末の一覧（読み終わってから閉じる）' });
  } finally {
    acc.close();
  }
});

test('ポータルとアカウント設定: テナントのカード・2 つ目のパスキーの促し、プロフィール・パスキーの追加と削除・ログアウト', async () => {
  // 承認待ちのテナントも出す（押せない）
  const tB = await seedTenant(env, 'other', 'Other');
  const inv = await makeInvite(env, tB, { approvalMode: 'manual' });
  assert.equal((await userClient.post(`/api/invites/${inv.token}/accept`, {})).status, 200);
  const portal = await openPage(env, userClient, '/portal', { html: 'portal.html', script: 'portal.js' });
  try {
    await until(() => portal.$$('#p-tenants .room-card').length === 2, { msg: 'テナントのカード' });
    const [a, b] = portal.$$('#p-tenants .room-card');
    assert.deepEqual([a.tagName, a.getAttribute('href'), a.textContent], ['A', '/t/demo', 'Demoメンバー']);
    assert.deepEqual([b.tagName, b.textContent], ['DIV', 'Other承認待ち']);
    assert.ok(portal.$('#p-passkey').classList.contains('hidden'), 'パスキーは 2 つある');
  } finally {
    portal.close();
  }
  const extra = new SoftAuthenticator();
  const page = await openPage(env, userClient, '/account', { html: 'account.html', script: 'account.js', authn: extra, prompt: 'ノート PC' });
  try {
    await until(() => page.$('#ac-nick').value === '新人', { msg: 'プロフィール' });
    page.$('#ac-nick').value = '新人さん';
    click(page, page.$('#ac-save'));
    await until(() => page.text('#ac-msg') === '保存しました。', { msg: '保存' });
    await until(() => page.$$('#ac-passkeys li').length === 2, { msg: 'パスキー' });
    click(page, page.$('#ac-add'));
    await until(() => page.$$('#ac-passkeys li').length === 3, { msg: 'パスキーの追加' });
    // 名前を付けて、1 つ消す
    click(page, [...page.$$('#ac-passkeys li')[2].querySelectorAll('button')].find((x) => x.textContent === '名前'));
    await until(() => /ノート PC/.test(page.$$('#ac-passkeys li')[2].textContent), { msg: '名前' });
    click(page, [...page.$$('#ac-passkeys li')[0].querySelectorAll('button')].find((x) => x.textContent === '削除'));
    await until(() => page.$$('#ac-passkeys li').length === 2, { msg: '削除' });
    assert.equal(page.$$('#ac-sessions li').length, 1);
    assert.equal(page.$$('#ac-tenants li').length, 2);
    click(page, page.$('#ac-logout'));
    await until(() => page.navigations[0] === '/login', { msg: 'ログアウト' });
  } finally {
    page.close();
  }
  assert.equal((await userClient.get('/api/me')).status, 401);
});

test('招待の「ログインして参加」: ログインの後に招待画面へ戻り、「参加する」で所属ができる', async () => {
  const a = new SoftAuthenticator();
  const tB = await seedTenant(env, 'second', 'Second');
  const { client } = await newUser(env, () => a, { tenantId: tA, email: 'join@example.com', nickname: '既存' });
  const { token } = await makeInvite(env, tB);
  // ログインしていないブラウザで招待を開く → 「ログインして参加」
  const fresh = env.client();
  const inv = await openPage(env, fresh, `/invite/${token}`, { html: 'auth.html', script: 'auth.js' });
  let loginUrl;
  try {
    await until(() => buttonOf(inv, 'アカウントをお持ちの方: ログインして参加'), { msg: '招待の画面' });
    click(inv, buttonOf(inv, 'アカウントをお持ちの方: ログインして参加'));
    await until(() => inv.navigations.length === 1, { msg: 'ログインへ' });
    loginUrl = inv.navigations[0];
  } finally {
    inv.close();
  }
  assert.equal(loginUrl, `/login?returnTo=${encodeURIComponent(`/invite/${token}`)}`);
  const lp = await openPage(env, fresh, loginUrl, { html: 'auth.html', script: 'auth.js', authn: a });
  try {
    await until(() => buttonOf(lp, 'パスキーでログイン'), { msg: 'ログインの画面' });
    click(lp, buttonOf(lp, 'パスキーでログイン'));
    await until(() => lp.navigations.length === 1, { msg: 'ログイン' });
    assert.equal(lp.navigations[0], `/invite/${token}`, '招待の画面へ戻る');
  } finally {
    lp.close();
  }
  const back = await openPage(env, fresh, `/invite/${token}`, { html: 'auth.html', script: 'auth.js' });
  try {
    await until(() => buttonOf(back, 'このアカウントで参加する'), { msg: 'ログイン済みの招待の画面' });
    click(back, buttonOf(back, 'このアカウントで参加する'));
    await until(() => back.navigations.length === 1, { msg: '参加' });
    assert.equal(back.navigations[0], '/t/second');
  } finally {
    back.close();
  }
  assert.equal((await client.get('/api/me')).status, 200);
});

test('アカウント設定: すべての端末からログアウト（この端末も）→ ログインへ。ほかの端末も使えなくなる', async () => {
  const a = new SoftAuthenticator();
  const { client } = await newUser(env, () => a, { tenantId: tA, email: 'all@example.com', nickname: '全端末' });
  const other = env.client(); // 同じ人のもう 1 つの端末
  assert.equal((await login(other, a)).status, 200);
  const page = await openPage(env, client, '/account', { html: 'account.html', script: 'account.js' });
  try {
    await until(() => page.$$('#ac-sessions li').length === 2, { msg: '端末の一覧' });
    assert.equal(page.text('#ac-signout-all'), 'すべての端末からログアウト（この端末も）');
    click(page, page.$('#ac-signout-all'));
    await until(() => page.navigations[0] === '/login', { msg: 'ログアウト' });
  } finally {
    page.close();
  }
  assert.equal((await client.get('/api/me')).status, 401, 'この端末');
  assert.equal((await other.get('/api/me')).status, 401, 'ほかの端末');
});
