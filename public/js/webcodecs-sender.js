// 機能2 フォールバック送出（T2-Go / WebCodecs H.264 パススルー）。
//
// getDisplayMedia の映像トラックを WebCodecs(VideoEncoder) で H.264(Annex-B) に
// エンコードし、各チャンクを WSS <host>/fb/ingest へ送る。VM1 の Go サイドカーが
// 無変換のまま LiveKit へ publish する（視聴側は従来どおり LiveKit から subscribe）。
// WebRTC/UDP を使わず TCP(WSS/443) だけで通るため、FW 環境のフォールバックになる。
// 仕様: doc/02_design/webrtc_fallback_spec.md。Chromium 系（Chrome/Edge）必須。

// 互換モードのフレームレート上限。画面共有は静止が多く低速前提なので上限を設ける
// （プリセットが 24/30fps でもここで頭打ちにして帯域・CPU を抑える）。
export const FALLBACK_MAX_FPS = 10;
// 静止画面でこの時間フレームが途切れたら、直近フレームをキーフレームとして再送する。
// サイドカーのアイドル切断（既定10s）回避と、視聴者参加時の即時デコード開始を兼ねる。
const KEEPALIVE_MS = 1000;

// MediaStreamTrackProcessor + VideoEncoder が揃う環境のみ利用可。
export function fallbackSupported() {
  return typeof window.MediaStreamTrackProcessor === 'function'
    && typeof window.VideoEncoder === 'function';
}

// LiveKit の wss URL から、同一ホストのサイドカー ingest WSS URL（/fb/ingest）を導出する。
// override（サーバが明示した fallbackUrl）が渡されればそれを優先する。
export function ingestUrlFrom(lkUrl, override) {
  if (override) return override;
  const u = new URL(lkUrl);
  const proto = u.protocol === 'ws:' ? 'ws:' : 'wss:';
  return `${proto}//${u.host}/fb/ingest`;
}

// フォールバック送出を開始する。
//   track   : 画面共有の映像 MediaStreamTrack
//   conn    : publish-token 応答 { url, token, room, fallbackUrl? }（v2。v1 は roomId）
//   quality : STREAM_QUALITY_PRESETS の 1 件 { width, height, fps, maxBitrate }
//   onClose : 非自発的な切断時に理由文字列で呼ばれる（caller の stop() では呼ばれない）
// 戻り値: { stop() }（caller 側からの明示停止・サイレント）。
export async function startFallbackSender(track, conn, quality, { onClose } = {}) {
  const ingestUrl = ingestUrlFrom(conn.url, conn.fallbackUrl);
  const roomName = conn.room || `lt-${conn.roomId}`; // 参考情報（権限はトークンが保持。サイドカーは照合任意）

  const ws = new WebSocket(ingestUrl);
  ws.binaryType = 'arraybuffer';
  let encoder = null;
  let reader = null;
  let stopped = false;
  let frameCount = 0;
  let keepaliveTimer = null; // 静止画面でもフレームを絶やさないための再送タイマ
  let lastClone = null;      // 直近フレームの複製（キープアライブ再エンコード用）

  const finish = (reason, silent) => {
    if (stopped) return;
    stopped = true;
    if (keepaliveTimer) { clearInterval(keepaliveTimer); keepaliveTimer = null; }
    try { if (lastClone) lastClone.close(); } catch (e) { /* ignore */ }
    lastClone = null;
    try { if (reader) reader.cancel(); } catch (e) { /* ignore */ }
    try { if (encoder && encoder.state !== 'closed') encoder.close(); } catch (e) { /* ignore */ }
    try { ws.close(); } catch (e) { /* ignore */ }
    if (!silent && onClose) onClose(reason);
  };

  // WS 接続（閉じられた・応答が無いときも待ち続けない）
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WS_OPEN_TIMEOUT')), 15000);
    ws.onopen = () => { clearTimeout(t); resolve(); };
    ws.onerror = () => { clearTimeout(t); reject(new Error('WS_OPEN_FAILED')); };
    ws.onclose = () => { clearTimeout(t); reject(new Error('WS_OPEN_FAILED')); };
  }).catch((e) => { finish('', true); throw e; });

  // ハンドシェイク（最初の 1 テキスト）
  ws.send(JSON.stringify({
    url: conn.url, token: conn.token, room: roomName,
    codec: 'h264', width: quality.width, height: quality.height, fps: quality.fps,
  }));

  // ack 待ち（{"ok":true} / {"ok":false,"code":...}）。サイドカーが応答せずに閉じた・黙ったときも待ち続けない
  const ack = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), 15000);
    ws.onmessage = (ev) => {
      clearTimeout(t);
      try { resolve(JSON.parse(ev.data)); } catch (e) { resolve(null); }
    };
    ws.onerror = () => { clearTimeout(t); resolve(null); };
    ws.onclose = () => { clearTimeout(t); resolve(null); };
  });
  if (!ack || !ack.ok) {
    finish('', true);
    throw new Error(ack && ack.code ? ack.code : 'HANDSHAKE_FAILED');
  }

  // 以降はサイドカーからの警告は無視し、切断のみ監視する
  ws.onmessage = () => {};
  ws.onclose = () => finish('サイドカーとの接続が切れました', false);
  ws.onerror = () => finish('サイドカーとの通信でエラーが発生しました', false);

  // H.264 エンコーダ（Annex-B 出力 → ヘッダ付きで WSS 送出）
  encoder = new VideoEncoder({
    output: (chunk) => {
      if (stopped || ws.readyState !== WebSocket.OPEN) return;
      const payload = new Uint8Array(chunk.byteLength);
      chunk.copyTo(payload);
      const msg = new Uint8Array(12 + payload.length);
      const dv = new DataView(msg.buffer);
      dv.setUint8(0, chunk.type === 'key' ? 1 : 0); // flags: keyframe
      dv.setBigUint64(4, BigInt(Math.max(0, Math.round(chunk.timestamp))), false); // µs, BE
      msg.set(payload, 12);
      ws.send(msg);
    },
    error: (e) => finish('エンコードエラー: ' + (e && e.message ? e.message : ''), false),
  });
  const targetFps = Math.max(1, Math.min(quality.fps, FALLBACK_MAX_FPS));
  const frameIntervalMs = 1000 / targetFps;
  const frameIntervalUs = Math.round(1e6 / targetFps);
  encoder.configure({
    codec: 'avc1.42E02A', // H.264 Constrained Baseline 4.2（1080p まで対応。3.1 は720p止まり）
    width: quality.width,
    height: quality.height,
    bitrate: quality.maxBitrate,
    framerate: targetFps,
    latencyMode: 'realtime',
    avc: { format: 'annexb' },
  });

  // 画面共有の VideoFrame ストリームをエンコーダへ流す
  const processor = new MediaStreamTrackProcessor({ track });
  reader = processor.readable.getReader();
  const keyEvery = Math.max(1, targetFps); // 約1秒ごとにキーフレーム（参加時の即開始）
  let lastEncodeMs = -1e9; // 直近エンコード時刻（throttle / keepalive 判定）
  let lastTsUs = -1;       // 直近フレームの timestamp(µs)

  // エンコーダへ 1 フレーム投入（throttle・キーフレーム判定・複製更新を一括処理）
  const pushFrame = (frame, nowMs, forceKey) => {
    if (encoder.state !== 'configured' || encoder.encodeQueueSize >= 2) return false;
    const key = forceKey || (frameCount % keyEvery) === 0;
    try { encoder.encode(frame, { keyFrame: key }); } catch (e) { return false; }
    frameCount++;
    lastEncodeMs = nowMs;
    if (typeof frame.timestamp === 'number') lastTsUs = frame.timestamp;
    return true;
  };

  // 静止画面でもフレームを絶やさない: 直近複製をキーフレームとして定期再送する
  keepaliveTimer = setInterval(() => {
    if (stopped || !lastClone) return;
    const nowMs = performance.now();
    if (nowMs - lastEncodeMs < KEEPALIVE_MS * 0.9) return; // 直近に実フレームがあればスキップ
    if (encoder.state !== 'configured' || encoder.encodeQueueSize >= 2) return;
    // タイムスタンプは実経過時間で進める（キャプチャ時計と整合させ、動き再開時のドリフト/フリーズを防ぐ）
    const deltaUs = Math.max(frameIntervalUs, Math.round((nowMs - lastEncodeMs) * 1000));
    const ts = (lastTsUs >= 0 ? lastTsUs : 0) + deltaUs;
    try {
      const kf = new VideoFrame(lastClone, { timestamp: ts });
      encoder.encode(kf, { keyFrame: true });
      kf.close();
      lastEncodeMs = nowMs;
      lastTsUs = ts;
    } catch (e) { /* ignore */ }
  }, KEEPALIVE_MS);

  (async () => {
    while (!stopped) {
      let res;
      try { res = await reader.read(); } catch (e) { break; }
      if (res.done) break;
      const frame = res.value;
      const nowMs = performance.now();
      // フレームレート上限までに間引く（直前エンコードから間隔を空ける）
      if (nowMs - lastEncodeMs >= frameIntervalMs - 1) {
        if (pushFrame(frame, nowMs, false)) {
          // キープアライブ用に最新フレームを複製して保持（GPU 参照のみで安価）
          try {
            if (lastClone) lastClone.close();
            lastClone = new VideoFrame(frame, { timestamp: frame.timestamp });
          } catch (e) { lastClone = null; }
        }
      }
      frame.close();
    }
    finish('画面共有が終了しました', false);
  })();

  return { stop: () => finish('', true) };
}
