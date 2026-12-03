// Service Worker（scope /）。仕様: doc/v2/09_portal_pwa.md §4.3・§4.4・§4.7・§7.3
//   LT が配信するときに、版（public/ の配信ファイルから起動時に計算したハッシュ）と事前キャッシュの一覧を埋める
//   （src/http/pwaRoutes.js。ビルド工程は無い）。ファイルを 1 つでも変えて配信し直すと版が変わり、ブラウザが新しい版を入れる。
//
//   方針（§7.3）:
//   - 事前キャッシュは、オフライン画面が使うもの（offline.html・style.css・アイコン）だけ。配信は常にネットワーク優先で、
//     キャッシュはつながらないときだけ使う（配信の直後に古い JS と新しい HTML が混ざらない。キオスク・ステージ画面も常に最新）。
//   - 画面の HTML は、利用者の画面（ポータル・アカウント・テナントのホーム・大会・トラック・演目・発表）だけ扱い、
//     つながらなければオフライン画面を返す。HTML はキャッシュしない（ログイン状態・権限の取り違えを防ぐ）。
//   - API・Socket.IO・LiveKit、会場の機器向け（キオスク・ステージ画面）・管理画面・認証の画面は触らない（素通し）。
//   - 新しい版は入れたらすぐ有効にする（skipWaiting）。開いている画面は「新しい版があります［更新］」を出す（js/pwa.js）。
/* global self, caches */
'use strict';

const VERSION = '__LTCS_VERSION__';
const SHELL = __LTCS_SHELL__;
const PREFIX = 'ltcs-shell-';
const CACHE = PREFIX + VERSION;
const OFFLINE = '/offline.html';

/** Service Worker が扱う画面（つながらなければオフライン画面）か。ほかは素通し */
function handledPage(pathname) {
  if (pathname === '/' || pathname === '/portal' || pathname === '/account') return true;
  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] !== 't') return false;
  if (parts.length === 2) return true; //                                       /t/{tenant}
  if (parts.length === 3) return parts[2] !== 'admin'; //                       /t/{tenant}/{event}（テナント管理は除く）
  if (parts.length === 5 && (parts[3] === 'tr' || parts[3] === 'p')) return true; // トラック視聴・演目ページ
  return parts.length === 6 && parts[3] === 'p' && parts[5] === 'present'; //   発表ページ
}

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith(PREFIX) && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.mode === 'navigate') {
    if (!handledPage(url.pathname)) return;
    event.respondWith(fetch(req).catch(() => caches.open(CACHE).then((c) => c.match(OFFLINE))));
    return;
  }
  if (SHELL.includes(url.pathname)) {
    event.respondWith(fetch(req).catch(() => caches.open(CACHE).then((c) => c.match(url.pathname))));
  }
});

// ログアウトしたとき（念のため）: アプリの枠の今の版のほかは消す（枠には個人の情報を入れない）
self.addEventListener('message', (event) => {
  if (!event.data || event.data.type !== 'logout') return;
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
});
