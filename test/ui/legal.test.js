'use strict';

// 利用規約・プライバシーポリシー: 公開の API・画面（/terms・/privacy）・登録とゲスト参加の画面からのリンク・
// サーバの設定でのひな形の読み込み。仕様: doc/v2/11_general_elements.md A-8、09 §7.4

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, seedEvent, newUser, makeInvite } = require('../helpers/flows');
const { createGuestLink } = require('../../src/auth/guests');
const { openPage, until, click } = require('../helpers/ui');

const authnFactory = () => new SoftAuthenticator();
let env;
let tA;
let ev;
let sa;

test.before(async () => {
  env = await startTestApp({ pages: true });
  tA = await seedTenant(env, 'demo', 'Demo');
  ev = await seedEvent(env, tA, { slug: 'lt1', title: 'LT 大会' });
  sa = await newUser(env, authnFactory, { tenantId: tA, email: 'sa@example.com', nickname: 'サーバ管理者' });
  await env.su.query('UPDATE users SET is_server_admin = true WHERE id = $1', [sa.userId]);
});
test.after(async () => {
  await env?.stop();
});

const setting = (key, value) => env.su.query(
  `INSERT INTO server_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
  [key, JSON.stringify(value)],
);

test('API と画面: 設定が無ければ「まだ用意されていません」、あれば文面を文字のまま（HTML として解釈しない）。ログイン不要', async () => {
  const anon = env.client();
  const none = await anon.get('/api/legal/terms');
  assert.equal(none.status, 200);
  assert.deepEqual([none.body.title, none.body.text], ['利用規約', null]);
  assert.equal((await anon.get('/api/legal/nope')).status, 404);
  assert.equal((await anon.get('/api/legal/__proto__')).status, 404);
  for (const p of ['/terms', '/privacy']) assert.equal((await anon.get(p)).status, 200, p);

  let page = await openPage(env, null, '/terms', { html: 'legal.html', script: 'legal.js' });
  try {
    await until(() => page.text('#l-title') === '利用規約', { msg: '見出し' });
    assert.match(page.text('#l-text'), /まだ用意されていません/);
  } finally {
    page.close();
  }
  await setting('privacy_policy', '第1条 <b>太字にしない</b>\n第2条');
  await setting('site_title', 'Demo LT');
  page = await openPage(env, null, '/privacy', { html: 'legal.html', script: 'legal.js' });
  try {
    await until(() => page.text('#l-title') === 'プライバシーポリシー', { msg: '見出し' });
    assert.equal(page.text('#l-text'), '第1条 <b>太字にしない</b>\n第2条');
    assert.equal(page.$('#l-text b'), null, 'HTML として解釈しない');
    assert.equal(page.document.title, 'プライバシーポリシー — Demo LT');
    assert.match(page.text('#l-updated'), /最終更新/);
  } finally {
    page.close();
  }
});

test('登録とゲスト参加の画面: 規約の同意の欄から、利用規約・プライバシーポリシーを別のタブで開ける', async () => {
  const { token } = await makeInvite(env, tA);
  let page = await openPage(env, env.client(), `/invite/${token}`, { html: 'auth.html', script: 'auth.js' });
  const linksOf = (p) => p.$$('#a-body label a').map((a) => [a.textContent, a.getAttribute('href'), a.getAttribute('target'), a.getAttribute('rel')]);
  try {
    await until(() => page.$$('#a-body label a').length === 2, { msg: '招待の画面の同意の欄' });
    assert.deepEqual(linksOf(page), [['利用規約', '/terms', '_blank', 'noopener'], ['プライバシーポリシー', '/privacy', '_blank', 'noopener']]);
  } finally {
    page.close();
  }
  const link = await createGuestLink(env.sys, { cipher: env.deps.cipher, publicOrigin: ORIGIN }, { tenantId: tA, eventId: ev.eventId });
  page = await openPage(env, env.client(), `/g/${link.url.split('/').pop()}`, { html: 'auth.html', script: 'auth.js' });
  try {
    await until(() => page.$$('#a-body label a').length === 2, { msg: 'ゲスト参加の画面の同意の欄' });
    assert.equal(linksOf(page)[1][1], '/privacy');
  } finally {
    page.close();
  }
});

test('サーバの設定: ひな形を読み込み（入力中なら確かめる）、【】を書き換えて保存すると /terms に出る', async () => {
  const page = await openPage(env, sa.client, '/sys#settings', { html: 'sys.html', script: 'sys.js' });
  try {
    await until(() => !page.$('#tab-settings').classList.contains('hidden'), { msg: '設定のタブ' });
    assert.equal(page.$('#s-settings-save').disabled, true, '読み込むまでは保存できない');
    await until(() => !page.$('#s-terms-template').disabled, { msg: '設定の読み込み' });
    click(page, page.$('#s-terms-template'));
    await until(() => page.$('#s-terms').value.includes('第1条（適用）'), { msg: `利用規約のひな形（${page.text('#s-msg')}）` });
    assert.match(page.$('#s-terms').value, /【運営者名】/);
    click(page, page.$('#s-privacy-template'));
    await until(() => page.$('#s-privacy').value.includes('2. 取得する情報'), { msg: 'プライバシーポリシーのひな形' });
    page.$('#s-terms').value = page.$('#s-terms').value.split('\n').slice(2).join('\n').replaceAll('【運営者名】', 'Demo 運営');
    click(page, page.$('#s-settings-save'));
    await until(async () => {
      const r = await env.su.query("SELECT value FROM server_settings WHERE key = 'terms'");
      return r.rowCount && r.rows[0].value.includes('Demo 運営');
    }, { msg: `保存（${page.text('#s-msg')}）` });
  } finally {
    page.close();
  }
  const terms = (await env.client().get('/api/legal/terms')).body;
  assert.match(terms.text, /^利用規約/);
  assert.ok(!terms.text.includes('【運営者名】'));
});
