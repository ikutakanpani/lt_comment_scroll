'use strict';

// DB の接続文字列の確かめ（src/db/pool.js の assertDbUrl。doc/v2/13_setup.md §11）。
//   パスワードに / ? # があると URL として読めず、pg は「Invalid URL」としか言わない。どの設定かと直し方を言う。

const test = require('node:test');
const assert = require('node:assert/strict');
const { assertDbUrl, createPools, createCliPool } = require('../../src/db/pool');
const { run } = require('../../src/cli/index');

const good = 'postgres://ltcs_app:0123abcd@127.0.0.1:5432/ltcs';
const bad = (ch) => `postgres://ltcs_app:s3cr${ch}tvalue@127.0.0.1:5432/ltcs`;

test('接続文字列: パスワードに / ? # があると、設定の名前と直し方を言って止まる（値は出さない）', () => {
  for (const ch of ['/', '?', '#']) {
    assert.throws(() => assertDbUrl('DATABASE_URL', bad(ch)), (e) => {
      assert.match(e.message, /DATABASE_URL を URL として読めません/);
      assert.match(e.message, /openssl rand -hex 24/);
      assert.ok(!e.message.includes('s3cr'), 'パスワードをメッセージに出さない');
      return true;
    });
  }
});

test('接続文字列: 読める URL（+ = や %2F を含む）と、postgres:// で始まらない書き方は通す', () => {
  assertDbUrl('DATABASE_URL', good);
  assertDbUrl('DATABASE_URL', 'postgresql://ltcs_app:ab+cd=@127.0.0.1:5432/ltcs');
  assertDbUrl('DATABASE_URL', 'postgres://ltcs_app:ab%2Fcd@127.0.0.1:5432/ltcs');
  assertDbUrl('DATABASE_URL', '/var/run/postgresql ltcs');
  assertDbUrl('DATABASE_URL', '');
});

test('接続文字列: プールを作る前に確かめる（Web・CLI）', () => {
  assert.throws(() => createPools({ appUrl: bad('/'), systemUrl: good }), /DATABASE_URL を URL として読めません/);
  assert.throws(() => createPools({ appUrl: good, systemUrl: bad('/') }), /DATABASE_SYSTEM_URL を URL として読めません/);
  assert.throws(() => createCliPool(bad('/')), /DATABASE_SYSTEM_URL を URL として読めません/);
});

test('接続文字列: ltcs migrate は、表の所有者の接続文字列が読めなければ、名前を言って終了コード 2', async () => {
  const lines = [];
  const io = { out: (s) => lines.push(s), err: (s) => lines.push(s) };
  const code = await run(['migrate'], { env: { DATABASE_OWNER_URL: bad('/') }, ...io });
  assert.equal(code, 2);
  assert.match(lines.join('\n'), /DATABASE_OWNER_URL を URL として読めません/);
  assert.ok(!lines.join('\n').includes('s3cr'));
});
