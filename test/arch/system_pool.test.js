'use strict';

// ltcs_system（RLS を通らない接続）を使ってよい場所を見張る。仕様: doc/v2/05_database.md §5.1
//   テナント配下の業務の処理は ltcs_app の withTenant の中で行う（RLS が効く）。ltcs_system は
//   認証・サーバ管理・中継サーバの Webhook と照合・リソースの解決・通知・CLI・掃除に限る。
//   新しい場所で使うときは、下の一覧に理由と一緒に足し、仕様書（05 §5.1）も直す。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');

const ALLOWED = [
  [/^src\/db\//, 'DB の基盤（プールの作成・文脈・マイグレーション）'],
  [/^src\/auth\//, '認証（セッション・パスキー・招待・ゲスト・回復・アカウント）'],
  [/^src\/http\/(authRoutes|linkRoutes|meRoutes|ssoRoutes)\.js$/, '認証・アカウントの API（src/auth の部品を使う。ssoRoutes は外部 SSO。03 §9）'],
  [/^src\/http\/sysRoutes\.js$/, 'サーバ管理の API（テナントをまたぐ）'],
  [/^src\/authz\/http\.js$/, '主体（所属・ロール）とリソース（ID・slug → テナント）の解決'],
  [/^src\/realtime\/auth\.js$/, 'Socket の接続時の認証（src/auth の部品を使う）'],
  [/^src\/media\//, '中継サーバ（台帳と Secret の読み込み・Webhook・照合・変換のジョブ。テナントをまたぐ）'],
  [/^src\/cli(\.js$|\/)/, 'CLI（サーバ管理者が lt で実行する）'],
  [/^src\/(server|config)\.js$/, '起動（環境変数から 2 系統の接続と、CLI からの知らせの LISTEN を作る）'],
];

// ltcs_system を指す書き方
const SYSTEM_RE = /pools\.system|\bwithSystem\s*\(|DATABASE_SYSTEM_URL|systemUrl/;
// pg を直接使う（プールを勝手に作る）
const PG_RE = /require\(\s*['"]pg['"]\s*\)/;

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

function codeLines(file) {
  return fs.readFileSync(file, 'utf8').split('\n')
    .map((line, i) => ({ n: i + 1, text: line }))
    .filter(({ text }) => !/^\s*(\/\/|\*|\/\*)/.test(text));
}

test('ltcs_system を使うのは許した場所だけ', () => {
  const offenders = [];
  for (const file of walk(path.join(ROOT, 'src'))) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    if (ALLOWED.some(([re]) => re.test(rel))) continue;
    for (const { n, text } of codeLines(file)) {
      if (SYSTEM_RE.test(text)) offenders.push(`${rel}:${n}: ${text.trim()}`);
    }
  }
  assert.deepEqual(offenders, [], `ltcs_system を許していない場所で使っています:\n${offenders.join('\n')}`);
});

test('pg を直接読み込むのは src/db/ だけ', () => {
  const offenders = [];
  for (const file of walk(path.join(ROOT, 'src'))) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    if (rel.startsWith('src/db/')) continue;
    for (const { n, text } of codeLines(file)) {
      if (PG_RE.test(text)) offenders.push(`${rel}:${n}`);
    }
  }
  assert.deepEqual(offenders, []);
});
