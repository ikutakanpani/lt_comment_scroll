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
  // ===== ライブ配信（画面共有フレーム中継）=====
  // 1 フレーム（data URL 文字列）の上限。最高画質プリセット（2560px/q0.92）でも通る値。
  streamMaxFrameChars: intEnv('STREAM_MAX_FRAME_CHARS', 6_000_000),
  // フレーム受理の最小間隔（サーバー側スロットル。150ms = 最大 5fps + クライアント側タイマーの揺らぎ分の余裕）
  streamMinFrameIntervalMs: intEnv('STREAM_MIN_FRAME_INTERVAL_MS', 150),
  // Socket.IO の 1 メッセージ上限（最高画質フレームが通るよう既定 1MB から引き上げ）
  socketMaxBufferBytes: 8 * 1024 * 1024,
  // 配信画質プリセット（管理画面で選択）。クライアントの STREAM_QUALITY_PRESETS と一致させる。
  streamQualityLevels: ['low', 'standard', 'high', 'ultra'],
};

module.exports = config;
