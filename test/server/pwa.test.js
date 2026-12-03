'use strict';

// PWA: manifest・sw.js・オフライン画面の配信と、Service Worker の振る舞い（ブラウザが無いので、sw.js を偽の self・caches・fetch の
// 上で動かして確かめる）。仕様: doc/v2/09_portal_pwa.md §4.1・§4.3・§4.7・§7.3

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { startTestApp, ORIGIN } = require('../helpers/app');
const { computeVersion, buildServiceWorker, SHELL } = require('../../src/http/pwaRoutes');

const PUBLIC = path.join(__dirname, '..', '..', 'public');
let env;

test.before(async () => {
  env = await startTestApp({ pages: true });
});
test.after(async () => {
  await env?.stop();
});

test('配信: manifest（名前はサーバの設定のサイト名）・sw.js（版と事前キャッシュの一覧を埋める）・オフライン画面。どれもログインなしで取れる', async () => {
  const m = await fetch(`${env.base}/manifest.webmanifest`);
  assert.equal(m.status, 200);
  assert.match(m.headers.get('content-type'), /^application\/manifest\+json/);
  const body = await m.json();
  assert.deepEqual(
    [body.name, body.short_name, body.start_url, body.scope, body.display, body.theme_color, body.background_color, body.lang],
    ['LT Comment Scroll', 'LT', '/?source=pwa', '/', 'standalone', '#0f1419', '#0f1419', 'ja'],
  );
  assert.deepEqual(body.icons.map((i) => [i.src, i.sizes, i.purpose || 'any']), [
    ['/icons/icon-192.png', '192x192', 'any'], ['/icons/icon-512.png', '512x512', 'any'], ['/icons/maskable-512.png', '512x512', 'maskable'],
  ]);
  for (const icon of [...body.icons.map((i) => i.src), '/icons/apple-touch-icon.png']) {
    const r = await fetch(`${env.base}${icon}`);
    assert.deepEqual([r.status, r.headers.get('content-type')], [200, 'image/png'], icon);
  }
  await env.su.query(`INSERT INTO server_settings (key, value) VALUES ('site_title', '"Demo LT"')
                      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  assert.equal((await (await fetch(`${env.base}/manifest.webmanifest`)).json()).name, 'Demo LT');

  const sw = await fetch(`${env.base}/sw.js`);
  assert.equal(sw.status, 200);
  assert.match(sw.headers.get('content-type'), /^text\/javascript/);
  assert.equal(sw.headers.get('cache-control'), 'no-cache');
  const src = await sw.text();
  assert.ok(!src.includes('__LTCS_'), '目印が残っていない');
  assert.ok(src.includes(`const VERSION = "${computeVersion(PUBLIC)}";`));
  assert.ok(src.includes(`const SHELL = ${JSON.stringify(SHELL)};`));
  // 事前キャッシュするものは、ログインなしで 200（1 つでも取れないと Service Worker が入らない）
  for (const p of SHELL) assert.equal((await fetch(`${env.base}${p}`)).status, 200, p);
  const off = await fetch(`${env.base}/offline.html`);
  assert.match(off.headers.get('content-type'), /text\/html/);
  assert.match(await off.text(), /接続できません/);
});

test('画面の題名: 配る HTML の既定の名前を、サーバの設定のサイト名に置き換える（設定が無ければ既定の名前。危ない文字は無害にする）', async () => {
  const setTitle = (v) => (v === null
    ? env.su.query("DELETE FROM server_settings WHERE key = 'site_title'")
    : env.su.query("INSERT INTO server_settings (key, value) VALUES ('site_title', to_jsonb($1::text)) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [v]));
  const page = async (p) => {
    const r = await fetch(`${env.base}${p}`, { redirect: 'manual' });
    return { status: r.status, type: r.headers.get('content-type'), cache: r.headers.get('cache-control'), html: await r.text() };
  };
  const titleOf = (html) => (/<title>([^<]*)<\/title>/.exec(html) || [])[1];
  const metaOf = (html) => (/<meta name="application-name" content="([^"]*)" \/>/.exec(html) || [])[1];
  try {
    // 設定が無い: 既定の名前のまま（ファイルそのまま）
    await setTitle(null);
    const plain = await page('/login');
    assert.deepEqual([plain.status, plain.cache], [200, 'no-cache']);
    assert.match(plain.type, /^text\/html; charset=utf-8/i);
    assert.equal(plain.html, fs.readFileSync(path.join(PUBLIC, 'auth.html'), 'utf8'));
    assert.equal(titleOf((await page('/no-such-page/x/y/z')).html), '見つかりません — LT Comment Scroll');

    // 設定がある: <title> と、画面の JS へ渡す <meta name="application-name">（common.js の SITE_NAME）
    await setTitle('Demo LT');
    for (const [p, title] of [['/login', 'Demo LT'], ['/offline.html', '接続できません — Demo LT'], ['/terms', 'Demo LT']]) {
      const r = await page(p);
      assert.equal(r.status, 200, p);
      assert.equal(titleOf(r.html), title, p);
      assert.equal(metaOf(r.html), 'Demo LT', p);
      assert.ok(!/<title>[^<]*LT Comment Scroll/.test(r.html), p);
    }
    // 見つからないページ（権限が無い・URL が違う）も
    const nf = await page('/no-such-page/x/y/z');
    assert.deepEqual([nf.status, titleOf(nf.html)], [404, '見つかりません — Demo LT']);
    // 変えたら、次に開いた画面からすぐ効く
    await setTitle('別の名前');
    assert.equal(titleOf((await page('/login')).html), '別の名前');
    // HTML として意味を持つ文字・置き換えの記号は、文字として入る
    await setTitle('A&B <script>alert(1)</script> "x" $& $1');
    const esc = await page('/login');
    assert.equal(titleOf(esc.html), 'A&amp;B &lt;script&gt;alert(1)&lt;/script&gt; &quot;x&quot; $&amp; $1');
    assert.equal(metaOf(esc.html), 'A&amp;B &lt;script&gt;alert(1)&lt;/script&gt; &quot;x&quot; $&amp; $1');
    assert.ok(!esc.html.includes('<script>alert(1)</script>'));
  } finally {
    await setTitle(null);
  }
});

test('画面の題名: どの画面の HTML も、<title> の既定の名前がサイト名に置き換わる。ポータルの見出し（data-site-name）も', () => {
  const { applySiteTitle } = require('../../src/http/site');
  const files = fs.readdirSync(PUBLIC).filter((f) => f.endsWith('.html'));
  assert.ok(files.length >= 20);
  for (const f of files) {
    const html = fs.readFileSync(path.join(PUBLIC, f), 'utf8');
    assert.equal(applySiteTitle(html, null), html, `${f}: 設定が無ければそのまま`);
    const out = applySiteTitle(html, 'Demo LT');
    assert.equal((out.match(/<title>/g) || []).length, 1, f);
    assert.ok(!/<title>[^<]*LT Comment Scroll/.test(out), `${f}: 題名に既定の名前が残らない`);
    assert.match(out, /<meta name="application-name" content="Demo LT" \/>/, f);
    // 題名とポータルの見出しのほかは変えない（サーバ管理の「空なら『LT Comment Scroll』」の説明など）
    assert.equal(out.replace(/<title>[^<]*<\/title>\n {2}<meta name="application-name"[^>]*>/, '').replace(/(data-site-name>)[^<]*/, '$1').length,
      html.replace(/<title>[^<]*<\/title>/, '').replace(/(data-site-name>)[^<]*/, '$1').length, f);
  }
  assert.match(applySiteTitle(fs.readFileSync(path.join(PUBLIC, 'portal.html'), 'utf8'), 'Demo LT'), /<strong data-site-name>Demo LT<\/strong>/);
});

test('版: 同じ中身なら同じ版、1 つでも変えると変わる（.map は数えない）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ltcs-pwa-'));
  try {
    fs.mkdirSync(path.join(dir, 'js'));
    fs.writeFileSync(path.join(dir, 'js', 'a.js'), 'a');
    fs.writeFileSync(path.join(dir, 'sw.js'), "const VERSION = '__LTCS_VERSION__'; const SHELL = __LTCS_SHELL__;");
    const v1 = computeVersion(dir);
    assert.match(v1, /^[0-9a-f]{12}$/);
    assert.equal(computeVersion(dir), v1);
    fs.writeFileSync(path.join(dir, 'js', 'a.js.map'), 'map');
    assert.equal(computeVersion(dir), v1, '.map は数えない');
    fs.writeFileSync(path.join(dir, 'js', 'a.js'), 'b');
    assert.notEqual(computeVersion(dir), v1);
    assert.match(buildServiceWorker(dir, 'abc'), /const VERSION = "abc"; const SHELL = \["\/offline.html"/);
    fs.writeFileSync(path.join(dir, 'sw.js'), 'no marks');
    assert.throws(() => buildServiceWorker(dir, 'abc'), /目印/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** sw.js を偽の Service Worker の環境で動かす。dispatch(type, init) は respondWith の応答（しなければ null）を返す */
function loadServiceWorker(source, fetchImpl) {
  const listeners = {};
  const store = new Map(); // キャッシュの名前 → (パス → Response)
  const calls = { skipWaiting: 0, claim: 0 };
  const pathOf = (x) => new URL(typeof x === 'string' ? x : x.url, ORIGIN).pathname;
  const cacheOf = (name) => {
    if (!store.has(name)) store.set(name, new Map());
    const m = store.get(name);
    return {
      addAll: async (paths) => {
        for (const p of paths) {
          const r = await fetchImpl(new URL(p, ORIGIN).href);
          if (!r.ok) throw new TypeError(`addAll: ${p}`);
          m.set(p, r);
        }
      },
      match: async (x) => (m.get(pathOf(x)) ? m.get(pathOf(x)).clone() : undefined),
    };
  };
  const caches = { open: async (name) => cacheOf(name), keys: async () => [...store.keys()], delete: async (name) => store.delete(name) };
  const self = {
    location: new URL('/sw.js', ORIGIN),
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
    skipWaiting: async () => { calls.skipWaiting += 1; },
    clients: { claim: async () => { calls.claim += 1; } },
  };
  vm.runInContext(source, vm.createContext({ self, caches, fetch: (x) => fetchImpl(typeof x === 'string' ? x : x.url), URL, Response }));
  const dispatch = async (type, init = {}) => {
    const waits = [];
    let responded = null;
    const ev = { ...init, waitUntil: (p) => waits.push(p), respondWith: (p) => { responded = Promise.resolve(p); } };
    for (const fn of listeners[type] || []) fn(ev);
    await Promise.all(waits);
    return responded ? responded : null;
  };
  return { dispatch, store, calls };
}

test('Service Worker: 事前キャッシュ（版ごと）・古い版の片付け・利用者の画面はネットワーク優先でつながらなければオフライン画面・ほかは素通し', async () => {
  let online = true;
  const fetchImpl = async (url) => {
    if (!online) throw new TypeError('Failed to fetch');
    return new Response(`net:${new URL(url).pathname}`, { status: 200 });
  };
  const sw = loadServiceWorker(buildServiceWorker(PUBLIC, 'v1test'), fetchImpl);
  sw.store.set('ltcs-shell-old', new Map());
  sw.store.set('other-app', new Map());
  // 入れる: 事前キャッシュ → すぐ有効に
  await sw.dispatch('install');
  assert.deepEqual([...sw.store.get('ltcs-shell-v1test').keys()], [...SHELL]);
  assert.equal(sw.calls.skipWaiting, 1);
  // 有効にする: 古い版の枠だけ消す（ほかのキャッシュは触らない）→ 開いている画面を制御する
  await sw.dispatch('activate');
  assert.deepEqual([...sw.store.keys()].sort(), ['ltcs-shell-v1test', 'other-app']);
  assert.equal(sw.calls.claim, 1);

  const nav = (p) => sw.dispatch('fetch', { request: { url: ORIGIN + p, method: 'GET', mode: 'navigate' } });
  const get = (p, method = 'GET') => sw.dispatch('fetch', { request: { url: new URL(p, ORIGIN).href, method, mode: 'cors' } });
  const pages = ['/', '/portal', '/account', '/t/demo', '/t/demo/lt1', '/t/demo/lt1/tr/main', '/t/demo/lt1/p/abc', '/t/demo/lt1/p/abc/present'];
  for (const p of pages) assert.equal(await (await nav(p)).text(), `net:${p}`, `${p} はネットワーク`);
  // 素通し: 認証・キオスク・管理・ステージ画面・API・Socket・JS（常にネットワーク）・別のオリジン・GET 以外
  const through = ['/login', '/invite/x', '/g/x', '/recover/x', '/kiosk', '/sys', '/t/demo/admin', '/t/demo/lt1/manage',
    '/t/demo/lt1/moderation', '/t/demo/lt1/tr/main/live', '/t/demo/lt1/tr/main/display', '/t/demo/lt1/tr/main/control',
    '/t/demo/lt1/tr/main/multiview', '/t/demo/lt1/p/abc/live'];
  for (const p of through) assert.equal(await nav(p), null, `${p} は素通し`);
  for (const p of ['/api/me', '/socket.io/?EIO=4&transport=polling', '/js/watch.js', '/vendor/livekit-client.esm.mjs', 'https://other.example.test/x.js']) {
    assert.equal(await get(p), null, p);
  }
  assert.equal(await get('/css/style.css', 'POST'), null);
  assert.equal(await (await get('/css/style.css')).text(), 'net:/css/style.css', 'つながれば枠もネットワーク');

  // つながらない: 利用者の画面はオフライン画面、枠はキャッシュ、素通しのものは扱わない
  online = false;
  assert.equal(await (await nav('/t/demo/lt1/tr/main')).text(), 'net:/offline.html');
  assert.equal(await (await get('/css/style.css')).text(), 'net:/css/style.css');
  assert.equal(await nav('/kiosk'), null);

  // ログアウト: 今の版の枠のほかは消す
  await sw.dispatch('message', { data: { type: 'logout' } });
  assert.deepEqual([...sw.store.keys()], ['ltcs-shell-v1test']);
});
