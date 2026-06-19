'use strict';

const config = require('../config');

// 入力の正規化（前後空白除去・上限切り詰め）。不正なら空文字を返す。
function normalizeName(name) {
  if (typeof name !== 'string') return '';
  const t = name.trim();
  return t ? t.slice(0, config.maxNameLen) : '';
}

function normalizeBody(body) {
  if (typeof body !== 'string') return '';
  const t = body.trim();
  return t ? t.slice(0, config.maxBodyLen) : '';
}

// 本人性検証：コメント行の author_secret と提示値が一致するか。
function verifySecret(commentRow, secret) {
  return !!commentRow && typeof secret === 'string' && secret.length > 0
    && commentRow.author_secret === secret;
}

module.exports = { normalizeName, normalizeBody, verifySecret };
