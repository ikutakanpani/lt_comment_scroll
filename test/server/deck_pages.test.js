'use strict';

// Stream Deck の確認用の画面（/deck-probe・/deck-bringup）。ログインだけ要る（未ログインはログインへ）。
// v2 は HTML を判定なしに出さない（app.js）ので、画面のルート（src/http/pages.js）で出す。画面の JS・Elgato のライブラリ（/sd.js）は
// 静的ファイルのまま、同じオリジンの CSP（script-src 'self'）で読める。仕様: doc/02_design/deck_controller_spec.md（v1）

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('../helpers/app');
const { SoftAuthenticator } = require('../helpers/webauthn');
const { seedTenant, newUser } = require('../helpers/flows');

let env;
let user;

test.before(async () => {
  env = await startTestApp({ pages: true });
  const tA = await seedTenant(env, 'demo', 'Demo');
  user = await newUser(env, () => new SoftAuthenticator(), { tenantId: tA, email: 'u@example.com', nickname: '利用者' });
});
test.after(async () => {
  await env?.stop();
});

/** ページを取る（client を渡すとそのログインの Cookie で）。転送は追わない */
async function get(path, client = null) {
  const headers = client ? { cookie: [...client.jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {};
  const r = await fetch(`${env.base}${path}`, { headers, redirect: 'manual' });
  return { status: r.status, headers: r.headers, text: await r.text() };
}

const PAGES = [
  ['/deck-probe', 'Stream Deck 動作確認（WebHID）', '/deck-probe.js'],
  ['/deck-bringup', 'Stream Deck + XL 起動確認', '/deck-bringup.js'],
];

test('Stream Deck の確認用の画面: ログインしていれば開ける。未ログインはログインへ（戻り先つき）', async () => {
  for (const [p, title, script] of PAGES) {
    const r = await get(p, user.client);
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('content-type'), /^text\/html/);
    assert.equal(r.headers.get('cache-control'), 'no-cache');
    assert.ok(r.text.includes(`<title>${title}</title>`), p);
    assert.ok(r.text.includes(`src="${script}"`), p);
    // 画面の JS は外部ファイルだけ（インラインのスクリプトは CSP の script-src 'self' で止まる）
    assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
    assert.doesNotMatch(r.text, /<script(?![^>]*\ssrc=)[^>]*>/, `${p} にインラインのスクリプトが無い`);

    const anon = await get(p);
    assert.equal(anon.status, 302, p);
    assert.equal(anon.headers.get('location'), `/login?returnTo=${encodeURIComponent(p)}`);
  }
});

test('Stream Deck の確認用の画面: 読み込む JS（Elgato のライブラリ /sd.js を含む）は静的ファイルで取れる。.html の直接の取得は 404 のまま', async () => {
  for (const js of ['/deck-probe.js', '/deck-bringup.js', '/sd.js']) {
    const r = await get(js);
    assert.equal(r.status, 200, js);
    assert.match(r.headers.get('content-type'), /javascript/, js);
  }
  for (const p of ['/deck-probe.html', '/deck-bringup.html']) {
    assert.equal((await get(p, user.client)).status, 404, p);
  }
});
