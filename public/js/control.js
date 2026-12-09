// 会場コントロール（トラックごと）。/t/{tenant}/{event}/tr/{track}/control
// 演目ごとにソース（画面共有 / NanoKVM）を選び「表示」で切り替える。表示中の演目はソースを変えるとその場で反映
// （自動の切替は無い。手動だけ）。並び替え・運用メモ・参加 QR・PIP・Stream Deck もここで扱う。
// v1 のコントロールキーは廃止。ログインした大会管理者（第 2 段階は担当の運営スタッフ）だけが開ける（event.operate）。
// 仕様: doc/v2/06_api_realtime.md §4.3・§4.5、01_requirements.md §4.9
// 並べ方（09 §3.2）: PC は左に演目の表、右に「いま表示中」「配信デバイスの状況」「外部 PIP」「ステージ URL」。
// 演者映像（14 §8.1）: トラックの設定で「使う」のときだけ、表の下に「演者映像」の行（入力・カメラ入力のウィンドウ・プレビュー・
// カメラ割込み）、演目の行に「演者PIP」、右の欄に「演者 PIP オーバーレイ」を出す。使わないトラックでは今までどおり何も出さない。
import { api, applyTheme, ask, bindControlLink, connectSocket, el, errorMessage, isEnterKey, loadEvent, makeThemeToggle, openToolWindow, pageContext, toaster } from './common.js';

const ctx = pageContext();

const state = {
  socket: null,
  detail: null,
  eventId: null,
  track: null,         // { id, slug, name }
  programs: [],        // このトラックの演目（並び順）。live / overlayVisible / sourceKind / sourceDeviceId 付き
  devices: [],         // この大会に括り付けた入力デバイス（NanoKVM・オーバーレイ送出）
  onAirId: null,
  memos: {},           // 運用メモ（programId → 文字列）。運用者だけに見える（control:join で受け取る）
  memoDrafts: {},      // 入力中のメモ（まだ保存していない分）
  qrVisible: false,
  overlay: null,       // トラックの PIP の状態 { deviceId, hasImage, version, x,y,w,h, lockGeometry, imageUrl }
  camera: null,        // トラックの演者映像の状態（track:join の camera・camera:update。使わないトラックは enabled: false）
  compose: null,       // サーバ合成の状態（track:join の compose・track:compose。合成トラックでなければ server: false。16 §7.2）
  joinGen: 0,          // 入室の世代（入り直すたびに進める。古い接続・古い試みの応答は捨てる）
  retryTimer: null,    // 応答なし（TIMEOUT）のときの入り直し
  resync: false,       // 次に入れたとき、演目・配信の状態・デバイスも取り直す（切断・応答なしの後）
};

const mainBox = document.getElementById('c-main');
// 操作の結果の知らせ: 画面の下に重ねて出す（表と右の欄のどちらで操作しても見える。表の行も動かさない）。
// 押すと消える。成功は 5 秒・失敗は 15 秒で消える（common.js の toaster。管理画面と同じ）
const say = toaster(document.getElementById('c-msg'));

function showMessage(text, isError = false) {
  say(text, !!isError);
}
function showFatal(text) {
  mainBox.classList.add('hidden');
  document.getElementById('c-fatal-msg').textContent = text;
  document.getElementById('c-fatal').classList.remove('hidden');
}
// 失敗の知らせ（サーバの日本語の文言があればそれ）
const fail = (res) => { if (res && res.error) { showMessage(res.error.message || errorMessage(res.error.code), true); return true; } return false; };

// ===== ソース指定のエンコード（select の value: 'screen' | 'dev:<デバイスの ID>'）=====
function parseSrc(val) {
  if (typeof val === 'string' && val.startsWith('dev:')) return { kind: 'device', deviceId: val.slice(4) };
  return { kind: 'screen', deviceId: null };
}
function programSrcValue(p) {
  if (p.sourceKind === 'device' && p.sourceDeviceId) return `dev:${p.sourceDeviceId}`;
  return 'screen';
}
const deviceName = (d) => d.name || d.code;

// ===== 表示 =====
function renderActive() {
  const p = state.programs.find((r) => r.id === state.onAirId);
  document.getElementById('c-active').textContent = p ? `▶ ${p.title}` : '待機画面（演目未選択）';
}

// 一般参加者への映像の公開（07 §17）。OFF のときは運営と会場の機器だけが映像を見られる
function renderViewerVideo() {
  const pillEl = document.getElementById('c-viewer-video');
  pillEl.classList.remove('hidden');
  pillEl.textContent = state.viewerVideo ? '一般参加者にも映像を公開中' : '映像は会場だけ（一般参加者には非公開）';
  pillEl.className = `pill ${state.viewerVideo ? 'visible' : 'off'}`;
}

function renderQr() {
  const btn = document.getElementById('c-qr');
  // PIP のボタンと同じ書き方（「：」は入れない）
  btn.textContent = state.qrVisible ? '参加QR 表示中' : '参加QR 非表示';
  btn.classList.toggle('on', state.qrVisible);
}
async function toggleQr() {
  const res = await ask(state.socket, 'track:set-qr', { trackId: state.track.id, visible: !state.qrVisible });
  if (fail(res)) return;
  state.qrVisible = res.visible;
  renderQr();
}

// 演目の実効ソースが配信中か（画面共有なら発表者の配信、NanoKVM ならその機器の配信。発表者モニターの「投影中」と同じ。08 §15）。
// 演目の live は演目の部屋（画面共有）だけの状態。NanoKVM の演目は、5 秒ごとに取り直す機器の一覧の live を見る（2026-12-08）
function sourceLive(p) {
  if (p.sourceKind !== 'device') return !!p.live;
  const d = state.devices.find((x) => x.id === p.sourceDeviceId);
  return !!(d && d.live);
}

function sourceSelect(p) {
  // 演者映像に選ばれている NanoKVM は、演目の入力ソースに出さない（用途を分ける。14 §5.2）
  const nanokvms = state.devices.filter((d) => d.kind === 'nanokvm' && !d.cameraTrackId);
  const opts = [el('option', { text: '画面共有', attrs: { value: 'screen' } })];
  for (const d of nanokvms) {
    const live = d.live === undefined ? '' : (d.live ? ' ●LIVE' : ' ○');
    opts.push(el('option', { text: `${deviceName(d)}${live}`, attrs: { value: `dev:${d.id}` } }));
  }
  const sel = el('select', { attrs: { 'aria-label': `${p.title} のソース` } }, opts);
  sel.value = programSrcValue(p);
  // 表示中の演目はソースの変更をすぐ反映（ほかの演目は「表示」で反映）
  sel.addEventListener('change', () => {
    const before = { kind: p.sourceKind, deviceId: p.sourceDeviceId };
    const src = parseSrc(sel.value);
    p.sourceKind = src.kind;
    p.sourceDeviceId = src.deviceId;
    if (p.id !== state.onAirId) return;
    setSource(p.id, sel.value).then((ok) => {
      if (ok) { showMessage('ソースを切り替えました。'); return; }
      // 断られた（停止中の NanoKVM など）: 表示を元に戻す（表と会場が食い違わないように）
      p.sourceKind = before.kind;
      p.sourceDeviceId = before.deviceId;
      renderPrograms();
    });
  });
  return sel;
}

function programRow(p, index) {
  const isActive = p.id === state.onAirId;
  const upAttrs = { title: '上へ', 'aria-label': '上へ' };
  const downAttrs = { title: '下へ', 'aria-label': '下へ' };
  if (index === 0) upAttrs.disabled = '';
  if (index === state.programs.length - 1) downAttrs.disabled = '';
  const orderCell = el('td', { class: 'order-cell' }, [
    el('button', { class: 'btn ghost small', text: '▲', attrs: upAttrs, on: { click: () => move(p.id, -1) } }),
    el('button', { class: 'btn ghost small', text: '▼', attrs: downAttrs, on: { click: () => move(p.id, 1) } }),
  ]);
  // 運用メモ（運用者だけに見える 1 行）。入力中の下書きがあればそれを表示する。
  // 空の行は「＋ メモ」だけにする（全部の行に入力欄を並べると表が縦に長くなる。2026-12-02）。押すと欄を出す
  const memoAdd = el('button', {
    class: 'memo-add', text: '＋ メモ',
    attrs: { type: 'button', title: '運用者だけに見えるメモを足す', 'aria-label': `${p.title} にメモを足す` },
  });
  const memo = el('input', {
    class: 'memo-input',
    attrs: { type: 'text', maxlength: '100', placeholder: 'メモ（運用者だけに見えます）', 'data-memo-for': p.id, 'aria-label': `${p.title} のメモ` },
  });
  memo.value = state.memoDrafts[p.id] ?? state.memos[p.id] ?? '';
  memo.addEventListener('input', () => { state.memoDrafts[p.id] = memo.value; });
  memo.addEventListener('keydown', (e) => {
    if (e.isComposing) return; // 日本語入力の確定の Enter では保存しない
    if (isEnterKey(e)) { e.preventDefault(); saveMemo(p.id); }
    else if (e.key === 'Escape') { delete state.memoDrafts[p.id]; memo.value = state.memos[p.id] ?? ''; }
  });
  memo.addEventListener('blur', () => {
    if (memo.isConnected) saveMemo(p.id);
    syncMemoBox(memo);
  });
  memoAdd.addEventListener('click', () => {
    memoAdd.classList.add('hidden');
    memo.classList.remove('hidden');
    memo.focus();
  });
  const memoBox = el('div', { class: 'memo-box' }, [memoAdd, memo]);
  syncMemoBox(memo);
  // 列は 順 | 演目・メモ | 状態（受付・配信）| ソース・PIP | 表示・プレビュー（PC で右の欄と並べても題名の幅が残るように 5 列）
  const titleCell = el('td', { class: 'ctl-main' }, [
    el('div', { class: 'ctl-title', text: (isActive ? '▶ ' : '') + p.title }),
    p.speakerLabel ? el('div', { class: 'muted', text: p.speakerLabel }) : null,
    p.description ? el('div', { class: 'muted ctl-desc', text: p.description, attrs: { title: p.description } }) : null,
    memoBox,
  ]);
  // 状態の class は visible / off（"hidden" は共通の .hidden{display:none} と衝突するので使わない）。配信中なら LIVE を下に
  const statusCell = el('td', { class: 'ctl-state' }, [
    el('span', { class: `pill ${p.status === 'open' ? 'visible' : 'off'}`, text: p.status === 'open' ? '受付中' : '終了' }),
    sourceLive(p) ? el('span', { class: 'live-badge on', text: '● LIVE' }) : null,
  ]);
  const sel = sourceSelect(p);
  // PIP の文字もボタンの中に（「PIP 表示中」「PIP 非表示」。「：」は入れない。2026-12-01 利用者の指示）
  const pipBtn = el('button', {
    class: `btn small${p.overlayVisible ? ' on' : ' ghost'}`,
    text: `PIP ${p.overlayVisible ? '表示中' : '非表示'}`,
    attrs: { type: 'button', 'aria-label': `${p.title} の PIP：${p.overlayVisible ? '表示中' : '非表示'}` },
    on: { click: () => toggleOverlayVisible(p) },
  });
  // 演者 PIP（演者のカメラ映像を重ねる。トラックで「使う」のときだけ。書き方は PIP のボタンと同じ）
  const camPipBtn = state.camera && state.camera.pipEnabled ? el('button', {
    class: `btn small${p.cameraPipVisible ? ' on' : ' ghost'}`,
    text: `演者PIP ${p.cameraPipVisible ? '表示中' : '非表示'}`,
    attrs: { type: 'button', 'aria-label': `${p.title} の演者 PIP：${p.cameraPipVisible ? '表示中' : '非表示'}` },
    on: { click: () => toggleCameraPip(p) },
  }) : null;
  const srcCell = el('td', { class: 'ctl-src' }, [sel, el('div', { class: 'ctl-pip' }, [pipBtn, camPipBtn])]);
  // 「表示」は行ごとに並ぶので塗らない（枠と文字の色。09 §3.3）。表示中の演目だけ緑（いまの状態）
  const displayBtn = isActive
    ? el('button', { class: 'btn small on', text: '表示中', attrs: { type: 'button', disabled: '' } })
    : el('button', { class: 'btn ghost small ops-accent', text: '表示', attrs: { type: 'button' }, on: { click: () => display(p, sel.value) } });
  // セルそのものを flex にすると表のセルでなくなり、行の区切り線がずれるので、中に箱を置く
  const actionCell = el('td', { class: 'ctl-act' }, el('div', { class: 'ctl-act-box' }, [
    displayBtn,
    // 行の「プレビュー」は、選んだソースによらず発表者の画面共有（v1 と同じ。NanoKVM を選んだ演目でも、切り替える前に
    // 発表者の画面を確かめられる）。NanoKVM の映像は「配信デバイスの状況」の欄のプレビューで見る
    el('button', {
      class: 'btn ghost small', text: 'プレビュー', attrs: { type: 'button', title: '発表者の画面共有をプレビュー' },
      on: { click: () => openPreview({ programId: p.id, kind: 'screen', label: `${p.title}（画面共有）` }) },
    }),
    // 発表ページ（新しいタブ）。発表者の代わりに配信する・発表者に URL を伝えるとき（v1 の管理画面の発表者 URL の代わり）
    el('a', {
      class: 'ctl-present', text: '発表ページ',
      attrs: { href: ctx.programPage(p.id, 'present'), target: '_blank', rel: 'noopener', title: `「${p.title}」の発表ページを新しいタブで開く` },
    }),
  ]));
  return el('tr', { class: isActive ? 'ctl-onair' : '' }, [orderCell, titleCell, statusCell, srcCell, actionCell]);
}

// 並び替え: 隣と入れ替えた順を送る。先に画面へ反映し、サーバの応答で確定する。
async function move(programId, delta) {
  const from = state.programs.findIndex((r) => r.id === programId);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= state.programs.length) return;
  const next = state.programs.slice();
  [next[from], next[to]] = [next[to], next[from]];
  state.programs = next;
  touchPrograms();
  renderPrograms();
  const res = await ask(state.socket, 'programs:reorder', { trackId: state.track.id, orderIds: next.map((r) => r.id) });
  if (res && res.error) {
    showMessage(res.error.code === 'VALIDATION_ERROR' ? '演目の一覧が変わっていました。取り直します。' : errorMessage(res.error.code), true);
    refresh();
  }
}

// 運用メモの保存（Enter・フォーカスを外したとき）。変わっていなければ送らない。
async function saveMemo(programId) {
  const draft = state.memoDrafts[programId];
  if (draft === undefined) return;
  if (draft.trim() === (state.memos[programId] ?? '')) { delete state.memoDrafts[programId]; return; }
  const res = await ask(state.socket, 'program:set-memo', { programId, memo: draft });
  if (fail(res)) return;
  state.memos[programId] = res.memo;
  if (state.memoDrafts[programId] === draft) delete state.memoDrafts[programId]; // 保存の間にさらに打った分は残す
  const input = memoInput(programId);
  if (input && document.activeElement !== input) {
    input.value = res.memo;
    syncMemoBox(input);
  }
  showMessage('メモを保存しました。');
}
/** メモの欄と「＋ メモ」の出し分け（空で、入力中でもないときは「＋ メモ」だけ） */
function syncMemoBox(input) {
  const empty = input.value === '' && document.activeElement !== input;
  input.classList.toggle('hidden', empty);
  if (input.previousElementSibling) input.previousElementSibling.classList.toggle('hidden', !empty);
}
function memoInput(programId) {
  for (const node of document.querySelectorAll('[data-memo-for]')) if (node.dataset.memoFor === programId) return node;
  return null;
}

function renderPrograms() {
  const tbody = document.getElementById('c-rooms');
  // 一覧は描き直す。メモを入力中の行だけは作り直さない（フォーカスや日本語入力の変換中の状態を壊さないため）
  const ae = document.activeElement;
  const editingId = ae && ae.dataset ? ae.dataset.memoFor : null;
  const keep = editingId && state.programs.some((r) => r.id === editingId) ? ae.closest('tr') : null;
  for (const tr of Array.from(tbody.children)) if (tr !== keep) tr.remove();
  let passedKeep = !keep;
  state.programs.forEach((p, i) => {
    if (keep && p.id === editingId) { passedKeep = true; return; }
    const tr = programRow(p, i);
    if (keep && !passedKeep) tbody.insertBefore(tr, keep);
    else tbody.appendChild(tr);
  });
  if (!state.programs.length) {
    tbody.appendChild(el('tr', {}, el('td', { attrs: { colspan: '5' }, text: 'このトラックにはまだ演目がありません。大会管理で作成してください。' })));
  }
  renderActive();
}

function renderDevices() {
  const box = document.getElementById('c-devices');
  // 演者映像に選ばれている NanoKVM は、ここには並べない（「演者映像」の行で見る）
  const nanokvms = state.devices.filter((d) => d.kind === 'nanokvm' && !d.cameraTrackId);
  if (!nanokvms.length) {
    box.replaceChildren(el('span', { class: 'muted', text: 'この大会に括り付けた NanoKVM はありません（テナント管理で括り付けてください）。' }));
    return;
  }
  // 1 台 1 行: 状態 | 名前（下に番号）| プレビュー（右の欄の幅でも折り返さずに並ぶ）
  box.replaceChildren(...nanokvms.map((d) => el('div', { class: 'ctl-dev' }, [
    d.live ? el('span', { class: 'live-badge on', text: '● LIVE' }) : el('span', { class: 'pill off', text: d.live === undefined ? '— 状態不明' : '○ オフライン' }),
    el('span', { class: 'ctl-dev-name' }, [el('strong', { text: deviceName(d) }), el('span', { class: 'muted', text: d.code })]),
    el('button', {
      class: 'btn ghost small', text: 'プレビュー', attrs: { type: 'button', 'aria-label': `${deviceName(d)} のプレビュー` },
      on: { click: () => openPreview({ deviceId: d.id, label: deviceName(d) }) },
    }),
  ])));
}

// ===== PIP =====
function renderOverlay() {
  const ov = state.overlay;
  const img = document.getElementById('o-thumb');
  const empty = document.getElementById('o-thumb-empty');
  if (ov && ov.hasImage) {
    if (img.getAttribute('src') !== ov.imageUrl) img.src = ov.imageUrl;
    img.classList.remove('hidden');
    empty.classList.add('hidden');
  } else {
    img.removeAttribute('src');
    img.classList.add('hidden');
    empty.classList.remove('hidden');
  }
  const sel = document.getElementById('o-device');
  const overlays = state.devices.filter((d) => d.kind === 'overlay');
  sel.replaceChildren(
    el('option', { text: 'なし', attrs: { value: '' } }),
    ...overlays.map((d) => el('option', { text: deviceName(d), attrs: { value: d.id } })),
  );
  sel.value = (ov && ov.deviceId) || '';
  sel.disabled = !overlays.length;
}

async function setOverlayDevice(deviceId) {
  const res = await ask(state.socket, 'track:overlay-device', { trackId: state.track.id, deviceId: deviceId || null });
  if (fail(res)) { renderOverlay(); return; }
  state.overlay = res.overlay;
  renderOverlay();
  showMessage(deviceId ? 'PIP の送出元を選びました。' : 'PIP の送出元を外しました。');
}

async function toggleOverlayVisible(p) {
  const res = await ask(state.socket, 'program:set-overlay-visible', { programId: p.id, visible: !p.overlayVisible });
  if (fail(res)) return;
  p.overlayVisible = res.visible;
  renderPrograms();
}

// ===== 演者映像（14 §8.1）=====
function cameraSrcValue(c) {
  return c && c.source.kind === 'device' && c.source.deviceId ? `dev:${c.source.deviceId}` : 'browser';
}
// サーバ合成の状態（合成トラックのときだけ札を出す。稼働中か、端末合成で表示中か（理由つき）。16 §7.2）
function renderCompose() {
  const pill = document.getElementById('c-compose');
  const c = state.compose;
  pill.classList.toggle('hidden', !(c && c.server));
  if (!c || !c.server) return;
  pill.textContent = c.active ? 'サーバ合成：稼働中' : 'サーバ合成：待機（端末合成で表示中）';
  pill.title = c.active ? 'サーバで重ねた映像を、会場の画面へ送っています' : (c.reason || '');
  pill.className = `pill ${c.active ? 'visible' : 'off'}`;
}
// 入り切りの知らせ・オンエアの変更の後に、理由つきで取り直す
async function refreshCompose() {
  if (!state.socket || !state.track || !(state.compose && state.compose.server)) return;
  const r = await ask(state.socket, 'track:compose-status', { trackId: state.track.id });
  if (r && r.compose) { state.compose = r.compose; renderCompose(); }
}

function renderCamera() {
  const c = state.camera;
  const on = !!(c && c.enabled);
  document.getElementById('c-camera').classList.toggle('hidden', !on);
  document.getElementById('c-campip').classList.toggle('hidden', !(c && c.pipEnabled));
  // 演目の行に「PIP」「演者PIP」の 2 つが並ぶので、その列を広げる（縦に積んで表を長くしない）
  document.querySelector('.ctl-table').classList.toggle('has-campip', !!(c && c.pipEnabled));
  const cutNow = document.getElementById('c-cut-now');
  cutNow.classList.toggle('hidden', !(c && c.cut));
  if (!on) return;
  // 配信の状態
  const liveEl = document.getElementById('cm-live');
  liveEl.textContent = c.live ? '● LIVE' : '未配信';
  liveEl.className = c.live ? 'live-badge on' : 'pill off';
  // 入力: ブラウザのカメラ / 大会に括り付けた NanoKVM（ほかのトラックの演者映像に選ばれているものは出さない）
  const sel = document.getElementById('cm-source');
  const kvms = state.devices.filter((d) => d.kind === 'nanokvm' && (!d.cameraTrackId || d.cameraTrackId === state.track.id));
  const want = cameraSrcValue(c);
  const sig = JSON.stringify([kvms.map((d) => [d.id, deviceName(d)]), want]);
  if (sel.dataset.sig !== sig && document.activeElement !== sel) {
    sel.dataset.sig = sig;
    sel.replaceChildren(
      el('option', { text: 'ブラウザのカメラ', attrs: { value: 'browser' } }),
      ...kvms.map((d) => el('option', { text: `NanoKVM: ${deviceName(d)}`, attrs: { value: `dev:${d.id}` } })),
    );
    sel.value = want;
  }
  // 「カメラ入力を開く」はブラウザのカメラのときだけ
  document.getElementById('cm-open').classList.toggle('hidden', c.source.kind !== 'browser');
  // カメラ割込み（トラックで「使う」のときだけ。割込み中は目立つ色にする）
  const cut = document.getElementById('cm-cut');
  cut.classList.toggle('hidden', !c.cutEnabled);
  cut.textContent = c.cut ? 'カメラ割込み中' : 'カメラ割込み';
  cut.classList.toggle('cut-on', !!c.cut);
  cut.classList.toggle('ghost', !c.cut);
  cut.setAttribute('aria-pressed', c.cut ? 'true' : 'false');
  // Stream Deck の 3 段目の役割
  const row2 = document.getElementById('cp-row2');
  if (document.activeElement !== row2) row2.value = c.deckRow2;
}
/** 演者映像の状態が変わった（設定で演者 PIP を使う・使わないが変わると、演目の行のボタンも変わる） */
function applyCamera(camera) {
  const before = state.camera;
  state.camera = camera;
  renderCamera();
  if (!before || before.pipEnabled !== camera.pipEnabled) renderPrograms();
}
async function cameraOp(event, payload, done) {
  const res = await ask(state.socket, event, { trackId: state.track.id, ...payload });
  if (fail(res)) { renderCamera(); return false; }
  applyCamera(res.camera);
  if (done) showMessage(done);
  return true;
}
async function setCameraSource(val) {
  const sel = document.getElementById('cm-source');
  delete sel.dataset.sig; // 断られたら、選択を元に戻すために描き直す
  sel.blur();
  const body = val.startsWith('dev:') ? { kind: 'device', deviceId: val.slice(4) } : { kind: 'browser' };
  if (await cameraOp('track:camera-source', body, '演者映像の入力を切り替えました。')) refreshDevices({ force: true });
}
async function toggleCut() {
  const c = state.camera;
  if (!c) return;
  if (!c.cut && !c.live) showMessage('演者映像が未配信です。映像が届くまで、会場の画面は今のままです。', true);
  await cameraOp('track:set-camera-cut', { on: !c.cut });
}
async function toggleCameraPip(p) {
  const res = await ask(state.socket, 'program:set-camera-pip', { programId: p.id, visible: !p.cameraPipVisible });
  if (fail(res)) return;
  p.cameraPipVisible = res.visible;
  renderPrograms();
}
function openCameraWindow() {
  openToolWindow(ctx.trackPage(state.track.slug, 'camera'), 'camera');
}

// ===== 切替 =====
async function setOnAir(programId) {
  const res = await ask(state.socket, 'track:set-on-air', { trackId: state.track.id, programId });
  if (fail(res)) return;
  state.onAirId = res.programId;
  renderPrograms();
  showMessage(programId ? '切り替えました。' : '待機画面に戻しました。');
}

// 演目のソースを設定（DB に保存。表示中なら視聴側へ即時反映）。@returns {Promise<boolean>}
async function setSource(programId, srcVal) {
  const { kind, deviceId } = parseSrc(srcVal);
  const res = await ask(state.socket, 'program:set-source', { programId, kind, deviceId });
  return !fail(res);
}

// 「表示」: 選んだソースを設定してからその演目をステージへ出す
async function display(p, srcVal) {
  if (await setSource(p.id, srcVal)) await setOnAir(p.id);
}

// ===== データの取り直し =====
// 読み直しの応答が、画面の今の状態より古いことがある（2026-12-03）:
//   - 応答を待つ間に、Socket の知らせ（並び替え・オンエア・PIP など）で演目が変わった → 取り直す（2 回まで）
//   - 読み直しを続けて始めて、先に始めた方の応答が後から届いた → 捨てる（後から始めた方に任せる）
let refreshSeq = 0; // 何回目の読み直しか
let programsRev = 0; // 演目の状態が、知らせ・この画面の操作で変わった回数（touchPrograms。読み直しの応答が古くなった目印）
const touchPrograms = () => { programsRev += 1; };
async function refresh(tries = 0) {
  const mine = ++refreshSeq;
  const seen = programsRev;
  try {
    const detail = await loadEvent(ctx);
    if (mine !== refreshSeq) return;
    if (programsRev !== seen && tries < 2) { await refresh(tries + 1); return; } // 待つ間に演目が変わった: この応答は古いかもしれない
    state.detail = detail;
    const t = detail.tracks.find((x) => x.id === (state.track && state.track.id)) || detail.tracks.find((x) => x.slug === ctx.track);
    if (!t) { showFatal('トラックが見つかりません（削除された可能性があります）。'); return; }
    state.track = t;
    state.programs = detail.programs.filter((p) => p.trackId === t.id).sort((a, b) => a.sortOrder - b.sortOrder);
    renderTitle();
    renderTracks();
    renderPrograms();
  } catch (e) {
    showMessage('演目の一覧を取得できませんでした。', true);
  }
}

// 5 秒ごとに取り直す。描き直すのは中身（名前・状態・配信中か）が変わったときだけ
// （毎回描き直すと、開いているソースのプルダウンが閉じる・押した瞬間のクリックが効かない・フォーカスが消える）。
// NanoKVM の配信中かどうかは、この一覧の live（中継サーバとの照合。W7）に入っている。
async function refreshDevices({ force = false } = {}) {
  try {
    const { devices } = await api(`${ctx.apiBase}/devices`);
    const sig = JSON.stringify(devices.map((d) => [d.id, d.name, d.code, d.kind, d.status, d.live, d.cameraTrackId || null]));
    state.devices = devices;
    if (!force && sig === state.devicesSig) return;
    state.devicesSig = sig;
    renderDevices();
    renderOverlay();
    renderCamera();
    renderPrograms(); // ソースの select の LIVE 表記・NanoKVM の演目の LIVE を更新
    if (deck.controller) deck.controller.setDevices(devices); // Stream Deck の「投影中」も（NanoKVM の演目）
  } catch (e) {
    // 権限・一時的な失敗は致命的でないので黙って無視（状況欄は前のまま）
  }
}

function renderTitle() {
  const multi = state.detail && state.detail.tracks.length > 1;
  const name = state.detail ? `${state.detail.event.title}${multi ? ` / ${state.track.name}` : ''}` : '';
  document.getElementById('c-title').textContent = `${name} — 会場コントロール`;
  document.title = `会場コントロール — ${name}`;
  document.getElementById('c-url-live').textContent = location.origin + ctx.trackPage(state.track.slug, 'live');
  document.getElementById('c-url-display').textContent = location.origin + ctx.trackPage(state.track.slug, 'display');
}

// 複数のトラックがあれば、ほかのトラックの会場コントロールへのリンクを出す（管理画面のタブと同じ見た目。
// 緑の地は「表示中」の意味なので、いまのトラックには使わない）。PC はそのトラックのウィンドウで開く
// （この画面は移らないので、Stream Deck の接続は切れない。09 §3.1）
function renderTracks() {
  const nav = document.getElementById('c-tracks');
  const tracks = state.detail ? state.detail.tracks : [];
  nav.classList.toggle('hidden', tracks.length < 2);
  nav.replaceChildren(...tracks.map((t) => (t.id === state.track.id
    ? el('span', { class: 'btn ghost small tab on', text: t.name, attrs: { 'aria-current': 'page' } })
    : bindControlLink(el('a', { class: 'btn ghost small tab', text: t.name, attrs: { href: ctx.trackPage(t.slug, 'control') } })))));
}

// ===== ポップアップ =====
function openMultiview() {
  window.open(ctx.trackPage(state.track.slug, 'multiview'), `ltcs_mv_${state.track.id}`, 'width=1280,height=820');
}
function openOverlayEditor() {
  window.open(ctx.trackPage(state.track.slug, 'overlay-edit'), `ltcs_oe_${state.track.id}`, 'width=1100,height=760,noopener');
}
// 演者 PIP の配置・切り抜きの編集（外部 PIP の編集とは別のウィンドウ。14 §8.4）
function openCameraEditor() {
  window.open(ctx.trackPage(state.track.slug, 'camera-edit'), `ltcs_ce_${state.track.id}`, 'width=1100,height=760,noopener');
}
// kind: 'screen' は演目の画面共有（実効のソースによらない。POST /api/livekit/preview-token の kind）。camera: トラックの演者映像
function openPreview({ programId, deviceId, kind, label, camera = false }) {
  const q = new URLSearchParams();
  if (camera) q.set('camera', '1');
  else if (deviceId) q.set('deviceId', deviceId);
  else q.set('programId', programId);
  if (kind) q.set('kind', kind);
  if (label) q.set('label', label);
  const name = camera ? `cam_${state.track.id}` : (deviceId || programId);
  window.open(`${ctx.trackPage(state.track.slug, 'preview')}?${q.toString()}`, `ltcs_pv_${name}`, 'width=960,height=620,noopener');
}

// ===== Stream Deck（この画面で動かす。v1 の doc/02_design/deck_controller_spec.md）=====
// 「Stream Deck を接続」で WebHID の許可を求めてつなぐ（もう一度押すと切断）。
// 同じ PC で会場コントロールを複数開いても、デッキを動かすのは 1 つだけ（Web Locks。二重に動くと ON/OFF が打ち消し合う）。
const deck = { surface: null, controller: null, releaseLock: null, busy: false };

function renderDeckButton(text, on) {
  const btn = document.getElementById('c-deck');
  btn.textContent = text;
  btn.classList.toggle('on', !!on);
}

// Web Locks: 取れたら解放の関数を返す（取れなければ null）。非対応のブラウザでは常に取れた扱い。
function acquireDeckLock() {
  if (!navigator.locks || typeof navigator.locks.request !== 'function') return Promise.resolve(() => {});
  return new Promise((resolve) => {
    navigator.locks.request('ltcs-streamdeck', { ifAvailable: true }, (lock) => {
      if (!lock) { resolve(null); return undefined; }
      return new Promise((release) => resolve(release)); // 解放の関数を呼ぶまで持ち続ける
    }).catch(() => resolve(null));
  });
}

async function toggleDeck() {
  if (deck.busy) return;
  if (deck.controller || deck.surface) { disconnectDeck('Stream Deck を切断しました。'); return; }
  if (!('hid' in navigator)) {
    showMessage('このブラウザは Stream Deck（WebHID）に対応していません。Chrome か Edge で開いてください。', true);
    return;
  }
  deck.busy = true;
  renderDeckButton('Stream Deck: 接続中…');
  try {
    const release = await acquireDeckLock();
    if (!release) {
      showMessage('別の会場コントロール画面で Stream Deck を接続中です（デッキを動かせるのは 1 画面だけです）。', true);
      renderDeckButton('Stream Deck を接続');
      return;
    }
    deck.releaseLock = release;
    // 使うときだけ読み込む（/sd.js を含む。Stream Deck を使わない運用者には読み込ませない）
    const { createWebhidSurface } = await import('./deck-surface.js');
    const { createController } = await import('./deck-controller.js');
    const surface = await createWebhidSurface();
    deck.surface = surface;
    // USB が抜けたら、すぐ切断の表示に戻す（自動ではつなぎ直さない）
    surface.onGone(() => disconnectDeck('Stream Deck が外れました。差し直したら「Stream Deck を接続」を押してください。', { gone: true }));
    const info = await surface.connect(); // WebHID の許可はボタンを押したときだけ求められる（選択画面には対応機種だけ）
    const controller = createController({
      surface,
      socket: state.socket,
      api: { get: (p) => api(p), post: (p, body) => api(p, { method: 'POST', body }) },
      ctx,
      eventId: state.eventId,
      trackId: state.track.id,
    });
    await controller.start();
    deck.controller = controller;
    renderDeckButton('Stream Deck: 接続中', true);
    showMessage(`Stream Deck を接続しました（${info.name}）。`);
  } catch (e) {
    disconnectDeck(null);
    const code = e && e.code;
    if (code === 'NOT_SELECTED') showMessage('Stream Deck が選ばれませんでした（Stream Deck + XL だけが選べます）。');
    else if (code === 'UNSUPPORTED_MODEL') showMessage(`${e.message}。`, true);
    else showMessage(`Stream Deck に接続できません（${(e && e.message) || e}）。公式 Stream Deck アプリが起動していると使えません。`, true);
  } finally {
    deck.busy = false;
  }
}

// 接続中はうっかりリロードしない。リロードのキー（F5・Ctrl+R・⌘R）は止めて案内し、閉じる・移動はブラウザの確認を出す。
function guardReloadKey(e) {
  if (!deck.controller) return;
  const key = e.key;
  if (key !== 'F5' && !((e.ctrlKey || e.metaKey) && (key === 'r' || key === 'R'))) return;
  e.preventDefault();
  e.stopPropagation();
  showMessage('Stream Deck を接続中はリロードできません。先に切断してください。', true);
}
function guardUnload(e) {
  if (!deck.controller) return;
  e.preventDefault();
  e.returnValue = ''; // 古いブラウザ向け（文言はブラウザ固定）
}

// 切断。表示を先に戻し、機器の後片付けは待たない（抜けた機器への書き込みは終わらないことがあるため）。
function disconnectDeck(message, { gone = false } = {}) {
  const { controller, surface, releaseLock } = deck;
  deck.controller = null;
  deck.surface = null;
  deck.releaseLock = null;
  if (controller) { try { controller.stop(); } catch (e) { /* 無視 */ } }
  if (releaseLock) releaseLock();
  renderDeckButton('Stream Deck を接続');
  if (message) showMessage(message, gone);
  if (surface) surface.close({ gone }).catch(() => {});
}

// ===== Socket =====
// 入る（大会 → トラック → 会場コントロールのルーム）。Socket のルームは接続ごとなので、接続のたびに入り直す。
// 応答なし（TIMEOUT。切断で応答が消えた・サーバが重い）は一時的なものとして扱い、つながっていれば 3 秒後に入り直す
// （切れていれば、つながり直したときに入る。モデレーション・stage-follow.js と同じ）。「できない」にするのは断られたときだけ。
// つなぎ直し・応答なしの後に入れたら、切れている間の変化（演目・配信の状態・デバイス）も取り直す。
// 一時的な失敗（応答なし・サーバの内部の誤り・回数の上限など）。確定的な拒否（権限・削除など）でなければ入り直す（stage-follow.js と同じ）
const FINAL = new Set(['FORBIDDEN', 'NOT_FOUND', 'UNAUTHENTICATED', 'MEMBERSHIP_PENDING', 'TENANT_SUSPENDED', 'VALIDATION_ERROR']);
const isTimeout = (r) => !!(r && r.error && (r.error.code === 'TIMEOUT' || !FINAL.has(r.error.code)));

async function join() {
  const s = state.socket;
  const gen = ++state.joinGen;
  clearTimeout(state.retryTimer);
  const e = await ask(s, 'event:join', { eventId: state.eventId });
  if (gen !== state.joinGen) return; // 古い接続・古い試みの応答
  if (isTimeout(e)) { retryLater(gen); return; }
  const t = await ask(s, 'track:join', { trackId: state.track.id });
  if (gen !== state.joinGen) return;
  if (isTimeout(t)) { retryLater(gen); return; }
  if (t.error) { showFatal(errorMessage(t.error.code)); return; }
  state.onAirId = t.track.onAirProgramId;
  state.qrVisible = !!t.track.qr.visible;
  state.viewerVideo = t.track.viewerVideo !== false;
  renderViewerVideo();
  state.overlay = t.track.overlay;
  state.camera = t.track.camera || null;
  state.compose = t.track.compose || null;
  // 運用者だけの情報（運用メモ）。以後の更新は program:memo で届く
  const c = await ask(s, 'control:join', { trackId: state.track.id });
  if (gen !== state.joinGen) return;
  if (isTimeout(c)) { retryLater(gen); return; }
  if (c.error) { showFatal(errorMessage(c.error.code)); return; }
  state.memos = c.memos || {};
  // 「できない」を出していても（room:left の後など）、入り直せたら戻す
  document.getElementById('c-fatal').classList.add('hidden');
  mainBox.classList.remove('hidden');
  renderPrograms();
  renderOverlay();
  renderCamera();
  renderCompose();
  renderQr();
  if (state.resync) {
    state.resync = false;
    refresh();
    refreshDevices({ force: true });
  }
}

function retryLater(gen) {
  state.resync = true;
  if (state.socket.connected) showMessage('サーバの応答がありません。少し待って入り直します。', true);
  clearTimeout(state.retryTimer);
  state.retryTimer = setTimeout(() => {
    if (gen === state.joinGen && state.socket.connected) join();
  }, 3000);
}

function bindSocket() {
  const s = state.socket;
  const ours = (trackId) => state.track && trackId === state.track.id;
  // ほかの端末・Stream Deck による切替にも追従する
  s.on('track:on-air', (x) => {
    if (!ours(x.trackId)) return;
    touchPrograms();
    state.onAirId = x.programId;
    refreshCompose(); // サーバ合成の理由（オンエア中の演目がありません など）を取り直す
    if (x.program) {
      const p = state.programs.find((r) => r.id === x.program.id);
      if (p) Object.assign(p, x.program);
    }
    renderPrograms();
  });
  s.on('program:update', (p) => {
    const cur = state.programs.find((r) => r.id === p.id);
    if (cur && p.trackId === state.track.id) { touchPrograms(); Object.assign(cur, p); renderPrograms(); return; }
    if (cur || p.trackId === state.track.id) refresh(); // 別のトラックとの移動
  });
  s.on('program:removed', ({ programId }) => { if (state.programs.some((r) => r.id === programId)) refresh(); });
  s.on('track:viewer-video', (x) => { if (x && ours(x.trackId)) { state.viewerVideo = !!x.viewerVideo; renderViewerVideo(); } });
  s.on('live:status', (x) => {
    const p = state.programs.find((r) => r.id === x.programId);
    if (p) { touchPrograms(); p.live = x.live; renderPrograms(); }
  });
  s.on('overlay:update', (ov) => { if (ours(ov.trackId)) { state.overlay = ov; renderOverlay(); } });
  s.on('overlay:visible', ({ programId, visible }) => {
    const p = state.programs.find((x) => x.id === programId);
    if (p) { touchPrograms(); p.overlayVisible = visible; renderPrograms(); }
  });
  s.on('track:qr', (x) => { if (ours(x.trackId)) { state.qrVisible = !!x.visible; renderQr(); } });
  // 演者映像（設定・入力・位置・割込みの変化／配信の状態／演目ごとの演者 PIP の表示）
  s.on('camera:update', (c) => { if (c && ours(c.trackId)) applyCamera(c); });
  s.on('track:compose', (x) => {
    if (!x || !ours(x.trackId) || !state.compose) return;
    state.compose = { ...state.compose, active: !!x.active };
    renderCompose();
    refreshCompose(); // 理由を取り直す
  });
  s.on('camera:live', (x) => { if (x && ours(x.trackId) && state.camera) { state.camera = { ...state.camera, live: !!x.live }; renderCamera(); } });
  s.on('camera:pip-visible', ({ programId, visible }) => {
    const p = state.programs.find((x) => x.id === programId);
    if (p) { touchPrograms(); p.cameraPipVisible = visible; renderPrograms(); }
  });
  // 並び替え（ほかの端末・Stream Deck からの変更にも追従）
  s.on('programs:order', (x) => {
    if (!ours(x.trackId) || !Array.isArray(x.order)) return;
    const byId = new Map(state.programs.map((r) => [r.id, r]));
    if (x.order.length !== state.programs.length || x.order.some((id) => !byId.has(id))) { refresh(); return; }
    touchPrograms();
    state.programs = x.order.map((id) => byId.get(id));
    renderPrograms();
  });
  // 運用メモの更新（入力中の欄は上書きしない）
  s.on('program:memo', ({ programId, memo }) => {
    state.memos[programId] = memo;
    const input = memoInput(programId);
    if (input && state.memoDrafts[programId] === undefined) {
      input.value = memo;
      syncMemoBox(input);
    }
  });
  s.on('event:changed', () => { refresh(); refreshDevices(); });
  s.on('room:left', () => lostAccess('この大会の進行ができなくなりました（権限・大会の状態が変わりました）。'));
  s.on('event:removed', () => lostAccess('この大会は削除されました。'));
  // つながり直したら入り直し、切れている間の変化（演目・配信の状態・デバイス）も取り直す（join の resync）
  s.on('connect', () => { join(); });
  s.on('disconnect', () => { state.resync = true; });
}

// 進行できなくなった（room:left・event:removed）。途中の入室の応答・入り直しは捨てる（つながり直して入れたら戻す）
function lostAccess(message) {
  state.joinGen += 1;
  clearTimeout(state.retryTimer);
  showFatal(message);
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); showMessage('コピーしました: ' + text); }
  catch (e) { window.prompt('コピーしてください', text); }
}

// ===== 起動 =====
async function main() {
  applyTheme();
  if (!ctx || !ctx.track) { showFatal('トラックが指定されていません。'); return; }
  let detail;
  try {
    detail = await loadEvent(ctx);
  } catch (e) {
    showFatal(e.status === 404 ? '大会が見つかりません。' : '大会を読み込めません。');
    return;
  }
  state.detail = detail;
  state.eventId = detail.event.id;
  state.track = detail.tracks.find((x) => x.slug === ctx.track) || null;
  if (!state.track) { showFatal('トラックが見つかりません。'); return; }
  state.programs = detail.programs.filter((p) => p.trackId === state.track.id).sort((a, b) => a.sortOrder - b.sortOrder);
  mainBox.classList.remove('hidden');
  renderTitle();
  renderTracks();
  renderPrograms();
  // 別のウィンドウでは左のメニューが無いので、テーマの切り替えは画面の上に置く（09 §3.1）
  document.querySelector('.head').appendChild(makeThemeToggle());

  document.getElementById('c-standby').addEventListener('click', () => setOnAir(null));
  document.getElementById('c-refresh').addEventListener('click', () => { refresh(); refreshDevices(); });
  document.getElementById('c-url-display').addEventListener('click', (e) => copyText(e.currentTarget.textContent));
  document.getElementById('c-url-live').addEventListener('click', (e) => copyText(e.currentTarget.textContent));
  document.getElementById('o-popout').addEventListener('click', () => openOverlayEditor());
  // 演者映像
  document.getElementById('cm-source').addEventListener('change', (e) => setCameraSource(e.currentTarget.value));
  document.getElementById('cm-open').addEventListener('click', openCameraWindow);
  document.getElementById('cm-preview').addEventListener('click', () => openPreview({ camera: true, label: '演者映像' }));
  document.getElementById('cm-cut').addEventListener('click', toggleCut);
  document.getElementById('cp-popout').addEventListener('click', openCameraEditor);
  document.getElementById('cp-row2').addEventListener('change', (e) => cameraOp('track:deck-row2', { role: e.currentTarget.value }, 'Stream Deck の 3 段目の役割を変えました。'));
  document.getElementById('o-device').addEventListener('change', (e) => setOverlayDevice(e.currentTarget.value));
  document.getElementById('c-qr').addEventListener('click', toggleQr);
  document.getElementById('c-deck').addEventListener('click', toggleDeck);
  window.addEventListener('keydown', guardReloadKey, true);
  window.addEventListener('beforeunload', guardUnload);
  document.getElementById('c-multiview').addEventListener('click', openMultiview);

  state.socket = connectSocket();
  bindSocket();
  refreshDevices();
  setInterval(refreshDevices, 5000);
}

main();
