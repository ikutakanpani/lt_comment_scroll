'use strict';

// テスト用の使い捨て PostgreSQL。
//   initdb / pg_ctl（PostgreSQL 16 以上）で一時クラスタを立て、127.0.0.1 の空いたポートで待ち受ける
//   （UNIX ソケットは使わない）。テストが終わったら止めて消す。
//   本番と同じロール（ltcs_owner・ltcs_app・ltcs_system）を作り、DB を ltcs_owner の持ち物で作る。
//   一時クラスタなので認証は trust（127.0.0.1 だけで待ち受ける）。

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { Client } = require('pg');

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  if (r.error) throw new Error(`${cmd} を実行できません（PostgreSQL のコマンドが要ります）: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} が失敗しました: ${r.stderr || r.stdout}`);
  return r.stdout;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** 一時クラスタを立てる。 */
async function startCluster() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ltcs-pg-'));
  const data = path.join(dir, 'data');
  run('initdb', ['-D', data, '-U', 'postgres', '--auth=trust', '--locale-provider=builtin',
    '--builtin-locale=C.UTF-8', '-E', 'UTF8', '--no-sync']);
  const port = await freePort();
  run('pg_ctl', ['-D', data, '-l', path.join(dir, 'server.log'), '-w', '-o',
    `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories='' -c fsync=off -c full_page_writes=off`, 'start']);
  return {
    superUrl: `postgres://postgres@127.0.0.1:${port}/postgres`,
    async stop() {
      spawnSync('pg_ctl', ['-D', data, '-m', 'immediate', 'stop'], { encoding: 'utf8' });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 本番と同じロールで、まっさらな DB を作る。 */
async function createDatabase(superUrl) {
  const name = `ltcs_test_${crypto.randomBytes(4).toString('hex')}`;
  const su = new Client({ connectionString: superUrl });
  await su.connect();
  try {
    for (const [role, attrs] of [['ltcs_owner', 'LOGIN'], ['ltcs_app', 'LOGIN'], ['ltcs_system', 'LOGIN BYPASSRLS']]) {
      const exists = await su.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
      if (!exists.rowCount) await su.query(`CREATE ROLE ${role} ${attrs}`);
    }
    await su.query(`CREATE DATABASE ${name} OWNER ltcs_owner ENCODING 'UTF8' TEMPLATE template0`);
  } finally {
    await su.end();
  }
  const urlFor = (role) => {
    const u = new URL(superUrl);
    u.username = role;
    u.pathname = `/${name}`;
    return u.toString();
  };
  return {
    name,
    ownerUrl: urlFor('ltcs_owner'),
    appUrl: urlFor('ltcs_app'),
    systemUrl: urlFor('ltcs_system'),
    superUrl: (() => { const u = new URL(superUrl); u.pathname = `/${name}`; return u.toString(); })(),
  };
}

module.exports = { startCluster, createDatabase };
