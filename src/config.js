'use strict';

const path = require('node:path');

function intEnv(name, def) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) ? v : def;
}

const config = {
  port: intEnv('PORT', 3000),
  adminPasscode: process.env.ADMIN_PASSCODE || 'changeme',
  dbPath: process.env.DB_PATH || path.join(process.cwd(), 'data', 'lt_comment.db'),
  // 'mask' = NG ワードを伏字化, 'block' = 投稿拒否
  ngWordMode: process.env.NG_WORD_MODE === 'block' ? 'block' : 'mask',
  historyLimit: intEnv('HISTORY_LIMIT', 200),
  historyMax: 500,
  ratePerSec: intEnv('RATE_PER_SEC', 1),
  rateBurst: intEnv('RATE_BURST', 5),
  // 入力上限
  maxNameLen: 32,
  maxBodyLen: 500,
  maxTitleLen: 120,
  maxDescLen: 500,
};

module.exports = config;
