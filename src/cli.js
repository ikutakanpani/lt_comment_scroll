#!/usr/bin/env node
'use strict';

// ltcs CLI（サーバ管理者が lt で実行する）。仕様: doc/v2/03_accounts_auth.md §14
//   本番では deploy/ltcs（/usr/local/bin/ltcs）が /etc/ltcs.env を読んでから、これを動かす。
//   コマンドの中身は src/cli/。

const { run } = require('./cli/index');

run(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error(e.message || String(e));
    process.exit(1);
  },
);
