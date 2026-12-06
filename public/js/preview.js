// プレビュー（会場コントロールから開くポップアップ）。進行の権限（ページの判定はサーバ）。
//   /t/{tenant}/{event}/tr/{track}/preview?programId=<演目>             演目の入力ソース（画面共有か NanoKVM）
//   /t/{tenant}/{event}/tr/{track}/preview?programId=<演目>&kind=screen 演目の画面共有（入力ソースによらない。会場コントロールの
//                                                                       行の「プレビュー」。v1 と同じ）
//   /t/{tenant}/{event}/tr/{track}/preview?deviceId=<デバイス>          大会に括り付けた NanoKVM
//   /t/{tenant}/{event}/tr/{track}/preview?camera=1                     トラックの演者映像（ブラウザのカメラか NanoKVM。14 §8.3）
// 1 ソースのプレビューのトークン（短い期限・受信だけ。POST /api/livekit/preview-token）で、そのソースが載っている中継サーバへつなぐ。
// 仕様: doc/v2/06_api_realtime.md §2.6、07 §5・§6
import { api, applyTheme, pageContext, loadEvent, errorMessage } from './common.js';
import { createStageVideo } from './livekitView.js';

const ctx = pageContext();
const params = new URLSearchParams(location.search);
const programId = params.get('programId') || '';
const deviceId = params.get('deviceId') || '';
const kind = params.get('kind') === 'screen' ? 'screen' : null;
const camera = params.get('camera') === '1';
const label = params.get('label') || '';

const liveBadge = document.getElementById('pv-live');
const waitBox = document.getElementById('pv-wait');
const stageEl = document.getElementById('pv-stage');
const video = createStageVideo(stageEl, { onLive: setLive });

function setLive(flag) {
  liveBadge.textContent = flag ? '● 受信中' : '映像なし';
  liveBadge.classList.toggle('on', !!flag);
  waitBox.classList.toggle('hidden', !!flag);
  if (!flag) waitBox.textContent = '映像がありません（配信待機中）';
}

async function main() {
  applyTheme();
  document.getElementById('pv-title').textContent = label || (camera ? '演者映像のプレビュー' : (deviceId ? 'NanoKVM のプレビュー' : '演目のプレビュー'));
  document.title = `プレビュー — ${label || (camera ? '演者映像' : (deviceId ? 'NanoKVM' : '演目'))}`;
  if (!ctx || !ctx.track || (!programId && !deviceId && !camera)) {
    waitBox.textContent = 'プレビューの対象が指定されていません（会場コントロールから開いてください）。';
    return;
  }
  try {
    let body = kind ? { programId, kind } : { programId };
    if (deviceId || camera) {
      // NanoKVM・演者映像はトラック（の大会）で判定する
      const detail = await loadEvent(ctx);
      const track = (detail.tracks || []).find((t) => t.slug === ctx.track);
      if (!track) throw Object.assign(new Error('track'), { code: 'NOT_FOUND' });
      body = camera ? { trackId: track.id, kind: 'camera' } : { deviceId, trackId: track.id };
    }
    const { url, token, room } = await api('/api/livekit/preview-token', { method: 'POST', body });
    await video.show(`${url}|${room}`, url, token);
  } catch (e) {
    waitBox.textContent = e.code === 'FORBIDDEN' ? 'プレビューを見る権限がありません。' : errorMessage(e.code);
  }
}

window.addEventListener('beforeunload', () => { try { video.clear(); } catch (e) { /* ignore */ } });
main();
