'use strict';

// 業務の処理の共通の小物: 入力の検査と、PostgreSQL のエラーを API のエラーへ写す。

const { ApiError, errors } = require('../http/errors');
const { normalizeLabel } = require('../auth/validate');

/** 文字列（前後の空白を落とす）。空を許すか・最大文字数。だめなら null。 */
function text(value, { max, min = 0, multiline = false } = {}) {
  if (value === null || value === undefined) return min ? null : '';
  if (typeof value !== 'string') return null;
  let s = value.normalize('NFC');
  // 改行を許す欄はタブ・改行以外の制御文字を落とす
  s = multiline ? s.replace(/[\p{Cc}]/gu, (c) => (c === '\n' || c === '\t' ? c : '')).replace(/\r\n?/g, '\n') : s;
  s = s.trim();
  const n = [...s].length;
  if (n < min || n > max) return null;
  if (!multiline && /[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/u.test(s)) return null;
  return s;
}

/** 日時（ISO の文字列・null）。@returns {Date|null|undefined} undefined は不正 */
function dateOrNull(value) {
  if (value === null || value === '') return null;
  if (typeof value !== 'string') return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function isTimeZone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz }).format(0); // eslint-disable-line no-new
    return true;
  } catch {
    return false;
  }
}

/** 入力の誤りをまとめて投げる。 */
function check(details) {
  if (Object.keys(details).length) throw errors.validation(details);
}

/** PostgreSQL のエラーを API のエラーへ（知らないものはそのまま投げ直す）。 */
function mapPgError(e, messages = {}) {
  if (e instanceof ApiError) throw e;
  const byCode = { 23505: 'unique', 23503: 'foreign', 23514: 'check' };
  const kind = byCode[e && e.code];
  if (kind) {
    const m = messages[e.constraint] || messages[kind];
    if (m) throw new ApiError(409, 'CONFLICT', m);
  }
  throw e;
}

/** 項目が渡されたか（値が undefined のものは渡されていないとみなす。内部の呼び出しが undefined を渡すため）。 */
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;

module.exports = { text, dateOrNull, isTimeZone, check, mapPgError, normalizeLabel, has };
