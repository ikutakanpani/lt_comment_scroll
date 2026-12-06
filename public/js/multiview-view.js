// 一括プレビュー（マルチビュー）のタイル描画。仕様: doc/v2/07_media_servers.md §9、v1 の doc/02_design/multiview_spec.md
// LiveKit には依存しない（映像の取り付けは呼び出し側が videoSlots() の video 要素へ行う）。
// タイルはキーで使い回す（描き直しのたびに video 要素を作り直したり動かしたりすると映像が途切れるため）。
//   並び: 演目のタイル（演目順）→ NanoKVM のタイル（段を分けずに続ける）→ 演者映像のタイル（使うトラックだけ。14 §8.2）→ オーバーレイのタイル
import { el } from './common.js';

export function createMultiviewView(gridEl) {
  const tiles = new Map(); // 'program:<programId>' | 'dev:<sourceId>' | 'camera' -> タイル
  let overlay = null;      // { root, img, empty }

  function makeTile(attrs) {
    const video = el('video', { attrs: { playsinline: '', 'aria-hidden': 'true' } });
    video.muted = true;
    video.autoplay = true;
    video.playsInline = true;
    const wait = el('div', { class: 'mv-wait', text: '未配信' });
    const title = el('div', { class: 'mv-title' });
    const source = el('span', { class: 'mv-source' });
    const badge = el('span', { class: 'mv-badge' });
    const onair = el('span', { class: 'mv-onair', text: '投影中' });
    const memo = el('div', { class: 'mv-memo hidden' });
    const uses = el('div', { class: 'mv-uses hidden' });
    const root = el('div', { class: 'mv-tile', attrs }, [
      el('div', { class: 'mv-video' }, [video, wait]),
      el('div', { class: 'mv-meta' }, [title, el('div', { class: 'mv-sub' }, [source, badge, onair]), memo, uses]),
    ]);
    return { root, video, wait, title, source, badge, onair, memo, uses, sourceId: null, live: false, preview: true, hasVideo: false };
  }

  function makeOverlay() {
    const img = el('img', { class: 'hidden', attrs: { alt: 'オーバーレイ画像' } });
    const empty = el('div', { class: 'mv-wait', text: '画像なし' });
    const root = el('div', { class: 'mv-tile mv-overlay' }, [
      el('div', { class: 'mv-video mv-checker' }, [img, empty]),
      el('div', { class: 'mv-meta' }, [el('div', { class: 'mv-title', text: 'オーバーレイ' }), el('div', { class: 'mv-sub' }, [el('span', { class: 'mv-source', text: '外部 PIP の画像' })])]),
    ]);
    return { root, img, empty };
  }

  function paintWait(t) {
    // 映像が付いていれば隠す。配信中なのに映像がまだ無いときは「映像を準備中」。
    // ソースが載っている中継サーバに変換が無いときは、配信中でも映らない（その旨を出す）
    t.wait.textContent = !t.live ? '未配信' : (t.preview ? '映像を準備中…' : 'プレビュー変換なし');
    t.wait.classList.toggle('hidden', t.hasVideo);
  }

  // タイルの共通の中身（ソース・配信中・投影中）
  function paint(t, { sourceId, live, onAir, preview = true }) {
    t.sourceId = sourceId;
    t.live = !!live;
    t.preview = preview !== false;
    t.video.setAttribute('data-source-id', sourceId);
    t.badge.textContent = live ? '● 配信中' : '未配信';
    t.badge.classList.toggle('on', !!live);
    t.root.classList.toggle('active', !!onAir);   // 投影中は赤枠
    t.onair.classList.toggle('hidden', !onAir);
    paintWait(t);
  }

  function setLine(node, text) {
    node.textContent = text || '';
    node.classList.toggle('hidden', !text);
  }

  /**
   * @param {{tiles:Array, devices:Array, onAirProgramId:string|null, memos:Object, overlay:Object|null, camera?:Object|null}} model
   *   tiles:   [{ programId, title, status, sourceId, sourceKind, sourceLabel, live, preview }]（トラックの演目順）
   *   devices: [{ id, sourceId, name, live, preview }]（大会に括り付いた NanoKVM）
   *   camera:  { sourceId, sourceKind, label, live, preview, cut }（演者映像。使わないトラックは null）
   */
  function render(model) {
    const rooms = model.tiles || [];
    const devices = model.devices || [];
    const active = rooms.find((x) => x.programId === model.onAirProgramId) || null;
    const activeSource = active ? active.sourceId : null;
    const desired = [];
    const keep = new Set();

    for (const info of rooms) {
      const key = `program:${info.programId}`;
      keep.add(key);
      let t = tiles.get(key);
      if (!t) { t = makeTile({ 'data-program-id': info.programId }); tiles.set(key, t); }
      t.title.textContent = info.title;
      t.source.textContent = info.sourceKind === 'device' ? `NanoKVM: ${info.sourceLabel}` : '画面共有';
      t.onair.textContent = '投影中';
      paint(t, { sourceId: info.sourceId, live: info.live, onAir: info.programId === model.onAirProgramId, preview: info.preview });
      setLine(t.memo, model.memos && model.memos[info.programId]);
      desired.push(t.root);
    }

    for (const d of devices) {
      const key = `dev:${d.sourceId}`;
      keep.add(key);
      let t = tiles.get(key);
      if (!t) { t = makeTile({ 'data-device-source': d.sourceId }); tiles.set(key, t); }
      t.title.textContent = d.name;
      t.source.textContent = 'NanoKVM';
      t.onair.textContent = '投影中';
      paint(t, { sourceId: d.sourceId, live: d.live, onAir: !!activeSource && activeSource === d.sourceId, preview: d.preview });
      const users = rooms.filter((r) => r.sourceId === d.sourceId).map((r) => r.title);
      setLine(t.uses, users.length ? `${users.join('・')} が選択中` : '');
      desired.push(t.root);
    }

    // 演者映像（演者を写すカメラ。未配信でも枠は出す。カメラ割込み中は赤枠と「割込み中」）
    const cam = model.camera || null;
    if (cam) {
      keep.add('camera');
      let t = tiles.get('camera');
      if (!t) { t = makeTile({ 'data-camera': '' }); t.root.classList.add('mv-camera'); tiles.set('camera', t); }
      t.title.textContent = '演者映像';
      t.source.textContent = cam.sourceKind === 'device' ? `NanoKVM: ${cam.label}` : 'ブラウザのカメラ';
      t.onair.textContent = '割込み中';
      paint(t, { sourceId: cam.sourceId, live: cam.live, onAir: !!cam.cut, preview: cam.preview });
      desired.push(t.root);
    }

    for (const [key, t] of tiles) if (!keep.has(key)) { t.root.remove(); tiles.delete(key); }

    // オーバーレイのタイルは最後
    if (!overlay) overlay = makeOverlay();
    desired.push(overlay.root);
    const ov = model.overlay;
    if (ov && ov.hasImage && ov.imageUrl) {
      if (overlay.img.getAttribute('src') !== ov.imageUrl) overlay.img.setAttribute('src', ov.imageUrl);
      overlay.img.classList.remove('hidden');
      overlay.empty.classList.add('hidden');
    } else {
      overlay.img.removeAttribute('src');
      overlay.img.classList.add('hidden');
      overlay.empty.classList.remove('hidden');
    }

    // 並べる。すでに正しい位置の要素は動かさない（video を動かすと再生が止まるため）。余った要素は外す。
    desired.forEach((node, i) => {
      if (gridEl.children[i] !== node) gridEl.insertBefore(node, gridEl.children[i] || null);
    });
    while (gridEl.children.length > desired.length) gridEl.lastElementChild.remove();
  }

  /** 映像を取り付ける先（演目・NanoKVM のタイルごと）。setHasVideo で「未配信／準備中」の表示を切り替える。 */
  function videoSlots() {
    return Array.from(tiles.values()).map((t) => ({
      sourceId: t.sourceId,
      video: t.video,
      setHasVideo(flag) { t.hasVideo = !!flag; t.root.classList.toggle('has-video', !!flag); paintWait(t); },
    }));
  }

  return { render, videoSlots };
}
