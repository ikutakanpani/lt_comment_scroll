'use strict';

const config = require('../config');

// 制御文字（C0 制御 + DEL）。不可視文字混入による表示崩し・なりすましを防ぐため除去する。
const CTRL_SINGLE = new RegExp('[\\u0000-\\u001f\\u007f]', 'g'); // 単一行（改行も除去）
const CTRL_MULTI = new RegExp('[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f]', 'g'); // 改行・タブは残す

// 表示名の正規化（制御文字除去・前後空白除去・上限切り詰め）。不正なら空文字を返す。
function normalizeName(name) {
  if (typeof name !== 'string') return '';
  const t = name.replace(CTRL_SINGLE, ' ').trim();
  return t ? t.slice(0, config.maxNameLen) : '';
}

// 本文の正規化（改行・タブは保持しつつ他の制御文字を除去）。不正なら空文字を返す。
function normalizeBody(body) {
  if (typeof body !== 'string') return '';
  const t = body.replace(CTRL_MULTI, '').trim();
  return t ? t.slice(0, config.maxBodyLen) : '';
}

// クライアント生成の識別子（authorId / authorSecret）の妥当性チェック。
// 過大な値による DB 肥大・濫用を防ぐため文字列・長さ（1〜128）を制限する。
function validToken(s) {
  return typeof s === 'string' && s.length >= 1 && s.length <= 128;
}

// 本人性検証：コメント行の author_secret と提示値が一致するか。
function verifySecret(commentRow, secret) {
  return !!commentRow && validToken(secret) && commentRow.author_secret === secret;
}

module.exports = { normalizeName, normalizeBody, validToken, verifySecret };
