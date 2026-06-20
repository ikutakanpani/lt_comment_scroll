'use strict';

const path = require('node:path');

function intEnv(name, def) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) ? v : def;
}

// 信頼する前段リバースプロキシの指定（Express `trust proxy` へ渡す）。
//   未設定/''   → false（プロキシ無し・直アクセス前提）
//   'true'/'false' → 真偽（true=全プロキシ信頼。app を直接公開しない構成でのみ安全）
//   数値         → 信頼するホップ数
//   IP/CIDR の , 区切り → そのアドレスからの X-Forwarded-* のみ信頼（例 "203.0.113.10,172.18.0.0/16"）
function parseTrustProxy(v) {
  if (v == null || v === '') return false;
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^\d+$/.test(v)) return parseInt(v, 10);
  return v.split(',').map((s) => s.trim()).filter(Boolean);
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
  // 投稿へのリアクション種別（いいね/笑顔/泣き/びっくり/賞賛）。クライアントと一致させる。
  reactionTypes: ['like', 'smile', 'cry', 'surprise', 'praise'],
  // 入力上限
  maxNameLen: 32,
  maxBodyLen: 500,
  maxTitleLen: 120,
  maxDescLen: 500,
  // サイト名・投稿者注意事項の上限
  maxSiteTitleLen: 60,
  maxNoticeLen: 2000,
  // リクエストボディ上限（過大ペイロードによる DoS 抑止）
  jsonLimit: '32kb',
  // 信頼する前段リバースプロキシ（X-Forwarded-* を信頼するソース）
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
};

module.exports = config;
