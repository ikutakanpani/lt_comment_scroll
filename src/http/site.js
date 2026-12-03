'use strict';

// サイト名（サーバの設定 `site_title`）を、配る HTML に入れる。仕様: doc/v2/09_portal_pwa.md §7.11
//   画面の HTML は静的なファイルで、タブの題名に既定の名前（LT Comment Scroll）が書いてある。配るときに、
//   <title> の中の既定の名前と、data-site-name の付いた要素の中身を、設定のサイト名に置き換える。
//   画面の JS が題名を組み立て直すときのために、<meta name="application-name"> でも渡す（common.js の SITE_NAME）。
//   設定が無ければ何も変えない（既定の名前のまま）。

const DEFAULT_SITE_TITLE = 'LT Comment Scroll';

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * サーバの設定のサイト名（無ければ null）。読めなくても画面は出す（既定の名前で）ので、投げない。
 * サーバの設定は RLS の外（ltcs_app で読める。05 の GRANT）。
 * @param {{ app: import('pg').Pool }} pools
 * @param {{ error: (m: string) => void }} [log]
 * @returns {Promise<string|null>}
 */
async function readSiteTitle(pools, log = console) {
  try {
    const r = await pools.app.query("SELECT value FROM server_settings WHERE key = 'site_title'");
    const v = r.rowCount ? r.rows[0].value : null;
    return typeof v === 'string' && v.trim() ? v : null;
  } catch (e) {
    log.error(`[site] サイト名を読めません: ${e.message}`);
    return null;
  }
}

/**
 * HTML にサイト名を入れる（title が無ければそのまま返す）。
 * @param {string} html
 * @param {string|null} title
 */
function applySiteTitle(html, title) {
  if (!title) return html;
  const name = escapeHtml(title);
  // 置き換える文字列に $ があっても、そのまま入るように関数で返す
  return html
    .replace(/<title>([^<]*)<\/title>/, (m, t) => `<title>${t.split(DEFAULT_SITE_TITLE).join(name)}</title>\n  <meta name="application-name" content="${name}" />`)
    .replace(/(<[a-z0-9]+\b[^<>]*\sdata-site-name(?:=""|\b)[^<>]*>)[^<]*(<)/g, (m, open, close) => `${open}${name}${close}`);
}

module.exports = { DEFAULT_SITE_TITLE, readSiteTitle, applySiteTitle, escapeHtml };
