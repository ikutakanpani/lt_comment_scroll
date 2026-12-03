'use strict';

// PWA: manifest（/manifest.webmanifest）と Service Worker（/sw.js）の配信。仕様: doc/v2/09_portal_pwa.md §4.1・§4.3・§7.3
//   sw.js は public/sw.js を元に、起動時に計算した版（public/ の配信ファイルの中身のハッシュ）と事前キャッシュの一覧を埋めて返す
//   （ビルド工程は作らない。ファイルを変えて配信し直すと版が変わり、ブラウザが新しい版を入れる）。
//   manifest の name はサーバの設定（サイト名）から組み立てる。どちらもログイン不要（ブラウザはログイン状態と関係なく取りに来る）。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const { asyncHandler } = require('./errors');

/** 事前キャッシュ（オフライン画面が使うものだけ。§7.3） */
const SHELL = Object.freeze(['/offline.html', '/css/style.css', '/favicon.svg', '/icons/favicon-32.png', '/icons/icon-192.png']);
const DEFAULT_SITE_TITLE = 'LT Comment Scroll';
const THEME_COLOR = '#0f1419';

/** public/ の配信ファイル（.map を除く）の相対パスと中身から版を作る（16 進 12 文字。同じ中身なら同じ版） */
function computeVersion(publicDir) {
  const files = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile() && !ent.name.endsWith('.map')) files.push(p);
    }
  };
  walk(publicDir);
  const rel = (f) => path.relative(publicDir, f).split(path.sep).join('/');
  files.sort((a, b) => (rel(a) < rel(b) ? -1 : 1));
  const h = crypto.createHash('sha256');
  for (const f of files) {
    h.update(rel(f));
    h.update('\0');
    h.update(fs.readFileSync(f));
    h.update('\0');
  }
  return h.digest('hex').slice(0, 12);
}

/** public/sw.js に版と事前キャッシュの一覧を埋める */
function buildServiceWorker(publicDir, version) {
  const src = fs.readFileSync(path.join(publicDir, 'sw.js'), 'utf8');
  if (!src.includes("'__LTCS_VERSION__'") || !src.includes('__LTCS_SHELL__')) throw new Error('public/sw.js に埋め込みの目印がありません');
  return src.replace("'__LTCS_VERSION__'", JSON.stringify(version)).replace('__LTCS_SHELL__', JSON.stringify(SHELL));
}

/** manifest の中身（§4.1） */
function manifestOf(siteTitle) {
  return {
    name: siteTitle || DEFAULT_SITE_TITLE,
    short_name: 'LT',
    start_url: '/?source=pwa',
    scope: '/',
    display: 'standalone',
    background_color: THEME_COLOR,
    theme_color: THEME_COLOR,
    lang: 'ja',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}

/**
 * @param {{ pools: {app: import('pg').Pool}, publicDir: string, log?: Console }} deps
 */
function pwaRoutes({ pools, publicDir, log = console }) {
  const router = express.Router();
  const version = computeVersion(publicDir);
  const sw = buildServiceWorker(publicDir, version);

  router.get('/sw.js', (req, res) => {
    res.set({ 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.send(sw);
  });

  router.get('/manifest.webmanifest', asyncHandler(async (req, res) => {
    let title = null;
    try {
      // サーバの設定は RLS の外（ltcs_app で読める。[05] の GRANT）
      const r = await pools.app.query("SELECT value FROM server_settings WHERE key = 'site_title'");
      title = r.rowCount && typeof r.rows[0].value === 'string' ? r.rows[0].value : null;
    } catch (e) {
      log.error(`[pwa] サイト名を読めません: ${e.message}`);
    }
    res.set({ 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.send(JSON.stringify(manifestOf(title)));
  }));

  router.version = version;
  return router;
}

module.exports = { pwaRoutes, computeVersion, buildServiceWorker, manifestOf, SHELL, DEFAULT_SITE_TITLE };
