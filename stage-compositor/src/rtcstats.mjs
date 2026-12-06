// 送出・受信の内部の数字（WebRTC の統計）を、名前で拾って平らにする。部品の版で入れ子の形が変わっても読めるように。
const num = (v) => (typeof v === 'bigint' ? Number(v) : v);

function flatten(obj, out = {}) {
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, out);
    else if (v !== undefined && !(k in out)) out[k] = num(v);
  }
  return out;
}

/** room.getRtcStats() の結果から、映像の送出（outboundRtp）・受信（inboundRtp）・経路（candidatePair）を取り出す */
export async function readRtcStats(room) {
  const r = await room.getRtcStats();
  const all = [...(r.publisherStats || []), ...(r.subscriberStats || [])];
  const pick = (kind) => all.filter((s) => s.stats && s.stats.case === kind).map((s) => flatten(s.stats.value));
  const video = (x) => x.kind === 'video' || x.frameWidth > 0 || x.framesEncoded > 0 || x.framesDecoded > 0;
  return {
    out: pick('outboundRtp').filter(video)[0] || null,
    in: pick('inboundRtp').filter(video)[0] || null,
    pair: pick('candidatePair').sort((a, b) => (b.bytesSent || 0) + (b.bytesReceived || 0) - (a.bytesSent || 0) - (a.bytesReceived || 0))[0] || null,
  };
}

/** 2 回の読み取りの差から、1 枚あたり・1 秒あたりの数字にする（送出側） */
export function outboundDelta(prev, cur, dtSec) {
  if (!cur) return null;
  const d = (k) => (cur[k] || 0) - ((prev && prev[k]) || 0);
  const frames = d('framesEncoded');
  const packets = d('packetsSent');
  return {
    encoder: cur.encoderImplementation || null,
    targetKbps: Math.round((cur.targetBitrate || 0) / 1000),
    sentKbps: dtSec > 0 ? Math.round((d('bytesSent') * 8) / 1000 / dtSec) : 0,
    fps: dtSec > 0 ? +(frames / dtSec).toFixed(1) : 0,
    encodeMs: frames > 0 ? +((d('totalEncodeTime') * 1000) / frames).toFixed(1) : null,
    sendDelayMs: packets > 0 ? +((d('totalPacketSendDelay') * 1000) / packets).toFixed(1) : null,
    nack: d('nackCount'),
    pli: d('pliCount'),
    resentKbps: dtSec > 0 ? Math.round((d('retransmittedBytesSent') * 8) / 1000 / dtSec) : 0,
    keyFrames: cur.keyFramesEncoded || 0,
    hugeFrames: cur.hugeFramesSent || 0,
    limit: cur.qualityLimitationReason ?? null,
    width: cur.frameWidth || null,
    height: cur.frameHeight || null,
  };
}
