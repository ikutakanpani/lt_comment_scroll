'use strict';

// ltcs CLI の本体。仕様: doc/v2/03_accounts_auth.md §14
//   run(argv, io) … 試験からも呼べるように、環境変数・出力・秘密の入力を io で受ける。
//   終了コード: 0 成功 / 1 失敗 / 2 使い方の誤り / 3 メールアドレスが複数のアカウントに当たった
//   接続: migrate は DATABASE_OWNER_URL（表の所有者）、ほかは DATABASE_SYSTEM_URL（ltcs_system）。

const { migrate, latestVersion } = require('../db/migrate');
const { createCliPool, assertDbUrl } = require('../db/pool');
const { withSystem } = require('../db/context');
const { createCipher } = require('../services/crypto');
const { actors } = require('../services/audit');
const { ApiError } = require('../http/errors');
const { UsageError, AmbiguousError } = require('./util');
const COMMANDS = require('./commands');

const USAGE = `使い方: sudo ltcs <コマンド>
  migrate [--check]                                  DB のマイグレーション（--check は未適用があれば終了コード 1）
  migrate-v1 --sqlite <file> --tenant <slug> --tenant-name <名前> [--v1-env <file>] [--publish-since 60d|<日付>] [--dry-run]
                                                     v1 のデータを移す（1 つのトランザクション。--dry-run は報告だけ）
  tenant create --slug <s> --name <名前>              テナントを作る
  tenant list                                        テナントの一覧
  tenant suspend|resume <slug>                       停止・再開
  tenant delete <slug> --confirm <slug>              削除（配下をすべて消す。先に ltcs backup）
  tenant add-admin <slug> <ユーザ> [--force]          テナント管理者に指名（メンバーでなければ加える）
  invite create --tenant <s> [--approval auto|manual] [--expires 14d] [--max-uses N] [--label ...]
                                                     招待リンクを作って表示
  user list [--email <一部>] [--tenant <slug>]        アカウントの一覧
  user promote|demote <ユーザ>                        サーバ管理者に昇格・解除（最後の 1 人は解除不可）
  user disable|enable <ユーザ>                        アカウントの停止（全セッション失効）・再開
  user recovery-link <ユーザ>                         回復リンク（24 時間・1 回限り）を発行して表示
  session revoke <ユーザ>                             その人の全セッションを失効
  media-server add --name <名前> --url <wss://…> --api-key <key> [--api-url <https://…>]
                   [--fallback-url <wss://…>] [--max-live N] [--note …]   （API Secret は入力を求める）
  media-server list | test <名前|ID> | allow <名前|ID> --tenant <slug> [--default] | preview-key <名前|ID> | compose-key <名前|ID>
  backup [--label <名前>]                            すぐにバックアップを取る（名前なしは最新のものを取り直す。
                                                     名前付きはデプロイ前などの手動の分。postgres ユーザで動かす）
  purge [--dry-run]                                  期限切れのデータを消す（毎日のタイマー）
  audit tail [--tenant <slug>] [--action <前方一致>] [--limit 50]   監査ログを見る
<ユーザ> は ID かメールアドレス。`;

/** 標準入力から秘密を読む（端末なら表示せずに 1 行、パイプなら全部）。 */
function readSecretFromStdin(prompt) {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    return new Promise((resolve, reject) => {
      let s = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (d) => { s += d; });
      stdin.on('end', () => resolve(s.trim()));
      stdin.on('error', reject);
    });
  }
  process.stderr.write(prompt);
  return new Promise((resolve, reject) => {
    let s = '';
    const ETX = String.fromCharCode(3); // Ctrl-C
    const BS = [String.fromCharCode(8), String.fromCharCode(127)];
    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stderr.write('\n');
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          resolve(s.trim());
          return;
        }
        if (ch === ETX) {
          cleanup();
          reject(new Error('中断しました'));
          return;
        }
        if (BS.includes(ch)) s = s.slice(0, -1);
        else s += ch;
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    stdin.on('data', onData);
  });
}

/**
 * @param {string[]} argv
 * @param {{ env?: NodeJS.ProcessEnv, out?: (s: string) => void, err?: (s: string) => void,
 *           readSecret?: (prompt: string) => Promise<string> }} [io]
 * @returns {Promise<number>} 終了コード
 */
async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.out || ((s) => process.stdout.write(`${s}\n`));
  const err = io.err || ((s) => process.stderr.write(`${s}\n`));
  const [cmd, ...rest] = argv;

  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    (cmd ? out : err)(USAGE);
    return cmd ? 0 : 2;
  }

  // バックアップは、ラッパー（deploy/ltcs）が OS の postgres ユーザで deploy/ltcs-backup.sh を動かす
  // （アプリの ltcs ユーザには pg_dump の権限を持たせない。05 §9.2）。ここへ来たのはラッパーを通していないとき
  if (cmd === 'backup') {
    err('バックアップは sudo ltcs backup [--label <名前>] で実行してください（postgres ユーザで deploy/ltcs-backup.sh を動かします）');
    return 2;
  }

  if (cmd === 'migrate') {
    const url = env.DATABASE_OWNER_URL;
    if (!url) {
      err('DATABASE_OWNER_URL（表の所有者 ltcs_owner の接続文字列）が要ります');
      return 2;
    }
    try {
      assertDbUrl('DATABASE_OWNER_URL', url);
    } catch (e) {
      err(e.message);
      return 2;
    }
    const check = rest.includes('--check');
    const result = await migrate(url, { check, log: (s) => out(s) });
    if (check) {
      if (result.pending.length) {
        out(`未適用の版: ${result.pending.join(', ')}`);
        return 1;
      }
      out(`最新です（版 ${latestVersion()}）`);
      return 0;
    }
    out(result.applied.length ? `完了: ${result.applied.length} 件を適用しました` : '適用するものはありません');
    return 0;
  }

  // 「tenant create」のような 2 語のコマンドと、「purge」のような 1 語のもの
  let key = `${cmd} ${rest[0] || ''}`;
  let args = rest.slice(1);
  if (!COMMANDS[key]) {
    key = cmd;
    args = rest;
  }
  const handler = COMMANDS[key];
  if (!handler) {
    err(`知らないコマンドです: ${argv.slice(0, 2).join(' ')}\n${USAGE}`);
    return 2;
  }

  let pool = null;
  const getPool = () => {
    if (!pool) pool = createCliPool(env.DATABASE_SYSTEM_URL);
    return pool;
  };
  let cipher = null;
  const ctx = {
    env,
    out,
    err,
    actor: actors.cli(env.SUDO_USER || env.USER || 'root'),
    q: (text, params) => getPool().query(text, params),
    tx: (fn) => withSystem(getPool(), fn),
    cipher: () => {
      if (!cipher) cipher = createCipher(env.LTCS_MASTER_KEY);
      return cipher;
    },
    publicOrigin: () => {
      const o = String(env.PUBLIC_ORIGIN || '').trim().replace(/\/+$/, '');
      if (!/^https?:\/\/[^/]+$/.test(o)) throw new Error('PUBLIC_ORIGIN（例 https://lt.example.com）が要ります');
      return o;
    },
    readSecret: io.readSecret || readSecretFromStdin,
  };

  try {
    return await handler(ctx, args);
  } catch (e) {
    if (e instanceof UsageError) {
      err(`${e.message}\n${USAGE}`);
      return 2;
    }
    if (e instanceof AmbiguousError) {
      err(e.message);
      for (const line of e.lines) err(line);
      return 3;
    }
    if (e instanceof ApiError) {
      err(e.details ? `${e.message}: ${Object.entries(e.details).map(([k, v]) => `${k}=${v}`).join(' ')}` : e.message);
      return 1;
    }
    err(e.message || String(e));
    return 1;
  } finally {
    if (pool) await pool.end().catch(() => {});
  }
}

module.exports = { run, USAGE };
