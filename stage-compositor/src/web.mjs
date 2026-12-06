// 確認用ページの口（HTTPS・自己署名）。仕様: doc/v2/15_server_compose_test.md §5.5・§6
//
// 1 つの口（既定 8443）で、①確認用ページ ②状態と視聴のトークンの API ③試験用の中継サーバの合図の通信（/rtc の WebSocket）を受ける。
// LT の流れるコメントの部品（public/js・css・vendor）は、LT の置き場所から読み取り専用で出す。
// API は合言葉（PAGE_KEY。?k= か X-Page-Key）が要る。記録にトークン・合言葉は出さない。
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { ROOT } from './config.mjs';
import { signToken } from './tokens.mjs';

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.crt': 'application/x-x509-ca-cert', '.woff2': 'font/woff2',
};
const LT_DIRS = ['/js/', '/css/', '/vendor/']; // LT の public のうち、出すのはここだけ

export function createWeb({ cfg, mixer, director, log = () => {} }) {
  const pub = path.join(ROOT, 'public');
  const lk = new URL(cfg.livekit.url.replace(/^ws/, 'http'));
  const lkPort = Number(lk.port) || 7880;

  const keyOk = (req, url) => {
    const given = Buffer.from(String(url.searchParams.get('k') || req.headers['x-page-key'] || ''));
    const want = Buffer.from(cfg.web.pageKey);
    return given.length === want.length && timingSafeEqual(given, want);
  };

  // GPU の状態（nvidia-smi があるときだけ。5 秒おきに取り直す）
  let gpu = { at: 0, data: null };
  function gpuStats() {
    if (Date.now() - gpu.at < 5000) return;
    gpu.at = Date.now();
    execFile('nvidia-smi', [
      '--query-gpu=name,driver_version,utilization.gpu,utilization.encoder,utilization.decoder,encoder.stats.sessionCount,encoder.stats.averageFps,memory.used,temperature.gpu',
      '--format=csv,noheader,nounits',
    ], { timeout: 4000 }, (err, out) => {
      if (err) { gpu.data = null; return; }
      const v = String(out).trim().split('\n')[0].split(',').map((s) => s.trim());
      gpu.data = {
        name: v[0], driver: v[1], gpuPct: Number(v[2]), encPct: Number(v[3]), decPct: Number(v[4]),
        encSessions: Number(v[5]), encFps: Number(v[6]), memMb: Number(v[7]), tempC: Number(v[8]),
      };
    });
  }

  function send(res, status, body, type = 'application/json; charset=utf-8') {
    const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
    res.end(data);
  }

  function sendFile(res, baseDir, rel) {
    const file = path.normalize(path.join(baseDir, rel));
    if (!file.startsWith(baseDir + path.sep)) return send(res, 404, { error: 'not found' });
    return fs.readFile(file, (err, data) => {
      if (err) return send(res, 404, { error: 'not found' });
      return send(res, 200, data, TYPES[path.extname(file)] || 'application/octet-stream');
    });
  }

  function readJson(req) {
    return new Promise((resolve) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => { size += c.length; if (size > 4096) req.destroy(); else chunks.push(c); });
      req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch { resolve({}); } });
      req.on('error', () => resolve({}));
    });
  }

  // 試験用の中継サーバへ、そのまま渡す（/rtc の HTTP。WebSocket は下の upgrade）
  function proxyHttp(req, res) {
    const up = http.request({ host: lk.hostname, port: lkPort, method: req.method, path: req.url, headers: { ...req.headers, host: `${lk.hostname}:${lkPort}` } }, (r) => {
      res.writeHead(r.statusCode || 502, r.headers);
      r.pipe(res);
    });
    up.on('error', () => send(res, 502, { error: 'relay unavailable' }));
    req.pipe(up);
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'https://x');
    const p = url.pathname;
    if (p.startsWith('/rtc')) return proxyHttp(req, res);
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (p === '/') return sendFile(res, pub, 'index.html');
      if (p === '/viewer.js' || p === '/viewer.css') return sendFile(res, pub, p.slice(1));
      if (p === '/ca.crt') return sendFile(res, path.dirname(cfg.web.ca), path.basename(cfg.web.ca));
      if (LT_DIRS.some((d) => p.startsWith(d))) return sendFile(res, cfg.web.ltPublicDir, decodeURIComponent(p).slice(1));
    }
    if (!p.startsWith('/api/')) return send(res, 404, { error: 'not found' });
    if (!keyOk(req, url)) return send(res, 403, { error: '合言葉が違います（URL の ?k= を確かめてください）' });
    if (p === '/api/stats' && req.method === 'GET') {
      gpuStats();
      return send(res, 200, { now: Date.now(), lt: director ? director.status() : null, mixer: mixer.stats(), gpu: gpu.data });
    }
    if (p === '/api/token' && req.method === 'POST') {
      const b = await readJson(req);
      const out = cfg.outputs.find((o) => o.codec === b.codec);
      if (!out) return send(res, 400, { error: 'そのコーデックの出力はありません' });
      const token = signToken(cfg.livekit, { identity: `viewer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, room: out.room, subscribe: true });
      return send(res, 200, { url: `wss://${req.headers.host}`, token, room: out.room, codec: out.codec });
    }
    return send(res, 404, { error: 'not found' });
  }

  const server = https.createServer({ cert: fs.readFileSync(cfg.web.cert), key: fs.readFileSync(cfg.web.key) }, (req, res) => {
    handle(req, res).catch((e) => { log(`確認用ページ: ${e.message}`); if (!res.headersSent) send(res, 500, { error: 'error' }); });
  });

  // WebSocket（LiveKit の合図）: 要求をそのまま渡して、あとは両方向に流す
  server.on('upgrade', (req, socket, head) => {
    if (!String(req.url).startsWith('/rtc')) { socket.destroy(); return; }
    const up = net.connect(lkPort, lk.hostname, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        lines.push(`${name}: ${name.toLowerCase() === 'host' ? `${lk.hostname}:${lkPort}` : req.rawHeaders[i + 1]}`);
      }
      up.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) up.write(head);
      socket.pipe(up);
      up.pipe(socket);
    });
    const end = () => { socket.destroy(); up.destroy(); };
    up.on('error', end);
    socket.on('error', end);
    up.on('close', end);
    socket.on('close', end);
  });

  return {
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(cfg.web.port, cfg.web.bind, () => resolve(server.address()));
    }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
