// ニコニコ動画風にコメントを右→左へ流すオーバーレイ（ライブ視聴・発表者プレビュー共用）。
//
// 【重要・意図的な設計】コメント同士の重なり回避（レーン管理・衝突判定・
// 表示位置の調整）は実装しない。縦位置は毎回純粋な乱数で決め、コメントが
// 重なることを許容する。これは「コメントが重ならないよう表示位置を制御する」
// 方式（ニコニコ動画の特許に係る方式）を採用しないための方針であり、
// 将来も重なり回避ロジックを追加しないこと。
// リアクションやモデレーター操作による「再表示」（pushReflow）も同じ push を通り、
// 縦位置は通常のコメントと同じ純粋ランダムで決まる（強調は見た目だけで位置は制御しない）。
import { reactionEntries } from './common.js';

const MAX_CONCURRENT = 120; // DOM 膨張防止の上限（超過分は最も古いものから除去）

export function createDanmaku(container) {
  // opts.className: 追加クラス / opts.duration: 横断時間(ms) /
  // opts.badges: 本文の前に置く強調バッジ（文字列の配列。例 ['👍 3']）
  function push(text, opts = {}) {
    if (!text) return;
    // 上限超過時は古いものから間引く
    while (container.childElementCount >= MAX_CONCURRENT) container.firstElementChild.remove();

    const node = document.createElement('span');
    node.className = 'dm-item' + (opts.className ? ` ${opts.className}` : '');
    if (opts.badges && opts.badges.length) {
      // バッジ + 本文。どちらも textContent で挿入する（HTML として解釈させない）
      for (const b of opts.badges) {
        const badge = document.createElement('span');
        badge.className = 'dm-badge';
        badge.textContent = b;
        node.appendChild(badge);
      }
      const body = document.createElement('span');
      body.className = 'dm-text';
      body.textContent = text;
      node.appendChild(body);
    } else {
      node.textContent = text;
    }
    container.appendChild(node);

    const W = container.clientWidth || 800;
    const H = container.clientHeight || 450;
    // 縦位置は純粋ランダム（重なり回避しない）。下端はみ出しのみ防ぐ。
    node.style.top = `${Math.random() * Math.max(0, H - node.offsetHeight)}px`;

    // 速度はほぼ一定（長文もテンポを保つよう横断時間ベース + 揺らぎ）
    const duration = opts.duration ?? 7000 + Math.random() * 2000;
    const anim = node.animate(
      [{ transform: `translateX(${W}px)` }, { transform: `translateX(${-node.offsetWidth}px)` }],
      { duration, easing: 'linear' },
    );
    anim.onfinish = () => node.remove();
    anim.oncancel = () => node.remove();
  }

  function clear() {
    container.replaceChildren();
  }

  return { push, clear };
}

// `comment:reflow`（リアクション付与・モデレーター操作による再表示）を強調表示で流す。
//   cause=reaction  … 今回付いたリアクション（p.types）を「絵文字 + 現在の件数」のバッジで示す
//   cause=moderator … 📌 と、件数 1 以上の全リアクションを示す
// 読む時間を確保するため、通常より少しゆっくり横断させる。
export function pushReflow(danmaku, p) {
  if (!p || !p.comment || !p.comment.body) return;
  const moderator = p.cause === 'moderator';
  const types = Array.isArray(p.types) ? p.types : [];
  const badges = reactionEntries(p.comment.reactions, moderator ? null : types)
    .filter((e) => e.count > 0)
    .map((e) => `${e.emoji} ${e.count}`);
  if (moderator) badges.unshift('📌');
  danmaku.push(p.comment.body, {
    className: moderator ? 'dm-reflow dm-pick' : 'dm-reflow',
    badges,
    duration: 9000 + Math.random() * 2000,
  });
}
