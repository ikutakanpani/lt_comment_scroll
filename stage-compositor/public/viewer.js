// 確認用ページ: 完成映像（サーバで重ねたもの）を受けて映し、流れるコメントを端末で重ねる。
// 仕様: doc/v2/15_server_compose_test.md §5.5
//   ?k=<合言葉>（必須） ?codec=h264|h265|…（はじめに選ぶもの） ?clean=1（数字を出さない） ?auto=<毎秒の数>（コメントを自動で流す）
// 流れるコメントは LT の部品そのまま（重なりを避けない。縦位置は毎回ランダム）。本番のコメントは受けない。
import { Room, RoomEvent, Track } from '/vendor/livekit-client.esm.mjs';
import { createDanmaku } from '/js/danmaku.js';

const q = new URLSearchParams(location.search);
const KEY = q.get('k') || '';
const $ = (id) => document.getElementById(id);
const video = $('v');
const wait = $('l-wait');
const panel = $('panel');
const danmaku = createDanmaku($('l-dm'));

const st = { room: null, codec: null, seq: 0, track: null, last: null, server: null, outputs: [], retry: 0 };

async function api(path, body) {
  const res = await fetch(`${path}?k=${encodeURIComponent(KEY)}`, body
    ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
    : undefined);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function setWait(text) {
  wait.textContent = text || '';
  wait.classList.toggle('hidden', !text);
}

async function connect(codec) {
  const my = ++st.seq;
  st.codec = codec;
  st.last = null;
  if (st.room) { const r = st.room; st.room = null; r.disconnect().catch(() => {}); }
  setWait('つないでいます');
  try {
    const t = await api('/api/token', { codec });
    if (my !== st.seq) return;
    // 受ける層は選ばない（1 本だけ）。大きさ任せの間引きもしない
    const room = new Room({ adaptiveStream: false, dynacast: false });
    st.room = room;
    room.on(RoomEvent.TrackSubscribed, (track) => {
      if (my !== st.seq || track.kind !== Track.Kind.Video) return;
      st.track = track;
      track.attach(video);
      setWait('');
    });
    room.on(RoomEvent.TrackUnsubscribed, (track) => {
      if (my !== st.seq || track.kind !== Track.Kind.Video) return;
      setWait('映像を待っています');
    });
    room.on(RoomEvent.Disconnected, () => { if (my === st.seq) retryLater(codec, '切れました。つなぎ直します'); });
    await room.connect(t.url, t.token);
    if (my !== st.seq) { room.disconnect(); return; }
    st.retry = 0;
    if (!st.track) setWait('映像を待っています');
  } catch (e) {
    if (my === st.seq) retryLater(codec, `つなげません（${e.message}）`);
  }
}

function retryLater(codec, text) {
  setWait(text);
  st.retry = Math.min(st.retry ? st.retry * 2 : 2000, 30000);
  const my = st.seq;
  setTimeout(() => { if (my === st.seq) connect(codec); }, st.retry);
}

// ---- 数字 ----
function receivable() {
  try {
    const caps = RTCRtpReceiver.getCapabilities('video');
    const names = new Set(caps.codecs.map((c) => c.mimeType.replace('video/', '')).filter((n) => !/^(rtx|red|ulpfec|flexfec)/i.test(n)));
    return Array.from(names).join(' ');
  } catch (e) { return '（分かりません）'; }
}

async function receiverStats() {
  const tr = st.track;
  if (!tr || !tr.receiver) return null;
  const report = await tr.receiver.getStats();
  let inbound = null;
  const codecs = new Map();
  report.forEach((r) => {
    if (r.type === 'inbound-rtp' && r.kind === 'video') inbound = r;
    if (r.type === 'codec') codecs.set(r.id, r);
  });
  if (!inbound) return null;
  const prev = st.last;
  st.last = inbound;
  const dt = prev ? (inbound.timestamp - prev.timestamp) / 1000 : 0;
  const rate = (a, b) => (dt > 0 ? (a - b) / dt : 0);
  const codec = codecs.get(inbound.codecId);
  const emitted = inbound.jitterBufferEmittedCount - (prev ? prev.jitterBufferEmittedCount : 0);
  const jb = emitted > 0 ? ((inbound.jitterBufferDelay - (prev ? prev.jitterBufferDelay : 0)) / emitted) * 1000 : null;
  const decoded = inbound.framesDecoded - (prev ? prev.framesDecoded : 0);
  const dec = decoded > 0 ? ((inbound.totalDecodeTime - (prev ? prev.totalDecodeTime : 0)) / decoded) * 1000 : null;
  return {
    codec: codec ? codec.mimeType.replace('video/', '') : '?',
    size: `${inbound.frameWidth || '?'}x${inbound.frameHeight || '?'}`,
    fps: inbound.framesPerSecond ?? Math.round(rate(inbound.framesDecoded, prev ? prev.framesDecoded : 0)),
    kbps: Math.round(rate(inbound.bytesReceived, prev ? prev.bytesReceived : 0) * 8 / 1000),
    decoder: inbound.decoderImplementation || '?',
    hw: inbound.powerEfficientDecoder,
    jbMs: jb, decMs: dec,
    dropped: inbound.framesDropped, freezes: inbound.freezeCount, lost: inbound.packetsLost, nack: inbound.nackCount, pli: inbound.pliCount,
  };
}

const f1 = (n) => (n === null || n === undefined ? '-' : Number(n).toFixed(1));
async function tick() {
  let lines = [];
  try {
    const s = await api('/api/stats');
    st.server = s;
    const outs = s.mixer.outputs;
    if (JSON.stringify(outs.map((o) => o.codec)) !== JSON.stringify(st.outputs)) {
      st.outputs = outs.map((o) => o.codec);
      const sel = $('codec');
      sel.replaceChildren(...outs.map((o) => new Option(`${o.codec}${o.live ? '' : '（送れていません）'}`, o.codec)));
      const first = st.outputs.includes(q.get('codec')) ? q.get('codec') : (st.codec && st.outputs.includes(st.codec) ? st.codec : st.outputs[0]);
      sel.value = first;
      if (first && first !== st.codec) connect(first);
    }
    const m = s.mixer;
    const inp = (i) => (i ? `${i.label} ${i.size || '映像なし'}` : 'なし');
    lines.push(`[サーバ] LT: ${s.lt ? s.lt.status : 'つないでいません（試験用の映像）'} ／ 主: ${inp(m.main)}${m.cut ? '（割込み中）' : ''}`);
    lines.push(`         演者映像: ${m.cameraPip ? `${m.cameraPip.size || '映像なし'}（${m.cut ? '割込み中' : m.pipShown ? 'PIP 表示中' : '受けて待機'}）` : 'なし'} ／ 外部PIP: ${m.overlay ? `${m.overlay.w}x${m.overlay.h}` : 'なし'}`);
    lines.push(`         出力 ${m.output.width}x${m.output.height} ${m.output.fps}fps ／ 重ねる ${m.composeMs.avg}ms（最大 ${m.composeMs.max}）／ 保持 ${m.holdMs.avg}ms`);
    if (s.gpu) lines.push(`         GPU ${s.gpu.name} 符号化 ${s.gpu.encPct}%（${s.gpu.encSessions} 本）復号 ${s.gpu.decPct}% ${Math.round(s.gpu.tempC)}℃`);
    else lines.push('         GPU: 見つかりません（ソフトウェアで符号化）');
    for (const o of m.outputs) {
      const r = o.rtc;
      if (r && o.codec === st.codec) lines.push(`         送出 ${o.codec}: ${r.encoder || '?'} 目標 ${r.targetKbps}kbps 実際 ${r.sentKbps}kbps 符号化 ${r.encodeMs ?? '-'}ms/枚`);
    }
    if (m.lastRewrite) lines.push(`         直近の書き換え（${new Date(m.lastRewrite.at).toLocaleTimeString('ja-JP')}）: 送る側の描き直し ${m.lastRewrite.frames} 枚・${m.lastRewrite.settleMs}ms`);
    if (m.encoder.dropped || m.encoder.restarts) lines.push(`         符号化へ渡せず捨てた枚数 ${m.encoder.dropped} ／ 符号化の起動し直し ${m.encoder.restarts}`);
    if (m.lastError) lines.push(`         直近の失敗: ${m.lastError}`);
  } catch (e) {
    lines.push(`[サーバ] 状態を取れません（${e.message}）`);
  }
  try {
    const r = await receiverStats();
    if (r) {
      lines.push(`[この端末] ${r.codec} ${r.size} ${f1(r.fps)}fps ${r.kbps}kbps`);
      lines.push(`           復号器: ${r.decoder === '?' ? '（このブラウザは名前を出しません）' : r.decoder}${r.hw === true ? '（ハードウェア）' : r.hw === false ? '（ソフトウェア）' : ''} ${f1(r.decMs)}ms/枚`);
      lines.push(`           受信の待ち ${f1(r.jbMs)}ms ／ 落とした枚数 ${r.dropped ?? '-'} ／ 止まった回数 ${r.freezes ?? '-'} ／ 欠落 ${r.lost ?? '-'}`);
    } else lines.push('[この端末] 映像を受けていません');
  } catch (e) { /* 数字が取れなくても映像は出す */ }
  lines.push(`[この端末] 受けられる: ${receivable()}`);
  $('stats').textContent = lines.join('\n');
}

// ---- 流れるコメント（試験用の文） ----
const SAMPLES = ['8888888888', 'なるほど', 'わかりやすい！', 'その発想はなかった', 'www', '質問です：遅延はどれくらいですか？', 'すごい', '👏👏👏',
  'ここ詳しく聞きたい', 'スライドの字がきれいに読める', 'おつかれさまです', 'もう一度お願いします'];
let autoTimer = null;
function setAuto(on) {
  clearInterval(autoTimer);
  autoTimer = null;
  if (!on) return;
  const perSec = Number($('rate').value) || 3;
  autoTimer = setInterval(() => danmaku.push(SAMPLES[Math.floor(Math.random() * SAMPLES.length)]), 1000 / perSec);
}

function main() {
  if (!KEY) { setWait('URL に合言葉（?k=…）を付けてください'); panel.classList.add('hidden'); return; }
  if (q.get('clean') === '1') panel.classList.add('hidden');
  $('codec').addEventListener('change', (e) => connect(e.target.value));
  $('auto').addEventListener('change', (e) => setAuto(e.target.checked));
  $('rate').addEventListener('change', () => setAuto($('auto').checked));
  $('hide').addEventListener('click', () => panel.classList.add('hidden'));
  video.addEventListener('dblclick', () => panel.classList.toggle('hidden')); // 隠した数字は、映像のダブルクリックで戻す
  $('say').addEventListener('submit', (e) => {
    e.preventDefault();
    const t = $('text').value.trim();
    if (t) danmaku.push(t);
    $('text').value = '';
  });
  const auto = Number(q.get('auto'));
  if (auto > 0) { $('auto').checked = true; $('rate').value = String([1, 3, 10].includes(auto) ? auto : 3); setAuto(true); }
  tick();
  setInterval(tick, 2000);
}
main();
