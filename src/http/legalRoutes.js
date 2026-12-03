'use strict';

// 利用規約・プライバシーポリシーの公開（GET /api/legal/terms・/api/legal/privacy）。仕様: doc/v2/11_general_elements.md A-8、
// 09 §7.4。文面はサーバ管理者がサーバの設定（/sys）に入れる（server_settings の terms・privacy_policy）。
//   ログイン不要（登録・ゲスト参加の前に読めるように）。入っていなければ text: null（画面は「準備中」と出す）。
//   ひな形は public/legal/*-template.txt（サーバの設定の画面から読み込んで、運営者名などを埋めてから保存する）。

const express = require('express');
const { asyncHandler, errors } = require('./errors');

const DOCS = Object.freeze({
  terms: { key: 'terms', title: '利用規約' },
  privacy: { key: 'privacy_policy', title: 'プライバシーポリシー' },
});

/** @param {{ pools: { app: { query: Function } } }} deps */
function legalRoutes({ pools }) {
  const router = express.Router();
  router.get('/:doc', asyncHandler(async (req, res) => {
    const doc = Object.prototype.hasOwnProperty.call(DOCS, req.params.doc) ? DOCS[req.params.doc] : null;
    if (!doc) throw errors.notFound();
    // サーバの設定は RLS の外（ltcs_app で読める。[05] の GRANT）
    const r = await pools.app.query('SELECT key, value, updated_at FROM server_settings WHERE key = ANY($1)', [[doc.key, 'site_title']]);
    const row = r.rows.find((x) => x.key === doc.key);
    const site = r.rows.find((x) => x.key === 'site_title');
    res.set('Cache-Control', 'no-cache');
    res.json({
      title: doc.title,
      siteTitle: site && typeof site.value === 'string' ? site.value : 'LT Comment Scroll',
      text: row && typeof row.value === 'string' && row.value.trim() ? row.value : null,
      updatedAt: row ? row.updated_at : null,
    });
  }));
  return router;
}

module.exports = { legalRoutes };
