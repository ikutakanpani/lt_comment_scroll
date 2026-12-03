'use strict';

// Socket.IO のルーム名と、画面への配信の送り口。仕様: doc/v2/06_api_realtime.md §4.2・§4.4
//   配信は bus の 'rt.send' に流し、realtime/index.js が Socket.IO へ渡す。HTTP のルート（モデレーション・管理）も
//   同じ送り口を使うので、HTTP 側は Socket.IO を知らなくてよい（将来、複数のプロセスにするときも送り口は変えない）。

const rooms = Object.freeze({
  event: (id) => `event:${id}`, //          大会を見られる人（演目の一覧・並び・配信状態・オンエア）
  track: (id) => `track:${id}`, //          トラックの視聴・ステージ画面・キオスク（オンエア・QR・オーバーレイ）
  program: (id) => `program:${id}`, //      演目のコメントを見る人（コメント・リアクション・投影）
  control: (trackId) => `ctl:track:${trackId}`, // 会場コントロール（運用メモ）
  moderation: (eventId) => `mod:event:${eventId}`, // モデレーター画面（非表示を含むコメントの変化）
  user: (id) => `user:${id}`,
  guestLink: (id) => `guestlink:${id}`,
  device: (id) => `device:${id}`,
});

const CHANNEL = 'rt.send';

/**
 * 画面へ配信する。
 * @param {import('node:events').EventEmitter} bus
 * @param {string|string[]} to ルーム（複数なら和集合。同じ接続には 1 回だけ届く）
 * @param {string} event
 * @param {unknown} payload
 */
function send(bus, to, event, payload) {
  const list = [].concat(to).filter(Boolean);
  if (list.length) bus.emit(CHANNEL, { to: list, event, payload });
}

module.exports = { rooms, send, CHANNEL };
