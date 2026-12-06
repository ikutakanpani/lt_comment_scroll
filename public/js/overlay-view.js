// 外部 PIP オーバーレイの表示（会場モニター / ステージ上に透過 WebP を重ねる）。
//
// 座標は 1920×1080 基準の百分率で届く（x,y=左上位置 / w,h=サイズ）。ステージは
// object-fit:contain で映像をレターボックス表示するため、オーバーレイも同じ「内側の
// 16:9 枠」へ合わせないと映像とズレる。そこで枠サイズを JS で算出して配置する。
//
// 表示条件は 2 つ: ①大会にオーバーレイ画像がある（hasImage）かつ ②現在の演目が
// 表示 ON（roomVisible）。どちらかが欠ければ隠す。
const REF_RATIO = 16 / 9;

export function createOverlay(stageEl) {
  const wrap = document.createElement('div');
  wrap.className = 'overlay-wrap hidden';
  const frame = document.createElement('div');
  frame.className = 'overlay-frame';
  const img = document.createElement('img');
  img.className = 'overlay-img';
  img.alt = '';
  frame.appendChild(img);
  wrap.appendChild(frame);
  stageEl.appendChild(wrap);

  let st = null;          // サーバからの overlay 状態 { hasImage, version, x,y,w,h, imageUrl }
  let roomVisible = false; // 現在の演目の表示可否
  let suppressed = false;  // サーバ合成の間は端末で重ねない（完成映像に入っている。16 §7.1）

  // ステージ内に収まる最大の 16:9 枠を算出して frame を中央配置（contain 相当）。
  function layout() {
    const sw = stageEl.clientWidth;
    const sh = stageEl.clientHeight;
    let fw;
    let fh;
    if (sw / sh > REF_RATIO) { fh = sh; fw = sh * REF_RATIO; } else { fw = sw; fh = sw / REF_RATIO; }
    frame.style.width = `${fw}px`;
    frame.style.height = `${fh}px`;
    frame.style.left = `${(sw - fw) / 2}px`;
    frame.style.top = `${(sh - fh) / 2}px`;
  }

  function render() {
    const show = !!(st && st.hasImage && roomVisible && !suppressed);
    wrap.classList.toggle('hidden', !show);
    if (!show) return;
    if (img.getAttribute('src') !== st.imageUrl) img.src = st.imageUrl;
    img.style.left = `${st.x}%`;
    img.style.top = `${st.y}%`;
    img.style.width = `${st.w}%`;
    img.style.height = `${st.h}%`;
    layout();
  }

  window.addEventListener('resize', layout);

  return {
    // サーバから overlay:update / event:join overlay を受けたとき
    update(next) { st = next; render(); },
    // 演目切替・overlay:visible を受けたとき
    setRoomVisible(v) { roomVisible = !!v; render(); },
    // サーバ合成の間は出さない（戻ったら、いまの状態で出す）
    setSuppressed(v) { suppressed = !!v; render(); },
    // 待機・部屋削除時
    clear() { st = null; roomVisible = false; render(); },
  };
}
