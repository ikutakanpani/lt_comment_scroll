'use strict';

const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { Server } = require('socket.io');

const config = require('./config');
require('./db'); // スキーマ初期化

const publicRoutes = require('./http/publicRoutes');
const adminRoutesFactory = require('./http/adminRoutes');
const registerSocket = require('./realtime/socket');

const app = express();

// セキュリティヘッダ（多層防御）。CSP は同一オリジンの JS/WebSocket のみ許可し、
// インライン <script> を禁止する（HTML の style 属性のみ style-src 'unsafe-inline' で許可）。
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self' ws: wss:",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
  ].join('; '));
  next();
});

// JSON ボディは上限付きで受ける（過大ペイロードによる DoS 抑止）
app.use(express.json({ limit: config.jsonLimit }));

const server = http.createServer(app);
// maxHttpBufferSize: 画面共有フレーム（data URL、~1MB 超）が通るよう既定 1MB から引き上げ
const io = new Server(server, { maxHttpBufferSize: config.socketMaxBufferBytes });

const publicDir = path.join(__dirname, '..', 'public');
const sendFile = (name) => (req, res) => res.sendFile(path.join(publicDir, name));

// REST API（admin を先に、公開ルートとのパス衝突を回避）
app.use('/api/admin', adminRoutesFactory(io));
app.use('/api', publicRoutes);

// 静的アセット（css / js）。/:slug より先に評価させ、実ファイルを優先。
// index:false … "/" でディレクトリ index(index.html) を自動配信させず、下の redirect を効かせる。
app.use(express.static(publicDir, { index: false }));

// 主催者: 固定の管理コンソール（パスコード保護）。/ はここへ誘導。
app.get('/', (req, res) => res.redirect('/admin'));
app.get('/admin', sendFile('admin.html'));

// 参加者・モニター: イベントごとのランダム URL 配下
//   /<slug>/                      参加者（部屋一覧）
//   /<slug>/room/<roomId>         参加者（チャット直接）
//   /<slug>/display/<roomId>      モニター表示（部屋固定）
//   /<slug>/live/<roomId>         ライブ視聴（部屋固定）
//   /<slug>/present/<roomId>      発表者（画面共有の配信元・要 presenterKey）
//   /<slug>/stage/display         ステージ・モニター表示（コントロール画面の演目切替に追従）
//   /<slug>/stage/live            ステージ・ライブ視聴（同上）
//   /<slug>/control               会場コントロール画面（演目切替・要 controlKey）
app.get('/:slug/stage/display', sendFile('display.html'));
app.get('/:slug/stage/live', sendFile('live.html'));
app.get('/:slug/control', sendFile('control.html'));
app.get('/:slug/display/:roomId', sendFile('display.html'));
app.get('/:slug/live/:roomId', sendFile('live.html'));
app.get('/:slug/present/:roomId', sendFile('present.html'));
app.get('/:slug/room/:roomId', sendFile('index.html'));
app.get('/:slug', sendFile('index.html'));

registerSocket(io);

server.listen(config.port, () => {
  console.log(`[LT Comment Scroll] listening on http://localhost:${config.port}`);
  console.log(`  admin console : http://localhost:${config.port}/admin`);
  if (config.adminPasscode === 'changeme') {
    console.warn('[WARN] ADMIN_PASSCODE が既定値 "changeme" です。本番では ADMIN_PASSCODE を設定してください。');
  }
});
