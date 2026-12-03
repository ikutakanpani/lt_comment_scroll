'use strict';

// ログインの画面の入力欄の自動入力（Conditional UI）の見張り（2026-11-30 夜の撮影で見つかった不具合の再発の見張り）:
//   ブラウザが自動入力の要求をすぐ断る環境（パスキーの置き場の無いブラウザなど）で、間をあけずにやり直し、
//   1 秒に何十回も options を要求して、同じ IP のログインの回数の上限（会場の Wi-Fi では全員で共有）を使い切っていた。
// 仕様: doc/v2/09_portal_pwa.md §2.1、03_accounts_auth.md §4・§13

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('../helpers/app');
const { openPage, until } = require('../helpers/ui');

let env;

test.before(async () => {
  env = await startTestApp({ pages: true });
});
test.after(async () => {
  await env?.stop();
});

/** 自動入力の要求をすぐ断るブラウザ（DOMException は数の code を持つ）。options の要求を数える */
function rejectingBrowser(counter) {
  return (w) => {
    w.PublicKeyCredential = function PublicKeyCredential() {};
    w.PublicKeyCredential.isConditionalMediationAvailable = async () => true;
    w.PublicKeyCredential.parseRequestOptionsFromJSON = (o) => ({ __json: o });
    // webauthn.js は PublicKeyCredential を大域の名前でも引く（試験の土台は window の分しか差し替えない）
    globalThis.PublicKeyCredential = w.PublicKeyCredential;
    Object.defineProperty(w.navigator, 'credentials', {
      configurable: true,
      value: { get: async () => { throw new w.DOMException("Resident credentials or empty 'allowCredentials' lists are not supported at this time.", 'NotSupportedError'); } },
    });
    const real = w.fetch;
    w.fetch = (input, init) => {
      if (String(input).includes('/api/auth/passkey/options')) counter.options += 1;
      return real(input, init);
    };
  };
}

test('自動入力をブラウザがすぐ断るときは、やり直さない（要求は 1 回）。英語の誤りの文も出さない', async () => {
  const counter = { options: 0 };
  const page = await openPage(env, env.client(), '/login', { html: 'auth.html', script: 'auth.js', setup: rejectingBrowser(counter) });
  try {
    await until(() => counter.options >= 1, { msg: '自動入力の要求' });
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(counter.options, 1, '間をあけずにやり直さない');
    assert.ok(page.$('#a-msg').classList.contains('hidden'), '自動入力の失敗は黙ってあきらめる（ボタンでは入れる）');
    assert.doesNotMatch(page.text('#a-body'), /not supported/);
  } finally {
    page.close();
    delete globalThis.PublicKeyCredential;
  }
});

test('選んだパスキーをサーバが断ったときは、知らせて少し待ってからやり直す（5 回まで）', async () => {
  const counter = { options: 0 };
  // 自動入力で選ばれた（形だけの）応答を返すブラウザ。サーバは「登録されていない」と断る
  const setup = (w) => {
    rejectingBrowser(counter)(w);
    const id = Buffer.from('unknown-credential-0123456789').toString('base64url');
    w.navigator.credentials.get = async () => ({
      id, rawId: id, type: 'public-key',
      toJSON: () => ({
        id, rawId: id, type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON: 'e30', authenticatorData: 'AAAA', signature: 'AAAA' },
      }),
    });
  };
  const page = await openPage(env, env.client(), '/login', { html: 'auth.html', script: 'auth.js', setup });
  try {
    await until(() => !page.$('#a-msg').classList.contains('hidden'), { msg: '知らせ' });
    assert.ok(counter.options >= 1);
    const first = counter.options;
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(counter.options, first, 'すぐにはやり直さない');
    await until(() => counter.options === first + 1, { msg: '少し待ってからやり直す', timeout: 4000 });
  } finally {
    page.close();
    delete globalThis.PublicKeyCredential;
  }
});
