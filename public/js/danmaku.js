// ニコニコ動画風にコメントを右→左へ流すオーバーレイ（ライブ視聴・発表者プレビュー共用）。
//
// 【重要・意図的な設計】コメント同士の重なり回避（レーン管理・衝突判定・
// 表示位置の調整）は実装しない。縦位置は毎回純粋な乱数で決め、コメントが
// 重なることを許容する。これは「コメントが重ならないよう表示位置を制御する」
// 方式（ニコニコ動画の特許に係る方式）を採用しないための方針であり、
// 将来も重なり回避ロジックを追加しないこと。

const MAX_CONCURRENT = 120; // DOM 膨張防止の上限（超過分は最も古いものから除去）

export function createDanmaku(container) {
  function push(text, opts = {}) {
    if (!text) return;
    // 上限超過時は古いものから間引く
    while (container.childElementCount >= MAX_CONCURRENT) container.firstElementChild.remove();

    const node = document.createElement('span');
    node.className = 'dm-item' + (opts.className ? ` ${opts.className}` : '');
    node.textContent = text;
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
