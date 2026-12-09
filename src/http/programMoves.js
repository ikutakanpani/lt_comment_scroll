'use strict';

// 演目の中継サーバが替わった後の始末（07 §4）。
// 演目の中継サーバは、いつもトラックの中継サーバ。トラック・大会・テナントの既定を変えたとき、演目をほかのトラックへ
// 移したときに、domain/events.js（alignProgramServers・updateProgram）が演目の行を書き換える。ここは、その確定の後に:
//   - 配信中だった演目は、前のサーバの部屋から発表者を外す（配信は切れ、始め直すと新しいサーバにつながる）
//   - 開いている画面へ `program:update` を流す（次の接続から新しいサーバを使う）
//   - 大会の管理の画面・サーバ合成の仕事の作り直しのために `event.changed` を流す

const events = require('../domain/events');
const { createNotify } = require('../realtime/notify');

/**
 * @param {{bus: object, media?: object, live?: object}} deps
 */
function createProgramMoves(deps) {
  const { bus, media } = deps;
  const live = deps.live || (media && media.live) || { isProgramLive: () => false };
  const notify = createNotify(bus);
  return {
    /**
     * 確定の後に呼ぶ。
     * @param {object[]} rows 移した演目の行（previous_server_id＝前のサーバ）
     * @param {{tenantId: string, skipEvent?: string}} o skipEvent の大会には `event.changed` を流さない（呼び出し側が流す）
     * @returns {{moved: number, cut: string[]}} 移した数と、配信が切れる演目の題名
     */
    after(rows, { tenantId, skipEvent = null } = {}) {
      const cut = [];
      const touched = new Set();
      for (const p of rows) {
        // 配信中かは、知らせる前に見る（外すと、配信中の扱いが外れる）
        if (media && typeof media.programMoved === 'function' && media.programMoved(p.id, p.previous_server_id)) cut.push(p.title);
        notify.programUpdate(p.event_id, events.programView(p, live));
        touched.add(p.event_id);
      }
      for (const eventId of touched) if (eventId !== skipEvent) bus.emit('event.changed', { tenantId, eventId });
      return { moved: rows.length, cut };
    },
  };
}

module.exports = { createProgramMoves };
