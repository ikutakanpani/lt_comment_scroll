// ios-keepalive.js — iOS(iPhone/iPad)でのみ、Safari をバックグラウンドにしたときの
// WebRTC サスペンド(=画面共有の切断)を防ぐ延命処理。Safari 実機で動作確認済み(正式採用)。
// Mac / Windows / Android では isIosDevice() が false を返し、一切動作しない。
//
// ■ 撤去手順(無効化したくなった場合):
//   1. このファイル public/js/ios-keepalive.js を削除
//   2. present.js の `import { ... } from './ios-keepalive.js';` を削除
//   3. present.js の startIosKeepAlive() / stopIosKeepAlive() の呼び出しを削除（開始のボタンの処理と、配信の開始・後片付け）
//
// ■ 仕組み(ネット上の定番ハックの組み合わせ。いずれもベストエフォート):
//   (a) 無音オーディオをループ再生 → iOS に「メディア再生中」と認識させページ凍結を抑止
//   (b) 空 MediaStream を video に割り当て → WebContent プロセスのサスペンド抑止
//   (c) GPU コンポジタ層を動かす CSS アニメ → GPU プロセスの keep-alive
//   (d) iOS 17.5+ は navigator.audioSession.type='playback' で更に安定

let handle = null; // 起動中の要素/リスナ束。停止時に一括破棄する。

// iPhone / iPad のみ true。Mac(MacIntel だが maxTouchPoints=0)や Windows は false。
// iPadOS は「デスクトップ表示」で UA が Macintosh になるため touch 数で判定する。
function isIosDevice() {
  const ua = navigator.userAgent || '';
  const iOSUA = /iPad|iPhone|iPod/.test(ua);
  const iPadOS = navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
  return iOSUA || iPadOS;
}

// 実行時に無音 WAV(1秒・モノラル)を生成し blob URL を返す。中身は全ゼロ=完全無音。
function silentWavUrl(seconds = 1) {
  const rate = 8000;
  const n = rate * seconds;
  const buf = new ArrayBuffer(44 + n * 2);
  const dv = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true);
  dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); w(36, 'data'); dv.setUint32(40, n * 2, true);
  // 44 バイト以降はゼロのまま = 無音サンプル
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

// 「画面共有を開始」のタップの中で呼ぶ（play() はタップの中でないと断られる。v2・2026-11-30）。配信が始まった後にも呼ぶ。
// iOS 以外・多重起動では何もしない。
export function startIosKeepAlive() {
  if (handle || !isIosDevice()) return;

  // (a) 無音オーディオ
  const audio = document.createElement('audio');
  audio.src = silentWavUrl(1);
  audio.loop = true;
  audio.setAttribute('playsinline', '');
  audio.style.display = 'none';
  // (d) iOS 17.5+ のメディアセッション種別
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (_) { /* 非対応は無視 */ }

  // (b) 空 MediaStream を割り当てた video
  const video = document.createElement('video');
  video.muted = true;
  video.setAttribute('playsinline', '');
  video.srcObject = new MediaStream();
  video.style.display = 'none';

  // (c) GPU コンポジタ keep-alive（画面外 1px）
  const style = document.createElement('style');
  style.textContent = '@keyframes _iosKa{from{transform:translateZ(0)}to{transform:translateZ(0) rotate(1deg)}}';
  const div = document.createElement('div');
  div.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;pointer-events:none;will-change:transform;animation:_iosKa 1s linear infinite';

  document.body.append(audio, video, style, div);

  const play = () => { audio.play().catch(() => {}); video.play().catch(() => {}); };
  play();

  // 起動がユーザー操作直後でない等で play() が弾かれた場合、次のタップで再試行。
  const onGesture = () => play();
  document.addEventListener('pointerup', onGesture, { passive: true });
  document.addEventListener('touchend', onGesture, { passive: true });

  handle = { audio, video, style, div, onGesture };
}

// 配信停止・切断時に呼ぶ。生成した要素とリスナを完全に破棄する。
export function stopIosKeepAlive() {
  if (!handle) return;
  const { audio, video, style, div, onGesture } = handle;
  document.removeEventListener('pointerup', onGesture);
  document.removeEventListener('touchend', onGesture);
  try { audio.pause(); } catch (_) { /* ignore */ }
  if (audio.src.startsWith('blob:')) URL.revokeObjectURL(audio.src);
  audio.remove(); video.remove(); style.remove(); div.remove();
  handle = null;
}
