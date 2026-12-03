'use strict';

// セキュリティヘッダ（多層防御）。v1 の server.js と同じ中身。
//   CSP は同一オリジンの JS/WebSocket のみ許可し、インライン <script> を禁止する
//   （HTML の style 属性のみ style-src 'unsafe-inline' で許可）。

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
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    res.setHeader('Content-Security-Policy', csp);
    next();
  };
}

module.exports = { securityHeaders };
