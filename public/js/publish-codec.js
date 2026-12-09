// 発表ページの「送出コーデック」。サーバ合成（16）のトラックのときだけ、送る側のコーデックを選べる。
// 仕様: doc/v2/09_portal_pwa.md §2.10
//
// サーバ合成では中継サーバが受けて H.264 に作り直すので、送る側は復号できる端末の心配が要らない。そこで、より速く
// 全面書き換え（スライドめくり）が届くコーデックを、ハードウェア符号化のある順に、次の優先順で自動的に選ぶ:
//   VP9（HW）→ AV1（HW）→ H.264（HW）→ VP9（SW）→ AV1（SW）→ H.264（SW）
// 合成でないトラックは H.264 に固定する（会場のキオスクが直接受けるため。選択肢も出さない）。
// 画面のプルダウンで「自動（推奨）」か、コーデックを固定できる。選んだ値は端末に覚える。
// HW の判定は配信の前にブラウザへ聞く（Media Capabilities の powerEfficient）。実際に使われた符号化器は配信中に統計で出す。

/** 選べるコーデック（値 → 表示名と、ブラウザに聞くときの名前） */
export const PUBLISH_CODECS = Object.freeze({
  h264: { label: 'H.264', mime: 'video/H264' },
  vp9: { label: 'VP9', mime: 'video/VP9' },
  av1: { label: 'AV1', mime: 'video/AV1' },
});

/** 自動の優先順。前から順に、送れるか・ハードウェアかを確かめて、最初に当てはまるものを選ぶ。 */
export const AUTO_PRIORITY = Object.freeze(['vp9:hw', 'av1:hw', 'h264:hw', 'vp9:sw', 'av1:sw', 'h264:sw']);

/** 固定の選択肢（プルダウンの「自動」以外）。key は「コーデック:ハード/ソフト」 */
export const CODEC_OPTIONS = Object.freeze([
  { key: 'auto', label: '自動（推奨）', codec: null, hw: null },
  { key: 'vp9:hw', label: 'VP9（ハードウェア）', codec: 'vp9', hw: true },
  { key: 'av1:hw', label: 'AV1（ハードウェア）', codec: 'av1', hw: true },
  { key: 'h264:hw', label: 'H.264（ハードウェア）', codec: 'h264', hw: true },
  { key: 'vp9:sw', label: 'VP9（ソフトウェア）', codec: 'vp9', hw: false },
  { key: 'av1:sw', label: 'AV1（ソフトウェア）', codec: 'av1', hw: false },
  { key: 'h264:sw', label: 'H.264（ソフトウェア）', codec: 'h264', hw: false },
]);

/** key（'vp9:hw' など）→ { codec, hw }。「auto」や知らない値は null */
export function parseChoice(key) {
  const o = CODEC_OPTIONS.find((x) => x.key === key);
  return o && o.codec ? { codec: o.codec, hw: o.hw } : null;
}

/** key を覚える/取り出す名前（端末ごと） */
export const CODEC_STORE_KEY = 'ltcs_publish_codec';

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

/**
 * 自動の優先順で、送るコーデックを選ぶ。上から順に probe し、最初に「送れる」かつ「ハード/ソフトの別が合う」ものを返す。
 * どれも当てはまらなければ H.264（ソフト）に落とす（送れないコーデックで配信を止めない）。
 * @param {(codec: string, quality: object) => Promise<{supported: boolean|null, hw: boolean|null}>} probe
 * @returns {Promise<{codec: string, hw: boolean|null, probed: object[]}>} probed は確かめた順（表示用）
 */
export async function pickAuto(probe, quality) {
  const probed = [];
  for (const key of AUTO_PRIORITY) {
    const { codec, hw } = parseChoice(key);
    const p = await probe(codec, quality);
    probed.push({ key, codec, wantHw: hw, probe: p });
    if (p.supported === false) continue;
    // ハードを望むのに「確実にソフト」（hw === false）なら飛ばす。分からない（null）は、そのコーデックを使う
    if (hw === true && p.hw === false) continue;
    return { codec, hw: p.hw === null ? null : p.hw, probe: p, probed };
  }
  return { codec: 'h264', hw: false, probe: null, probed };
}

/**
 * 固定の選択肢を確かめる。送れなければ null（呼び出し側で自動に落とす）。hw:true を望むのにソフトなら null。
 * @returns {Promise<{codec: string, hw: boolean|null, probe: object}|null>}
 */
export async function pickFixed(choice, probe, quality) {
  if (!choice) return null;
  const p = await probe(choice.codec, quality);
  if (p.supported === false) return null;
  if (choice.hw === true && p.hw === false) return null;
  return { codec: choice.codec, hw: p.hw === null ? null : p.hw, probe: p };
}

/**
 * 送るコーデックを決める（配信の前。発表ページ・カメラ入力で共通）。
 *   合成でないトラック: H.264 に固定（会場のキオスクが直接受けるため。選択は見ない）
 *   合成のトラック: 固定の選択があれば、それが使えるか確かめる。使えなければ自動に落とし、fixedFailed に選んだ値を残す
 * @param {{composed: boolean, want: {codec: string, hw: boolean|null}|null, probe: Function, quality: object}} o
 * @returns {Promise<{codec: string, hw: boolean|null, probe: object|null, auto: boolean, fixedFailed?: object}>}
 */
export async function decideCodec({ composed, want, probe, quality }) {
  if (!composed) return { codec: 'h264', hw: null, probe: null, auto: false };
  if (want) {
    const picked = await pickFixed(want, probe, quality);
    if (picked) return { ...picked, auto: false };
    return { ...(await pickAuto(probe, quality)), auto: true, fixedFailed: want };
  }
  return { ...(await pickAuto(probe, quality)), auto: true };
}

/**
 * publishTrack に渡す、コーデックの部分の設定（発表ページ・カメラ入力で共通）。
 *   VP9・AV1 は、時間方向だけの階層（L1T3）にする。指定しないと livekit-client はカメラを空間 3 層の SVC（L3T3_KEY。
 *   1080p・540p・270p を 1 本で符号化）にし、選んだ画質（1080p だけ・1080p＋480p）が効かず、ソフトウェアの符号化が重くなる
 *   （2026-12-08 本番の記録で確かめた）。L1T3 なら「1080p だけ」は 1 層、「1080p＋480p」は H.264 と同じく 2 本の同時送出になる。
 *   画面共有は、指定しなくても livekit-client が L1T3 にする。
 *   予備のコーデック: サーバ合成のトラックでは付けない（backupCodec: false。利用者の決定 2026-12-08）。受けるのは中継サーバの
 *   合成プログラムで、どのコーデックも復号できる。指定しないと livekit-client の既定で VP8 が予備になるので、false を明示する。
 *   合成でないトラックは H.264 固定で、予備は今までどおり（livekit-client の既定）。
 * @param {string} codec 'h264' | 'vp9' | 'av1'
 * @param {{composed: boolean}} o サーバ合成のトラックか
 */
export function codecPublishOptions(codec, { composed }) {
  const base = codec === 'vp9' || codec === 'av1' ? { videoCodec: codec, scalabilityMode: 'L1T3' } : { videoCodec: 'h264' };
  return composed ? { ...base, backupCodec: false } : base;
}

/** HW/SW の表示 */
const hwText = (hw) => (hw === true ? 'ハードウェア' : hw === false ? 'ソフトウェア（CPU）' : '不明');
const labelOf = (codec) => (PUBLISH_CODECS[codec] ? PUBLISH_CODECS[codec].label : String(codec).toUpperCase());
const choiceLabel = (want) => {
  const o = CODEC_OPTIONS.find((x) => x.codec === want.codec && x.hw === want.hw);
  return o ? o.label : labelOf(want.codec);
};

/** 配信の前の 1 行（decideCodec の結果）。例「送出コーデック: VP9（自動・ハードウェア）」 */
export function pickText(picked) {
  const how = picked.auto ? '自動' : '固定';
  const line = `送出コーデック: ${labelOf(picked.codec)}（${how}・${hwText(picked.hw)}）`;
  if (picked.fixedFailed) return `${line} ／ 選んだ「${choiceLabel(picked.fixedFailed)}」はこの端末では使えません`;
  return line;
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
  if (!info) return '送出コーデック: 確認中…';
  const guess = info.hw === null && probe && typeof probe.hw === 'boolean';
  const isHw = guess ? probe.hw : info.hw;
  const hw = (isHw === true ? 'ハードウェア' : isHw === false ? 'ソフトウェア（CPU）' : '種類は不明') + (guess ? '・見込み' : '');
  const parts = [`送出コーデック: ${info.codec || '—'}`, `符号化器: ${info.encoder || '—'}（${hw}）`];
  if (info.fps !== null) parts.push(`${info.fps} fps`);
  if (info.limit) parts.push(`制限: ${LIMIT_TEXT[info.limit] || info.limit}`);
  return parts.join(' ／ ');
}
