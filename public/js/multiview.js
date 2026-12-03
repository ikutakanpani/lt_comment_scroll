// 一括プレビュー（トラック）の入口。/t/{tenant}/{event}/tr/{track}/multiview
// 会場コントロールの「一括プレビュー」から新しいウィンドウで開く（進行の権限。ページの判定はサーバ）。
// 仕様: doc/v2/07_media_servers.md §9、v1 の doc/02_design/multiview_spec.md
// 動きは multiview-app.js、タイルの描画は multiview-view.js。ここは中継サーバ（LiveKit）への接続だけを受け持つ。
import { api, connectSocket, applyTheme, pageContext, loadEvent, errorMessage } from './common.js';
import { Room, RoomEvent, Track } from '/vendor/livekit-client.esm.mjs';
import { startMultiview } from './multiview-app.js';

// プレビュー用の部屋に 1 本つなぐ（中継サーバごと）。トラック名＝ソースの識別子（変換プログラムが付ける）。
const livekit = {
  async connect(url, token, handlers) {
    const room = new Room({ adaptiveStream: false, dynacast: false });
    room.on(RoomEvent.TrackSubscribed, (track, publication) => {
      if (track.kind === Track.Kind.Video) handlers.onTrack(publication.trackName, track);
    });
    room.on(RoomEvent.TrackUnsubscribed, (track, publication) => {
      if (track.kind === Track.Kind.Video) handlers.onTrackGone(publication.trackName);
    });
    room.on(RoomEvent.Disconnected, () => handlers.onDisconnected());
    await room.connect(url, token);
    return { disconnect: () => room.disconnect() };
  },
};

async function main() {
  applyTheme();
  const statusEl = document.getElementById('mv-status');
  const fail = (text) => {
    statusEl.textContent = text;
    statusEl.className = 'mv-status bad';
  };
  const ctx = pageContext();
  if (!ctx || !ctx.track) {
    fail('トラックが指定されていません（会場コントロールの「一括プレビュー」から開いてください）。');
    return;
  }
  let detail;
  try {
    detail = await loadEvent(ctx);
  } catch (e) {
    fail(errorMessage(e.code));
    return;
  }
  const track = (detail.tracks || []).find((t) => t.slug === ctx.track);
  if (!track) {
    fail('トラックが見つかりません。');
    return;
  }
  const name = `${detail.event.title}${detail.tracks.length > 1 ? ` / ${track.name}` : ''}`;
  document.title = `一括プレビュー — ${name}`;
  document.getElementById('mv-name').textContent = name;
  const app = startMultiview({
    eventId: detail.event.id,
    trackId: track.id,
    gridEl: document.getElementById('mv-grid'),
    statusEl,
    api,
    socket: connectSocket(),
    livekit,
  });
  window.addEventListener('beforeunload', () => app.stop());
}

main();
