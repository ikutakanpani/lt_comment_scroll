'use strict';

// 入力の検査。仕様: doc/v2/03_accounts_auth.md §3.1・§12.5、05_database.md の CHECK と同じ値
//   メールアドレス: 自己申告・未確認。形式と文字数だけ見て、小文字にそろえる（D-07・D-16）。
//   ニックネーム: 1〜32 文字（コードポイントで数える。PostgreSQL の char_length と同じ）。
//   戻り先（returnTo）: 同じオリジンのパスだけ。`//` で始まるもの・スキーム付きは捨てる（[03] §4）。
//                       「..」「.」をたどった後の形でも確かめる（2026-12-01）。

const net = require('node:net');

const EMAIL_MAX = 254;
const NICKNAME_MAX = 32;
const LABEL_MAX = 64;

const CONTROL_RE = /[\p{Cc}\u2028\u2029]/u;
// 表示の向きを入れ替える制御文字（なりすましの表示に使われる）
const BIDI_RE = /[\u202A-\u202E\u2066-\u2069]/u;

const codePoints = (s) => [...s].length;

/** @returns {string|null} 正規化したメールアドレス、だめなら null */
function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim().normalize('NFC').toLowerCase();
  const n = codePoints(s);
  if (n < 3 || n > EMAIL_MAX) return null;
  if (CONTROL_RE.test(s) || BIDI_RE.test(s)) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(s)) return null;
  return s;
}

/** @returns {string|null} */
function normalizeNickname(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim().normalize('NFC');
  const n = codePoints(s);
  if (n < 1 || n > NICKNAME_MAX) return null;
  if (CONTROL_RE.test(s) || BIDI_RE.test(s)) return null;
  return s;
}

/** 名前・メモ（空でもよい）。@returns {string|null} */
function normalizeLabel(value, max = LABEL_MAX) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') return null;
  const s = value.trim().normalize('NFC');
  if (codePoints(s) > max) return null;
  if (CONTROL_RE.test(s) || BIDI_RE.test(s)) return null;
  return s;
}

/**
 * 同じオリジンのパスだけを返す（だめなら null）。返すのは「..」「.」をたどった後の形。
 *   2026-12-01 の点検: 生の値だけを見ていたので、「/..//evil.example」「/.//x」「/a/..//x」「/%2e%2e//x」が、たどった後に
 *   「//evil.example」になって通り、ログインの直後に外のサイトへ移っていた（オープンリダイレクト）。
 *   たどった後の値でも、「//」で始まらない・「\」を含まないことを確かめる。
 */
function sanitizeReturnTo(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return null;
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return null;
  if (CONTROL_RE.test(value)) return null;
  let u;
  try {
    u = new URL(value, 'https://ltcs.invalid');
  } catch {
    return null;
  }
  if (u.origin !== 'https://ltcs.invalid') return null;
  const out = u.pathname + u.search + u.hash;
  // ブラウザは「//」「/\」で始まる行き先を、ほかのホストとして読む
  if (!out.startsWith('/') || out.startsWith('//') || out.includes('\\')) return null;
  // ログイン・回復の画面へ戻すと行き来が止まらないので捨てる（たどった後のパスで見る。画面のルートは大文字と
  // 小文字を区別しないので、ここでも区別しない）。招待（/invite/{token}）とゲスト参加（/g/{token}）は戻す
  // （[03] §3.3「ログイン → 招待画面に戻り『参加する』」・§7.1「ゲスト参加の画面からログイン」。どちらの画面も、
  // ログイン済みの人をログインへ送り返さないので回らない。ゲスト参加は 2026-12-04 から）
  if (/^\/(login|recover)(\/|$)/i.test(u.pathname)) return null;
  return out;
}

/** DB の inet に入れられる IP だけ（それ以外は null）。 */
function cleanIp(ip) {
  if (typeof ip !== 'string') return null;
  const s = ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7)) ? ip.slice(7) : ip;
  return net.isIP(s) ? s : null;
}

/** User-Agent は 256 文字まで。 */
function cleanUserAgent(ua) {
  if (typeof ua !== 'string' || !ua) return null;
  return [...ua.replace(/[\p{Cc}]/gu, ' ')].slice(0, 256).join('');
}

module.exports = {
  normalizeEmail, normalizeNickname, normalizeLabel, sanitizeReturnTo, cleanIp, cleanUserAgent,
  EMAIL_MAX, NICKNAME_MAX, LABEL_MAX,
};
