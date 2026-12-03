// 投影（モデレーター画面からの固定表示 / 一覧表示）の描画。詳細設計 8.9 / 9.2 / 9.2a。
// 会場モニター（live）とモニター表示（display・コメントスクロール）で共用する。
//
//   pin  … コメント 1 件のカード（表示名・本文・リアクション件数）
//   list … 見出し付きの一覧（順位・表示名・本文・リアクション件数）
// サーバから届く投影状態（room:join の ack / projection:update）をそのまま描画し、
// 表示中の項目のリアクション件数・本文は既存のコメントイベントを受けてその場で更新する。
// 配置（重ねる/ドックする）と配色は CSS 側で画面ごとに決める（.live-stage / .display-stage）。
//
// 【方針】投影は流れるコメントとは別の固定位置の表示要素。これを避けるように流れる
// コメントの位置を調整することはしない（重なり回避の位置制御は恒久的に実装しない）。
import { badgeOf, el, reactionEntries } from './common.js';

function normalize(p) {
  if (p && p.kind === 'pin' && p.comment && p.comment.id) {
    return { kind: 'pin', comment: { ...p.comment } };
  }
  if (p && p.kind === 'list' && Array.isArray(p.items) && p.items.length) {
    return {
      kind: 'list',
      title: typeof p.title === 'string' ? p.title : '',
      items: p.items.filter((c) => c && c.id).map((c) => ({ ...c })),
    };
  }
  return { kind: 'none' };
}

// host: 投影を載せる領域（会場モニター=#l-stage / モニター表示=#d-stage）
// opts.prepend: true で host の先頭へ挿入（モニター表示で固定表示をフィードの上にドックするため）
export function createProjection(host, opts = {}) {
  const layer = el('div', { class: 'proj-layer hidden' });
  if (opts.prepend) host.prepend(layer);
  else host.appendChild(layer);

  let cur = { kind: 'none' };

  // 件数 1 以上のリアクションを「絵文字 件数」で並べる。無ければ null（要素を作らない）。
  function reacts(c) {
    const entries = reactionEntries(c.reactions);
    if (!entries.length) return null;
    return el('div', { class: 'proj-reacts' },
      entries.map((e) => el('span', { class: 'proj-react', text: `${e.emoji} ${e.count}` })));
  }

  function renderPin(c) {
    return el('div', { class: 'proj-pin' }, [
      el('div', { class: 'proj-head' }, [
        el('span', { class: 'proj-mark', text: '📌' }),
        el('span', { class: 'proj-name', text: c.displayName || '' }),
        badgeOf(c),
      ]),
      el('div', { class: 'proj-body', text: c.body || '' }),
      reacts(c),
    ]);
  }

  function renderList(p) {
    const items = p.items.map((c, i) => el('li', { class: 'proj-item' }, [
      el('span', { class: 'proj-rank', text: String(i + 1) }),
      // 「表示名：本文」を 1 つのブロックにして 2 行で切る（文字列の子は text node として挿入される）
      el('div', { class: 'proj-body' }, [
        el('span', { class: 'proj-name' }, [c.displayName || '', badgeOf(c), '：']),
        c.body || '',
      ]),
      reacts(c),
    ]));
    return el('div', { class: 'proj-list' }, [
      p.title ? el('div', { class: 'proj-list-title', text: p.title }) : null,
      el('ol', { class: 'proj-items' }, items),
    ]);
  }

  // 文字サイズは host の高さ基準で決める（4K・等倍表示でも画面に対する比率が保たれる）。
  //   --proj-u         … host の高さの 1%（px）。固定表示カードの寸法に使う
  //   --proj-list-font … 一覧の基準文字サイズ。「見出し + N 件（各 2 行まで）」がパネルに収まる値
  function layout() {
    const h = host.clientHeight || 0;
    if (!h) return;
    layer.style.setProperty('--proj-u', `${(h / 100).toFixed(2)}px`);
    if (cur.kind === 'list') {
      const n = cur.items.length;
      const lines = 1.8 + (cur.title ? 1.9 : 0) + 3.1 * n; // em 換算: 余白 + 見出し + 項目
      const font = Math.min((h * 0.92 * 0.97) / lines, h * 0.058);
      layer.style.setProperty('--proj-list-font', `${Math.max(font, 10).toFixed(1)}px`);
    }
  }

  function render() {
    if (cur.kind === 'pin') layer.replaceChildren(renderPin(cur.comment));
    else if (cur.kind === 'list') layer.replaceChildren(renderList(cur));
    else layer.replaceChildren();
    layer.classList.toggle('hidden', cur.kind === 'none');
    layer.setAttribute('data-kind', cur.kind);
    layout();
  }

  function shown() {
    if (cur.kind === 'pin') return [cur.comment];
    if (cur.kind === 'list') return cur.items;
    return [];
  }

  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(layout).observe(host);
  else window.addEventListener('resize', layout);

  return {
    /** サーバの投影状態（公開表現）を反映する。null/none で消す。 */
    set(p) { cur = normalize(p); render(); },
    /** 演目切替・待機・部屋削除時に消す。 */
    clear() { cur = { kind: 'none' }; render(); },
    /** comment:reactions を受けて、表示中の項目の件数だけ更新する。 */
    patchReactions(commentId, reactions) {
      const c = shown().find((x) => x.id === commentId);
      if (!c) return;
      c.reactions = reactions || {};
      render();
    },
    /** comment:update を受けて、表示中の項目の本文を更新する。 */
    patchComment(next) {
      const c = next && shown().find((x) => x.id === next.id);
      if (!c) return;
      c.body = next.body;
      render();
    },
    /** comment:remove を受けて、表示中の項目を取り除く（サーバからも projection:update が届く）。 */
    removeComment(commentId) {
      if (cur.kind === 'pin' && cur.comment.id === commentId) {
        cur = { kind: 'none' };
        render();
      } else if (cur.kind === 'list' && cur.items.some((c) => c.id === commentId)) {
        const items = cur.items.filter((c) => c.id !== commentId);
        cur = items.length ? { ...cur, items } : { kind: 'none' };
        render();
      }
    },
    get kind() { return cur.kind; },
  };
}
