'use strict';

// セキュリティヘッダ（多層防御）。v1 の server.js と同じ中身。
//   CSP は同一オリジンの JS/WebSocket のみ許可し、インライン <script> を禁止する
//   （HTML の style 属性のみ style-src 'unsafe-inline' で許可）。
//   カメラは、演者映像のカメラ入力の画面（/t/{tenant}/{event}/tr/{track}/camera。14 §5.1）だけに許す
//   （その画面を開けるのは会場コントロールを開ける人だけ。ほかの画面では今までどおり使えない）。マイクはどの画面でも使えない。

/** 演者映像のカメラ入力の画面のパスか */
const CAMERA_PAGE_RE = /^\/t\/[^/]+\/[^/]+\/tr\/[^/]+\/camera\/?$/;

function securityHeaders() {
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    // ws:/wss: = Socket.IO + LiveKit SFU 署名チャネル。media-src blob: = livekit-client の映像。
    "connect-src 'self' ws: wss:",
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
  ].join('; ');
  return (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const camera = CAMERA_PAGE_RE.test(req.path) ? 'camera=(self)' : 'camera=()';
    res.setHeader('Permissions-Policy', `geolocation=(), microphone=(), ${camera}`);
    res.setHeader('Content-Security-Policy', csp);
    next();
  };
}

module.exports = { securityHeaders, CAMERA_PAGE_RE };
