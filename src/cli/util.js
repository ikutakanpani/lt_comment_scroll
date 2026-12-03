'use strict';

// CLI の小物: 引数の読み取り・期間・表の整形・利用者の指定（ID かメールアドレス）の解決。

const { parseArgs } = require('node:util');
const { UUID_RE } = require('../db/context');

/** 使い方の誤り（終了コード 2）。 */
class UsageError extends Error {}
/** メールアドレスが複数のアカウントに当たった（終了コード 3）。lines に一覧。 */
class AmbiguousError extends Error {
  constructor(message, lines) {
    super(message);
    this.lines = lines;
  }
}

/**
 * @param {string[]} args
 * @param {import('node:util').ParseArgsConfig['options']} options
 * @param {{ positionals?: number }} [opts] 位置引数の数（決まっているとき）
 */
function parse(args, options = {}, { positionals = 0 } = {}) {
  let r;
  try {
    r = parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (e) {
    throw new UsageError(e.message);
  }
  if (positionals !== null && r.positionals.length !== positionals) {
    throw new UsageError(positionals ? `引数が ${positionals} つ要ります` : `余分な引数: ${r.positionals.join(' ')}`);
  }
  return { values: r.values, positionals: r.positionals };
}

/** "7d"・"24h"・"30m" → ミリ秒 */
function parseDuration(text) {
  const m = /^(\d{1,4})(d|h|m)$/.exec(String(text || '').trim());
  if (!m) throw new UsageError(`期間は 7d・24h・30m の形で書いてください: ${text}`);
  const n = Number(m[1]);
  return n * { d: 86_400_000, h: 3_600_000, m: 60_000 }[m[2]];
}

function parsePositiveInt(text, name) {
  if (text === undefined) return undefined;
  if (!/^\d{1,6}$/.test(text) || Number(text) < 1) throw new UsageError(`--${name} は 1 以上の整数です`);
  return Number(text);
}

// ---------- 表 ----------
/** 端末での表示幅（全角は 2）。 */
function width(s) {
  let w = 0;
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    w += (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3)
      || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60)
      || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1faff) || c >= 0x20000 ? 2 : 1;
  }
  return w;
}

const padEnd = (s, w) => `${s}${' '.repeat(Math.max(0, w - width(s)))}`;

/**
 * @param {object[]} rows
 * @param {[string, string | ((row: object) => string)][]} columns [見出し, 列名か関数]
 * @returns {string[]}
 */
function table(rows, columns) {
  const cells = rows.map((r) => columns.map(([, key]) => {
    const v = typeof key === 'function' ? key(r) : r[key];
    return v === null || v === undefined || v === '' ? '-' : String(v).replace(/\s+/g, ' ');
  }));
  const heads = columns.map(([h]) => h);
  const widths = heads.map((h, i) => Math.max(width(h), ...cells.map((c) => width(c[i]))));
  const line = (c) => c.map((v, i) => (i === c.length - 1 ? v : padEnd(v, widths[i]))).join('  ').trimEnd();
  return [line(heads), ...cells.map(line)];
}

/** 日時（日本時間で表示） */
function fmtTime(d) {
  if (!d) return '-';
  return new Date(d).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false });
}

// ---------- 利用者の指定 ----------
const SELECT_USER = `
  SELECT u.id, u.email, u.nickname, u.is_server_admin, u.status, u.created_at, u.last_login_at,
         COALESCE((SELECT string_agg(t.slug || ':' || m.status, ', ' ORDER BY t.slug)
                     FROM tenant_memberships m JOIN tenants t ON t.id = m.tenant_id WHERE m.user_id = u.id), '') AS memberships
    FROM users u`;

const USER_COLUMNS = [
  ['ID', 'id'],
  ['ニックネーム', 'nickname'],
  ['メール（本人の申告）', 'email'],
  ['サーバ管理者', (r) => (r.is_server_admin ? 'はい' : '')],
  ['状態', (r) => (r.status === 'active' ? '有効' : '停止中')],
  ['所属', 'memberships'],
  ['作成', (r) => fmtTime(r.created_at)],
];

/** <ユーザ>（ID かメールアドレス）を 1 人に決める（[03] §14）。 */
async function findUser(q, ref, { forUpdate = false } = {}) {
  if (typeof ref !== 'string' || !ref) throw new UsageError('<ユーザ> に ID かメールアドレスを書いてください');
  let r;
  if (UUID_RE.test(ref)) r = await q(`${SELECT_USER} WHERE u.id = $1${forUpdate ? ' FOR UPDATE OF u' : ''}`, [ref]);
  else if (ref.includes('@')) r = await q(`${SELECT_USER} WHERE u.email = lower($1) ORDER BY u.created_at${forUpdate ? ' FOR UPDATE OF u' : ''}`, [ref.trim()]);
  else throw new UsageError(`<ユーザ> は ID（UUID）かメールアドレスです: ${ref}`);
  if (!r.rowCount) throw new Error(`アカウントが見つかりません: ${ref}`);
  if (r.rowCount > 1) {
    throw new AmbiguousError('このメールアドレスは複数のアカウントに当たりました。ID で指定し直してください', table(r.rows, USER_COLUMNS));
  }
  return r.rows[0];
}

module.exports = {
  UsageError, AmbiguousError, parse, parseDuration, parsePositiveInt, width, table, fmtTime, findUser, SELECT_USER, USER_COLUMNS,
};
