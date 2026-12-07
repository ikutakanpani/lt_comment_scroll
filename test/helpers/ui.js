'use strict';

// 画面の結合テスト: 実物の HTML と画面の JS（ES モジュール）を jsdom の上で動かす。
//   - ページの fetch は試験用のサーバへ（ログイン・ゲストの Cookie と、状態を変える要求には Origin を付ける）
//   - ページの io()（/socket.io/socket.io.js の代わり）は socket.io-client で試験用のサーバへ
//   - /vendor/livekit-client.esm.mjs は偽物（test/helpers/fake-livekit.mjs）
//   画面の JS は document・location などの大域の名前を使うので、1 度に開けるページは 1 つ（close で戻す）。
//   開発機にブラウザが無いため、見た目・操作感は確かめられない（利用者の実機で確認する）。

const fs = require('node:fs');
const path = require('node:path');
const { register } = require('node:module');
const { pathToFileURL } = require('node:url');
const { JSDOM } = require('jsdom');
const { io: ioClient } = require('socket.io-client');
const { ORIGIN } = require('./app');

register('./ui-loader.mjs', pathToFileURL(__filename));

const PUBLIC = path.join(__dirname, '..', '..', 'public');
const nodeFetch = globalThis.fetch; // ページの fetch を差し替える前の本物
const GLOBALS = ['window', 'document', 'location', 'history', 'localStorage', 'sessionStorage', 'navigator', 'CSS', 'requestAnimationFrame',
  'cancelAnimationFrame', 'io', 'fetch', 'alert', 'confirm', 'prompt', 'getComputedStyle', 'HTMLElement', 'Node', 'Element'];
let seq = 0;
let current = null;

const cssEscape = (s) => String(s).replace(/[^a-zA-Z0-9_ -￿-]/g, (c) => `\\${c}`);

/**
 * ページを開く。
 * @param {object} env startTestApp の戻り値
 * @param {import('./app').TestClient|null} client Cookie を使うクライアント（ログイン・ゲスト）
 * @param {string} url ページのパス（例 /t/demo/lt1/tr/main/display）
 * @param {{ html: string, script: string, confirm?: boolean, prompt?: string|null, authn?: object, setup?: (w: Window) => void }} opts
 *   html は public/ からのファイル名、script は public/js/ からのファイル名。authn を渡すと、パスキー（navigator.credentials）を
 *   その偽の認証器（helpers/webauthn.js の SoftAuthenticator）で答える。ページの移動（common.js の navigate）は navigations に残る。
 *   setup は画面の JS を読み込む前に window を整える（Service Worker・端末の名乗りの偽物など）。
 */
async function openPage(env, client, url, { html, script, confirm = true, prompt = null, authn = null, setup = null } = {}) {
  if (current) throw new Error('前のページを閉じてください');
  const dom = new JSDOM(fs.readFileSync(path.join(PUBLIC, html), 'utf8'), { url: ORIGIN + url, pretendToBeVisual: true });
  const w = dom.window;
  const cookie = () => (client ? [...client.jar].map(([k, v]) => `${k}=${v}`).join('; ') : '');
  const sockets = [];
  const opened = [];
  // jsdom に無いもの
  w.CSS = { escape: cssEscape };
  w.Element.prototype.scrollTo = function scrollTo() {};
  // canvas の描画（参加 QR）。jsdom には無いので、描いたことだけ数える偽物
  w.HTMLCanvasElement.prototype.getContext = function getContext() {
    const canvas = this;
    canvas.__fills = 0;
    return {
      fillStyle: '#000',
      fillRect() { canvas.__fills += 1; },
      // 映像の絵を写す（会場モニターの「止めた絵」の控え。09 §7.17）。写した回数と、写した元（偽のトラックが付けた名前）を覚える
      drawImage(src) {
        canvas.__draws = (canvas.__draws || 0) + 1;
        canvas.__src = src && src.dataset ? src.dataset.src || null : null;
      },
    };
  };
  w.Element.prototype.animate = function animate() {
    return { cancel() {}, finish() {}, set onfinish(f) { this._f = f; }, set oncancel(f) { this._c = f; } };
  };
  w.open = (href, name) => { opened.push({ href, name }); return null; };
  const alerts = [];
  w.alert = (m) => { alerts.push(String(m)); };
  w.confirm = () => confirm;
  w.prompt = () => prompt;
  const navigations = [];
  w.__navigate = (href) => { navigations.push(href); };
  if (authn) {
    // パスキー: JSON の options をそのまま偽の認証器へ（自動入力（conditional）は答えない）
    w.PublicKeyCredential = function PublicKeyCredential() {};
    w.PublicKeyCredential.parseCreationOptionsFromJSON = (o) => ({ __json: o });
    w.PublicKeyCredential.parseRequestOptionsFromJSON = (o) => ({ __json: o });
    w.PublicKeyCredential.isConditionalMediationAvailable = async () => false;
    Object.defineProperty(w.navigator, 'credentials', {
      configurable: true,
      value: {
        create: async ({ publicKey }) => { const r = authn.register(publicKey.__json, { origin: ORIGIN }); return { toJSON: () => r }; },
        get: async ({ publicKey }) => { const r = authn.login(publicKey.__json, { origin: ORIGIN }); return { toJSON: () => r }; },
      },
    });
  }
  w.fetch = async (input, init = {}) => {
    const u = new URL(String(input), w.location.href);
    // ページの外（別のオリジン）への通信は本物へ。fetch は大域の名前なので、同じプロセスで動くサーバ側の通信
    // （中継サーバの疎通確認・照合など。LiveKit の SDK は大域の fetch を使う）も、ページを開いている間はここを通る
    if (u.origin !== new URL(ORIGIN).origin) return nodeFetch(input, init);
    const method = String(init.method || 'GET').toUpperCase();
    const headers = { ...(init.headers || {}) };
    const c = cookie();
    if (c) headers.cookie = c;
    if (method !== 'GET' && method !== 'HEAD') headers.origin = ORIGIN;
    const res = await nodeFetch(env.base + u.pathname + u.search, { method, headers, body: init.body });
    // ログイン・回復などで受け取った Cookie は、そのクライアントに覚えさせる（以後の要求・Socket に付く）
    if (client) {
      for (const sc of res.headers.getSetCookie()) {
        const [pair, ...attrs] = sc.split(';');
        const i = pair.indexOf('=');
        const name = pair.slice(0, i).trim();
        const value = pair.slice(i + 1).trim();
        const maxAge = attrs.map((a) => a.trim()).find((a) => /^max-age=/i.test(a));
        if (!value || (maxAge && Number(maxAge.split('=')[1]) <= 0)) client.jar.delete(name);
        else client.jar.set(name, value);
      }
    }
    return res;
  };
  w.io = () => {
    const extraHeaders = { origin: ORIGIN };
    const c = cookie();
    if (c) extraHeaders.cookie = c;
    const s = ioClient(env.base, { transports: ['websocket'], extraHeaders, forceNew: true, reconnectionDelay: 200 });
    sockets.push(s);
    return s;
  };
  if (setup) setup(w);
  const saved = {};
  for (const name of GLOBALS) {
    saved[name] = Object.getOwnPropertyDescriptor(globalThis, name);
    const value = name === 'window' ? w : w[name];
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true, enumerable: false });
  }
  globalThis.__livekit = { connects: [], disconnects: 0 };
  // ページが作るタイマー（定期の取り直し・メッセージを消すなど）は、閉じるときに止める
  // （閉じた後に動いて document を探さないように。試験のプロセスが終わるように）
  const intervals = new Set();
  const timeouts = new Set();
  const realSetInterval = globalThis.setInterval;
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setInterval = (fn, ms, ...args) => {
    const t = realSetInterval(fn, ms, ...args);
    intervals.add(t);
    return t;
  };
  globalThis.setTimeout = (fn, ms, ...args) => {
    const t = realSetTimeout((...a) => { timeouts.delete(t); fn(...a); }, ms, ...args);
    timeouts.add(t);
    return t;
  };
  saved.__setInterval = realSetInterval;
  saved.__setTimeout = realSetTimeout;
  saved.__intervals = intervals;
  saved.__timeouts = timeouts;
  current = { w, sockets, saved };
  const page = {
    window: w,
    document: w.document,
    sockets,
    opened,
    alerts,
    navigations,
    $: (sel) => w.document.querySelector(sel),
    $$: (sel) => [...w.document.querySelectorAll(sel)],
    text: (sel) => {
      const n = w.document.querySelector(sel);
      return n ? n.textContent : null;
    },
    close() {
      for (const t of saved.__intervals) clearInterval(t);
      for (const t of saved.__timeouts) clearTimeout(t);
      globalThis.setInterval = saved.__setInterval;
      globalThis.setTimeout = saved.__setTimeout;
      for (const s of sockets) s.close();
      // 元からあった名前（fetch・navigator など）は戻す。DOM の名前（document など）は閉じたページのものを残す
      // （閉じる時に通信の途中だった画面の処理が後から続いても、ReferenceError で試験のプロセスを落とさないように）
      for (const name of GLOBALS) {
        if (saved[name]) Object.defineProperty(globalThis, name, saved[name]);
      }
      current = null;
      w.close();
    },
  };
  try {
    await import(`${pathToFileURL(path.join(PUBLIC, 'js', script)).href}?page=${++seq}`);
  } catch (e) {
    page.close(); // 読み込みに失敗しても、次のページを開けるように戻す
    throw e;
  }
  return page;
}

/** 条件が満たされるまで待つ（ms を越えたら例外。msg は失敗の説明）。 */
async function until(fn, { ms = 3000, msg = '条件' } = {}) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`${msg}が満たされません（最後の値: ${last && last.message ? last.message : JSON.stringify(last)}）`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** クリック・入力の小物 */
function click(page, node) {
  if (!node) throw new Error('押す要素がありません');
  node.dispatchEvent(new page.window.MouseEvent('click', { bubbles: true }));
}

// ===== 応答を止めておく小道具（openPage の setup に渡す）=====
// サーバは処理を終えている（一覧を読み終えた）が、画面へはまだ届かない状態を作り、応答を待つ間に届いた知らせとの
// 順序の取り違えを試す（遅い機械でだけ起きる競合を、決め打ちで再現する）。h.on の間に始まったものを止め、h.release() で渡す。
function holder(wrap) {
  const h = { on: false, held: [] };
  h.setup = (w) => wrap(w, h);
  h.release = () => {
    h.on = false;
    for (const f of h.held.splice(0)) f();
  };
  return h;
}

/** Socket の要求（event）の応答を止める */
function holdAcks(event) {
  return holder((w, h) => {
    const make = w.io;
    w.io = (...args) => {
      const s = make(...args);
      const emit = s.emit.bind(s);
      s.emit = (name, ...rest) => {
        const cb = rest[rest.length - 1];
        if (name === event && h.on && typeof cb === 'function') {
          rest[rest.length - 1] = (...res) => { h.held.push(() => cb(...res)); };
        }
        return emit(name, ...rest);
      };
      return s;
    };
  });
}

/** 画面の GET（pathname が一致するもの）の応答を止める */
function holdFetch(pathname) {
  return holder((w, h) => {
    const orig = w.fetch;
    w.fetch = async (input, init = {}) => {
      const u = new URL(String(input), w.location.href);
      const get = String(init.method || 'GET').toUpperCase() === 'GET';
      if (!h.on || !get || u.pathname !== pathname) return orig(input, init);
      const res = await orig(input, init);
      return new Promise((resolve) => { h.held.push(() => resolve(res)); });
    };
  });
}

module.exports = { openPage, until, click, holdAcks, holdFetch };
