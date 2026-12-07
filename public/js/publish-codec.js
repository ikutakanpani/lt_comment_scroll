// 発表ページの「送出コーデックの切り替え」（試験用。URL に ?codec=vp9 などを付けたときだけ）。仕様: doc/v2/09_portal_pwa.md §2.10
//
// 既定は H.264（どの画面・機器でも復号できる）。サーバ合成（16）では中継サーバが受けて H.264 に作り直すので、送る側を
// 圧縮の強いコーデック（VP9・AV1）にして比べられるようにする。画面の設定には出さない（URL を知っている人の、その配信だけ）。
// 発表者の端末が、そのコーデックをハードウェアで符号化できるかを、配信の前（見込み）と配信中（実際の符号化器）で出す
// （VP9・AV1 は、ハードウェアが無いと CPU で符号化するので、発表者の PC が重くなる）。

/** 選べるコーデック（URL の値 → 表示名と、ブラウザに聞くときの名前） */
export const PUBLISH_CODECS = Object.freeze({
  h264: { label: 'H.264', mime: 'video/H264' },
  vp9: { label: 'VP9', mime: 'video/VP9' },
  av1: { label: 'AV1', mime: 'video/AV1' },
});

/**
 * URL の ?codec= を読む。
 * @param {string} search location.search
 * @returns {{codec: string|null, unknown: string|null}} codec: 'h264'・'vp9'・'av1'（付いていなければ null）。unknown: 知らない値
 */
export function codecFromSearch(search) {
  let raw = null;
  try { raw = new URLSearchParams(search || '').get('codec'); } catch (e) { raw = null; }
  if (raw === null) return { codec: null, unknown: null };
  const v = raw.trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(PUBLISH_CODECS, v)) return { codec: v, unknown: null };
  return { codec: null, unknown: raw.slice(0, 16) };
}

/**
 * この端末が、そのコーデックをこの大きさ・コマ数で送れるか、ハードウェアで符号化できそうかを、ブラウザに聞く
 * （Media Capabilities の WebRTC 用の問い合わせ。powerEfficient＝省電力＝ハードウェアの符号化器が使われる見込み）。
 * 聞けないブラウザでは hw: null（分からない）。
 * @returns {Promise<{supported: boolean|null, smooth: boolean|null, hw: boolean|null}>}
 */
export async function probeEncoder(codec, quality, nav = globalThis.navigator) {
  const none = { supported: null, smooth: null, hw: null };
  const def = PUBLISH_CODECS[codec];
  if (!def || !nav || !nav.mediaCapabilities || typeof nav.mediaCapabilities.encodingInfo !== 'function') return none;
  try {
    const r = await nav.mediaCapabilities.encodingInfo({
      type: 'webrtc',
      video: { contentType: def.mime, width: quality.width, height: quality.height, bitrate: quality.maxBitrate, framerate: quality.fps },
    });
    return { supported: !!r.supported, smooth: !!r.smooth, hw: r.supported ? !!r.powerEfficient : null };
  } catch (e) {
    return none; // 聞き方を知らないブラウザ
  }
}

/** 配信の前の 1 行（見込み） */
export function probeText(codec, probe) {
  const label = PUBLISH_CODECS[codec].label;
  if (probe.supported === false) return `送出コーデック（試験）: ${label} ／ この端末では送れません`;
  const hw = probe.hw === true ? 'あり' : probe.hw === false ? 'なし（CPU で符号化）' : '不明';
  return `送出コーデック（試験）: ${label} ／ ハードウェア符号化: ${hw}`;
}

const LIMIT_TEXT = { cpu: 'CPU', bandwidth: '回線', other: 'その他' };

/**
 * 配信中の統計（RTCStatsReport）から、実際に使われている符号化器を読む。
 * @returns {{codec: string|null, encoder: string|null, hw: boolean|null, fps: number|null, limit: string|null}|null} 映像の送出が無ければ null
 */
export function readEncoder(report) {
  if (!report || typeof report.values !== 'function') return null;
  const all = [...report.values()];
  const out = all.filter((s) => s.type === 'outbound-rtp' && (s.kind === 'video' || s.mediaType === 'video'))
    .sort((a, b) => (b.bytesSent || 0) - (a.bytesSent || 0))[0];
  if (!out) return null;
  const c = out.codecId ? all.find((s) => s.id === out.codecId) : null;
  const mime = c && typeof c.mimeType === 'string' ? c.mimeType.split('/')[1] : null;
  return {
    codec: mime ? mime.toUpperCase() : null,
    encoder: typeof out.encoderImplementation === 'string' && out.encoderImplementation ? out.encoderImplementation.slice(0, 48) : null,
    hw: typeof out.powerEfficientEncoder === 'boolean' ? out.powerEfficientEncoder : null,
    fps: typeof out.framesPerSecond === 'number' ? Math.round(out.framesPerSecond) : null,
    limit: out.qualityLimitationReason && out.qualityLimitationReason !== 'none' ? out.qualityLimitationReason : null,
  };
}

/**
 * 配信中の 1 行（実際）。ブラウザが符号化器の名前・種類を教えないとき（統計のこの項目は、ブラウザが出さないことがある）は、
 * 配信の前に聞いた見込み（probe）で補い、「見込み」と付ける。
 */
export function encoderText(info, probe = null) {
  if (!info) return '送出コーデック（試験）: 確認中…';
  const guess = info.hw === null && probe && typeof probe.hw === 'boolean';
  const isHw = guess ? probe.hw : info.hw;
  const hw = (isHw === true ? 'ハードウェア' : isHw === false ? 'ソフトウェア（CPU）' : '種類は不明') + (guess ? '・見込み' : '');
  const parts = [`送出コーデック（試験）: ${info.codec || '—'}`, `符号化器: ${info.encoder || '—'}（${hw}）`];
  if (info.fps !== null) parts.push(`${info.fps} fps`);
  if (info.limit) parts.push(`制限: ${LIMIT_TEXT[info.limit] || info.limit}`);
  return parts.join(' ／ ');
}
